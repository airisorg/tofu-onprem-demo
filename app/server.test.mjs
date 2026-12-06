// The notes app's server: sign-in by emailed code, the access token each request carries, what it accepts, what it
// answers and what it logs. Each test drives createApp() the way Lambda does behind the module's API Gateway HTTP API,
// with notes in memory, a stand-in for the Cognito user pool (local.mjs) whose tokens are real signed JSON Web Tokens,
// an inbox for the codes it sends, and a clock the test moves.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { localCognito, memoryStore } from './local.mjs';

const require = createRequire(import.meta.url);
const { createApp, createTrigger, emailDay, limits } = require('./server.js');

const HOST = 'a1b2c3d4e5.execute-api.us-east-2.amazonaws.com';
const FUNCTION_ARN = 'arn:aws:lambda:us-east-2:123456789012:function:shared-notes-app';
const POOL_ID = 'us-east-2_AbCdEf123';
const CLIENT_ID = '1example23456789abcdefghij';
const EMAIL = 'sample.teammate@example.com';
const COLLEAGUE = 'sample.colleague@example.com';
// An organization's AWS access portal, as IAM Identity Center's sample identity store id makes it.
const PORTAL = 'https://d-1234567890.awsapps.com/start';

/**
 * One request as API Gateway's HTTP API hands it to a Lambda proxy integration: payload format 2.0, the $default
 * route and stage, header names in lower case, and the body as text unless isBase64Encoded says it is base64. The
 * fields are those of AWS's own example event.
 */
function apiEvent({ method, rawPath, rawQueryString = '', headers = {}, body, isBase64Encoded = false, ip = '198.51.100.20', host = HOST }) {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath,
    rawQueryString,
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
  USER_POOL_ID: POOL_ID,
  USER_POOL_CLIENT_ID: CLIENT_ID,
};

/**
 * An app with notes in memory, a user pool that holds `users`, an inbox of the codes it sends, a clock the test can
 * move, every log line kept, a count of each Cognito call, and an access portal (`portal`, or null for none) that keeps
 * each account it is asked about.
 */
