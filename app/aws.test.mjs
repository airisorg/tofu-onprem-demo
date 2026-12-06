// The places the app talks to AWS: the DynamoDB store, the Cognito user pool, and IAM Identity Center for the AWS
// access portal. Small stand-ins for the AWS SDK record each request; the DynamoDB one behaves like one table, so the
// requests' exact shape is checked without AWS.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { localCognito } from './local.mjs';

const require = createRequire(import.meta.url);
const { createApp, createTrigger, dynamoStore, cognitoClient, accessPortal, PORTAL_REGIONS, limits } = require('./server.js');
const { ANSWER_BYTES, ITEM_BYTES, JSON_GROWTH, TIMEOUT_SECONDS } = await import('../deploy/cost.mjs');

/**
 * An item's size as DynamoDB counts it for read and write units: each attribute's name in UTF-8 plus its value, a
 * string's UTF-8 bytes, a number's significant digits two to a byte plus one, a boolean one byte.
 */
const sizeOf = (item) => Object.entries(item).reduce((a, [name, v]) => a + Buffer.byteLength(name) + (
  'S' in v ? Buffer.byteLength(v.S)
    : 'N' in v ? Math.ceil(v.N.replace(/[-.]/g, '').replace(/^0+|0+$/g, '').length / 2) + 1
      : 'BOOL' in v ? 1 : NaN), 0);

const conditionFailed = () => Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
// DynamoDB refuses a whole transaction when one part does, and says which: 'None' for each part that did not.
const cancelled = (codes) => Object.assign(new Error(`Transaction cancelled, please refer cancellation reasons for specific reasons [${codes.join(', ')}]`), {
  name: 'TransactionCanceledException',
  CancellationReasons: codes.map((Code) => ({ Code })),
});
const keyOf = (k) => `${k.pk.S}|${k.sk.S}`;

/**
 * A stand-in for @aws-sdk/client-dynamodb: one table, keyed by pk and sk, that answers the commands the app sends,
 * transactions included, and only the condition expressions the app writes.
 */
