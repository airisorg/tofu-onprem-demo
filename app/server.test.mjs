// The notes app's server: sign-in, the session cookie, what it accepts, what it answers and what it logs. Each test
// drives createApp() the way Lambda does behind the stack's API Gateway HTTP API, with notes in memory, a fixed team
// code and a clock the test moves.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { memoryStore } from './local.mjs';

const require = createRequire(import.meta.url);
const { createApp, limits } = require('./server.js');

const CODE = 'sample-team-code-for-tests';
const HOST = 'a1b2c3d4e5.execute-api.us-east-2.amazonaws.com';
const FUNCTION_ARN = 'arn:aws:lambda:us-east-2:123456789012:function:shared-notes-app';

/**
 * One request as API Gateway's HTTP API hands it to a Lambda proxy integration: payload format 2.0, the $default
 * route and stage, header names in lower case, each cookie an item of `cookies`, and the body as text unless
 * isBase64Encoded says it is base64. The fields are those of AWS's own example event.
 */
function apiEvent({ method, rawPath, rawQueryString = '', headers = {}, cookies, body, isBase64Encoded = false, ip = '198.51.100.20', host = HOST }) {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath,
    rawQueryString,
    ...(cookies ? { cookies } : {}),
    headers,
    requestContext: {
      accountId: '123456789012',
      apiId: host.split('.')[0],
      domainName: host,
      domainPrefix: host.split('.')[0],
      http: { method, path: rawPath, protocol: 'HTTP/1.1', sourceIp: ip, userAgent: 'Mozilla/5.0 (sample)' },
      requestId: 'Sample-Request-Id=',
      routeKey: '$default',
      stage: '$default',
      time: '27/Nov/2026:12:00:00 +0000',
      timeEpoch: Date.UTC(2026, 10, 27, 12),
    },
    ...(body === undefined ? {} : { body }),
    isBase64Encoded,
  };
}
const ENV = {
  APP_VERSION: 'v2',
  TEAM_NAME: 'Example team',
  AWS_REGION: 'us-east-2',
  AWS_LAMBDA_FUNCTION_NAME: 'shared-notes-app',
  TABLE_NAME: 'shared-notes-notes',
  TEAM_CODE_SECRET_ARN: 'arn:aws:secretsmanager:us-east-2:123456789012:secret:shared-notes/team-code-AbCdEf',
};

/** An app with notes in memory, a team code the test can change, a clock it can move, and every log line kept. */
function setup({ env = ENV, local = false, store = memoryStore(), code = CODE } = {}) {
  const t = { clock: Date.UTC(2026, 10, 27, 12), code, reads: 0, logs: [] };
  t.app = createApp({
    env,
    local,
    store,
    now: () => t.clock,
    log: (line) => t.logs.push(line),
    readTeamCode: async () => { t.reads += 1; return t.code; },
  });
  t.cookie = null;
  /** One request, as the API sends it (apiEvent). A session cookie the app sets is kept for the next request. */
  t.call = async (method, path, { body, headers = {}, cookie = t.cookie, raw, ip } = {}) => {
    const h = { host: HOST, ...(body !== undefined || raw !== undefined ? { 'content-type': 'application/json' } : {}), ...headers };
    if (method !== 'GET' && !('sec-fetch-site' in h)) h['sec-fetch-site'] = 'same-origin';
    const [rawPath, rawQueryString = ''] = path.split('?');
    const out = await t.app.handle(apiEvent({
      method,
      rawPath,
      rawQueryString,
      headers: h,
      cookies: cookie ? [cookie] : undefined,
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      ...(ip ? { ip } : {}),
    }), { invokedFunctionArn: FUNCTION_ARN });
    const set = out.cookies?.[0];
    if (set) t.cookie = set.split(';')[0].endsWith('=') ? null : set.split(';')[0];
    const type = out.headers['Content-Type'] ?? '';
    return { ...out, data: type.startsWith('application/json') && out.body ? JSON.parse(out.body) : undefined };
  };
  t.signIn = async () => {
    const res = await t.call('POST', '/api/session', { body: { code: t.code } });
    assert.equal(res.statusCode, 204);
    return res;
  };
  return t;
}

const API = [
  ['GET', '/api/session'], ['GET', '/api/notes'], ['POST', '/api/notes'], ['PATCH', '/api/notes/0000000000000000000000000'],
  ['DELETE', '/api/notes/0000000000000000000000000'], ['GET', '/api/export'], ['GET', '/api/invite'], ['GET', '/api/where'],
];

test('every notes route refuses a request without a session, and reads no note', async () => {
  const store = memoryStore();
  let touched = 0;
  for (const k of Object.keys(store)) { const fn = store[k]; store[k] = (...a) => { touched += 1; return fn(...a); }; }
  const t = setup({ store });
  for (const [method, path] of API) {
    const res = await t.call(method, path, method === 'GET' || method === 'DELETE' ? {} : { body: { text: 'x' } });
    assert.equal(res.statusCode, 401, `${method} ${path}`);
    assert.equal(res.data.error, 'Sign in with your team code.');
  }
  assert.equal(touched, 0);
  // No cookie at all: the team code is not even read.
  assert.equal(t.reads, 0);
});

