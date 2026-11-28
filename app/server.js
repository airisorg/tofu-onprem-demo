// Shared notes: a notes page for one team, running in the team's own AWS account.
//
// One Lambda function answers everything: the page (page/) and a small JSON API over one DynamoDB table. The team
// signs in with a team code that AWS generated into the account's Secrets Manager. After that the browser holds only
// a session cookie that its scripts cannot read. Nothing here calls anything outside the account.
//
// In AWS this file runs as index.js with the page inlined (bundle.mjs). From source, `npm start` runs it with notes
// kept in memory (local.mjs).
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PAGE = null; // bundle.mjs inlines page/ here; from source, readPage() reads the files

const SESSION_DAYS = 30;
const CODE_CACHE_MS = 5 * 60_000; // how long one function instance keeps the team code before reading it again
const REREAD_MS = 30_000; // a code that fails may have been rotated: read it again, at most this often
const MIN_CODE_LENGTH = 12;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_TEXT = 4000; // characters in one note
const MAX_AUTHOR = 60;
const PAGE_SIZE = 500; // notes the page shows; export has them all
const EXPORT_LIMIT = 10_000;
const ID = /^[0-9a-z]{25}$/;

// AWS Region codes, as the console names them.
const REGION_NAMES = {
  'us-east-1': 'US East (N. Virginia)',
  'us-east-2': 'US East (Ohio)',
  'us-west-1': 'US West (N. California)',
  'us-west-2': 'US West (Oregon)',
  'ca-central-1': 'Canada (Central)',
  'eu-west-1': 'Europe (Ireland)',
  'eu-west-2': 'Europe (London)',
  'eu-central-1': 'Europe (Frankfurt)',
  'ap-southeast-1': 'Asia Pacific (Singapore)',
  'ap-southeast-2': 'Asia Pacific (Sydney)',
  'ap-northeast-1': 'Asia Pacific (Tokyo)',
};

/** A failure the person can act on: the status code and the sentence the page shows. */
class Refusal extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

/**
 * The app. Tests and local.mjs pass their own store, team-code reader and clock; in AWS everything comes from the
 * environment the template sets.
 */