function fakeDynamo({ pageSize = Infinity } = {}) {
  const items = new Map();
  const sent = [];
  const command = (name) => class { constructor(input) { this.name = name; this.input = input; } };
  const holds = (expression, item, values) => {
    switch (expression) {
      case undefined: return true;
      case 'attribute_not_exists(sk)': return !item;
      case 'attribute_exists(sk)': return Boolean(item);
      case 'attribute_not_exists(#n) OR #n < :max': return !item?.n || Number(item.n.N) < Number(values[':max'].N);
      // An address's count of today's sign-in codes.
      case '#day = :day AND #n < :max': return item?.day?.S === values[':day'].S && Number(item.n.N) < Number(values[':max'].N);
      case 'attribute_not_exists(sk) OR #day <> :day': return !item || item.day?.S !== values[':day'].S;
      case '#day = :day AND #n = :one': return item?.day?.S === values[':day'].S && Number(item.n.N) === Number(values[':one'].N);
      case '#day = :day AND #n > :one': return item?.day?.S === values[':day'].S && Number(item.n.N) > Number(values[':one'].N);
      // The gap between an address's two codes.
      case 'attribute_not_exists(#at) OR #at <= :since': return !item?.at || Number(item.at.N) <= Number(values[':since'].N);
      default: throw new Error(`unexpected condition ${expression}`);
    }
  };
  // An update of the form ADD #a :x, #b :y applied to `item`: true, or false for any other form.
  const adds = (input, item) => {
    if (!/^ADD #\w+ :\w+(, #\w+ :\w+)*$/.test(input.UpdateExpression)) return false;
    for (const [, name, value] of input.UpdateExpression.matchAll(/(#\w+) (:\w+)/g)) {
      const attr = input.ExpressionAttributeNames[name];
      item[attr] = { N: String(Number(item[attr]?.N ?? 0) + Number(input.ExpressionAttributeValues[value].N)) };
    }
    return true;
  };
  // Each part as DynamoDB would apply it, or the code it would refuse it with: checked first, then applied together.
  function transact(parts) {
    const codes = parts.map(({ Put, Update, Delete }) => {
      const p = Put ?? Update ?? Delete;
      const item = items.get(keyOf(Put ? Put.Item : p.Key));
      return holds(p.ConditionExpression, item, p.ExpressionAttributeValues) ? 'None' : 'ConditionalCheckFailed';
    });
    if (codes.some((c) => c !== 'None')) throw cancelled(codes);
    for (const { Put, Update, Delete } of parts) {
      if (Put) items.set(keyOf(Put.Item), structuredClone(Put.Item));
      if (Delete) items.delete(keyOf(Delete.Key));
      if (Update) {
        const item = items.get(keyOf(Update.Key)) ?? structuredClone(Update.Key);
        adds(Update, item);
        items.set(keyOf(Update.Key), item);
      }
    }
    return {};
  }
  const sdk = {
    QueryCommand: command('Query'),
    UpdateItemCommand: command('UpdateItem'),
    DeleteItemCommand: command('DeleteItem'),
    TransactWriteItemsCommand: command('TransactWriteItems'),
    DynamoDBClient: class {
      constructor(config) { sdk.config = config; }
      async send({ name, input }) {
        sent.push({ name, input: structuredClone(input) });
        switch (name) {
          case 'Query': {
            const sk = input.ExpressionAttributeValues[':sk']?.S;
            const all = [...items.values()].filter((i) => i.pk.S === input.ExpressionAttributeValues[':pk'].S && (sk === undefined || i.sk.S === sk))
              .sort((a, b) => (a.sk.S < b.sk.S ? -1 : 1));
            if (input.ScanIndexForward === false) all.reverse();
            // DynamoDB starts just past the key, in the query's order, whether or not an item still has it.
            const start = input.ExclusiveStartKey?.sk.S;
            const past = all.findIndex((i) => (input.ScanIndexForward === false ? i.sk.S < start : i.sk.S > start));
            const from = start === undefined ? 0 : past < 0 ? all.length : past;
            const take = Math.min(input.Limit ?? Infinity, pageSize);
            const page = all.slice(from, from + take);
            const last = page.at(-1);
            // A projection keeps only the attributes it names.
            const shown = input.ProjectionExpression
              ? page.map((i) => Object.fromEntries(input.ProjectionExpression.split(', ').map((n) => input.ExpressionAttributeNames[n]).filter((a) => a in i).map((a) => [a, i[a]])))
              : page;
            return { Items: structuredClone(shown), ...(from + take < all.length ? { LastEvaluatedKey: { pk: last.pk, sk: last.sk } } : {}) };
          }
          case 'UpdateItem': {
            const found = items.get(keyOf(input.Key));
            if (!holds(input.ConditionExpression, found, input.ExpressionAttributeValues)) {
              // DynamoDB sends the item back with the refusal only when asked to.
              throw Object.assign(conditionFailed(), input.ReturnValuesOnConditionCheckFailure === 'ALL_OLD' && found ? { Item: structuredClone(found) } : {});
            }
            // As DynamoDB does, an update of an item that is not there makes it.
            const item = found ?? structuredClone(input.Key);
            if (!adds(input, item)) {
              for (const set of input.UpdateExpression.replace(/^SET /, '').split(', ')) {
                const [n, v] = set.split(' = ');
                item[input.ExpressionAttributeNames[n]] = input.ExpressionAttributeValues[v];
              }
            }
            items.set(keyOf(input.Key), item);
            return { Attributes: structuredClone(item) };
          }
          case 'DeleteItem': {
            const found = items.get(keyOf(input.Key));
            if (!holds(input.ConditionExpression, found, input.ExpressionAttributeValues)) throw conditionFailed();
            items.delete(keyOf(input.Key));
            return {};
          }
          case 'TransactWriteItems':
            return transact(input.TransactItems);
          default:
            throw new Error(`unexpected command ${name}`);
        }
      }
    },
  };
  const count = () => Number(items.get('count|notes')?.n.N ?? 0);
  const version = () => Number(items.get('count|notes')?.v?.N ?? 0);
  return { sdk, sent, items, count, version };
}

const note = (id, text, at) => ({ id, text, author: 'Sample teammate', pinned: false, created: at, updated: at });
const id = (n) => n.toString(36).padStart(9, '0') + 'a'.repeat(16);
const MAX = { max: 5000 };

test('the store writes each note under one partition, only if it is new, and counts it in the same transaction', async () => {
  const fake = fakeDynamo();
  const store = dynamoStore({ table: 'shared-notes-notes', region: 'us-east-2', load: () => fake.sdk });
  assert.equal(await store.create(note(id(1), 'Hello', 1000), MAX), true);
  assert.deepEqual(fake.sdk.config, { region: 'us-east-2' });
  assert.deepEqual(fake.sent[0], {
    name: 'TransactWriteItems',
    input: {
      TransactItems: [
        {
          Put: {
            TableName: 'shared-notes-notes',
            Item: {
              pk: { S: 'notes' }, sk: { S: id(1) }, text: { S: 'Hello' }, author: { S: 'Sample teammate' }, pinned: { BOOL: false },
              created: { N: '1000' }, updated: { N: '1000' },
            },
            ConditionExpression: 'attribute_not_exists(sk)',
          },
        },
        {
          Update: {
            TableName: 'shared-notes-notes',
            Key: { pk: { S: 'count' }, sk: { S: 'notes' } },
            UpdateExpression: 'ADD #n :by, #v :one',
            ExpressionAttributeNames: { '#n': 'n', '#v': 'v' },
            ExpressionAttributeValues: { ':by': { N: '1' }, ':one': { N: '1' }, ':max': { N: '5000' } },
            ConditionExpression: 'attribute_not_exists(#n) OR #n < :max',
          },
        },
      ],
    },
  });
  assert.equal(fake.count(), 1);
  assert.equal(fake.version(), 1, 'the same transaction moves the notes\' version on');
  await assert.rejects(store.create(note(id(1), 'Again', 2000), MAX), { name: 'TransactionCanceledException' });
  assert.equal(fake.count(), 1, 'a refused note is not counted');
  assert.equal(fake.version(), 1, 'nor does it move the version');
});

test('the notes\' version is one small item read at half the cost, and each add, change and delete moves it on', async () => {
  const fake = fakeDynamo();
  const store = dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk });
  assert.equal(await store.version(), 0, '0 before the first note');
  assert.deepEqual(fake.sent.at(-1), {
    name: 'Query',
    input: {
      TableName: 't',
      KeyConditionExpression: '#pk = :pk AND #sk = :sk',
      ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk', '#v': 'v' },
      ExpressionAttributeValues: { ':pk': { S: 'count' }, ':sk': { S: 'notes' } },
      ProjectionExpression: '#v',
      ConsistentRead: false,
      Limit: 1,
    },
  });
  await store.create(note(id(1), 'Hello', 1000), MAX);
  await store.create(note(id(2), 'Again', 1000), MAX);
  assert.equal(await store.version(), 2);
  await store.update(id(1), { text: 'Hi' }, 2000);
  assert.equal(await store.version(), 3);
  await store.update(id(1), { pinned: true }, 3000);
  assert.equal(await store.version(), 4);
  assert.equal(await store.update(id(9), { text: 'x' }, 4000), null);
  assert.equal(await store.version(), 4, 'a change to a note that is gone moves nothing');
  await store.remove(id(2));
  assert.equal(await store.version(), 5);
  await store.remove(id(2));
  assert.equal(await store.version(), 5, 'nor does a delete that finds nothing');
  assert.equal(fake.count(), 1, 'the count is kept beside it, unchanged by edits');
  assert.equal(await store.create(note(id(3), 'Full', 1), { max: 1 }), false);
  assert.equal(await store.version(), 5, 'nor does a note refused for a full table');
});

test('the store keeps at most `max` notes: one more is refused and nothing is written, and a delete makes room', async () => {
  const fake = fakeDynamo();
  const store = dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk });
  for (let i = 1; i <= 3; i += 1) assert.equal(await store.create(note(id(i), `n${i}`, i), { max: 3 }), true);
  assert.equal(await store.create(note(id(4), 'n4', 4), { max: 3 }), false);
  assert.equal(fake.items.has(`notes|${id(4)}`), false, 'the fourth note is not stored');
  assert.equal(fake.count(), 3);

  assert.equal(await store.remove(id(2)), true);
  assert.equal(fake.count(), 2, 'a delete lowers the count');
  assert.equal(await store.remove(id(2)), false, 'a note already gone');
  assert.equal(fake.count(), 2, 'and a delete that finds nothing changes no count');
  assert.equal(await store.create(note(id(4), 'n4', 4), { max: 3 }), true);
  assert.equal(fake.count(), 3);
});

test('the store lists newest first with consistent reads, across pages, up to the limit', async () => {
  const fake = fakeDynamo({ pageSize: 3 });
  const store = dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk });
  for (let i = 1; i <= 8; i += 1) await store.create(note(id(i), `n${i}`, i), MAX);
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
  assert.deepEqual(all.notes[0], { id: id(8), text: 'n8', author: 'Sample teammate', pinned: false, created: 8, updated: 8 });

  const some = await store.list(5);
  assert.deepEqual(some.notes.map((n) => n.text), ['n8', 'n7', 'n6', 'n5', 'n4']);
  assert.equal(some.more, true);
  assert.equal(fake.sent.at(-1).input.Limit, 2, 'the last page asks only for what is still needed');
});