function setup({ env = ENV, local = false, store = memoryStore(), users = [], cognito: wrap = (c) => c, portal = PORTAL } = {}) {
  const t = { clock: Date.UTC(2026, 10, 27, 12), logs: [], inbox: [], calls: {}, portalAsks: [] };
  // The pool runs its triggers as Cognito does, against the app's own store: what the app counts is what they allow.
  t.pool = localCognito({ region: 'us-east-2', poolId: POOL_ID, clientId: CLIENT_ID, users, now: () => t.clock, send: (to, code) => t.inbox.push({ to, code }), trigger: createTrigger({ store, now: () => t.clock }) });
  const counted = Object.fromEntries(Object.entries(t.pool).map(([k, v]) => [k, typeof v === 'function' ? (...a) => { t.calls[k] = (t.calls[k] ?? 0) + 1; return v(...a); } : v]));
  t.store = store;
  const asked = async (account) => { t.portalAsks.push(account); return portal; };
  t.app = createApp({ env, local, store, now: () => t.clock, log: (line) => t.logs.push(line), cognito: wrap(counted), portal: asked });
  t.access = null;
  t.refresh = null;
  t.answers = [];
  /** One request, as the API sends it (apiEvent), carrying the access token the last sign-in gave unless told otherwise. */
  t.call = async (method, path, { body, headers = {}, token = t.access, raw, ip } = {}) => {
    const h = { host: HOST, ...(body !== undefined || raw !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers };
    for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
    if (method !== 'GET' && !('sec-fetch-site' in h)) h['sec-fetch-site'] = 'same-origin';
    const [rawPath, rawQueryString = ''] = path.split('?');
    const out = await t.app.handle(apiEvent({
      method,
      rawPath,
      rawQueryString,
      headers: h,
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      ...(ip ? { ip } : {}),
    }), { invokedFunctionArn: FUNCTION_ARN });
    t.answers.push(out);
    const type = out.headers['Content-Type'] ?? '';
    return { ...out, data: type.startsWith('application/json') && out.body ? JSON.parse(out.body) : undefined };
  };
  /** Step one: ask for a code. */
  t.asked = {};
  t.askCode = (email = EMAIL) => {
    t.asked[email.trim().toLowerCase()] = t.clock;
    return t.call('POST', '/api/sign-in', { body: { email }, token: null });
  };
  /** Both steps, with the code the inbox got: the tokens are kept for the next requests. Just after another code for
   * the same address, the clock first moves past the gap between two. */
  t.signIn = async (email = EMAIL) => {
    const last = t.asked[email.toLowerCase()];
    if (last !== undefined && t.clock < last + limits.CODE_GAP_S * 1000) t.clock = last + limits.CODE_GAP_S * 1000;
    const asked = await t.askCode(email);
    assert.equal(asked.statusCode, 200, JSON.stringify(asked.data));
    const res = await t.call('POST', '/api/session', { body: { challenge: asked.data.challenge, code: t.inbox.at(-1).code }, token: null });
    assert.equal(res.statusCode, 200, JSON.stringify(res.data));
    t.access = res.data.tokens.access;
    t.refresh = res.data.tokens.refresh;
    return res;
  };
  return t;
}

const API = [
  ['GET', '/api/session'], ['GET', '/api/notes'], ['POST', '/api/notes'], ['PATCH', '/api/notes/0000000000000000000000000'],
  ['DELETE', '/api/notes/0000000000000000000000000'], ['GET', '/api/export'], ['GET', '/api/where'],
];

test('every notes route refuses a request without an access token, and reads no note', async () => {
  const store = memoryStore();
  let touched = 0;
  for (const k of ['list', 'create', 'update', 'remove']) { const fn = store[k]; store[k] = (...a) => { touched += 1; return fn(...a); }; }
  const t = setup({ store });
  for (const [method, path] of API) {
    const res = await t.call(method, path, method === 'GET' || method === 'DELETE' ? {} : { body: { text: 'x' } });
    assert.equal(res.statusCode, 401, `${method} ${path}`);
    assert.equal(res.data.error, 'Sign in with your email.');
  }
  assert.equal(touched, 0);
  // No token at all: the pool's keys are not even read.
  assert.equal(t.calls.keys ?? 0, 0);
  // The old ways in are gone: no team code, no invite, no session cookie.
  assert.equal((await t.call('GET', '/api/invite')).statusCode, 404);
  const old = await t.call('POST', '/api/session', { body: { code: 'sample-team-code-for-tests' } });
  assert.equal(old.statusCode, 400);
  assert.equal(t.inbox.length, 0);
});

test('a valid code signs in anyone: a new address joins the pool, Cognito emails it, and the answer is the session the pages use, with the tokens', async () => {
  const t = setup();
  assert.equal(t.pool.has(EMAIL), false, 'nobody added them first');
  const asked = await t.askCode('  Sample.Teammate@Example.com ');
  assert.equal(asked.statusCode, 200);
  assert.deepEqual(Object.keys(asked.data).sort(), ['challenge', 'hours', 'retryAt', 'to']);
  assert.equal(asked.data.to, 's***@e***', 'the address as Cognito shows it');
  assert.equal(asked.data.hours, 1, 'the code works an hour, as Cognito says');
  assert.equal(asked.data.retryAt, new Date(t.clock + 60_000).toISOString(), 'another code in a minute');
  assert.equal(t.pool.has(EMAIL), true, 'signed up');
  assert.deepEqual(t.inbox.map((m) => m.to), [EMAIL], 'one code, to the address, whatever its case or spaces');
  assert.match(t.inbox[0].code, /^\d{6}$/);
  const res = await t.call('POST', '/api/session', { body: { challenge: asked.data.challenge, code: ` ${t.inbox[0].code.slice(0, 3)} ${t.inbox[0].code.slice(3)} ` }, token: null });
  assert.equal(res.statusCode, 200);
  const { tokens, ...session } = res.data;
  assert.deepEqual(session, { team: 'Example team', version: 'v2', features: { search: true } });
  assert.deepEqual(Object.keys(tokens).sort(), ['access', 'expiresIn', 'refresh']);
  assert.equal(tokens.expiresIn, 3600);
  t.access = tokens.access;
  // The same session GET /api/session gives, which the page reads on every visit.
  assert.deepEqual((await t.call('GET', '/api/session')).data, session);
  assert.equal((await t.call('POST', '/api/notes', { body: { text: 'Signed in by email' } })).statusCode, 201);
  // Someone already in the pool signs in the same way, and is not signed up again.
  const before = t.calls.signUp;
  await t.signIn();
  assert.equal(t.calls.signUp, before + 1, 'asked, and Cognito said the address is in the pool already');
  assert.equal(t.inbox.length, 2);
});

test('every signed-in person sees and changes the same notes', async () => {
  const t = setup();
  await t.signIn(EMAIL);
  assert.equal((await t.call('POST', '/api/notes', { body: { text: 'From the first person', author: 'First' } })).statusCode, 201);
  await t.signIn(COLLEAGUE);
  const seen = (await t.call('GET', '/api/notes')).data.notes;
  assert.deepEqual(seen.map((n) => n.text), ['From the first person'], 'a colleague who signed up just now sees it');
  assert.equal((await t.call('PATCH', `/api/notes/${seen[0].id}`, { body: { text: 'Changed by the colleague' } })).statusCode, 200);
  await t.signIn(EMAIL);
  assert.deepEqual((await t.call('GET', '/api/notes')).data.notes.map((n) => n.text), ['Changed by the colleague']);
});

test('a wrong code is refused with what to do, and the right one still works in the same sign-in', async () => {
  const t = setup();
  const asked = await t.askCode();
  const { code } = t.inbox[0];
  const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  const res = await t.call('POST', '/api/session', { body: { challenge: asked.data.challenge, code: wrong }, token: null });
  assert.equal(res.statusCode, 401);
  assert.equal(res.data.error, "That code doesn't match. Try again.");
  assert.equal(res.data.reason, 'wrong');
  assert.equal(res.data.tokens, undefined);
  assert.equal((await t.call('POST', '/api/session', { body: { challenge: asked.data.challenge, code }, token: null })).statusCode, 200);
  // A code that is not a code is refused before Cognito is asked.
  const before = t.calls.answerCode;
  for (const bad of ['', 'abcdefgh', '12345', '123456789', '1234 5678 9']) {
    assert.equal((await t.call('POST', '/api/session', { body: { challenge: asked.data.challenge, code: bad }, token: null })).statusCode, 400, bad);
  }
  assert.equal(t.calls.answerCode, before);
  // Too many wrong codes: Cognito holds the address for up to an hour, and the page says so plainly.
  const held = setup({ cognito: (c) => ({ ...c, answerCode: async () => { throw Object.assign(new Error('Attempt limit exceeded, please try after some time.'), { name: 'LimitExceededException' }); } }) });
  const again = await held.askCode();
  const tries = await held.call('POST', '/api/session', { body: { challenge: again.data.challenge, code: '123456' }, token: null });
  assert.deepEqual([tries.statusCode, tries.data.reason, tries.data.error], [429, 'tries', 'Too many tries. Wait an hour, then try again.']);
});

test('an expired code is refused, and a new one works', async () => {
  const t = setup();
  const asked = await t.askCode();
  t.clock += 61 * 60_000; // past Cognito's hour
  const res = await t.call('POST', '/api/session', { body: { challenge: asked.data.challenge, code: t.inbox[0].code }, token: null });
  assert.equal(res.statusCode, 401);
  assert.equal(res.data.error, 'That code has expired.');
  assert.equal(res.data.reason, 'expired', 'the page offers a new code');
  // A sign-in step the page sent back changed reads the same, before Cognito is asked.
  assert.equal((await t.call('POST', '/api/session', { body: { challenge: `${asked.data.challenge}x`, code: '123456' }, token: null })).data.reason, 'expired');
  assert.equal((await t.call('POST', '/api/session', { body: { challenge: Buffer.from('{"e":"not an address"}').toString('base64url'), code: '123456' }, token: null })).data.reason, 'expired');
  await t.signIn();
  assert.equal((await t.call('GET', '/api/notes')).statusCode, 200);
});

test('an address waits a minute between codes: the answer says when, nothing is sent or counted, and then it may ask again', async () => {
  assert.equal(limits.CODE_GAP_S, 60);
  const t = setup();
  assert.equal((await t.askCode()).statusCode, 200);
  t.clock += 18_000;
  const held = await t.askCode(EMAIL.toUpperCase());
  assert.equal(held.statusCode, 429, 'whatever its case');
  assert.deepEqual([held.data.reason, held.data.retryAt, held.headers['Retry-After']], ['wait', new Date(t.clock + 42_000).toISOString(), '42']);
  assert.equal(held.data.error, 'You can ask for another code in 42 seconds.');
  assert.equal(t.inbox.length, 1, 'Cognito was not asked');
  assert.equal((await t.askCode(COLLEAGUE)).statusCode, 200, 'another address is not held');
  t.clock += 42_000;
  assert.equal((await t.askCode()).statusCode, 200, 'a minute after the first');
  // The held request was not counted against the address's day or the page's.
  assert.equal(t.inbox.length, 3);
});

test('an address may ask for 10 codes an email day: the next waits for 09:00 UTC, and nobody else is held', async () => {
  assert.equal(limits.CODES_PER_DAY, 10);
  const t = setup();
  t.clock = Date.UTC(2026, 10, 27, 7, 0);
  for (let i = 0; i < limits.CODES_PER_DAY; i += 1) {
    assert.equal((await t.askCode()).statusCode, 200, `code ${i + 1}`);
    t.clock += 60_000;
  }
  const held = await t.askCode();
  assert.equal(held.statusCode, 429);
  assert.equal(held.data.error, 'That email has had 10 codes today. Use the newest one.');
  assert.deepEqual([held.data.reason, held.data.resetAt], ['address-day', '2026-11-27T09:00:00.000Z']);
  assert.equal(held.headers['Retry-After'], String(110 * 60), 'from 07:10 until 09:00 UTC');
  assert.equal(t.inbox.length, limits.CODES_PER_DAY, 'Cognito was not asked for the eleventh');
  assert.equal((await t.askCode(COLLEAGUE)).statusCode, 200, 'another address is not held');
  t.clock = Date.UTC(2026, 10, 27, 9, 0);
  assert.equal((await t.askCode()).statusCode, 200, 'a new email day');
});

test('the email day starts at 09:00 UTC, when Cognito\'s own count starts again', () => {
  assert.equal(limits.DAY_STARTS_UTC_HOUR, 9);
  assert.deepEqual(emailDay(Date.UTC(2026, 11, 5, 8, 59, 59)), { day: '2026-12-04', ends: Date.UTC(2026, 11, 5, 9) });
  assert.deepEqual(emailDay(Date.UTC(2026, 11, 5, 9)), { day: '2026-12-05', ends: Date.UTC(2026, 11, 6, 9) });
  assert.deepEqual(emailDay(Date.UTC(2026, 11, 5, 23, 30)), { day: '2026-12-05', ends: Date.UTC(2026, 11, 6, 9) });
  assert.deepEqual(emailDay(Date.UTC(2027, 0, 1, 3)), { day: '2026-12-31', ends: Date.UTC(2027, 0, 1, 9) });
});

test('the page sends at most 45 sign-in emails a day, whoever asks: the 46th is "used up" with the exact reset, and people already signed in keep working', async () => {
  assert.equal(limits.EMAILS_PER_DAY, 45);
  const t = setup();
  t.clock = Date.UTC(2026, 11, 5, 18, 0);
  await t.signIn('already.in@example.com');
  for (let i = 1; i < limits.EMAILS_PER_DAY; i += 1) assert.equal((await t.askCode(`person${i}@example.com`)).statusCode, 200, `email ${i + 1}`);
  assert.equal(t.inbox.length, 45);
  const out = await t.askCode('one.more@example.com');
  assert.equal(out.statusCode, 429);
  assert.deepEqual(out.data, { error: 'Sign-in emails are used up for today.', reason: 'used-up', resetAt: '2026-12-06T09:00:00.000Z' });
  assert.equal(out.headers['Retry-After'], String(15 * 3600));
  assert.equal(t.inbox.length, 45, 'Cognito was not asked');
  assert.equal(t.pool.has('one.more@example.com'), false, 'nor signed up');
  // A resend counts as much as a first code: it is one more email.
  t.clock += 60_000;
  assert.equal((await t.askCode('person1@example.com')).data.reason, 'used-up');
  // The refused address is not held by its own cap or gap once the day turns.
  assert.equal((await t.call('GET', '/api/notes')).statusCode, 200, 'signed in already: the notes still open');
  t.clock = Date.UTC(2026, 11, 6, 9, 0);
  assert.equal((await t.askCode('one.more@example.com')).statusCode, 200, 'the emails come back at 09:00 UTC');
});

test('when Cognito says its own emails are used up first, the page says the same until 09:00 UTC, and counts nothing it did not send', async () => {
  const t = setup();
  t.clock = Date.UTC(2026, 11, 5, 6, 30);
  assert.equal((await t.askCode('first@example.com')).statusCode, 200);
  t.pool.failNextCode(Object.assign(new Error('Exceeded daily email limit for the operation or the account. If a higher limit is required, please configure your user pool to use your own Amazon SES configuration for sending email.'), { name: 'LimitExceededException' }));
  const out = await t.askCode(EMAIL);
  assert.deepEqual([out.statusCode, out.data.reason, out.data.resetAt], [429, 'used-up', '2026-12-05T09:00:00.000Z']);
  const calls = t.calls.sendCode;
  t.clock += 60 * 60_000;
  assert.equal((await t.askCode(COLLEAGUE)).data.reason, 'used-up', 'later the same day, Cognito is not asked again');
  assert.equal(t.calls.sendCode, calls);
  t.clock = Date.UTC(2026, 11, 5, 9, 0);
  assert.equal((await t.askCode(EMAIL)).statusCode, 200, 'a new day; the refused code held no gap');
  // Cognito's other limit is one address's, an hour long: said plainly, and the page's day is not spent.
  t.pool.failNextCode(Object.assign(new Error('Attempt limit exceeded, please try after some time.'), { name: 'LimitExceededException' }));
  const tries = await t.askCode(COLLEAGUE);
  assert.deepEqual([tries.statusCode, tries.data.reason, tries.data.error], [429, 'tries', 'Too many tries. Wait an hour, then try again.']);
  t.clock += 60_000;
  assert.equal((await t.askCode('third@example.com')).statusCode, 200);
});

test('a sign-up or email Cognito refuses for another reason is the server\'s own failure, and nothing is counted', async () => {
  for (const which of ['signUp', 'sendCode']) {
    const t = setup({ cognito: (c) => ({ ...c, [which]: async () => { throw Object.assign(new Error('internal'), { name: 'InternalErrorException' }); } }) });
    assert.equal((await t.askCode()).statusCode, 500, which);
    assert.equal(t.store.codesKept(), 0, `${which}: no code went out, so none is counted`);
    assert.equal(t.inbox.length, 0);
  }
});

test('a person removed from the pool cannot renew their sign-in, and their access ends within the hour', async () => {
  const t = setup();
  await t.signIn();
  t.pool.removePerson(EMAIL);
  assert.equal((await t.call('POST', '/api/session/refresh', { body: { refresh: t.refresh }, token: null })).statusCode, 401);
  assert.equal((await t.call('GET', '/api/notes')).statusCode, 200, 'the access token already given works until it expires');
  t.clock += 60 * 60_000;
  assert.equal((await t.call('GET', '/api/notes')).statusCode, 401);
  // Anyone may sign in, so they may sign up again with the same address.
  await t.signIn();
  assert.equal((await t.call('GET', '/api/notes')).statusCode, 200);
});

test('the refresh token renews access for the page; signing out revokes it', async () => {
  const t = setup();
  await t.signIn();
  t.clock += 59 * 60_000;
  const renewed = await t.call('POST', '/api/session/refresh', { body: { refresh: t.refresh }, token: null });
  assert.equal(renewed.statusCode, 200);
  const { tokens, ...session } = renewed.data;
  assert.deepEqual(session, { team: 'Example team', version: 'v2', features: { search: true } });
  assert.deepEqual(Object.keys(tokens).sort(), ['access', 'expiresIn']);
  t.clock += 2 * 60_000; // the first access token has now expired; the new one has not
  assert.equal((await t.call('GET', '/api/notes')).statusCode, 401);
  assert.equal((await t.call('GET', '/api/notes', { token: tokens.access })).statusCode, 200);
  assert.equal((await t.call('POST', '/api/sign-out', { body: { refresh: t.refresh }, token: null })).statusCode, 204);
  assert.equal(t.calls.revoke, 1);
  assert.equal((await t.call('POST', '/api/session/refresh', { body: { refresh: t.refresh }, token: null })).statusCode, 401, 'revoked');
  // Signing out again, or with a token Cognito no longer takes, is still signed out.
  const gone = setup({ cognito: (c) => ({ ...c, revoke: async () => { throw Object.assign(new Error('Invalid token'), { name: 'UnauthorizedException' }); } }) });
  assert.equal((await gone.call('POST', '/api/sign-out', { body: { refresh: 'a'.repeat(40) }, token: null })).statusCode, 204);
  assert.equal((await t.call('POST', '/api/session/refresh', { body: { refresh: 'not a token!' }, token: null })).statusCode, 401);
});

test('only an unexpired access token from this pool, for this app client, signed with its key, opens the notes', async () => {
  const t = setup();
  await t.signIn();
  const sub = t.pool.subOf(EMAIL);
  const at = Math.floor(t.clock / 1000);
  const claims = { sub, iss: `https://cognito-idp.us-east-2.amazonaws.com/${POOL_ID}`, client_id: CLIENT_ID, token_use: 'access', scope: 'aws.cognito.signin.user.admin', auth_time: at, iat: at, exp: at + 3600, username: sub };
  const ok = t.pool.token(claims);
  assert.equal((await t.call('GET', '/api/session', { token: ok })).statusCode, 200, 'the control: a token made as Cognito makes them');
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const [h, p, s] = ok.split('.');
  const flipped = `${h}.${p}.${s.slice(0, -2)}${s.endsWith('AA') ? 'BA' : 'AA'}`;
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const bad = {
    'expired': t.pool.token({ ...claims, exp: at - 1 }),
    'made in the future': t.pool.token({ ...claims, iat: at + limits.CLOCK_SKEW_S + 5 }),
    'another pool': t.pool.token({ ...claims, iss: 'https://cognito-idp.us-east-2.amazonaws.com/us-east-2_Other1234' }),
    'another app client': t.pool.token({ ...claims, client_id: 'another0client0id000000000' }),
    'an ID token': t.pool.token({ ...claims, token_use: 'id', aud: CLIENT_ID }),
    'signed with another key': t.pool.token(claims, { key: other }),
    'an unknown key id': t.pool.token(claims, { header: { kid: 'sample-unknown-kid', alg: 'RS256' } }),
    'alg none': `${b64({ alg: 'none', kid: JSON.parse(Buffer.from(h, 'base64url')).kid })}.${p}.`,
    'HS256': `${b64({ alg: 'HS256', kid: JSON.parse(Buffer.from(h, 'base64url')).kid })}.${p}.${s}`,
    // Signed with this pool's own key, so only the header's algorithm is wrong: the check must read it.
    'another algorithm in the header, though signed with this pool\'s key': t.pool.token(claims, { header: { kid: JSON.parse(Buffer.from(h, 'base64url')).kid, alg: 'HS256' } }),
    'a changed signature': flipped,
    'changed claims': `${h}.${b64({ ...claims, sub: 'someone-else' })}.${s}`,
    'not three parts': `${h}.${p}`,
    'too long': `${h}.${p}.${'A'.repeat(limits.MAX_TOKEN)}`,
  };
  for (const [what, token] of Object.entries(bad)) {
    assert.equal((await t.call('GET', '/api/session', { token })).statusCode, 401, what);
  }
  assert.equal((await t.call('GET', '/api/session', { headers: { authorization: `Basic ${ok}` }, token: null })).statusCode, 401, 'only a Bearer token');
});

test('the pool\'s keys are read once, and again at most every five minutes for a key the instance has not seen', async () => {
  const t = setup();
  await t.signIn();
  for (let i = 0; i < 5; i += 1) await t.call('GET', '/api/notes');
  assert.equal(t.calls.keys, 1);
  const unknown = t.pool.token({ iss: 'x' }, { header: { kid: 'sample-unknown-kid', alg: 'RS256' } });
  for (let i = 0; i < 20; i += 1) await t.call('GET', '/api/notes', { token: unknown });
  assert.equal(t.calls.keys, 1, 'a flood of made-up key ids costs no more reads');
  t.clock += limits.KEYS_REREAD_MS;
  await t.call('GET', '/api/notes', { token: unknown });
  assert.equal(t.calls.keys, 2);
  assert.equal((await t.call('GET', '/api/notes')).statusCode, 200);
  // The time the keys took shows in Server-Timing, as Cognito's part.
  const first = setup();
  await first.signIn();
  assert.match((await first.call('GET', '/api/notes')).headers['Server-Timing'], /^cognito;dur=[\d.]+, dynamodb;dur=[\d.]+, app;dur=[\d.]+$/);
});

test('no page, answer or log line holds a code, an address, a token or the sign-in step', async () => {
  const t = setup();
  const asked = await t.askCode();
  const { code } = t.inbox[0];
  const res = await t.call('POST', '/api/session', { body: { challenge: asked.data.challenge, code }, token: null });
  t.access = res.data.tokens.access;
  await t.call('POST', '/api/session', { body: { challenge: asked.data.challenge, code: '000000' }, token: null });
  await t.askCode(COLLEAGUE);
  await t.call('GET', '/api/notes');
  await t.call('POST', '/api/session/refresh', { body: { refresh: res.data.tokens.refresh }, token: null });
  await t.call('POST', '/api/sign-out', { body: { refresh: res.data.tokens.refresh }, token: null });
  const page = gunzipSync(Buffer.from((await t.call('GET', '/', { headers: { 'accept-encoding': 'gzip' } })).body, 'base64')).toString('utf8');
  const logs = JSON.stringify(t.logs);
  const secrets = { code, address: EMAIL, colleague: COLLEAGUE, 'user part': 'sample.teammate', access: res.data.tokens.access, refresh: res.data.tokens.refresh, step: asked.data.challenge };
  for (const [what, value] of Object.entries(secrets)) assert.ok(!logs.includes(value), `log: ${what}`);
  for (const value of [code, EMAIL, COLLEAGUE]) assert.ok(!page.includes(value), 'page');
  // The code goes to Cognito and nowhere else: no answer sends it back.
  for (const out of t.answers) assert.ok(!String(out.body).includes(code), out.body.slice(0, 80));
  assert.deepEqual(t.logs.map((l) => [l.route, l.status]), [['sign-in', 200], ['session-start', 200], ['session-start', 401], ['sign-in', 200], ['list', 200], ['refresh', 200], ['sign-out', 204], ['page', 200]]);
  assert.equal(typeof t.logs[0].cognito_ms, 'number');
  // An error Cognito words with the address or the code keeps its words in the log with those taken out.
  const loud = setup({ cognito: (c) => ({ ...c, sendCode: async (email) => { throw Object.assign(new Error(`1 validation error detected: Value '${email}' at 'userName' failed; code 12345678; token eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0`), { name: 'InvalidParameterException' }); } }) });
  const failed = await loud.askCode();
  assert.equal(failed.statusCode, 500);
  assert.equal(loud.logs.at(-1).error, 'InvalidParameterException');
  assert.ok(!JSON.stringify(loud.logs).includes(EMAIL) && !JSON.stringify(loud.logs).includes('12345678') && !JSON.stringify(loud.logs).includes('eyJhbGciOiJSUzI1NiJ9'), loud.logs.at(-1).detail);
  assert.match(loud.logs.at(-1).detail, /^1 validation error detected: Value '<address>' at 'userName' failed; code <digits>; token <token>$/);
  assert.equal(loud.store.codesKept(), 0, 'no code went out, so none is counted');
});

test('the sign-in steps take only what they need', async () => {
  const t = setup();
  const cases = [
    [{}, 400], [{ email: '' }, 400], [{ email: 'no-at-sign' }, 400], [{ email: 'a b@example.com' }, 400],
    [{ email: `${'a'.repeat(250)}@example.com` }, 400], [{ email: EMAIL, extra: 1 }, 400], [{ email: 42 }, 400],
  ];
  for (const [body, status] of cases) assert.equal((await t.call('POST', '/api/sign-in', { body, token: null })).statusCode, status, JSON.stringify(body).slice(0, 60));
  assert.equal(t.inbox.length, 0);
  assert.equal((await t.call('POST', '/api/session', { body: { code: '123456' }, token: null })).statusCode, 400, 'no sign-in step');
  assert.equal((await t.call('POST', '/api/session/refresh', { body: {}, token: null })).statusCode, 400);
  assert.equal((await t.call('POST', '/api/sign-out', { body: {}, token: null })).statusCode, 400);
});

test('Cognito busy is "try again in a moment", not a failure', async () => {
  const busy = () => { throw Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' }); };
  const t = setup({ cognito: (c) => ({ ...c, sendCode: async () => busy() }) });
  const res = await t.askCode();
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['Retry-After'], '1');
  assert.equal(res.data.error, 'The notes are busy. Try again in a moment.');
  assert.equal(t.store.codesKept(), 0, 'no code went out, so none is counted');
});

test('each answer is in the proxy shape API Gateway reads, and sets no cookie', async () => {
  const t = setup();
  const shape = (res) => Object.keys(res).filter((k) => k !== 'data').sort();
  const signIn = await t.signIn();
  const answers = [signIn, await t.call('GET', '/api/notes'), await t.call('GET', '/', { headers: { 'accept-encoding': 'gzip' } }), await t.call('GET', '/api/nothing'), await t.call('POST', '/api/notes', { body: { text: 'x' } }), await t.call('POST', '/api/sign-out', { body: { refresh: t.refresh } })];
  for (const res of answers) {
    assert.deepEqual(shape(res), ['body', 'headers', 'isBase64Encoded', 'statusCode']);
    assert.ok(!Object.keys(res.headers).some((k) => k.toLowerCase() === 'set-cookie'), 'never a Set-Cookie header');
    assert.equal(typeof res.statusCode, 'number');
    assert.equal(typeof res.body, 'string');
    for (const [name, value] of Object.entries(res.headers)) assert.equal(typeof value, 'string', name);
  }
  assert.deepEqual(answers.map((res) => res.isBase64Encoded), [false, false, true, false, false, false], 'only the compressed page is base64');
});

test('a Lambda function URL\'s event, the same format 2.0, still works', async () => {
  const host = 'abc123example.lambda-url.us-east-2.on.aws';
  const pool = localCognito({ region: 'us-east-2', poolId: POOL_ID, clientId: CLIENT_ID, users: [EMAIL], now: () => Date.UTC(2026, 10, 27, 12) });
  const app = createApp({ env: ENV, store: memoryStore(), now: () => Date.UTC(2026, 10, 27, 12), log: () => {}, cognito: pool });
  const call = (method, rawPath, { body, token } = {}) => app.handle(apiEvent({
    method,
    rawPath,
    host,
    headers: { host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: `https://${host}`, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), { invokedFunctionArn: FUNCTION_ARN });
  const token = pool.accessFor(EMAIL);
  assert.equal((await call('POST', '/api/notes', { body: { text: 'Through a function URL' }, token })).statusCode, 201);
  assert.deepEqual(JSON.parse((await call('GET', '/api/notes', { token })).body).notes.map((n) => n.text), ['Through a function URL']);
});

test('on this computer the answers drop Strict-Transport-Security, because http://localhost is not https', async () => {
  const t = setup({ local: true });
  const res = await t.signIn();
  assert.equal(res.headers['Strict-Transport-Security'], undefined);
  assert.equal((await setup().call('GET', '/api/health')).headers['Strict-Transport-Security'], 'max-age=31536000');
});

test('with no Host header, a change is held to the address API Gateway says it answered on', async () => {
  const t = setup();
  await t.signIn();
  const add = (origin) => t.call('POST', '/api/notes', { headers: { host: undefined, origin }, body: { text: 'From the page' } });
  assert.equal((await add(`https://${HOST}`)).statusCode, 201);
  assert.equal((await add('https://evil.example.com')).statusCode, 403);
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


test('changes from another site are refused, before the token, the body or Cognito is read', async () => {
  const t = setup();
  await t.signIn();
  const calls = { ...t.calls };
  const attempts = [
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
    { 'sec-fetch-site': 'same-origin', origin: 'https://evil.example.com' },
    { 'sec-fetch-site': 'same-origin', origin: `http://${HOST}.example.com` },
  ];
  for (const headers of attempts) {
    for (const [method, path] of [['POST', '/api/notes'], ['POST', '/api/sign-in'], ['POST', '/api/session'], ['POST', '/api/session/refresh'], ['POST', '/api/sign-out'], ['PATCH', '/api/notes/0000000000000000000000000']]) {
      const res = await t.call(method, path, { headers, body: { text: 'x' } });
      assert.equal(res.statusCode, 403, `${method} ${path} ${JSON.stringify(headers)}`);
    }
  }
  assert.deepEqual(t.calls, calls);
  assert.equal(t.inbox.length, 1, 'only the sign-in\'s own code');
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
  // The first page is read consistently, so it is never older than the version it carries; later pages at half the cost.
  assert.deepEqual(reads, [{ limit: 50, after: null, consistent: true }, { limit: 50, after: first.next, consistent: false }]);
  assert.equal((await t.call('GET', '/api/notes?after=../x')).statusCode, 400);
});

test('the first page carries the notes\' version; while it is unchanged, asking with it answers 304 with no body, after one small read', async () => {
  const reads = [];
  const base = memoryStore();
  const store = {
    ...base,
    list: (limit, opts) => { reads.push('list'); return base.list(limit, opts); },
    version: () => { reads.push('version'); return base.version(); },
  };
  const t = setup({ store });
  await t.signIn();
  const empty = await t.call('GET', '/api/notes');
  assert.equal(empty.data.version, '0');
  assert.equal(empty.headers.ETag, '"0"');

  await t.call('POST', '/api/notes', { body: { text: 'First' } });
  const first = await t.call('GET', '/api/notes');
  assert.equal(first.data.version, '1');
  assert.equal(first.headers.ETag, '"1"');
  assert.equal(first.headers['Cache-Control'], 'no-store');

  reads.length = 0;
  for (const tag of ['"1"', 'W/"1"', '"0", "1"']) {
    const same = await t.call('GET', '/api/notes', { headers: { 'if-none-match': tag } });
    assert.equal(same.statusCode, 304, tag);
    assert.equal(same.body, '', 'no body');
    assert.equal(same.headers.ETag, '"1"');
  }
  assert.deepEqual(reads, ['version', 'version', 'version'], 'one read of the version each, and no notes');

  // Each add, change and delete moves the version on, and then the notes come back with the new one.
  const id = first.data.notes[0].id;
  const changes = [
    ['POST', '/api/notes', { text: 'Second' }],
    ['PATCH', `/api/notes/${id}`, { text: 'First, edited' }],
    ['PATCH', `/api/notes/${id}`, { pinned: true }],
    ['DELETE', `/api/notes/${id}`, undefined],
  ];
  let version = '1';
  for (const [method, path, body] of changes) {
    await t.call(method, path, { body });
    const out = await t.call('GET', '/api/notes', { headers: { 'if-none-match': `"${version}"` } });
    assert.equal(out.statusCode, 200, `${method} ${path}`);
    assert.equal(Number(out.data.version), Number(version) + 1);
    version = out.data.version;
  }

  // What changes nothing moves nothing: a refused note, a note already gone.
  await t.call('POST', '/api/notes', { body: { text: '' } });
  await t.call('DELETE', `/api/notes/${id}`);
  assert.equal((await t.call('GET', '/api/notes', { headers: { 'if-none-match': `"${version}"` } })).statusCode, 304);
  // A later page carries no version and is never answered 304.
  const later = await t.call('GET', `/api/notes?after=${id}`, { headers: { 'if-none-match': `"${version}"` } });
  assert.equal(later.statusCode, 200);
  assert.equal(later.data.version, undefined);
  assert.equal(later.headers.ETag, undefined);
  // Without a sign-in, no version is read and none is told.
  reads.length = 0;
  const outside = await t.call('GET', '/api/notes', { token: null, headers: { 'if-none-match': `"${version}"` } });
  assert.equal(outside.statusCode, 401);
  assert.deepEqual(reads, []);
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


test('"where it runs" names the account, Region, function, table, user pool and access portal, and nothing secret', async () => {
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
    userPool: POOL_ID,
    portal: PORTAL,
  });
  assert.ok(!res.body.includes(EMAIL) && !res.body.includes(t.access));
  assert.deepEqual(t.portalAsks, ['123456789012'], 'the portal of the account the function runs in');
  assert.match(res.headers['Server-Timing'], /^(cognito;dur=[\d.]+, )?sso;dur=[\d.]+, app;dur=[\d.]+$/, 'the lookup\'s time, for the page\'s request list');

  const local = setup({ local: true });
  await local.signIn();
  assert.deepEqual((await local.call('GET', '/api/where')).data, { local: true, version: 'v2' });
  assert.deepEqual(local.portalAsks, [], 'a copy on this computer looks for no portal');
});

test('the access portal comes from AWS alone: nothing in the request changes it, none found reads as null, and no log line carries it', async () => {
  const forged = 'https://portal.example.com/start';
  const t = setup();
  await t.signIn();
  const headers = { 'x-portal': forged, 'x-access-portal': forged, referer: forged, origin: forged, 'x-forwarded-host': 'portal.example.com' };
  for (const query of [`portal=${encodeURIComponent(forged)}`, `account=111122223333&portal=${encodeURIComponent(forged)}`]) {
    const res = await t.call('GET', `/api/where?${query}`, { headers });
    assert.equal(res.statusCode, 200);
    assert.equal(res.data.portal, PORTAL, query);
    assert.equal(res.data.account, '123456789012', query);
  }
  assert.deepEqual(t.portalAsks, ['123456789012', '123456789012'], 'asked only about the function\'s own account');
  assert.ok(!JSON.stringify(t.logs).includes('d-1234567890') && !JSON.stringify(t.logs).includes('awsapps'), 'the log never carries the portal');

  const none = setup({ portal: null });
  await none.signIn();
  const res = await none.call('GET', `/api/where?portal=${encodeURIComponent(forged)}`, { headers });
  assert.equal(res.data.portal, null, 'none found: the page keeps its plain console links');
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


test('one log line per request, with times and never a note, a name, an address or a code', async () => {
  const t = setup();
  await t.signIn();
  await t.call('POST', '/api/notes', { body: { text: 'Quarterly plan for Ada', author: 'Ada Lovelace' } });
  await t.call('GET', '/api/where');
  await t.call('GET', '/api/export');
  assert.equal(t.logs.length, 5);
  const all = JSON.stringify(t.logs);
  for (const secret of ['Quarterly', 'Ada', EMAIL, t.inbox[0].code]) assert.ok(!all.includes(secret), secret);
  assert.deepEqual(t.logs.map((l) => [l.route, l.method, l.status]), [['sign-in', 'POST', 200], ['session-start', 'POST', 200], ['add', 'POST', 201], ['where', 'GET', 200], ['export', 'GET', 200]]);
  assert.equal(typeof t.logs[2].dynamodb_ms, 'number');
});


test('answers carry Server-Timing for the page\'s request list, and the safety headers', async () => {
  const t = setup();
  await t.signIn();
  const res = await t.call('GET', '/api/notes');
  assert.match(res.headers['Server-Timing'], /^(cognito;dur=[\d.]+, )?dynamodb;dur=[\d.]+, app;dur=[\d.]+$/);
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

test('the page is sent compressed, at most a third of its size, to a client that reads gzip, and as it is to one that does not say so (a plain curl)', async () => {
  const t = setup();
  for (const ae of ['gzip, deflate, br', 'br;q=1.0, gzip;q=0.8', 'x-gzip', '*', 'GZIP']) {
    const res = await t.call('GET', '/', { headers: { 'accept-encoding': ae } });
    assert.equal(res.headers['Content-Encoding'], 'gzip', ae);
    assert.equal(res.headers.Vary, 'Accept-Encoding');
    assert.equal(res.isBase64Encoded, true);
    const sent = Buffer.from(res.body, 'base64');
    const html = gunzipSync(sent);
    assert.match(html.toString('utf8'), /^<!doctype html>/i);
    assert.ok(sent.length * 3 < html.length, `${sent.length} of ${html.length} bytes`);
  }
  for (const headers of [{}, { 'accept-encoding': 'identity' }, { 'accept-encoding': 'gzip;q=0, deflate' }, { 'accept-encoding': '*;q=0' }, { 'accept-encoding': 'br' }]) {
    const res = await t.call('GET', '/', { headers });
    assert.equal(res.headers['Content-Encoding'], undefined, JSON.stringify(headers));
    assert.equal(res.headers.Vary, 'Accept-Encoding');
    assert.equal(res.isBase64Encoded, false);
    assert.match(res.body, /^<!doctype html>/i);
  }
});

test('the page inlines its stylesheet and script, and the content policy allows exactly those two', async () => {
  const t = setup();
  const res = await t.call('GET', '/', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'text/html; charset=utf-8');
  const html = gunzipSync(Buffer.from(res.body, 'base64')).toString('utf8');
  assert.ok(!/<link\b[^>]*stylesheet/i.test(html) && !/<script\b[^>]*\bsrc=/i.test(html), 'nothing loads from elsewhere');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'no inline event handlers');
  // The maker is Tofu, as installer.json's vendor_name says; never a "test vendor" (owner, 12-05).
  assert.match(html, /<footer class="foot">Shared notes <span data-version><\/span> · Tofu<\/footer>/);
  assert.doesNotMatch(html, /test vendor/i);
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

test('the page is served without the lines of its script that are only a comment, and none of those lines is inside a string', async () => {
  const source = readFileSync(new URL('./page/notes.js', import.meta.url), 'utf8');
  // Walk the source as JavaScript reads it: a comment-only line inside a template literal would be text, not a comment.
  let state = null;
  const insideText = [];
  for (let i = 0, line = 1; i < source.length; i += 1) {
    const c = source[i];
    if (c === '\n') line += 1;
    if (state === null) {
      if (source.startsWith('//', i)) { const end = source.indexOf('\n', i); i = (end < 0 ? source.length : end) - 1; continue; }
      if (source.startsWith('/*', i)) { const end = source.indexOf('*/', i); line += source.slice(i, end).split('\n').length - 1; i = end + 1; continue; }
      if (c === "'" || c === '"' || c === '`') state = c;
    } else if (c === '\\') i += 1;
    else if (c === state) state = null;
    else if (state === '`' && c === '\n' && /^\s*\/\//.test(source.slice(i + 1, i + 200))) insideText.push(line);
  }
  assert.equal(state, null, 'the walk ends outside any string');
  assert.deepEqual(insideText, [], 'no comment-only line sits inside a template literal');
  const t = setup();
  const page = gunzipSync(Buffer.from((await t.call('GET', '/', { headers: { 'accept-encoding': 'gzip' } })).body, 'base64')).toString('utf8');
  const script = /<script>([\s\S]*)<\/script>/.exec(page)[1];
  assert.ok(script.split('\n').every((l) => !/^\s*\/\//.test(l)), 'no comment-only line is sent');
  assert.ok(source.split('\n').some((l) => /^\s*\/\//.test(l)), 'while the source keeps them');
  assert.equal(script, source.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n'), 'and nothing else changes');
});