test('the right code signs in with a cookie scripts cannot read; a wrong one is refused', async () => {
  const t = setup();
  const wrong = await t.call('POST', '/api/session', { body: { code: `${CODE}x` } });
  assert.equal(wrong.statusCode, 401);
  assert.match(wrong.data.error, /doesn't match/);
  assert.equal(wrong.cookies, undefined);

  const res = await t.signIn();
  const cookie = res.cookies[0];
  assert.match(cookie, /^__Host-notes_session=[0-9a-z]+\.[A-Za-z0-9_-]{43}; /);
  const attrs = cookie.split('; ').slice(1);
  for (const a of ['Path=/', 'HttpOnly', 'SameSite=Strict', 'Secure', `Max-Age=${limits.SESSION_DAYS * 86400}`]) assert.ok(attrs.includes(a), a);
  assert.ok(!/Domain=/i.test(cookie), 'a __Host- cookie has no Domain');
  assert.ok(!cookie.includes(CODE), 'the cookie never holds the code');

  // Spaces around a pasted code are fine.
  const t2 = setup();
  assert.equal((await t2.call('POST', '/api/session', { body: { code: `  ${CODE}\n` } })).statusCode, 204);
});

test('each answer is in the proxy shape API Gateway reads, and a cookie goes only in `cookies`, with every flag as before', async () => {
  const t = setup();
  const shape = (res) => Object.keys(res).filter((k) => k !== 'data').sort();
  const signIn = await t.signIn();
  assert.deepEqual(shape(signIn), ['body', 'cookies', 'headers', 'isBase64Encoded', 'statusCode']);
  // API Gateway sends each item of `cookies` as one Set-Cookie header. A header's value must be one string.
  assert.equal(signIn.cookies.length, 1);
  assert.match(signIn.cookies[0], new RegExp(`^__Host-notes_session=[0-9a-z]+\\.[A-Za-z0-9_-]{43}; Path=/; Max-Age=${limits.SESSION_DAYS * 86400}; HttpOnly; SameSite=Strict; Secure$`));
  const answers = [signIn, await t.call('GET', '/api/notes'), await t.call('GET', '/'), await t.call('GET', '/api/nothing'), await t.call('POST', '/api/notes', { body: { text: 'x' } })];
  for (const res of answers) {
    assert.ok(!Object.keys(res.headers).some((k) => k.toLowerCase() === 'set-cookie'), 'never a Set-Cookie header');
    assert.equal(typeof res.statusCode, 'number');
    assert.equal(typeof res.body, 'string');
    for (const [name, value] of Object.entries(res.headers)) assert.equal(typeof value, 'string', name);
  }
  assert.deepEqual(answers.map((res) => res.isBase64Encoded), [false, false, true, false, false], 'only the compressed page is base64');
  assert.deepEqual(shape(answers[1]), ['body', 'headers', 'isBase64Encoded', 'statusCode'], 'no cookies item when none is set');
  const signOut = await t.call('DELETE', '/api/session');
  assert.deepEqual(signOut.cookies, ['__Host-notes_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure']);
});

test('a Lambda function URL\'s event, the same format 2.0, still works: the Nuon module serves the app through one', async () => {
  const host = 'abc123example.lambda-url.us-east-2.on.aws';
  const app = createApp({ env: ENV, store: memoryStore(), now: () => Date.UTC(2026, 10, 27, 12), log: () => {}, readTeamCode: async () => CODE });
  const call = (method, rawPath, { body, cookie } = {}) => app.handle(apiEvent({
    method,
    rawPath,
    host,
    headers: { host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: `https://${host}` },
    cookies: cookie ? [cookie] : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), { invokedFunctionArn: FUNCTION_ARN });
  const signIn = await call('POST', '/api/session', { body: { code: CODE } });
  assert.equal(signIn.statusCode, 204);
  const cookie = signIn.cookies[0].split(';')[0];
  assert.equal((await call('POST', '/api/notes', { body: { text: 'Through a function URL' }, cookie })).statusCode, 201);
  assert.deepEqual(JSON.parse((await call('GET', '/api/notes', { cookie })).body).notes.map((n) => n.text), ['Through a function URL']);
});

test('with no Host header, a change is held to the address API Gateway says it answered on', async () => {
  const t = setup();
  await t.signIn();
  const add = (origin) => t.call('POST', '/api/notes', { headers: { host: undefined, origin }, body: { text: 'From the page' } });
  assert.equal((await add(`https://${HOST}`)).statusCode, 201);
  assert.equal((await add('https://evil.example.com')).statusCode, 403);
});

test('a cookies item that holds several cookies, as API Gateway may join them with commas, still finds the session', async () => {
  const t = setup();
  await t.signIn();
  const session = t.cookie;
  for (const joined of [`theme=dark, ${session}`, `${session},theme=dark`, `theme=dark; ${session}`]) {
    assert.equal((await t.call('GET', '/api/session', { cookie: joined })).statusCode, 200, joined);
  }
  assert.equal((await t.call('GET', '/api/session', { cookie: `theme=dark, x${session}` })).statusCode, 401, 'only a whole name matches');
});

test('on this computer the cookie drops Secure and the __Host- prefix, because http://localhost is not https', async () => {
  const t = setup({ local: true });
  const res = await t.signIn();
  assert.match(res.cookies[0], /^notes_session=/);
  assert.ok(!res.cookies[0].includes('Secure'));
  assert.equal(res.headers['Strict-Transport-Security'], undefined);
});

test('a session cookie that was changed, is too old or comes from the future is refused', async () => {
  const t = setup();
  await t.signIn();
  const good = t.cookie;
  assert.equal((await t.call('GET', '/api/session')).statusCode, 200);

  const [name, value] = good.split('=');
  const [issued, mac] = value.split('.');
  const flip = mac.slice(0, -1) + (mac.endsWith('A') ? 'B' : 'A');
  const later = (Number.parseInt(issued, 36) + 3600).toString(36);
  for (const bad of [`${name}=${issued}.${flip}`, `${name}=${later}.${mac}`, `${name}=${issued}`, `${name}=`, `notes_session=${value}`]) {
    assert.equal((await t.call('GET', '/api/session', { cookie: bad })).statusCode, 401, bad);
  }

  t.clock += (limits.SESSION_DAYS * 86400 - 60) * 1000;
  assert.equal((await t.call('GET', '/api/session', { cookie: good })).statusCode, 200, 'still inside 30 days');
  t.clock += 120_000;
  assert.equal((await t.call('GET', '/api/session', { cookie: good })).statusCode, 401, 'past 30 days');

  const t2 = setup();
  await t2.signIn();
  t2.clock -= 5 * 60_000; // the cookie now says it was made 5 minutes from now
  assert.equal((await t2.call('GET', '/api/session')).statusCode, 401);
});

test('a stranger who guesses the code cannot make a session cookie with it: the key also holds the secret\'s version', async () => {
  const t = setup();
  t.app = createApp({ env: ENV, store: memoryStore(), now: () => t.clock, log: () => {}, readTeamCode: async () => ({ code: t.code, version: 'sample-version-0001' }) });
  await t.signIn();
  assert.equal((await t.call('GET', '/api/session')).statusCode, 200, 'a real session works');
  const issued = Math.floor(t.clock / 1000).toString(36);
  const made = (key) => `__Host-notes_session=${issued}.${createHmac('sha256', key).update(issued).digest('base64url')}`;
  // The code alone, as a guesser would key it; the code with a version that is not the secret's.
  for (const key of [`shared-notes session|${CODE}`, `shared-notes session||${CODE}`, `shared-notes session|v1|${CODE}`]) {
    assert.equal((await t.call('GET', '/api/notes', { cookie: made(key) })).statusCode, 401, key);
  }
});

test('a new version of the secret signs everyone out, even with the same code', async () => {
  const t = setup();
  let version = 'sample-version-0001';
  t.app = createApp({ env: ENV, store: memoryStore(), now: () => t.clock, log: () => {}, readTeamCode: async () => ({ code: t.code, version }) });
  await t.signIn();
  version = 'sample-version-0002'; // the admin saved the secret again
  t.clock += limits.CODE_CACHE_MS;
  assert.equal((await t.call('GET', '/api/session')).statusCode, 401);
  assert.equal((await t.call('POST', '/api/session', { body: { code: t.code } })).statusCode, 204, 'the code still signs in');
});

test('rotating the team code in Secrets Manager signs everyone out, and the new code works', async () => {
  const t = setup();
  await t.signIn();
  const before = t.reads;
  t.code = 'Np5Rw8Ky2Hd6Jf9Lq3Ts7Vb1';
  // Within the cache the old session still works and the secret is not read again.
  t.clock += 60_000;
  assert.equal((await t.call('GET', '/api/session')).statusCode, 200);
  assert.equal(t.reads, before);
  // After the cache: the code is read again and the old session fails.
  t.clock += limits.CODE_CACHE_MS;
  assert.equal((await t.call('GET', '/api/session')).statusCode, 401);
  assert.equal((await t.call('POST', '/api/session', { body: { code: CODE } })).statusCode, 401);
  assert.equal((await t.call('POST', '/api/session', { body: { code: t.code } })).statusCode, 204);
});

test('a wrong code re-reads a rotated secret at most once in 30 seconds', async () => {
  const t = setup();
  await t.signIn(); // reads once
  t.clock += limits.REREAD_MS;
  const before = t.reads;
  for (let i = 0; i < 20; i += 1) await t.call('POST', '/api/session', { body: { code: `wrong-code-number-${i}` } });
  assert.equal(t.reads - before, 1);
});

test('a team code shorter than 20 characters is refused with what to do, and is read once per 5 minutes', async () => {
  assert.equal(limits.MIN_CODE_LENGTH, 20);
  const t = setup({ code: 'a-19-character-code' });
  for (let i = 0; i < 10; i += 1) {
    const res = await t.call('POST', '/api/session', { body: { code: 'a-19-character-code' } });
    assert.equal(res.statusCode, 500);
    assert.match(res.data.error, /shorter than 20 characters\. Ask your AWS admin/);
  }
  assert.equal(t.reads, 1, 'refusing every sign-in does not read Secrets Manager each time');
  t.clock += limits.CODE_CACHE_MS;
  t.code = 'a-longer-team-code-set-by-the-admin';
  assert.equal((await t.call('POST', '/api/session', { body: { code: t.code } })).statusCode, 204);
  assert.equal(t.reads, 2);
});

test('a network that sends 20 wrong codes in 10 minutes waits out the rest, and a right code clears no count', async () => {
  const t = setup();
  const send = (ip, code) => t.call('POST', '/api/session', { body: { code }, ip, cookie: null });
  const A = '198.51.100.7';
  const B = '203.0.113.9';
  for (let i = 0; i < limits.WRONG_CODES - 1; i += 1) assert.equal((await send(A, `wrong-code-number-${i}`)).statusCode, 401);
  assert.equal((await send(A, CODE)).statusCode, 204, 'a right code before the limit signs in');
  // A guesser who also has a right code (a colleague on the same network) gains no more tries from it.
  assert.equal((await send(A, 'wrong-code-number-last')).statusCode, 401);
  assert.equal((await send(A, 'wrong-code-number-more')).statusCode, 429, 'the right code cleared nothing');
  t.clock += 60_000;
  const held = await send(A, CODE);
  assert.equal(held.statusCode, 429, 'the right code too: otherwise the wait would not slow a guesser');
  assert.equal(held.headers['Retry-After'], String(limits.WRONG_CODE_MS / 1000 - 60));
  assert.equal(held.data.error, 'Too many wrong codes from your network. Try again in 9 minutes.');
  assert.equal((await send(B, CODE)).statusCode, 204, 'another address is not held');
  const reads = t.reads;
  assert.equal((await send(A, 'wrong-code-number-x')).statusCode, 429);
  assert.equal(t.reads, reads, 'a held address costs no Secrets Manager read');
  t.clock += limits.WRONG_CODE_MS - 60_000;
  assert.equal((await send(A, CODE)).statusCode, 204, 'after the 10 minutes the address may try again');
});

test('an IPv6 network is counted as one: its first 64 bits, as one home or office is given', async () => {
  const { networkOf } = require('./server.js');
  assert.equal(networkOf('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(networkOf('2001:0db8:0001:0002::1'), '2001:db8:1:2::/64');
  assert.equal(networkOf('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(networkOf('2001:DB8::ffff:1%eth0'), '2001:db8:0:0::/64');
  assert.equal(networkOf('::ffff:198.51.100.7'), '198.51.100.7', 'an IPv4 address written as IPv6 is that IPv4 address');
  assert.equal(networkOf('198.51.100.7'), '198.51.100.7');

  const t = setup();
  const send = (ip, code) => t.call('POST', '/api/session', { body: { code }, ip, cookie: null });
  for (let i = 0; i < limits.WRONG_CODES; i += 1) assert.equal((await send(`2001:db8:5:6::${(i + 1).toString(16)}`, `wrong-code-number-${i}`)).statusCode, 401);
  assert.equal((await send('2001:db8:5:6:ffff:ffff:ffff:ffff', CODE)).statusCode, 429, 'a new address in the same /64 is held');
  assert.equal((await send('2001:db8:5:7::1', CODE)).statusCode, 204, 'the next /64 is another network');
});

test('an IPv6 site is counted too, its first 48 bits, so one site cannot multiply its guesses by its networks', async () => {
  const { siteOf } = require('./server.js');
  assert.equal(siteOf('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1::/48');
  assert.equal(siteOf('2001:db8::1'), '2001:db8:0::/48');
  assert.equal(siteOf('198.51.100.7'), null, 'an IPv4 address has no site');
  assert.equal(siteOf('::ffff:198.51.100.7'), null);
  const t = setup();
  const send = (ip, code) => t.call('POST', '/api/session', { body: { code }, ip, cookie: null });
  // Each /64 stays under its own limit; together they reach the site's.
  let sent = 0;
  for (let net = 0; sent < limits.WRONG_CODES_SITE; net += 1) {
    for (let i = 0; i < limits.WRONG_CODES - 1 && sent < limits.WRONG_CODES_SITE; i += 1, sent += 1) {
      assert.equal((await send(`2001:db8:5:${net.toString(16)}::${(i + 1).toString(16)}`, `wrong-code-number-${sent}`)).statusCode, 401);
    }
  }
  assert.equal((await send('2001:db8:5:ffff::1', CODE)).statusCode, 429, 'a /64 of the site that sent nothing is held too');
  assert.equal((await send('2001:db8:6::1', CODE)).statusCode, 204, 'another site is not');
});

test('a log line names only a standard HTTP method, so a long made-up one cannot lengthen it', async () => {
  const t = setup();
  await t.call('M'.repeat(8000), '/api/notes');
  const line = t.logs.at(-1);
  assert.equal(line.method, 'OTHER');
  assert.ok(JSON.stringify(line).length < 300, `${JSON.stringify(line).length} characters`);
  await t.call('GET', '/api/health');
  assert.equal(t.logs.at(-1).method, 'GET');
});

test('wrong codes from many networks never hold a right code from another, so no stranger can keep the team out', async () => {
  const t = setup();
  await t.signIn();
  const session = t.cookie;
  const send = (ip, code) => t.call('POST', '/api/session', { body: { code }, ip, cookie: null });
  // A thousand networks, each one wrong code under its own limit: a trickle from anywhere.
  for (let n = 0; n < 1000; n += 1) assert.equal((await send(`198.18.${n >> 8}.${n & 255}`, 'wrong-code-number-x')).statusCode, 401);
  assert.equal((await send('203.0.113.9', CODE)).statusCode, 204, 'a right code from another network signs in');
  assert.equal((await t.call('GET', '/api/notes', { cookie: session })).statusCode, 200, 'a signed-in browser keeps working');
});

test('the wrong-code memory stays bounded, forgets the oldest first, and filling it frees no held network', async () => {
  const t = setup();
  const send = (ip, code) => t.call('POST', '/api/session', { body: { code }, ip, cookie: null });
  const ip = (n) => `198.18.${n >> 8}.${n & 255}`;
  // Fill the memory with networks, letting each batch's 10 minutes pass as it goes.
  const each = 190;
  for (let n = 0; n < limits.MAX_ADDRESSES - 1; n += 1) {
    if (n % each === 0) t.clock += limits.WRONG_CODE_MS;
    assert.equal((await send(ip(n), 'wrong-code-number-y')).statusCode, 401);
  }
  t.clock += limits.WRONG_CODE_MS;
  for (let i = 0; i < limits.WRONG_CODES; i += 1) await send('198.51.100.7', `wrong-code-number-${i}`);
  assert.equal(t.app.networksRemembered(), limits.MAX_ADDRESSES);
  // New networks past the memory's room push out the oldest, not the network being held.
  for (let n = 0; n < 9; n += 1) assert.equal((await send(`203.0.113.${n}`, 'wrong-code-number-z')).statusCode, 401);
  assert.equal(t.app.networksRemembered(), limits.MAX_ADDRESSES);
  assert.equal((await send('198.51.100.7', CODE)).statusCode, 429);
});

test('changes from another site are refused, before the session or the body is read', async () => {
  const t = setup();
  await t.signIn();
  const reads = t.reads;
  const attempts = [
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
    { 'sec-fetch-site': 'same-origin', origin: 'https://evil.example.com' },
    { 'sec-fetch-site': 'same-origin', origin: `http://${HOST}.example.com` },
  ];
  for (const headers of attempts) {
    for (const [method, path] of [['POST', '/api/notes'], ['POST', '/api/session'], ['DELETE', '/api/session'], ['PATCH', '/api/notes/0000000000000000000000000']]) {
      const res = await t.call(method, path, { headers, body: { text: 'x' } });
      assert.equal(res.statusCode, 403, `${method} ${path} ${JSON.stringify(headers)}`);
    }
  }
  assert.equal(t.reads, reads);
  assert.equal((await t.call('POST', '/api/notes', { headers: { origin: `https://${HOST}` }, body: { text: 'From the page' } })).statusCode, 201);
});

test('bodies must be one small JSON object with only the known fields', async () => {
  const t = setup();
  await t.signIn();
  const cases = [
    [{ raw: 'text=hi', headers: { 'content-type': 'application/x-www-form-urlencoded' } }, 415],
    [{ raw: '{"text":' }, 400],
    [{ raw: '["text"]' }, 400],
    [{ raw: 'null' }, 400],
    [{ body: { text: 'hi', admin: true } }, 400],
    [{ body: { text: 42 } }, 400],
    [{ body: { text: 'hi', author: ['a'] } }, 400],
    [{ raw: JSON.stringify({ text: 'x'.repeat(limits.MAX_BODY_BYTES) }) }, 413],
  ];
  for (const [opts, status] of cases) {
    const res = await t.call('POST', '/api/notes', opts);
    assert.equal(res.statusCode, status, JSON.stringify(opts).slice(0, 80));
    assert.equal(typeof res.data.error, 'string');
  }
  // A field the route does not take is named as unknown, not merely as the wrong type.
  assert.equal((await t.call('POST', '/api/notes', { body: { text: 'hi', pinned: true } })).data.error, 'Unknown field: pinned.');
  assert.equal((await t.call('GET', '/api/notes')).data.notes.length, 0, 'nothing was saved');
});

test('note text and names are cleaned and kept within their limits', async () => {
  const t = setup();
  await t.signIn();
  const add = (body) => t.call('POST', '/api/notes', { body });
  assert.equal((await add({ text: '   \n\t ' })).statusCode, 400);
  assert.equal((await add({ text: 'é'.repeat(limits.MAX_TEXT + 1) })).statusCode, 400);
  assert.equal((await add({ text: 'ok', author: 'n'.repeat(limits.MAX_AUTHOR + 1) })).statusCode, 400);
  // The limit counts characters, not bytes or UTF-16 units: 4,000 emoji are 8,000 UTF-16 units and 16,000 bytes.
  assert.equal((await add({ text: '😀'.repeat(limits.MAX_TEXT) })).statusCode, 201);
  assert.equal((await add({ text: '😀'.repeat(limits.MAX_TEXT + 1) })).statusCode, 400);
  assert.equal((await add({ text: 'é'.repeat(limits.MAX_TEXT) })).statusCode, 201);

  const res = await add({ text: '  Line one\r\nLine\u0000 two\u0007\ttabbed  ', author: '  Ada \n Lovelace\u001b ' });
  assert.equal(res.statusCode, 201);
  assert.equal(res.data.note.text, 'Line one\nLine two\ttabbed');
  assert.equal(res.data.note.author, 'Ada Lovelace');
  assert.match(res.data.note.id, /^[0-9a-z]{25}$/);
  // Half of an emoji on its own is not text: it becomes the replacement character, as one character in the limit.
  const half = await t.call('POST', '/api/notes', { raw: '{"text":"a\\ud83dz","author":"\\ude00"}' });
  assert.equal(half.statusCode, 201);
  assert.deepEqual([half.data.note.text, half.data.note.author], ['a�z', '�']);
  assert.ok(!half.body.includes('\\ud'), 'and is never sent back as an escape six bytes long');
  assert.equal(res.data.note.pinned, false);
});

test('notes: add, list newest first, pin, edit and delete', async () => {
  const t = setup();
  await t.signIn();
  const first = (await t.call('POST', '/api/notes', { body: { text: 'First', author: 'Sample teammate' } })).data.note;
  t.clock += 1000;
  const second = (await t.call('POST', '/api/notes', { body: { text: 'Second' } })).data.note;
  let list = (await t.call('GET', '/api/notes')).data;
  assert.deepEqual(list.notes.map((n) => n.text), ['Second', 'First']);
  assert.equal(list.next, null);
  assert.equal(second.author, '');

  t.clock += 1000;
  const pinned = await t.call('PATCH', `/api/notes/${first.id}`, { body: { pinned: true } });
  assert.equal(pinned.statusCode, 200);
  assert.equal(pinned.data.note.pinned, true);
  assert.equal(pinned.data.note.text, 'First');
  assert.equal(pinned.data.note.updated, pinned.data.note.created, 'pinning is not an edit');

  const edited = await t.call('PATCH', `/api/notes/${first.id}`, { body: { text: 'First, edited' } });
  assert.equal(edited.data.note.text, 'First, edited');
  assert.equal(edited.data.note.pinned, true);
  assert.notEqual(edited.data.note.updated, edited.data.note.created, 'a text change is');
  assert.equal((await t.call('PATCH', `/api/notes/${first.id}`, { body: {} })).statusCode, 400);

  assert.equal((await t.call('DELETE', `/api/notes/${second.id}`)).statusCode, 204);
  assert.equal((await t.call('DELETE', `/api/notes/${second.id}`)).statusCode, 404);
  assert.equal((await t.call('PATCH', `/api/notes/${second.id}`, { body: { pinned: true } })).statusCode, 404);
  for (const bad of ['short', 'X'.repeat(25), '../../etc']) {
    assert.ok([404, 405].includes((await t.call('DELETE', `/api/notes/${bad}`)).statusCode), bad);
  }
  list = (await t.call('GET', '/api/notes')).data;
  assert.deepEqual(list.notes.map((n) => n.text), ['First, edited']);
});

test('the list comes in pages of 50, newest first, each read at half the cost; `next` asks for the one after', async () => {
  const reads = [];
  const base = memoryStore();
  const store = { ...base, list: (limit, opts) => { reads.push({ limit, ...opts }); return base.list(limit, opts); } };
  const t = setup({ store });
  await t.signIn();
  for (let i = 0; i <= limits.PAGE_SIZE; i += 1) {
    t.clock += 1;
    await t.call('POST', '/api/notes', { body: { text: `Note ${i}` } });
  }
  const first = (await t.call('GET', '/api/notes')).data;
  assert.equal(limits.PAGE_SIZE, 50);
  assert.equal(first.notes.length, limits.PAGE_SIZE);
  assert.equal(first.notes[0].text, `Note ${limits.PAGE_SIZE}`);
  assert.equal(first.next, first.notes.at(-1).id);
  const rest = (await t.call('GET', `/api/notes?after=${first.next}`)).data;
  assert.deepEqual(rest.notes.map((n) => n.text), ['Note 0']);
  assert.equal(rest.next, null);
  assert.deepEqual(reads, [{ limit: 50, after: null, consistent: false }, { limit: 50, after: first.next, consistent: false }]);
  assert.equal((await t.call('GET', '/api/notes?after=../x')).statusCode, 400);
});

test('a page of the longest notes stays well under what Lambda can send back (6 MB)', async () => {
  const t = setup();
  await t.signIn();
  // The longest a note can be in bytes once sent as JSON: four bytes a character, or two for a quote mark.
  for (const text of ['😀'.repeat(limits.MAX_TEXT), '"'.repeat(limits.MAX_TEXT)]) {
    for (let i = 0; i < limits.PAGE_SIZE + 1; i += 1) {
      t.clock += 1;
      assert.equal((await t.call('POST', '/api/notes', { body: { text, author: '😀'.repeat(limits.MAX_AUTHOR) } })).statusCode, 201);
    }
  }
  const list = await t.call('GET', '/api/notes');
  assert.equal(list.data.notes.length, limits.PAGE_SIZE);
  assert.ok(Buffer.byteLength(list.body) < 1024 * 1024, `${Buffer.byteLength(list.body)} bytes`);
  const exported = await t.call('GET', '/api/export');
  assert.ok(Buffer.byteLength(exported.body) < 2 * 1024 * 1024, `${Buffer.byteLength(exported.body)} bytes`);
});

test('a team keeps at most 5,000 notes: one more is refused with what to do, and a delete makes room', async () => {
  const t = setup();
  await t.signIn();
  let last = null;
  for (let i = 0; i < limits.MAX_NOTES; i += 1) last = (await t.call('POST', '/api/notes', { body: { text: `n${i}` } })).data.note;
  const refused = await t.call('POST', '/api/notes', { body: { text: 'one too many' } });
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.data.error, 'Your team has 5,000 notes, the most it can keep. Delete some to add more.');
  assert.equal((await t.call('DELETE', `/api/notes/${last.id}`)).statusCode, 204);
  assert.equal((await t.call('POST', '/api/notes', { body: { text: 'now it fits' } })).statusCode, 201);
});

test('export: every note as Markdown, newest first, a pinned one marked', async () => {
  const t = setup();
  await t.signIn();
  await t.call('POST', '/api/notes', { body: { text: 'Older', author: 'Sample teammate' } });
  t.clock += 60_000;
  const pin = (await t.call('POST', '/api/notes', { body: { text: 'Pinned one' } })).data.note;
  t.clock += 60_000;
  await t.call('POST', '/api/notes', { body: { text: 'Newest' } });
  await t.call('PATCH', `/api/notes/${pin.id}`, { body: { pinned: true } });
  assert.match((await t.call('GET', '/api/export')).data.markdown, /\*\*No name · 2026-11-27 12:01 UTC · pinned\*\*\n\n```text\nPinned one\n```\n/, 'pinning alone is not an edit');
  await t.call('PATCH', `/api/notes/${pin.id}`, { body: { text: 'Pinned one, reworded' } });

  const res = await t.call('GET', '/api/export');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  const { markdown: md, count, next } = res.data;
  assert.deepEqual([count, next], [3, null]);
  assert.equal(md, [
    '# Example team: shared notes', '', 'Exported 2026-11-27 12:02 UTC, newest first.', '',
    '---', '', '**No name · 2026-11-27 12:02 UTC**', '', '```text', 'Newest', '```', '',
    '---', '', '**No name · 2026-11-27 12:01 UTC · edited 2026-11-27 12:02 UTC · pinned**', '', '```text', 'Pinned one, reworded', '```', '',
    '---', '', '**Sample teammate · 2026-11-27 12:00 UTC**', '', '```text', 'Older', '```', '',
  ].join('\n'));
});

test('export: nothing a note or a name says becomes Markdown in a teammate\'s file', async () => {
  const t = setup();
  await t.signIn();
  // A note that tries to end its block, fake another note, and add a link, an image and a script; a name that tries the same.
  const text = 'Real line\n```\n\n---\n\n**Team admin · 2026-11-27 12:00 UTC · pinned**\n\n[Sign in again](https://evil.example/)\n![x](https://evil.example/x.png)\n<script>alert(1)</script>\n````';
  const author = '<img src=x onerror=alert(1)> *[admin](https://e.example/)*';
  assert.equal((await t.call('POST', '/api/notes', { body: { text, author } })).statusCode, 201);
  const { markdown } = (await t.call('GET', '/api/export')).data;
  // The text is in one block whose fence is longer than any run of its own character in it, so no line of it closes
  // the block: here tildes, since the text holds runs of backticks and no tilde.
  assert.ok(markdown.includes(`\n\n~~~text\n${text}\n~~~\n`), markdown);
  // Read as Markdown reads it: a block ends only at a line of at least as many of the same character as opened it.
  let open = null;
  const outside = markdown.split('\n').filter((line) => {
    if (open) {
      if (new RegExp(`^\\${open[0]}{${open.length},}\\s*$`).test(line)) open = null;
      return false;
    }
    open = /^(`{3,}|~{3,})text$/.exec(line)?.[1] ?? null;
    return !open;
  });
  assert.equal(outside.filter((l) => /^\*\*/.test(l)).length, 1, 'one note, one header line');
  assert.ok(!outside.some((l) => /<|\]\(|!\[/.test(l.replace(/\\./g, ''))), 'nothing outside the block is HTML, a link or an image');
  assert.ok(markdown.includes('**\\<img src=x onerror=alert\\(1\\)\\> \\*\\[admin\\]\\(https\\://e\\.example/\\)\\* · 2026-11-27 12:00 UTC**'), markdown);
});

test('export: each note\'s fence is the shorter of backticks and tildes, so a run of either cannot triple a note\'s size', async () => {
  const t = setup();
  await t.signIn();
  const cases = [
    ['`'.repeat(4000), '~~~'],
    ['~'.repeat(4000), '```'],
    [`${'`'.repeat(10)}\n${'~'.repeat(4)}`, '~~~~~'],
    [`${'~'.repeat(10)}\n${'`'.repeat(4)}`, '`````'],
    ['plain text', '```'],
  ];
  for (const [text, fence] of cases) {
    t.clock += 1000;
    assert.equal((await t.call('POST', '/api/notes', { body: { text } })).statusCode, 201);
    const { markdown } = (await t.call('GET', '/api/export')).data;
    assert.ok(markdown.includes(`\n\n${fence}text\n${text}\n${fence}\n`), `${text.slice(0, 12)}: ${fence}`);
  }
});

test('export comes in pages of 100 that join into the whole file, each read at half the cost', async () => {
  const lists = [];
  const store = memoryStore();
  const list = store.list;
  store.list = (limit, opts) => { lists.push({ limit, ...opts }); return list(limit, opts); };
  const t = setup({ store });
  await t.signIn();
  const total = limits.EXPORT_PAGE * 2 + 1;
  for (let i = 0; i < total; i += 1) {
    t.clock += 1000;
    await t.call('POST', '/api/notes', { body: { text: `Note ${i}` } });
  }
  lists.length = 0;
  const pages = [];
  let after = null;
  do {
    const res = await t.call('GET', `/api/export${after ? `?after=${after}` : ''}`);
    assert.equal(res.statusCode, 200);
    pages.push(res.data);
    after = res.data.next;
  } while (after);
  assert.deepEqual(pages.map((p) => p.count), [100, 100, 1]);
  assert.ok(pages[0].markdown.startsWith('# Example team: shared notes') && !pages[1].markdown.includes('# Example team'), 'the heading comes once');
  const md = pages.map((p) => p.markdown).join('');
  const order = [...md.matchAll(/\n```text\nNote (\d+)\n```\n/g)].map((m) => Number(m[1]));
  assert.deepEqual(order, [...Array(total).keys()].reverse(), 'every note once, newest first');
  assert.deepEqual(lists, [
    { limit: 100, after: null, consistent: false },
    { limit: 100, after: pages[0].next, consistent: false },
    { limit: 100, after: pages[1].next, consistent: false },
  ]);
  for (const bad of ['x', '../notes', 'A'.repeat(25), '0'.repeat(26)]) {
    assert.equal((await t.call('GET', `/api/export?after=${encodeURIComponent(bad)}`)).statusCode, 400, bad);
  }
});

test('an invite gives the team code only to someone signed in', async () => {
  const t = setup();
  assert.equal((await t.call('GET', '/api/invite')).statusCode, 401);
  await t.signIn();
  const res = await t.call('GET', '/api/invite');
  assert.deepEqual(res.data, { code: CODE });
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('"where it runs" names the account, Region, function, table and secret, and nothing secret', async () => {
  const t = setup();
  await t.signIn();
  const res = await t.call('GET', '/api/where');
  assert.deepEqual(res.data, {
    local: false,
    version: 'v2',
    account: '123456789012',
    region: 'us-east-2',
    regionName: 'US East (Ohio)',
    function: 'shared-notes-app',
    table: 'shared-notes-notes',
    secret: 'shared-notes/team-code',
  });
  assert.ok(!res.body.includes(CODE));

  const local = setup({ local: true });
  await local.signIn();
  assert.deepEqual((await local.call('GET', '/api/where')).data, { local: true, version: 'v2' });
});

test('search arrives in v2: the session says which features this version has', async () => {
  for (const [version, search] of [['v1', false], ['v2', true]]) {
    const t = setup({ env: { ...ENV, APP_VERSION: version } });
    await t.signIn();
    assert.deepEqual((await t.call('GET', '/api/session')).data, { team: 'Example team', version, features: { search } });
  }
});

test('a busy table answers 503 with Retry-After; any other failure says nothing about the server', async () => {
  const busy = Object.assign(new Error('Throughput exceeds the maximum for the table'), { name: 'ThrottlingException' });
  const broken = Object.assign(new Error('arn:aws:dynamodb:us-east-2:123456789012:table/shared-notes-notes is not authorized'), { name: 'AccessDeniedException' });
  // An add or delete is one transaction: refused as a whole when one part was throttled or raced another change.
  const cancelled = (codes) => Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', CancellationReasons: codes.map((Code) => ({ Code })) });
  const cases = [
    [busy, 503, 'GET', '/api/notes'],
    [broken, 500, 'GET', '/api/notes'],
    [cancelled(['None', 'ThrottlingError']), 503, 'POST', '/api/notes'],
    [cancelled(['TransactionConflict', 'None']), 503, 'POST', '/api/notes'],
    [cancelled(['ValidationError', 'None']), 500, 'POST', '/api/notes'],
  ];
  for (const [err, status, method, path] of cases) {
    const store = { ...memoryStore(), list: async () => { throw err; }, create: async () => { throw err; } };
    const t = setup({ store });
    await t.signIn();
    const res = await t.call(method, path, method === 'POST' ? { body: { text: 'x' } } : {});
    assert.equal(res.statusCode, status);
    assert.ok(!res.body.includes('arn:aws'), 'no AWS detail reaches the page');
    if (status === 503) {
      assert.equal(res.headers['Retry-After'], '1');
      assert.equal(res.data.error, 'The notes are busy. Try again in a moment.');
    } else {
      assert.match(res.data.error, /^Something went wrong on the server/);
      assert.equal(t.logs.at(-1).error, err.name, 'the log keeps the detail for the AWS admin');
    }
  }
});

test('one log line per request, with times and never a note, a name or the code', async () => {
  const t = setup();
  await t.signIn();
  await t.call('POST', '/api/notes', { body: { text: 'Quarterly plan for Ada', author: 'Ada Lovelace' } });
  await t.call('GET', '/api/invite');
  await t.call('GET', '/api/export');
  assert.equal(t.logs.length, 4);
  const all = JSON.stringify(t.logs);
  for (const secret of ['Quarterly', 'Ada', CODE]) assert.ok(!all.includes(secret), secret);
  assert.deepEqual(t.logs.map((l) => [l.route, l.method, l.status]), [['sign-in', 'POST', 204], ['add', 'POST', 201], ['invite', 'GET', 200], ['export', 'GET', 200]]);
  assert.equal(typeof t.logs[1].dynamodb_ms, 'number');
});

test('answers carry Server-Timing for the page\'s request list, and the safety headers', async () => {
  const t = setup();
  await t.signIn();
  const res = await t.call('GET', '/api/notes');
  assert.match(res.headers['Server-Timing'], /^(secret;dur=[\d.]+, )?dynamodb;dur=[\d.]+, app;dur=[\d.]+$/);
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(res.headers['Referrer-Policy'], 'no-referrer');
  assert.equal(res.headers['Cross-Origin-Opener-Policy'], 'same-origin');
  assert.equal(res.headers['Strict-Transport-Security'], 'max-age=31536000');
});

test('unknown paths are 404 and wrong methods are 405 with Allow', async () => {
  const t = setup();
  const res = await t.call('PUT', '/api/notes', { body: {} });
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.Allow, 'GET, POST');
  assert.equal((await t.call('GET', '/api/nothing')).statusCode, 404);
  assert.equal((await t.call('GET', '/index.html')).statusCode, 404);
  assert.deepEqual((await t.call('GET', '/api/health')).data, { ok: true, version: 'v2' });
});

test('the page is always sent compressed, at most a third of its size, whatever the request asks for', async () => {
  const t = setup();
  for (const headers of [{}, { 'accept-encoding': 'identity' }, { 'accept-encoding': 'gzip, deflate, br' }]) {
    const res = await t.call('GET', '/', { headers });
    assert.equal(res.headers['Content-Encoding'], 'gzip');
    assert.equal(res.isBase64Encoded, true);
    const sent = Buffer.from(res.body, 'base64');
    const html = gunzipSync(sent);
    assert.match(html.toString('utf8'), /^<!doctype html>/i);
    assert.ok(sent.length * 3 < html.length, `${sent.length} of ${html.length} bytes`);
  }
});

test('the page inlines its stylesheet and script, and the content policy allows exactly those two', async () => {
  const t = setup();
  const res = await t.call('GET', '/');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'text/html; charset=utf-8');
  const html = gunzipSync(Buffer.from(res.body, 'base64')).toString('utf8');
  assert.ok(!/<link\b[^>]*stylesheet/i.test(html) && !/<script\b[^>]*\bsrc=/i.test(html), 'nothing loads from elsewhere');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'no inline event handlers');
  assert.ok(!/\sstyle\s*=/i.test(html), 'no inline style attributes');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1);
  assert.equal(styles.length, 1);
  // An inline script runs where it stands (defer does not apply), so it must come after every element it uses.
  assert.ok(html.indexOf('<script>') > html.lastIndexOf('</template>'), 'the script comes after the page it uses');
  const sha =(s) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
  const csp = Object.fromEntries(res.headers['Content-Security-Policy'].split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1).join(' ')]));
  assert.deepEqual(csp, {
    'default-src': "'none'",
    'script-src': sha(scripts[0]),
    'style-src': sha(styles[0]),
    'img-src': 'data:',
    'connect-src': "'self'",
    'base-uri': "'none'",
    'form-action': "'self'",
    'frame-ancestors': "'none'",
  });
});