test('an export page starts just past the note it names, even one since deleted, and reads at half the cost', async () => {
  const fake = fakeDynamo({ pageSize: 3 });
  const store = dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk });
  for (let i = 1; i <= 8; i += 1) await store.create(note(id(i), `n${i}`, i), MAX);
  await store.remove(id(6));
  fake.sent.length = 0;
  const page = await store.list(4, { after: id(6), consistent: false });
  assert.deepEqual(page.notes.map((n) => n.text), ['n5', 'n4', 'n3', 'n2']);
  assert.equal(page.more, true);
  assert.deepEqual(fake.sent[0].input.ExclusiveStartKey, { pk: { S: 'notes' }, sk: { S: id(6) } });
  for (const { input } of fake.sent) assert.equal(input.ConsistentRead, false);
});

test('the store changes only text, pinned and updated, and says when a note is gone', async () => {
  const fake = fakeDynamo();
  const store = dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk });
  await store.create(note(id(1), 'Hello', 1000), MAX);

  // Pinning isn't an edit: `updated` stays when the text last changed.
  const pinned = await store.update(id(1), { pinned: true }, 2000);
  assert.deepEqual(pinned, { id: id(1), text: 'Hello', author: 'Sample teammate', pinned: true, created: 1000, updated: 1000 });
  // The note first, then the version, so a page that sees the new version reads the changed note.
  assert.deepEqual(fake.sent.at(-1), {
    name: 'UpdateItem',
    input: { TableName: 't', Key: { pk: { S: 'count' }, sk: { S: 'notes' } }, UpdateExpression: 'ADD #v :one', ExpressionAttributeNames: { '#v': 'v' }, ExpressionAttributeValues: { ':one': { N: '1' } } },
  });
  const sent = fake.sent.at(-2).input;
  assert.equal(sent.UpdateExpression, 'SET #pinned = :pinned');
  assert.deepEqual(Object.keys(sent.ExpressionAttributeNames), ['#pinned']);
  assert.equal(sent.ConditionExpression, 'attribute_exists(sk)');
  assert.equal(sent.ReturnValues, 'ALL_NEW');

  const edited = await store.update(id(1), { text: 'Hi' }, 3000);
  assert.equal(edited.text, 'Hi');
  assert.equal(edited.pinned, true);
  assert.equal(edited.updated, 3000);
  assert.equal(fake.sent.at(-2).input.UpdateExpression, 'SET #text = :text, #updated = :updated');

  assert.equal(await store.update(id(2), { text: 'x' }, 4000), null);
  assert.equal(await store.remove(id(1)), true);
  assert.equal(await store.remove(id(1)), false);
  assert.equal(fake.sent.at(-1).input.TransactItems[0].Delete.ConditionExpression, 'attribute_exists(sk)');
});

test('the store counts each address\'s sign-in codes for the day, never past the cap, and takes back one that never went out', async () => {
  const fake = fakeDynamo();
  const store = dynamoStore({ table: 'shared-notes-notes', region: 'us-east-2', load: () => fake.sdk });
  const hash = 'sample-address-hash-0000000000000000000000';
  const day = '2026-11-27';
  const item = () => fake.items.get(`codes|${hash}`);
  assert.equal(await store.countCode(hash, { day, max: 3 }), true);
  // The first of the day: one try that finds no count for today, then one that starts it, both conditional.
  assert.deepEqual(fake.sent.map((c) => [c.name, c.input.UpdateExpression, c.input.ConditionExpression]), [
    ['UpdateItem', 'ADD #n :one', '#day = :day AND #n < :max'],
    ['UpdateItem', 'SET #day = :day, #n = :one', 'attribute_not_exists(sk) OR #day <> :day'],
  ]);
  assert.deepEqual(fake.sent[0].input.Key, { pk: { S: 'codes' }, sk: { S: hash } }, 'its own key, apart from the notes and their count');
  assert.deepEqual(fake.sent[0].input.ExpressionAttributeNames, { '#n': 'n', '#day': 'day' });
  assert.equal(fake.sent[0].input.TableName, 'shared-notes-notes');
  assert.equal(await store.countCode(hash, { day, max: 3 }), true);
  assert.equal(await store.countCode(hash, { day, max: 3 }), true);
  assert.equal(item().n.N, '3');
  assert.equal(await store.countCode(hash, { day, max: 3 }), false, 'the cap');
  assert.equal(item().n.N, '3', 'and the refused one is not counted');
  assert.equal(await store.countCode(hash, { day: '2026-11-28', max: 3 }), true, 'a new day starts again');
  assert.deepEqual([item().day.S, item().n.N], ['2026-11-28', '1']);
  // Taking back: the last one deletes the item; one of several takes one off.
  await store.countCode(hash, { day: '2026-11-28', max: 3 });
  await store.uncountCode(hash, { day: '2026-11-28' });
  assert.equal(item().n.N, '1');
  await store.uncountCode(hash, { day: '2026-11-28' });
  assert.equal(item(), undefined, 'a stranger\'s made-up address leaves nothing in the table');
  await store.uncountCode(hash, { day: '2026-11-28' }); // nothing to take back
  await store.countCode(hash, { day: '2026-11-28', max: 3 });
  await store.uncountCode(hash, { day: '2026-11-27' });
  assert.equal(item().n.N, '1', 'a count from another day is not today\'s to take back');
  // No note, and the notes' count, is touched.
  assert.ok([...fake.items.keys()].every((k) => k.startsWith('codes|')));
});

test('other DynamoDB errors are passed on, not read as "gone" or "full"', async () => {
  const fake = fakeDynamo();
  const busy = Object.assign(new Error('Throughput exceeds the maximum for the table'), { name: 'ThrottlingException' });
  fake.sdk.DynamoDBClient.prototype.send = async () => { throw busy; };
  const store = dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk });
  await assert.rejects(store.update(id(1), { text: 'x' }, 1), busy);
  await assert.rejects(store.remove(id(1)), busy);
  await assert.rejects(store.create(note(id(1), 'x', 1), MAX), busy);
  await assert.rejects(store.countCode('h', { day: '2026-11-27', max: 10 }), busy);
  await assert.rejects(store.uncountCode('h', { day: '2026-11-27' }), busy);
  // A transaction refused because a part was throttled, or raced another, is busy, not "the team is full".
  for (const codes of [['None', 'ThrottlingError'], ['TransactionConflict', 'None']]) {
    fake.sdk.DynamoDBClient.prototype.send = async () => { throw cancelled(codes); };
    await assert.rejects(store.create(note(id(1), 'x', 1), MAX), { name: 'TransactionCanceledException' });
    await assert.rejects(store.remove(id(1)), { name: 'TransactionCanceledException' });
  }
});