function createApp({
  env = process.env,
  now = () => Date.now(),
  log = (line) => console.log(JSON.stringify(line)),
  store = dynamoStore({ table: env.TABLE_NAME, region: env.AWS_REGION }),
  readTeamCode = secretReader({ arn: env.TEAM_CODE_SECRET_ARN, region: env.AWS_REGION }),
  local = false,
} = {}) {
  const version = env.APP_VERSION || 'v1';
  const team = env.TEAM_NAME || 'Our team';
  const features = { search: version !== 'v1' }; // v2 adds search
  const page = renderPage(PAGE ?? readPage());
  const cookieName = local ? 'notes_session' : '__Host-notes_session';

  // The team code, read from Secrets Manager and kept for a few minutes.
  let code = null;
  let codeReadAt = -Infinity;
  async function teamCode(trace, { fresh = false } = {}) {
    if (fresh || code === null || now() - codeReadAt >= CODE_CACHE_MS) {
      const value = String(await timed(trace, 'secret', readTeamCode)).trim();
      if (value.length < MIN_CODE_LENGTH) {
        throw new Refusal(500, `The team code in Secrets Manager is shorter than ${MIN_CODE_LENGTH} characters. Ask your AWS admin to set a longer one.`);
      }
      code = value;
      codeReadAt = now();
    }
    return code;
  }
  // Checks something against the team code. If it fails and the code was read a while ago, the admin may have rotated
  // it, so read it once more and check again.
  async function withCode(trace, check) {
    if (check(await teamCode(trace))) return true;
    if (now() - codeReadAt < REREAD_MS) return false;
    return check(await teamCode(trace, { fresh: true }));
  }

  // A session is the time it started and a MAC over it, keyed by the team code: rotating the code signs everyone out.
  const sign = (teamcode, issued) => crypto.createHmac('sha256', `shared-notes session|${teamcode}`).update(issued).digest('base64url');
  function sessionCookie(teamcode) {
    const issued = Math.floor(now() / 1000).toString(36);
    const attrs = `Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; SameSite=Strict${local ? '' : '; Secure'}`;
    return `${cookieName}=${issued}.${sign(teamcode, issued)}; ${attrs}`;
  }
  const clearCookie = () => `${cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${local ? '' : '; Secure'}`;

  async function signedIn(request) {
    const value = cookieOf(request.event, cookieName);
    const m = /^([0-9a-z]{1,10})\.([A-Za-z0-9_-]{43})$/.exec(value ?? '');
    if (!m) return false;
    const issuedMs = parseInt(m[1], 36) * 1000;
    if (issuedMs > now() + 60_000 || now() - issuedMs > SESSION_DAYS * 86_400_000) return false;
    return withCode(request.trace, (c) => same(sign(c, m[1]), m[2]));
  }

  // ---- Routes ---------------------------------------------------------------------------------------------------

  const routes = [
    ['GET', /^\/$/, 'page', () => ({ status: 200, page: true, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }, body: page.html })],
    ['GET', /^\/api\/health$/, 'health', () => json(200, { ok: true, version })],

    ['POST', /^\/api\/session$/, 'sign-in', async (r) => {
      const { code: given } = fields(r.body, { code: 'string' });
      const ok = typeof given === 'string' && given.length <= 200 && await withCode(r.trace, (c) => same(given.trim(), c));
      if (!ok) throw new Refusal(401, "That code doesn't match. Check it in Secrets Manager, or ask for a new invite link.");
      return { status: 204, cookies: [sessionCookie(await teamCode(r.trace))] };
    }],
    ['DELETE', /^\/api\/session$/, 'sign-out', () => ({ status: 204, cookies: [clearCookie()] })],
    ['GET', /^\/api\/session$/, 'session', () => json(200, { team, version, features }), { auth: true }],

    ['GET', /^\/api\/notes$/, 'list', async (r) => {
      const { notes, more } = await timed(r.trace, 'dynamodb', () => store.list(PAGE_SIZE));
      return json(200, { notes: notes.map(shown), more });
    }, { auth: true }],
    ['POST', /^\/api\/notes$/, 'add', async (r) => {
      const input = fields(r.body, { text: 'string', author: 'string' });
      const at = now();
      const note = { id: newId(at), text: noteText(input.text), author: authorName(input.author), pinned: false, created: at, updated: at };
      await timed(r.trace, 'dynamodb', () => store.create(note));
      return json(201, { note: shown(note) });
    }, { auth: true }],
    ['PATCH', /^\/api\/notes\/([0-9a-z]+)$/, 'change', async (r, id) => {
      const input = fields(r.body, { text: 'string', pinned: 'boolean' });
      const changes = {};
      if (input.text !== undefined) changes.text = noteText(input.text);
      if (input.pinned !== undefined) changes.pinned = input.pinned;
      if (!Object.keys(changes).length) throw new Refusal(400, 'Send the new text, or pinned: true or false.');
      const note = ID.test(id) ? await timed(r.trace, 'dynamodb', () => store.update(id, changes, now())) : null;
      if (!note) throw new Refusal(404, 'That note no longer exists. Someone may have deleted it.');
      return json(200, { note: shown(note) });
    }, { auth: true }],
    ['DELETE', /^\/api\/notes\/([0-9a-z]+)$/, 'delete', async (r, id) => {
      const gone = ID.test(id) && await timed(r.trace, 'dynamodb', () => store.remove(id));
      if (!gone) throw new Refusal(404, 'That note no longer exists. Someone may have deleted it.');
      return { status: 204 };
    }, { auth: true }],

    ['GET', /^\/api\/export$/, 'export', async (r) => {
      const { notes } = await timed(r.trace, 'dynamodb', () => store.list(EXPORT_LIMIT));
      const day = new Date(now()).toISOString().slice(0, 10);
      return {
        status: 200,
        headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="shared-notes-${day}.md"` },
        body: markdown({ team, notes, at: now() }),
      };
    }, { auth: true }],
    // Anyone signed in may invite: they entered the code, or opened a link that holds it.
    ['GET', /^\/api\/invite$/, 'invite', async (r) => json(200, { code: await teamCode(r.trace) }), { auth: true }],
    ['GET', /^\/api\/where$/, 'where', (r) => json(200, where(env, r.context, local, version)), { auth: true }],
  ];

  async function respond(request) {
    const { method, path: url } = request;
    const matches = routes.map(([m, re, name, run, opts]) => ({ m, name, run, opts: opts ?? {}, hit: re.exec(url) })).filter((x) => x.hit);
    const route = matches.find((x) => x.m === method);
    if (!route) {
      if (matches.length) return { route: 'other', ...refusal(new Refusal(405, 'Method not allowed.', { Allow: matches.map((x) => x.m).join(', ') })) };
      return { route: 'other', ...refusal(new Refusal(404, 'Not found.')) };
    }
    try {
      if (method !== 'GET') crossSiteCheck(request.event);
      if (route.opts.auth && !(await signedIn(request))) throw new Refusal(401, 'Sign in with your team code.');
      if (method === 'POST' || method === 'PATCH') request.body = jsonBody(request.event);
      return { route: route.name, ...(await route.run(request, ...route.hit.slice(1))) };
    } catch (err) {
      return { route: route.name, ...refusal(err) };
    }
  }

  function refusal(err) {
    if (err instanceof Refusal) return { ...json(err.status, { error: err.message }), headers: { 'Content-Type': 'application/json', ...err.headers } };
    if (isThrottle(err)) return { ...json(503, { error: 'The notes are busy. Try again in a moment.' }), headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } };
    return { ...json(500, { error: 'Something went wrong on the server. Try again; if it keeps happening, tell your AWS admin.' }), failure: err };
  }

  /** The Lambda handler's work for one request: the answer, its headers, and one log line. */
  async function handle(event, context = {}) {
    const started = now();
    const trace = {};
    const request = {
      event,
      context,
      trace,
      method: event?.requestContext?.http?.method ?? 'GET',
      path: event?.rawPath ?? '/',
    };
    const out = await respond(request);
    const ms = now() - started;
    const timing = [
      ...Object.entries(trace).map(([k, v]) => `${k};dur=${v.toFixed(1)}`),
      `app;dur=${Math.max(0, ms - Object.values(trace).reduce((a, b) => a + b, 0)).toFixed(1)}`,
    ].join(', ');
    // One line per request: what was asked and how long each part took. Never a note, a name or a code.
    log({
      route: out.route,
      method: request.method,
      status: out.status,
      ms,
      ...Object.fromEntries(Object.entries(trace).map(([k, v]) => [`${k}_ms`, Math.round(v)])),
      version,
      ...(out.failure ? { error: out.failure.name, detail: String(out.failure.message).slice(0, 300) } : {}),
    });
    return {
      statusCode: out.status,
      headers: {
        ...baseHeaders(local),
        ...(out.page ? page.headers : { 'Cache-Control': 'no-store' }),
        'Server-Timing': timing,
        ...out.headers,
      },
      ...(out.cookies ? { cookies: out.cookies } : {}),
      body: out.body ?? '',
    };
  }

  return { handle };
}

// ---- Requests ---------------------------------------------------------------------------------------------------

function json(status, value) {
  return { status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) };
}

function cookieOf(event, name) {
  const all = [...(event?.cookies ?? []), ...String(event?.headers?.cookie ?? '').split(';')];
  for (const c of all) {
    const at = c.indexOf('=');
    if (at > 0 && c.slice(0, at).trim() === name) return c.slice(at + 1).trim();
  }
  return null;
}

/**
 * Changes come only from this page. The cookie is SameSite=Strict, and a browser also says where a request came from:
 * Sec-Fetch-Site from every current browser, Origin from nearly all. Either one naming another site is refused.
 */
function crossSiteCheck(event) {
  const h = event?.headers ?? {};
  const site = h['sec-fetch-site'];
  if (site && site !== 'same-origin') throw new Refusal(403, 'Changes must come from the notes page itself.');
  const origin = h.origin;
  if (origin && origin !== 'null') {
    let host = null;
    try { host = new URL(origin).host; } catch { /* not a URL */ }
    if (host !== h.host) throw new Refusal(403, 'Changes must come from the notes page itself.');
  }
}

function jsonBody(event) {
  if (!/^application\/json\b/i.test(event?.headers?.['content-type'] ?? '')) throw new Refusal(415, 'Send JSON.');
  const raw = event?.body ?? '';
  const text = event?.isBase64Encoded ? Buffer.from(raw, 'base64').toString('utf8') : String(raw);
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new Refusal(413, 'That is too long to save.');
  let value;
  try { value = JSON.parse(text); } catch { throw new Refusal(400, 'Send JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Refusal(400, 'Send a JSON object.');
  return value;
}

/** The body's fields, each of the type given, and nothing else. */
function fields(body, types) {
  const out = {};
  for (const [key, value] of Object.entries(body ?? {})) {
    if (!Object.hasOwn(types, key)) throw new Refusal(400, `Unknown field: ${key.slice(0, 40)}.`);
    if (typeof value !== types[key]) throw new Refusal(400, `${key} must be a ${types[key]}.`);
    out[key] = value;
  }
  return out;
}

// Line breaks and tabs stay; other control characters go.
const clean = (text) => text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');

function noteText(text) {
  const value = clean(text ?? '').trim();
  if (!value) throw new Refusal(400, 'Write something first.');
  if ([...value].length > MAX_TEXT) throw new Refusal(400, `A note can be at most ${MAX_TEXT} characters.`);
  return value;
}

function authorName(author) {
  const value = clean(author ?? '').replace(/\s+/g, ' ').trim();
  if ([...value].length > MAX_AUTHOR) throw new Refusal(400, `A name can be at most ${MAX_AUTHOR} characters.`);
  return value;
}

/** Time first, so ids sort oldest to newest; then 64 random bits. */
const newId = (at) => at.toString(36).padStart(9, '0') + crypto.randomBytes(8).toString('hex');

const shown = (n) => ({ id: n.id, text: n.text, author: n.author, pinned: n.pinned, created: new Date(n.created).toISOString(), updated: new Date(n.updated).toISOString() });

/** Compares two strings in constant time. */
function same(a, b) {
  const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

const isThrottle = (err) => ['ProvisionedThroughputExceededException', 'ThrottlingException', 'RequestLimitExceeded', 'TooManyRequestsException'].includes(err?.name);

async function timed(trace, part, fn) {
  const started = performance.now();
  try {
    return await fn();
  } finally {
    trace[part] = (trace[part] ?? 0) + (performance.now() - started);
  }
}

function where(env, context, local, version) {
  if (local) return { local: true, version };
  const arn = String(context?.invokedFunctionArn ?? '');
  const region = env.AWS_REGION ?? '';
  return {
    local: false,
    version,
    account: arn.split(':')[4] ?? '',
    region,
    regionName: REGION_NAMES[region] ?? region,
    function: env.AWS_LAMBDA_FUNCTION_NAME ?? '',
    table: env.TABLE_NAME ?? '',
    secret: String(env.TEAM_CODE_SECRET_ARN ?? '').split(':secret:')[1]?.replace(/-[A-Za-z0-9]{6}$/, '') ?? '',
  };
}

function markdown({ team, notes, at }) {
  const when = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const ordered = [...notes.filter((n) => n.pinned), ...notes.filter((n) => !n.pinned)];
  const parts = [
    `# ${team}: shared notes`,
    '',
    `Exported ${when(at)}. ${notes.length} ${notes.length === 1 ? 'note' : 'notes'}, pinned first, then newest first.`,
  ];
  for (const n of ordered) {
    const by = [n.author || 'No name', when(n.created), n.updated !== n.created ? `edited ${when(n.updated)}` : '', n.pinned ? 'pinned' : ''].filter(Boolean);
    parts.push('', '---', '', `**${by.join(' · ')}**`, '', n.text);
  }
  return `${parts.join('\n')}\n`;
}

// ---- The page ---------------------------------------------------------------------------------------------------

function readPage() {
  const read = (name) => fs.readFileSync(path.join(__dirname, 'page', name), 'utf8');
  return { html: read('index.html'), css: read('notes.css'), js: read('notes.js') };
}

const STYLE_TAG = '<link rel="stylesheet" href="notes.css">';
const SCRIPT_TAG = '<script src="notes.js" defer></script>';

/**
 * page/index.html links its stylesheet and script, so the files open in a browser as they are. Served, both are
 * inlined: one request loads the page, and the content policy allows exactly these two by their hashes.
 */
function renderPage({ html, css, js }) {
  if (!html.includes(STYLE_TAG) || !html.includes(SCRIPT_TAG)) throw new Error('page/index.html must link notes.css and notes.js exactly once');
  const hash = (s) => `'sha256-${crypto.createHash('sha256').update(s).digest('base64')}'`;
  const body = html.replace(STYLE_TAG, () => `<style>${css}</style>`).replace(SCRIPT_TAG, () => `<script>${js}</script>`);
  return {
    html: body,
    headers: {
      'Content-Security-Policy': [
        "default-src 'none'",
        `script-src ${hash(js)}`,
        `style-src ${hash(css)}`,
        'img-src data:',
        "connect-src 'self'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join('; '),
    },
  };
}

function baseHeaders(local) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    ...(local ? {} : { 'Strict-Transport-Security': 'max-age=31536000' }),
  };
}

// ---- AWS ----------------------------------------------------------------------------------------------------------

// The AWS SDK ships with Lambda's Node.js runtime, so it is loaded only when first used: from source the app runs
// without it. Tests pass their own `load`.

function secretReader({ arn, region, load = () => require('@aws-sdk/client-secrets-manager') }) {
  let client = null;
  return async () => {
    const sm = load();
    client ??= new sm.SecretsManagerClient({ region });
    const out = await client.send(new sm.GetSecretValueCommand({ SecretId: arn }));
    return out.SecretString ?? '';
  };
}

/**
 * The notes in one DynamoDB table. Every note sits under the same partition key, sorted by id (oldest first), so one
 * query reads them newest first. A team's notes fit easily: a partition holds 10 GB.
 */
function dynamoStore({ table, region, load = () => require('@aws-sdk/client-dynamodb') }) {
  let sdk = null;
  const client = () => {
    if (!sdk) {
      const db = load();
      sdk = { db, client: new db.DynamoDBClient({ region }) };
    }
    return sdk;
  };
  const key = (id) => ({ pk: { S: 'notes' }, sk: { S: id } });
  const toNote = (item) => ({
    id: item.sk.S,
    text: item.text?.S ?? '',
    author: item.author?.S ?? '',
    pinned: item.pinned?.BOOL === true,
    created: Number(item.created?.N ?? 0),
    updated: Number(item.updated?.N ?? 0),
  });
  const gone = (err) => err?.name === 'ConditionalCheckFailedException';

  return {
    async list(limit) {
      const { db, client: c } = client();
      const notes = [];
      let start;
      do {
        const out = await c.send(new db.QueryCommand({
          TableName: table,
          KeyConditionExpression: '#pk = :pk',
          ExpressionAttributeNames: { '#pk': 'pk' },
          ExpressionAttributeValues: { ':pk': { S: 'notes' } },
          ScanIndexForward: false,
          ConsistentRead: true,
          Limit: Math.min(limit - notes.length, 1000),
          ExclusiveStartKey: start,
        }));
        notes.push(...(out.Items ?? []).map(toNote));
        start = out.LastEvaluatedKey;
      } while (start && notes.length < limit);
      return { notes, more: Boolean(start) };
    },
    async create(note) {
      const { db, client: c } = client();
      await c.send(new db.PutItemCommand({
        TableName: table,
        Item: {
          ...key(note.id),
          text: { S: note.text },
          author: { S: note.author },
          pinned: { BOOL: note.pinned },
          created: { N: String(note.created) },
          updated: { N: String(note.updated) },
        },
        ConditionExpression: 'attribute_not_exists(sk)',
      }));
    },
    async update(id, changes, at) {
      const { db, client: c } = client();
      // `updated` is when the text last changed: pinning a note doesn't mark it edited.
      const names = {};
      const values = {};
      const sets = [];
      if (changes.text !== undefined) {
        Object.assign(names, { '#text': 'text', '#updated': 'updated' });
        Object.assign(values, { ':text': { S: changes.text }, ':updated': { N: String(at) } });
        sets.push('#text = :text', '#updated = :updated');
      }
      if (changes.pinned !== undefined) {
        Object.assign(names, { '#pinned': 'pinned' });
        Object.assign(values, { ':pinned': { BOOL: changes.pinned } });
        sets.push('#pinned = :pinned');
      }
      try {
        const out = await c.send(new db.UpdateItemCommand({
          TableName: table,
          Key: key(id),
          UpdateExpression: `SET ${sets.join(', ')}`,
          ConditionExpression: 'attribute_exists(sk)',
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: 'ALL_NEW',
        }));
        return toNote(out.Attributes);
      } catch (err) {
        if (gone(err)) return null;
        throw err;
      }
    },
    async remove(id) {
      const { db, client: c } = client();
      try {
        await c.send(new db.DeleteItemCommand({ TableName: table, Key: key(id), ConditionExpression: 'attribute_exists(sk)' }));
        return true;
      } catch (err) {
        if (gone(err)) return false;
        throw err;
      }
    },
  };
}

// ---- Lambda -------------------------------------------------------------------------------------------------------

let app = null;
exports.handler = (event, context) => (app ??= createApp()).handle(event, context);
exports.createApp = createApp;
exports.dynamoStore = dynamoStore;
exports.secretReader = secretReader;
exports.limits = { MAX_TEXT, MAX_AUTHOR, MAX_BODY_BYTES, PAGE_SIZE, SESSION_DAYS, CODE_CACHE_MS, REREAD_MS, MIN_CODE_LENGTH };
