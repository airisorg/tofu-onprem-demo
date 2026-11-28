// The two places the app talks to AWS: the DynamoDB store and the team-code reader. A small stand-in for the AWS SDK
// records each request and behaves like one DynamoDB table, so the requests' exact shape is checked without AWS.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { dynamoStore, secretReader } = require('./server.js');

const conditionFailed = () => Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });

/** A stand-in for @aws-sdk/client-dynamodb: one table, keyed by pk and sk, that answers the four commands the app sends. */
function fakeDynamo({ pageSize = Infinity } = {}) {
  const items = new Map();
  const sent = [];
  const command = (name) => class { constructor(input) { this.name = name; this.input = input; } };
  const sdk = {
    QueryCommand: command('Query'),
    PutItemCommand: command('PutItem'),
    UpdateItemCommand: command('UpdateItem'),
    DeleteItemCommand: command('DeleteItem'),
    DynamoDBClient: class {
      constructor(config) { sdk.config = config; }
      async send({ name, input }) {
        sent.push({ name, input: structuredClone(input) });
        const id = input.Key?.sk.S ?? input.Item?.sk.S;
        switch (name) {
          case 'Query': {
            const all = [...items.values()].filter((i) => i.pk.S === input.ExpressionAttributeValues[':pk'].S)
              .sort((a, b) => (a.sk.S < b.sk.S ? -1 : 1));
            if (input.ScanIndexForward === false) all.reverse();
            const from = input.ExclusiveStartKey ? all.findIndex((i) => i.sk.S === input.ExclusiveStartKey.sk.S) + 1 : 0;
            const take = Math.min(input.Limit ?? Infinity, pageSize);
            const page = all.slice(from, from + take);
            const last = page.at(-1);
            return { Items: structuredClone(page), ...(from + take < all.length ? { LastEvaluatedKey: { pk: last.pk, sk: last.sk } } : {}) };
          }
          case 'PutItem':
            if (items.has(id)) throw conditionFailed();
            items.set(id, structuredClone(input.Item));
            return {};
          case 'UpdateItem': {
            const item = items.get(id);
            if (!item) throw conditionFailed();
            for (const set of input.UpdateExpression.replace(/^SET /, '').split(', ')) {
              const [n, v] = set.split(' = ');
              item[input.ExpressionAttributeNames[n]] = input.ExpressionAttributeValues[v];
            }
            return { Attributes: structuredClone(item) };
          }
          case 'DeleteItem':
            if (!items.delete(id)) throw conditionFailed();
            return {};
          default:
            throw new Error(`unexpected command ${name}`);
        }
      }
    },
  };
  return { sdk, sent, items };
}

const note = (id, text, at) => ({ id, text, author: 'Sam', pinned: false, created: at, updated: at });
const id = (n) => n.toString(36).padStart(9, '0') + 'a'.repeat(16);

test('the store writes each note under one partition, only if it is new', async () => {
  const fake = fakeDynamo();
  const store = dynamoStore({ table: 'shared-notes-notes', region: 'us-east-2', load: () => fake.sdk });
  await store.create(note(id(1), 'Hello', 1000));
  assert.deepEqual(fake.sdk.config, { region: 'us-east-2' });
  assert.deepEqual(fake.sent[0], {
    name: 'PutItem',
    input: {
      TableName: 'shared-notes-notes',
      Item: {
        pk: { S: 'notes' }, sk: { S: id(1) }, text: { S: 'Hello' }, author: { S: 'Sam' }, pinned: { BOOL: false },
        created: { N: '1000' }, updated: { N: '1000' },
      },
      ConditionExpression: 'attribute_not_exists(sk)',
    },
  });
  await assert.rejects(store.create(note(id(1), 'Again', 2000)), { name: 'ConditionalCheckFailedException' });
});