test('every answer fits the cost estimate: one with no note sends at most ANSWER_BYTES, and one with notes adds at most JSON_GROWTH times their bytes in the table', async () => {
  const fake = fakeDynamo();
  let clock = Date.UTC(2026, 10, 27, 12);
  const codes = [];
  const pool = localCognito({ region: 'us-east-2', poolId: 'us-east-2_AbCdEf123', clientId: '1example23456789abcdefghij', users: ['sample.teammate@example.com'], now: () => clock, send: (to, code) => codes.push(code) });
  const app = createApp({
    env: { AWS_REGION: 'us-east-2', TABLE_NAME: 't', AWS_LAMBDA_FUNCTION_NAME: 'shared-notes-app', TEAM_NAME: 'n'.repeat(200), USER_POOL_ID: 'us-east-2_AbCdEf123' },
    store: dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk }),
    now: () => clock,
    log: () => {},
    cognito: pool,
    portal: async () => 'https://d-1234567890.awsapps.com/start', // every portal's address is this long
  });
  let token;
  let refresh;
  // Each request as API Gateway's HTTP API sends it (payload format 2.0), as app/server.test.mjs's apiEvent does.
  const host = 'a1b2c3d4e5.execute-api.us-east-2.amazonaws.com';
  const call = async (method, path, body, raw) => {
    const [rawPath, rawQueryString = ''] = path.split('?');
    const out = await app.handle({
      version: '2.0',
      routeKey: '$default',
      rawPath,
      rawQueryString,
      // A browser's: every browser reads gzip, so the page comes compressed (app/server.js acceptsGzip).
      headers: { host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'accept-encoding': 'gzip, deflate, br', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      requestContext: { domainName: host, http: { method, path: rawPath, sourceIp: '198.51.100.20' }, routeKey: '$default', stage: '$default' },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      isBase64Encoded: false,
    }, { invokedFunctionArn: 'arn:aws:lambda:us-east-2:123456789012:function:shared-notes-app' });
    return out;
  };
  // Sign-in, as the page does it, with the longest address there may be (254 characters), whose sign-in step is the
  // longest: every answer fits too.
  const longest = `${'a'.repeat(64)}@${'b'.repeat(185)}.com`;
  assert.equal(longest.length, limits.MAX_EMAIL);
  const asked = await call('POST', '/api/sign-in', { email: longest });
  assert.equal(asked.statusCode, 200);
  assert.ok(wire(asked) <= ANSWER_BYTES, `sign-in: ${wire(asked)} bytes`);
  const wrong = await call('POST', '/api/session', { challenge: JSON.parse(asked.body).challenge, code: codes.at(-1) === '000000' ? '000001' : '000000' });
  assert.equal(wrong.statusCode, 401);
  assert.ok(wire(wrong) <= ANSWER_BYTES, `wrong code: ${wire(wrong)} bytes`);
  const askedAgain = await call('POST', '/api/sign-in', { email: longest });
  assert.equal(askedAgain.statusCode, 429, 'the gap between two codes');
  assert.ok(wire(askedAgain) <= ANSWER_BYTES, `wait: ${wire(askedAgain)} bytes`);
  const askedReal = await call('POST', '/api/sign-in', { email: 'sample.teammate@example.com' });
  const signedIn = await call('POST', '/api/session', { challenge: JSON.parse(askedReal.body).challenge, code: codes.at(-1) });
  assert.equal(signedIn.statusCode, 200);
  assert.ok(wire(signedIn) <= ANSWER_BYTES, `session: ${wire(signedIn)} bytes`);
  ({ access: token, refresh } = JSON.parse(signedIn.body).tokens);
  const noNote = [
    ['GET', '/'], ['GET', '/api/health'], ['POST', '/api/sign-in', { email: 'nobody@example.com' }], ['GET', '/api/notes'],
    ['POST', '/api/session/refresh', { refresh }], ['GET', '/'], ['GET', '/api/session'], ['GET', '/api/where'],
    ['GET', '/api/invite'], ['GET', '/api/nothing'], ['PUT', '/api/notes', {}], ['POST', '/api/notes', { text: ' ' }],
    ['POST', '/api/notes', undefined, JSON.stringify({ text: 'x'.repeat(limits.MAX_BODY_BYTES) })],
    ['PATCH', `/api/notes/${id(1)}`, { pinned: true }], ['DELETE', `/api/notes/${id(1)}`], ['GET', '/api/notes'], ['GET', '/api/export'],
    ['POST', '/api/sign-out', { refresh }],
  ];
  const statuses = [];
  for (const [method, path, body, raw] of noNote) {
    const out = await call(method, path, body, raw);
    statuses.push(out.statusCode);
    assert.ok(wire(out) <= ANSWER_BYTES, `${method} ${path}: ${wire(out)} bytes`);
  }
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 200, 404, 404, 405, 400, 413, 404, 404, 200, 200, 204]);

  // The most bytes a character takes in the table is 4 (an emoji). In JSON a quote mark, a backslash, a tab or a line
  // break takes 2 for its 1 in the table. The shortest notes are the ones their ids and times add the most to.
  const long = (s) => Array.from({ length: limits.MAX_TEXT }, (_, i) => [...s][i % [...s].length]).join('');
  const name = (s) => s.repeat(limits.MAX_AUTHOR);
  // In the export, a note's fence grows with the runs of backticks or tildes in it, and a name's every Markdown
  // character gets a backslash, which JSON doubles: those notes too.
  const half = '`'.repeat(limits.MAX_TEXT / 2) + '~'.repeat(limits.MAX_TEXT / 2);
  const worst = [
    { text: long('😀'), author: name('😀') },
    { text: long('"'), author: name('"') },
    { text: long('\\'), author: name('\\') },
    { text: long('"\n\t') },
    { text: '"', author: name('"') },
    { text: 'x' },
    { text: long('`'), author: name('`') },
    { text: half, author: name('*') },
    { text: 'x', author: name('*') },
  ];
  const notes = () => [...fake.items.values()].filter((i) => i.pk.S === 'notes').sort((a, b) => (a.sk.S < b.sk.S ? 1 : -1));
  const bytes = (items) => items.reduce((a, i) => a + sizeOf(i), 0);
  for (const body of worst) {
    clock += 1;
    const out = await call('POST', '/api/notes', body);
    assert.equal(out.statusCode, 201, JSON.stringify(body).slice(0, 40));
    const [item] = notes();
    // DynamoDB adds 100 bytes to each item for storage.
    assert.ok(sizeOf(item) + 100 <= ITEM_BYTES, `${sizeOf(item)} bytes`);
    assert.ok(wire(out) <= ANSWER_BYTES + JSON_GROWTH * sizeOf(item), `${wire(out)} bytes from ${sizeOf(item)} written`);
  }
  for (const [i, body] of worst.entries()) {
    const item = notes().find((n) => n.text.S === body.text.trim());
    const out = await call('PATCH', `/api/notes/${item.sk.S}`, { text: body.text, pinned: i % 2 === 0 });
    assert.equal(out.statusCode, 200);
    assert.ok(wire(out) <= ANSWER_BYTES + JSON_GROWTH * sizeOf(item), `${wire(out)} bytes from ${sizeOf(item)} written`);
  }
  // A page of the shortest notes is where ids and times add the most, and a page of the longest where escapes do.
  for (const [many, text, author] of [[limits.PAGE_SIZE, 'x', name('"')], [limits.EXPORT_PAGE, 'x', name('*')], [limits.EXPORT_PAGE * 2, long('"'), name('"')],
    [limits.EXPORT_PAGE * 3, long('`'), name('`')], [limits.EXPORT_PAGE * 4, half, name('*')]]) {
    while (notes().length < many) {
      clock += 1;
      assert.equal((await call('POST', '/api/notes', { text, author })).statusCode, 201);
    }
    for (const [path, size] of [['/api/notes', limits.PAGE_SIZE], ['/api/export', limits.EXPORT_PAGE]]) {
      const out = await call('GET', path);
      assert.equal(out.statusCode, 200);
      const read = notes().slice(0, size);
      assert.ok(wire(out) <= ANSWER_BYTES + JSON_GROWTH * bytes(read), `${path}: ${wire(out)} bytes from ${bytes(read)} read`);
    }
  }
});

