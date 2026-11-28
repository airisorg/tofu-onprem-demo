// The notes app's server: sign-in, the session cookie, what it accepts, what it answers and what it logs. Each test
// drives createApp() the way Lambda does, with notes in memory, a fixed team code and a clock the test moves.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { memoryStore } from './local.mjs';

const require = createRequire(import.meta.url);
const { createApp, limits } = require('./server.js');

const CODE = 'sample-team-code-for-tests';
const HOST = 'abc123example.lambda-url.us-east-2.on.aws';
const FUNCTION_ARN = 'arn:aws:lambda:us-east-2:123456789012:function:shared-notes-app';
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
  /** One request, as a Lambda function URL sends it. A session cookie the app sets is kept for the next request. */
  t.call = async (method, path, { body, headers = {}, cookie = t.cookie, raw } = {}) => {
    const h = { host: HOST, ...(body !== undefined || raw !== undefined ? { 'content-type': 'application/json' } : {}), ...headers };
    if (method !== 'GET' && !('sec-fetch-site' in h)) h['sec-fetch-site'] = 'same-origin';
    const out = await t.app.handle({
      rawPath: path,
      headers: h,
      cookies: cookie ? [cookie] : undefined,
      requestContext: { http: { method } },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      isBase64Encoded: false,
    }, { invokedFunctionArn: FUNCTION_ARN });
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

test('a team code shorter than 12 characters is refused with what to do', async () => {
  const t = setup({ code: 'short' });
  const res = await t.call('POST', '/api/session', { body: { code: 'short' } });
  assert.equal(res.statusCode, 500);
  assert.match(res.data.error, /shorter than 12 characters\. Ask your AWS admin/);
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
  assert.equal(res.data.note.pinned, false);
});

test('notes: add, list newest first, pin, edit and delete', async () => {
  const t = setup();
  await t.signIn();
  const first = (await t.call('POST', '/api/notes', { body: { text: 'First', author: 'Sam' } })).data.note;
  t.clock += 1000;
  const second = (await t.call('POST', '/api/notes', { body: { text: 'Second' } })).data.note;
  let list = (await t.call('GET', '/api/notes')).data;
  assert.deepEqual(list.notes.map((n) => n.text), ['Second', 'First']);
  assert.equal(list.more, false);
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

test('the list shows the newest 500 and says there are more', async () => {
  const t = setup();
  await t.signIn();
  for (let i = 0; i <= limits.PAGE_SIZE; i += 1) {
    t.clock += 1;
    await t.call('POST', '/api/notes', { body: { text: `Note ${i}` } });
  }
  const list = (await t.call('GET', '/api/notes')).data;
  assert.equal(list.notes.length, limits.PAGE_SIZE);
  assert.equal(list.more, true);
  assert.equal(list.notes[0].text, `Note ${limits.PAGE_SIZE}`);
});

test('export: every note as Markdown, pinned first, as a file to save', async () => {
  const t = setup();
  await t.signIn();
  await t.call('POST', '/api/notes', { body: { text: 'Older', author: 'Sam' } });
  t.clock += 60_000;
  const pin = (await t.call('POST', '/api/notes', { body: { text: 'Pinned one' } })).data.note;
  t.clock += 60_000;
  await t.call('POST', '/api/notes', { body: { text: 'Newest' } });
  await t.call('PATCH', `/api/notes/${pin.id}`, { body: { pinned: true } });
  assert.match((await t.call('GET', '/api/export')).body, /\*\*No name · 2026-11-27 12:01 UTC · pinned\*\*\n\nPinned one\n/, 'pinning alone is not an edit');
  await t.call('PATCH', `/api/notes/${pin.id}`, { body: { text: 'Pinned one, reworded' } });

  const res = await t.call('GET', '/api/export');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'text/markdown; charset=utf-8');
  assert.equal(res.headers['Content-Disposition'], 'attachment; filename="shared-notes-2026-11-27.md"');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  const md = res.body;
  assert.match(md, /^# Example team: shared notes\n\nExported 2026-11-27 12:02 UTC\. 3 notes, pinned first, then newest first\.\n/);
  const order = ['Pinned one', 'Newest', 'Older'].map((s) => md.indexOf(`\n${s}`));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(md, /\*\*No name · 2026-11-27 12:01 UTC · edited 2026-11-27 12:02 UTC · pinned\*\*\n\nPinned one/);
  assert.match(md, /\*\*Sam · 2026-11-27 12:00 UTC\*\*\n\nOlder\n$/);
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
  for (const [err, status] of [[busy, 503], [broken, 500]]) {
    const store = { ...memoryStore(), list: async () => { throw err; } };
    const t = setup({ store });
    await t.signIn();
    const res = await t.call('GET', '/api/notes');
    assert.equal(res.statusCode, status);
    assert.ok(!res.body.includes('arn:aws'), 'no AWS detail reaches the page');
    if (status === 503) {
      assert.equal(res.headers['Retry-After'], '1');
      assert.equal(res.data.error, 'The notes are busy. Try again in a moment.');
    } else {
      assert.match(res.data.error, /^Something went wrong on the server/);
      assert.equal(t.logs.at(-1).error, 'AccessDeniedException', 'the log keeps the detail for the AWS admin');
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

test('the page inlines its stylesheet and script, and the content policy allows exactly those two', async () => {
  const t = setup();
  const res = await t.call('GET', '/');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'text/html; charset=utf-8');
  const html = res.body;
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