test('the store lists newest first with consistent reads, across pages, up to the limit', async () => {
  const fake = fakeDynamo({ pageSize: 3 });
  const store = dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk });
  for (let i = 1; i <= 8; i += 1) await store.create(note(id(i), `n${i}`, i));
  fake.sent.length = 0;

  const all = await store.list(500);
  assert.deepEqual(all.notes.map((n) => n.text), ['n8', 'n7', 'n6', 'n5', 'n4', 'n3', 'n2', 'n1']);
  assert.equal(all.more, false);
  assert.equal(fake.sent.length, 3, 'three pages of three');
  for (const { input } of fake.sent) {
    assert.equal(input.ConsistentRead, true);
    assert.equal(input.ScanIndexForward, false);
    assert.equal(input.KeyConditionExpression, '#pk = :pk');
  }
  assert.deepEqual(all.notes[0], { id: id(8), text: 'n8', author: 'Sam', pinned: false, created: 8, updated: 8 });

  const some = await store.list(5);
  assert.deepEqual(some.notes.map((n) => n.text), ['n8', 'n7', 'n6', 'n5', 'n4']);
  assert.equal(some.more, true);
  assert.equal(fake.sent.at(-1).input.Limit, 2, 'the last page asks only for what is still needed');
});

test('the store changes only text, pinned and updated, and says when a note is gone', async () => {
  const fake = fakeDynamo();
  const store = dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk });
  await store.create(note(id(1), 'Hello', 1000));

  // Pinning isn't an edit: `updated` stays when the text last changed.
  const pinned = await store.update(id(1), { pinned: true }, 2000);
  assert.deepEqual(pinned, { id: id(1), text: 'Hello', author: 'Sam', pinned: true, created: 1000, updated: 1000 });
  const sent = fake.sent.at(-1).input;
  assert.equal(sent.UpdateExpression, 'SET #pinned = :pinned');
  assert.deepEqual(Object.keys(sent.ExpressionAttributeNames), ['#pinned']);
  assert.equal(sent.ConditionExpression, 'attribute_exists(sk)');
  assert.equal(sent.ReturnValues, 'ALL_NEW');

  const edited = await store.update(id(1), { text: 'Hi' }, 3000);
  assert.equal(edited.text, 'Hi');
  assert.equal(edited.pinned, true);
  assert.equal(edited.updated, 3000);
  assert.equal(fake.sent.at(-1).input.UpdateExpression, 'SET #text = :text, #updated = :updated');

  assert.equal(await store.update(id(2), { text: 'x' }, 4000), null);
  assert.equal(await store.remove(id(1)), true);
  assert.equal(await store.remove(id(1)), false);
  assert.equal(fake.sent.at(-1).input.ConditionExpression, 'attribute_exists(sk)');
});

test('other DynamoDB errors are passed on, not read as "gone"', async () => {
  const fake = fakeDynamo();
  const busy = Object.assign(new Error('Throughput exceeds the maximum for the table'), { name: 'ThrottlingException' });
  fake.sdk.DynamoDBClient.prototype.send = async () => { throw busy; };
  const store = dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk });
  await assert.rejects(store.update(id(1), { text: 'x' }, 1), busy);
  await assert.rejects(store.remove(id(1)), busy);
});

test('the team-code reader asks Secrets Manager for the one secret, and makes one client', async () => {
  const asked = [];
  let clients = 0;
  const sm = {
    GetSecretValueCommand: class { constructor(input) { this.input = input; } },
    SecretsManagerClient: class {
      constructor(config) { clients += 1; this.config = config; }
      async send(cmd) { asked.push({ region: this.config.region, ...cmd.input }); return { SecretString: 'sample-team-code-for-tests' }; }
    },
  };
  const arn = 'arn:aws:secretsmanager:us-east-2:123456789012:secret:shared-notes/team-code-AbCdEf';
  const read = secretReader({ arn, region: 'us-east-2', load: () => sm });
  assert.equal(await read(), 'sample-team-code-for-tests');
  await read();
  assert.equal(clients, 1);
  assert.deepEqual(asked, [{ region: 'us-east-2', SecretId: arn }, { region: 'us-east-2', SecretId: arn }]);
});