/** What an answer sends: its status line, headers (with 300 bytes for those API Gateway adds) and body as sent. */
function wire(out) {
  const lines = [`HTTP/1.1 ${out.statusCode} OK`, ...Object.entries(out.headers ?? {}).map(([k, v]) => `${k}: ${v}`)];
  const body = out.isBase64Encoded ? Buffer.from(out.body, 'base64') : Buffer.from(out.body ?? '');
  return Buffer.byteLength(lines.join('\r\n')) + 4 + 300 + body.length;
}

test('the Cognito client makes the calls AWS documents, to its own pool and app client, with one SDK client', async () => {
  const sent = [];
  let clients = 0;
  const answers = [];
  const command = (name) => class { constructor(input) { this.name = name; this.input = input; } };
  const sdk = {
    SignUpCommand: command('SignUp'),
    ForgotPasswordCommand: command('ForgotPassword'),
    ConfirmForgotPasswordCommand: command('ConfirmForgotPassword'),
    InitiateAuthCommand: command('InitiateAuth'),
    RevokeTokenCommand: command('RevokeToken'),
    CognitoIdentityProviderClient: class {
      constructor(config) { clients += 1; this.config = config; }
      async send(cmd) {
        sent.push({ region: this.config.region, name: cmd.name, input: structuredClone(cmd.input) });
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return next;
      }
    },
  };
  const fetched = [];
  const cognito = cognitoClient({ region: 'us-east-2', poolId: 'us-east-2_AbCdEf123', clientId: '1example23456789abcdefghij', load: () => sdk, fetchKeys: async (url) => { fetched.push(url); return []; } });
  assert.equal(cognito.issuer, 'https://cognito-idp.us-east-2.amazonaws.com/us-east-2_AbCdEf123');
  assert.equal(cognito.clientId, '1example23456789abcdefghij');
  const EMAIL = 'sample.teammate@example.com';

  answers.push({ UserConfirmed: true, UserSub: 'sample-sub-0001' });
  await cognito.signUp(EMAIL);
  // An address already in the pool is left as it is; any other refusal is passed on.
  answers.push(Object.assign(new Error('An account with the given email already exists.'), { name: 'UsernameExistsException' }));
  await cognito.signUp(EMAIL);
  answers.push(Object.assign(new Error('internal'), { name: 'InternalErrorException' }));
  await assert.rejects(cognito.signUp(EMAIL), { name: 'InternalErrorException' });
  answers.push({ CodeDeliveryDetails: { AttributeName: 'email', DeliveryMedium: 'EMAIL', Destination: 's***@e***' } });
  await cognito.sendCode(EMAIL);
  answers.push({});
  answers.push({ AuthenticationResult: { AccessToken: 'sample-access', RefreshToken: 'sample-refresh', IdToken: 'sample-id', ExpiresIn: 3600, TokenType: 'Bearer' }, ChallengeParameters: {} });
  assert.deepEqual(await cognito.answerCode({ email: EMAIL, code: '123456' }), { access: 'sample-access', refresh: 'sample-refresh', expiresIn: 3600 }, 'the ID token is not kept');
  answers.push({ AuthenticationResult: { AccessToken: 'sample-access-2', IdToken: 'sample-id-2', ExpiresIn: 3600, TokenType: 'Bearer' } });
  assert.deepEqual(await cognito.refresh('sample-refresh'), { access: 'sample-access-2', refresh: undefined, expiresIn: 3600 });
  answers.push({});
  await cognito.revoke('sample-refresh');

  // The passwords: each a fresh one nobody keeps, long and of every kind of character Cognito's policy asks for. The
  // one the code sets is the one the sign-in uses, in the same request.
  const passwords = sent.filter((c) => c.input.Password || c.input.AuthParameters?.PASSWORD).map((c) => c.input.Password ?? c.input.AuthParameters.PASSWORD);
  assert.equal(passwords.length, 5);
  for (const p of passwords) assert.match(p, /^[A-Za-z0-9_-]{43}Aa1!$/);
  assert.equal(new Set(passwords.slice(0, 3)).size, 3, 'each sign-up its own');
  assert.equal(passwords[3], passwords[4], 'the reset and the sign-in share one');
  const P = '<password>';
  const hide = (c) => JSON.parse(JSON.stringify(c).replace(/"[A-Za-z0-9_-]{43}Aa1!"/g, `"${P}"`));
  assert.deepEqual(sent.map(hide), [
    ...Array(3).fill({ region: 'us-east-2', name: 'SignUp', input: { ClientId: '1example23456789abcdefghij', Username: EMAIL, Password: P, UserAttributes: [{ Name: 'email', Value: EMAIL }] } }),
    { region: 'us-east-2', name: 'ForgotPassword', input: { ClientId: '1example23456789abcdefghij', Username: EMAIL } },
    { region: 'us-east-2', name: 'ConfirmForgotPassword', input: { ClientId: '1example23456789abcdefghij', Username: EMAIL, ConfirmationCode: '123456', Password: P } },
    { region: 'us-east-2', name: 'InitiateAuth', input: { AuthFlow: 'USER_AUTH', ClientId: '1example23456789abcdefghij', AuthParameters: { USERNAME: EMAIL, PREFERRED_CHALLENGE: 'PASSWORD', PASSWORD: P } } },
    { region: 'us-east-2', name: 'InitiateAuth', input: { AuthFlow: 'REFRESH_TOKEN_AUTH', ClientId: '1example23456789abcdefghij', AuthParameters: { REFRESH_TOKEN: 'sample-refresh' } } },
    { region: 'us-east-2', name: 'RevokeToken', input: { ClientId: '1example23456789abcdefghij', Token: 'sample-refresh' } },
  ]);
  assert.equal(clients, 1);
  // After the code, anything but tokens cannot finish this sign-in.
  answers.push({});
  answers.push({ ChallengeName: 'SELECT_CHALLENGE', Session: 'sample-session-'.padEnd(40, 'z'), AvailableChallenges: ['PASSWORD'] });
  await assert.rejects(cognito.answerCode({ email: EMAIL, code: '123456' }), { name: 'NotAuthorizedException' });
  // A wrong code stops before the sign-in.
  const before = sent.length;
  answers.push(Object.assign(new Error('Invalid verification code provided, please try again.'), { name: 'CodeMismatchException' }));
  await assert.rejects(cognito.answerCode({ email: EMAIL, code: '000000' }), { name: 'CodeMismatchException' });
  assert.equal(sent.length, before + 1);
  // The pool's public keys, at its issuer's own address.
  await cognito.keys();
  assert.deepEqual(fetched, ['https://cognito-idp.us-east-2.amazonaws.com/us-east-2_AbCdEf123/.well-known/jwks.json']);
});

