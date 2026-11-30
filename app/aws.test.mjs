// The two places the app talks to AWS: the DynamoDB store and the Cognito user pool. Small stand-ins for the AWS SDK
// record each request; the DynamoDB one behaves like one table, so the requests' exact shape is checked without AWS.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { localCognito } from './local.mjs';

const require = createRequire(import.meta.url);
const { createApp, dynamoStore, cognitoClient, limits } = require('./server.js');
const { ANSWER_BYTES, ITEM_BYTES, JSON_GROWTH } = await import('../deploy/cost.mjs');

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
      default: throw new Error(`unexpected condition ${expression}`);
    }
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
        const [, name, value] = /^ADD (#\w+) (:\w+)$/.exec(Update.UpdateExpression);
        const attr = Update.ExpressionAttributeNames[name];
        const item = items.get(keyOf(Update.Key)) ?? structuredClone(Update.Key);
        item[attr] = { N: String(Number(item[attr]?.N ?? 0) + Number(Update.ExpressionAttributeValues[value].N)) };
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
            const all = [...items.values()].filter((i) => i.pk.S === input.ExpressionAttributeValues[':pk'].S)
              .sort((a, b) => (a.sk.S < b.sk.S ? -1 : 1));
            if (input.ScanIndexForward === false) all.reverse();
            // DynamoDB starts just past the key, in the query's order, whether or not an item still has it.
            const start = input.ExclusiveStartKey?.sk.S;
            const past = all.findIndex((i) => (input.ScanIndexForward === false ? i.sk.S < start : i.sk.S > start));
            const from = start === undefined ? 0 : past < 0 ? all.length : past;
            const take = Math.min(input.Limit ?? Infinity, pageSize);
            const page = all.slice(from, from + take);
            const last = page.at(-1);
            return { Items: structuredClone(page), ...(from + take < all.length ? { LastEvaluatedKey: { pk: last.pk, sk: last.sk } } : {}) };
          }
          case 'UpdateItem': {
            const found = items.get(keyOf(input.Key));
            if (!holds(input.ConditionExpression, found, input.ExpressionAttributeValues)) throw conditionFailed();
            // As DynamoDB does, an update of an item that is not there makes it.
            const item = found ?? structuredClone(input.Key);
            const add = /^ADD (#\w+) (:\w+)$/.exec(input.UpdateExpression);
            if (add) {
              const attr = input.ExpressionAttributeNames[add[1]];
              item[attr] = { N: String(Number(item[attr]?.N ?? 0) + Number(input.ExpressionAttributeValues[add[2]].N)) };
            } else {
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
  return { sdk, sent, items, count };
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
            UpdateExpression: 'ADD #n :by',
            ExpressionAttributeNames: { '#n': 'n' },
            ExpressionAttributeValues: { ':by': { N: '1' }, ':max': { N: '5000' } },
            ConditionExpression: 'attribute_not_exists(#n) OR #n < :max',
          },
        },
      ],
    },
  });
  assert.equal(fake.count(), 1);
  await assert.rejects(store.create(note(id(1), 'Again', 2000), MAX), { name: 'TransactionCanceledException' });
  assert.equal(fake.count(), 1, 'a refused note is not counted');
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
  // Cognito's sign-in step may be as long as it allows (4,096 characters), and its username as long as 128.
  const longest = { ...pool, startSignIn: async (email) => ({ ...(await pool.startSignIn(email)), username: 'u'.repeat(128) }) };
  const step = { ...longest, startSignIn: async (email) => { const s = await longest.startSignIn(email); return { ...s, session: s.session.padEnd(4096, 'A') }; } };
  const app = createApp({
    env: { AWS_REGION: 'us-east-2', TABLE_NAME: 't', AWS_LAMBDA_FUNCTION_NAME: 'shared-notes-app', TEAM_NAME: 'n'.repeat(200), USER_POOL_ID: 'us-east-2_AbCdEf123' },
    store: dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk }),
    now: () => clock,
    log: () => {},
    cognito: step,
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
      headers: { host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      requestContext: { domainName: host, http: { method, path: rawPath, sourceIp: '198.51.100.20' }, routeKey: '$default', stage: '$default' },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      isBase64Encoded: false,
    }, { invokedFunctionArn: 'arn:aws:lambda:us-east-2:123456789012:function:shared-notes-app' });
    return out;
  };
  // Sign-in, as the page does it, with the longest sign-in step Cognito may give: every answer fits too.
  const asked = await call('POST', '/api/sign-in', { email: 'sample.teammate@example.com' });
  assert.ok(wire(asked) <= ANSWER_BYTES, `sign-in: ${wire(asked)} bytes`);
  const started = await call('POST', '/api/session', { challenge: JSON.parse(asked.body).challenge, code: '00000000' });
  assert.equal(started.statusCode, 401, 'the long step reads as Cognito\'s own, which the stand-in does not know');
  const real = createApp({ env: { AWS_REGION: 'us-east-2', USER_POOL_ID: 'us-east-2_AbCdEf123' }, store: dynamoStore({ table: 't', region: 'us-east-2', load: () => fake.sdk }), now: () => clock, log: () => {}, cognito: pool });
  const realCall = (path, body) => real.handle({ version: '2.0', routeKey: '$default', rawPath: path, rawQueryString: '', headers: { host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, requestContext: { domainName: host, http: { method: 'POST', path, sourceIp: '198.51.100.20' } }, body: JSON.stringify(body), isBase64Encoded: false }, {});
  const askedReal = await realCall('/api/sign-in', { email: 'sample.teammate@example.com' });
  const signedIn = await realCall('/api/session', { challenge: JSON.parse(askedReal.body).challenge, code: codes.at(-1) });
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
  // An address with no sign-in is answered as one with a sign-in (Cognito does not say who is in the pool).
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
    InitiateAuthCommand: command('InitiateAuth'),
    RespondToAuthChallengeCommand: command('RespondToAuthChallenge'),
    RevokeTokenCommand: command('RevokeToken'),
    CognitoIdentityProviderClient: class {
      constructor(config) { clients += 1; this.config = config; }
      async send(cmd) { sent.push({ region: this.config.region, name: cmd.name, input: structuredClone(cmd.input) }); return answers.shift(); }
    },
  };
  const fetched = [];
  const cognito = cognitoClient({ region: 'us-east-2', poolId: 'us-east-2_AbCdEf123', clientId: '1example23456789abcdefghij', load: () => sdk, fetchKeys: async (url) => { fetched.push(url); return []; } });
  assert.equal(cognito.issuer, 'https://cognito-idp.us-east-2.amazonaws.com/us-east-2_AbCdEf123');
  assert.equal(cognito.clientId, '1example23456789abcdefghij');

  answers.push({ ChallengeName: 'EMAIL_OTP', Session: 'sample-session-'.padEnd(40, 'x'), ChallengeParameters: { USERNAME: 'sample-sub-0001', CODE_DELIVERY_DELIVERY_MEDIUM: 'EMAIL', CODE_DELIVERY_DESTINATION: 's***@e***' } });
  assert.deepEqual(await cognito.startSignIn('sample.teammate@example.com'), { session: 'sample-session-'.padEnd(40, 'x'), username: 'sample-sub-0001', to: 's***@e***' });
  answers.push({ AuthenticationResult: { AccessToken: 'sample-access', RefreshToken: 'sample-refresh', IdToken: 'sample-id', ExpiresIn: 3600, TokenType: 'Bearer' }, ChallengeParameters: {} });
  assert.deepEqual(await cognito.answerCode({ username: 'sample-sub-0001', session: 'sample-session-'.padEnd(40, 'x'), code: '12345678' }), { access: 'sample-access', refresh: 'sample-refresh', expiresIn: 3600 }, 'the ID token is not kept');
  answers.push({ AuthenticationResult: { AccessToken: 'sample-access-2', IdToken: 'sample-id-2', ExpiresIn: 3600, TokenType: 'Bearer' } });
  assert.deepEqual(await cognito.refresh('sample-refresh'), { access: 'sample-access-2', refresh: undefined, expiresIn: 3600 });
  answers.push({});
  await cognito.revoke('sample-refresh');
  assert.deepEqual(sent, [
    { region: 'us-east-2', name: 'InitiateAuth', input: { AuthFlow: 'USER_AUTH', ClientId: '1example23456789abcdefghij', AuthParameters: { USERNAME: 'sample.teammate@example.com', PREFERRED_CHALLENGE: 'EMAIL_OTP' } } },
    { region: 'us-east-2', name: 'RespondToAuthChallenge', input: { ClientId: '1example23456789abcdefghij', ChallengeName: 'EMAIL_OTP', Session: 'sample-session-'.padEnd(40, 'x'), ChallengeResponses: { USERNAME: 'sample-sub-0001', EMAIL_OTP_CODE: '12345678' } } },
    { region: 'us-east-2', name: 'InitiateAuth', input: { AuthFlow: 'REFRESH_TOKEN_AUTH', ClientId: '1example23456789abcdefghij', AuthParameters: { REFRESH_TOKEN: 'sample-refresh' } } },
    { region: 'us-east-2', name: 'RevokeToken', input: { ClientId: '1example23456789abcdefghij', Token: 'sample-refresh' } },
  ]);
  assert.equal(clients, 1);
  // Any answer but an emailed code, or after the code anything but tokens, cannot finish this sign-in.
  answers.push({ ChallengeName: 'SELECT_CHALLENGE', Session: 'sample-session-'.padEnd(40, 'y'), AvailableChallenges: ['PASSWORD'] });
  await assert.rejects(cognito.startSignIn('sample.teammate@example.com'), { name: 'NoEmailCode' });
  answers.push({ ChallengeName: 'NEW_PASSWORD_REQUIRED', Session: 'sample-session-'.padEnd(40, 'z') });
  await assert.rejects(cognito.answerCode({ username: 'u', session: 's'.repeat(40), code: '12345678' }), { name: 'NotAuthorizedException' });
  // The pool's public keys, at its issuer's own address.
  await cognito.keys();
  assert.deepEqual(fetched, ['https://cognito-idp.us-east-2.amazonaws.com/us-east-2_AbCdEf123/.well-known/jwks.json']);
});