test('the pool\'s triggers: a sign-up is confirmed with its email marked verified, and the code\'s email reads as a sign-in code', async () => {
  const fake = fakeDynamo();
  const store = dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk });
  let clock = Date.UTC(2026, 12 - 1, 5, 18);
  const trigger = createTrigger({ store, now: () => clock });
  const EMAIL = 'sample.teammate@example.com';
  const hash = createHash('sha256').update(EMAIL).digest('base64url');
  // The app counts the address, and keeps its code's time, just before it asks Cognito.
  await store.countCode(hash, { day: '2026-12-05', max: 10 });
  await store.waitCode(hash, { at: clock, gapMs: 60_000 });
  const signUp = await trigger({ triggerSource: 'PreSignUp_SignUp', userName: 'sample-sub-0001', request: { userAttributes: { email: 'Sample.Teammate@example.com' } }, response: { autoConfirmUser: false, autoVerifyEmail: false, autoVerifyPhone: false } });
  assert.deepEqual(signUp.response, { autoConfirmUser: true, autoVerifyEmail: true, autoVerifyPhone: false });
  const query = fake.sent.at(-1);
  assert.deepEqual([query.name, query.input.KeyConditionExpression, query.input.ConsistentRead, query.input.ExpressionAttributeValues[':sk'].S], ['Query', '#pk = :pk AND #sk = :sk', true, hash], 'by the address\'s hash, never the address');
  const ask = () => trigger({ triggerSource: 'CustomMessage_ForgotPassword', request: { codeParameter: '{####}', userAttributes: { email: EMAIL } }, response: { smsMessage: null, emailMessage: null, emailSubject: null } });
  const message = await ask();
  assert.equal(message.response.emailSubject, 'Your Shared Notes sign-in code');
  assert.ok(message.response.emailMessage.includes('{####}'), 'Cognito fills in the code');
  assert.match(message.response.emailMessage, /It works for 1 hour\./);
  assert.equal(limits.CODE_HOURS, 1, "Cognito's own hour for this code (its quotas page)");
  for (const text of [message.response.emailSubject, message.response.emailMessage]) assert.ok(!/password|reset/i.test(text), text);
  // Straight through Cognito, past the app: an address it never counted, or counted long ago, gets no sign-up and no
  // email. Cognito stops the call when a trigger throws.
  clock += 2 * 60_000 + 1;
  await assert.rejects(ask(), /Sign-in goes through the notes page/);
  for (const email of ['someone.else@example.com', '']) {
    for (const triggerSource of ['PreSignUp_SignUp', 'CustomMessage_ForgotPassword']) {
      await assert.rejects(trigger({ triggerSource, request: { codeParameter: '{####}', userAttributes: { email } }, response: {} }), /Sign-in goes through the notes page/, `${triggerSource} ${email}`);
    }
  }
  // Anything else passes as Cognito sent it: an admin's sign-up, another message.
  for (const triggerSource of ['PreSignUp_AdminCreateUser', 'PreSignUp_ExternalProvider', 'CustomMessage_SignUp', 'CustomMessage_AdminCreateUser']) {
    const event = { triggerSource, request: {}, response: { autoConfirmUser: false } };
    assert.deepEqual(await trigger(structuredClone(event)), event, triggerSource);
  }
});

test('the store keeps the gap between two codes for one address, says how long is left, and fills the day\'s count when told', async () => {
  const fake = fakeDynamo();
  const store = dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk });
  const hash = 'sample-address-hash-0000000000000000000000';
  const day = '2026-12-05';
  await store.countCode(hash, { day, max: 10 });
  assert.equal(await store.waitCode(hash, { at: 1_000_000, gapMs: 60_000 }), 0, 'the first may go');
  assert.equal(fake.items.get(`codes|${hash}`).at.N, '1000000');
  const sent = fake.sent.at(-1).input;
  assert.deepEqual([sent.UpdateExpression, sent.ConditionExpression, sent.ReturnValuesOnConditionCheckFailure], ['SET #at = :at', 'attribute_not_exists(#at) OR #at <= :since', 'ALL_OLD']);
  assert.equal(await store.waitCode(hash, { at: 1_018_000, gapMs: 60_000 }), 42_000, '42 seconds left');
  assert.equal(fake.items.get(`codes|${hash}`).at.N, '1000000', 'and the time kept is the first');
  assert.equal(await store.waitCode(hash, { at: 1_060_000, gapMs: 60_000 }), 0, 'a minute on');
  // The day's count at its cap: the next is refused.
  await store.fillCode('all', { day, max: 45 });
  assert.equal(await store.countCode('all', { day, max: 45 }), false);
  assert.equal(await store.countCode('all', { day: '2026-12-06', max: 45 }), true, 'a new day starts again');
});

/**
 * A stand-in for @aws-sdk/client-sso-admin. ListInstances answers, in each Region, with the instances `kept` lists for
 * it (none elsewhere), or with the error `failing` lists. In a Region `held` lists no answer ever comes: the call ends
 * only when it is cancelled, with the SDK's AbortError.
 */
function fakeIdentityCenter({ kept = {}, failing = {}, held = [] } = {}) {
  const sent = [];
  const sdk = {
    ListInstancesCommand: class { constructor(input) { this.name = 'ListInstances'; this.input = input; } },
    SSOAdminClient: class {
      constructor(config) { this.region = config.region; }
      send(command, options = {}) {
        sent.push({ region: this.region, name: command.name, input: structuredClone(command.input), signal: options.abortSignal });
        if (held.includes(this.region)) {
          return new Promise((_, reject) => options.abortSignal?.addEventListener('abort', () => reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }))));
        }
        if (failing[this.region]) return Promise.reject(failing[this.region]);
        return Promise.resolve({ Instances: structuredClone(kept[this.region] ?? []), $metadata: { httpStatusCode: 200 } });
      }
    },
  };
  return { sdk, sent };
}

// Instances as ListInstances describes them, with AWS's sample ids: the organization's, owned by its management
// account, and one that a member account made for itself (an account instance).
const ORG_INSTANCE = { InstanceArn: 'arn:aws:sso:::instance/ssoins-1234567890abcdef', IdentityStoreId: 'd-1234567890', OwnerAccountId: '111122223333', Name: 'Sample organization', CreatedDate: new Date('2026-01-05T12:00:00Z'), Status: 'ACTIVE' };
const OWN_INSTANCE = { InstanceArn: 'arn:aws:sso:::instance/ssoins-abcdef1234567890', IdentityStoreId: 'd-0123456789', OwnerAccountId: '123456789012', Name: 'Sample account instance', CreatedDate: new Date('2026-02-05T12:00:00Z'), Status: 'ACTIVE' };
const ACCOUNT = '123456789012';
const PORTAL = 'https://d-1234567890.awsapps.com/start';

test('the access portal is the organization\'s, from IAM Identity Center\'s ListInstances: the function\'s Region first, then us-east-1, then every other at once, and once per instance', async () => {
  const regions = ['us-east-1', 'us-east-2', 'eu-west-1', 'ap-southeast-2'];
  const look = (kept, region = 'us-east-2') => {
    const f = fakeIdentityCenter({ kept });
    return { f, portal: accessPortal({ region, regions, load: () => f.sdk }) };
  };
  // Kept in the function's own Region: one call, with no parameters (it answers for the Region it is sent to).
  let { f, portal } = look({ 'us-east-2': [ORG_INSTANCE] });
  assert.equal(await portal(ACCOUNT), PORTAL);
  assert.deepEqual(f.sent.map((s) => [s.region, s.name, s.input]), [['us-east-2', 'ListInstances', {}]]);
  assert.equal(await portal(ACCOUNT), PORTAL);
  assert.equal(f.sent.length, 1, 'kept for the life of the function\'s instance');
  // Kept in us-east-1: two calls.
  ({ f, portal } = look({ 'us-east-1': [ORG_INSTANCE] }));
  assert.equal(await portal(ACCOUNT), PORTAL);
  assert.deepEqual(f.sent.map((s) => s.region), ['us-east-2', 'us-east-1']);
  // Kept anywhere else: then the rest at once.
  ({ f, portal } = look({ 'ap-southeast-2': [ORG_INSTANCE] }));
  assert.equal(await portal(ACCOUNT), PORTAL);
  assert.deepEqual(f.sent.map((s) => s.region), ['us-east-2', 'us-east-1', 'eu-west-1', 'ap-southeast-2']);
  // A function in us-east-1 asks it once. None anywhere is kept as well, so the instance does not ask again.
  ({ f, portal } = look({}, 'us-east-1'));
  assert.equal(await portal(ACCOUNT), null);
  assert.deepEqual(f.sent.map((s) => s.region), ['us-east-1', 'us-east-2', 'eu-west-1', 'ap-southeast-2']);
  assert.equal(await portal(ACCOUNT), null);
  assert.equal(f.sent.length, 4);
});

test('only the organization\'s active instance gives a portal: not one the account owns itself, not one being made or deleted, and not an identity store id of another form', async () => {
  const portal = (instances) => accessPortal({ region: 'us-east-2', regions: ['us-east-2'], load: () => fakeIdentityCenter({ kept: { 'us-east-2': instances } }).sdk })(ACCOUNT);
  assert.equal(await portal([OWN_INSTANCE]), null, 'an account instance signs in to no AWS account');
  assert.equal(await portal([OWN_INSTANCE, ORG_INSTANCE]), PORTAL, 'beside one, the organization\'s');
  for (const Status of ['CREATE_IN_PROGRESS', 'CREATE_FAILED', 'DELETE_IN_PROGRESS']) assert.equal(await portal([{ ...ORG_INSTANCE, Status }]), null, Status);
  for (const IdentityStoreId of ['1234abcd-12ab-34cd-56ef-1234567890ab', 'd-12345678', 'D-1234567890', 'd-1234567890.example.com', undefined]) {
    assert.equal(await portal([{ ...ORG_INSTANCE, IdentityStoreId }]), null, String(IdentityStoreId));
  }
  assert.equal(await portal([{ ...ORG_INSTANCE, OwnerAccountId: undefined }]), null, 'no owner named');
});

test('a refusal, a Region the account has not turned on, or no SDK gives no portal, throws nothing and logs nothing; another partition is not asked at all', async () => {
  const said = [];
  const kept = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const k of Object.keys(kept)) console[k] = (...a) => said.push(a);
  try {
    const denied = Object.assign(new Error('User: arn:aws:sts::123456789012:assumed-role/sample/app is not authorized to perform: sso:ListInstances'), { name: 'AccessDeniedException' });
    const off = Object.assign(new Error('The security token included in the request is invalid.'), { name: 'UnrecognizedClientException' });
    let f = fakeIdentityCenter({ failing: { 'us-east-2': denied, 'us-east-1': off }, kept: { 'eu-west-1': [ORG_INSTANCE] } });
    assert.equal(await accessPortal({ region: 'us-east-2', regions: ['us-east-1', 'us-east-2', 'eu-west-1'], load: () => f.sdk })(ACCOUNT), PORTAL, 'a refusal in one Region does not stop the others');
    f = fakeIdentityCenter({ failing: { 'us-east-2': denied } });
    assert.equal(await accessPortal({ region: 'us-east-2', regions: ['us-east-2'], load: () => f.sdk })(ACCOUNT), null);
    const missing = () => { throw Object.assign(new Error("Cannot find module '@aws-sdk/client-sso-admin'"), { code: 'MODULE_NOT_FOUND' }); };
    assert.equal(await accessPortal({ region: 'us-east-2', load: missing })(ACCOUNT), null, 'from source there is no SDK');
    f = fakeIdentityCenter({ kept: { 'us-gov-west-1': [ORG_INSTANCE] } });
    assert.equal(await accessPortal({ region: 'us-gov-west-1', load: () => f.sdk })(ACCOUNT), null, 'AWS GovCloud\'s portals are not at awsapps.com');
    assert.deepEqual(f.sent, []);
    // Only an account number is looked up, and anything else does not keep the answer from it.
    f = fakeIdentityCenter({ kept: { 'us-east-2': [ORG_INSTANCE] } });
    const portal = accessPortal({ region: 'us-east-2', regions: ['us-east-2'], load: () => f.sdk });
    assert.equal(await portal(''), null);
    assert.equal(f.sent.length, 0);
    assert.equal(await portal(ACCOUNT), PORTAL);
  } finally {
    Object.assign(console, kept);
  }
  assert.deepEqual(said, [], 'nothing logged');
});

test('a Region that never answers is given up on after the wait, and its call cancelled: the panel gets plain links, not a request left hanging', { timeout: 10_000 }, async () => {
  const f = fakeIdentityCenter({ held: ['us-east-1', 'us-east-2', 'eu-west-1'] });
  const portal = accessPortal({ region: 'us-east-2', regions: ['us-east-1', 'us-east-2', 'eu-west-1'], load: () => f.sdk, waitMs: 50 });
  const started = performance.now();
  let timer;
  const answer = await Promise.race([portal(ACCOUNT), new Promise((r) => { timer = setTimeout(r, 3000, 'still waiting'); })]);
  clearTimeout(timer);
  assert.equal(answer, null, 'given up on, not waited for');
  assert.ok(performance.now() - started < 1500, `${Math.round(performance.now() - started)} ms`);
  assert.deepEqual(f.sent.map((s) => s.region), ['us-east-2', 'us-east-1', 'eu-west-1']);
  assert.ok(f.sent.every((s) => s.signal?.aborted), 'each call is cancelled once its time is up');
  // A Region that hangs does not hold up the next.
  const g = fakeIdentityCenter({ held: ['us-east-2'], kept: { 'us-east-1': [ORG_INSTANCE] } });
  assert.equal(await accessPortal({ region: 'us-east-2', regions: ['us-east-1', 'us-east-2'], load: () => g.sdk, waitMs: 50 })(ACCOUNT), PORTAL);
});

test('two different portals name neither; a late answer is asked again after 10 minutes; a Region not on the list still asks itself and us-east-1', { timeout: 10_000 }, async () => {
  const OTHER = { ...ORG_INSTANCE, InstanceArn: 'arn:aws:sso:::instance/ssoins-abcdef1234567890', IdentityStoreId: 'd-0123456789' };
  let f = fakeIdentityCenter({ kept: { 'us-east-2': [ORG_INSTANCE, OTHER] } });
  assert.equal(await accessPortal({ region: 'us-east-2', regions: ['us-east-2'], load: () => f.sdk })(ACCOUNT), null, 'two in one Region');
  f = fakeIdentityCenter({ kept: { 'eu-west-1': [ORG_INSTANCE], 'ap-southeast-2': [OTHER] } });
  assert.equal(await accessPortal({ region: 'us-east-2', regions: ['us-east-1', 'us-east-2', 'eu-west-1', 'ap-southeast-2'], load: () => f.sdk })(ACCOUNT), null, 'two in one round');
  f = fakeIdentityCenter({ kept: { 'eu-west-1': [ORG_INSTANCE], 'ap-southeast-2': [ORG_INSTANCE] } });
  assert.equal(await accessPortal({ region: 'us-east-2', regions: ['us-east-1', 'us-east-2', 'eu-west-1', 'ap-southeast-2'], load: () => f.sdk })(ACCOUNT), PORTAL, 'one instance kept in two Regions');
  let clock = 0;
  const held = fakeIdentityCenter({ held: ['us-east-2', 'us-east-1'] });
  let late = true;
  const sdk = { ...held.sdk, SSOAdminClient: class extends held.sdk.SSOAdminClient { send(c, o) { return late ? super.send(c, o) : Promise.resolve({ Instances: [ORG_INSTANCE] }); } } };
  const portal = accessPortal({ region: 'us-east-2', regions: ['us-east-1', 'us-east-2'], load: () => sdk, waitMs: 20, now: () => clock });
  assert.equal(await portal(ACCOUNT), null);
  late = false;
  clock += 60_000;
  assert.equal(await portal(ACCOUNT), null, 'kept for a while');
  clock += 10 * 60_000;
  assert.equal(await portal(ACCOUNT), PORTAL, 'then asked again');
  f = fakeIdentityCenter({ kept: { 'us-east-1': [ORG_INSTANCE] } });
  assert.equal(await accessPortal({ region: 'eu-west-4', regions: ['us-east-1', 'eu-west-1'], load: () => f.sdk })(ACCOUNT), PORTAL);
  assert.deepEqual(f.sent.map((s) => s.region), ['eu-west-4', 'us-east-1']);
});

test('in AWS the lookup asks only AWS\'s commercial Regions, each for at most PORTAL_WAIT_MS, so its three rounds fit well inside the function\'s timeout', () => {
  assert.ok(PORTAL_REGIONS.includes('us-east-1') && PORTAL_REGIONS.includes('us-east-2'));
  assert.equal(new Set(PORTAL_REGIONS).size, PORTAL_REGIONS.length, 'each once');
  for (const r of PORTAL_REGIONS) assert.match(r, /^(us|ca|mx|sa|eu|af|il|me|ap)-(east|west|central|north|south|southeast|northeast)-\d$/, r);
  assert.ok(limits.PORTAL_WAIT_MS <= 2000 && 3 * limits.PORTAL_WAIT_MS <= TIMEOUT_SECONDS * 1000 / 2, `${limits.PORTAL_WAIT_MS} ms`);
});
