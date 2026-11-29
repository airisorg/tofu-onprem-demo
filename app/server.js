// Shared notes: a notes page for one team, running in the team's own AWS account.
//
// One Lambda function answers everything: the page (page/) and a small JSON API over one DynamoDB table. The team
// signs in with a team code that AWS generated into the account's Secrets Manager. After that the browser holds only
// a session cookie that its scripts cannot read. Nothing here calls anything outside the account.
//
// Requests arrive as API Gateway's HTTP API sends them to a Lambda proxy integration, payload format 2.0, and each
// answer goes back in that format's shape: { statusCode, headers, cookies, isBase64Encoded, body }. A Lambda function
// URL uses the same format, so the Nuon module's function URL works unchanged.
//
// In AWS this file runs as index.js with the page inlined (bundle.mjs). From source, `npm start` runs it with notes
// kept in memory (local.mjs).
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PAGE = null; // bundle.mjs inlines page/ here; from source, readPage() reads the files

const SESSION_DAYS = 30;
const CODE_CACHE_MS = 5 * 60_000; // how long one function instance keeps the team code before reading it again
const REREAD_MS = 30_000; // a code that fails may have been rotated: read it again, at most this often
const MIN_CODE_LENGTH = 20;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_TEXT = 4000; // characters in one note
const MAX_AUTHOR = 60;
const MAX_NOTES = 5000; // notes a team can keep, so the table's size, and its bill, has a ceiling
const PAGE_SIZE = 50; // notes in one list answer: 50 of the longest notes are well under Lambda's 6 MB answer limit
const EXPORT_PAGE = 100; // notes in one export request: the page asks for pages until it has them all
const WRONG_CODES = 20; // wrong codes one network may send to one function instance in WRONG_CODE_MS
// Wrong codes one IPv6 /48, what one site or company is usually given (up to 65,536 networks of /64), may send in that
// time: five networks' worth, so an office whose people mistype still gets in, while one site cannot multiply its
// guesses by the networks it holds.
const WRONG_CODES_SITE = 5 * WRONG_CODES;
const WRONG_CODE_MS = 10 * 60_000;
// The HTTP methods a log line names; any other is logged as OTHER, so a long made-up one cannot lengthen the line.
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const MAX_ADDRESSES = 10_000; // networks one instance remembers wrong codes for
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

  // The team code, read from Secrets Manager and kept for a few minutes, a code too short to use included: refusing
  // every sign-in must not cost a Secrets Manager read each time. With it comes the secret's version, which keys the
  // sessions too; a reader that gives none (this computer, the tests) gets this instance's own random one.
  const ownVersion = crypto.randomBytes(16).toString('hex');
  let code = null;
  let secretVersion = ownVersion;
  let codeReadAt = -Infinity;
  async function teamCode(trace, { fresh = false } = {}) {
    if (fresh || code === null || now() - codeReadAt >= CODE_CACHE_MS) {
      const read = await timed(trace, 'secret', readTeamCode);
      const given = read !== null && typeof read === 'object';
      code = String(given ? read.code ?? '' : read).trim();
      secretVersion = given && read.version ? String(read.version) : ownVersion;
      codeReadAt = now();
    }
    if (code.length < MIN_CODE_LENGTH) {
      throw new Refusal(500, `The team code in Secrets Manager is shorter than ${MIN_CODE_LENGTH} characters. Ask your AWS admin to set a longer one.`);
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

  // A session is the time it started and a MAC over it, keyed by the team code and the secret's version: changing the
  // code signs everyone out, and a stranger who guesses a code cannot make a cookie to test it with, since only AWS and
  // the app know the version (GetSecretValue gives it with the code). A guess must go through sign-in, which counts it.
  const sign = (teamcode, issued) => crypto.createHmac('sha256', `shared-notes session|${secretVersion}|${teamcode}`).update(issued).digest('base64url');
  function sessionCookie(teamcode) {
    const issued = Math.floor(now() / 1000).toString(36);
    const attrs = `Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; SameSite=Strict${local ? '' : '; Secure'}`;
    return `${cookieName}=${issued}.${sign(teamcode, issued)}; ${attrs}`;
  }
  const clearCookie = () => `${cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${local ? '' : '; Secure'}`;

  // Wrong codes, counted for each network (networkOf), and for each IPv6 site (siteOf). A typed code (Nuon's setup
  // stack takes one) could be guessed: a network that sent WRONG_CODES, or a site that sent WRONG_CODES_SITE, within
  // WRONG_CODE_MS waits out the rest of that time. Nothing counts across all networks: a stranger could then keep the
  // whole team out with a trickle of wrong codes. People already signed in are not affected. A right code clears no
  // count: it may come from a colleague on the guesser's network. Each function instance counts its own.
  const wrong = new Map(); // each network's or site's count, the oldest first
  const limitOf = (key) => (key.endsWith('/48') ? WRONG_CODES_SITE : WRONG_CODES);
  function stopIfTooManyWrong(keys) {
    for (const key of keys) {
      const seen = wrong.get(key);
      if (!seen || now() - seen.since >= WRONG_CODE_MS || seen.count < limitOf(key)) continue;
      const leftMs = seen.since + WRONG_CODE_MS - now();
      const minutes = Math.ceil(leftMs / 60_000);
      throw new Refusal(429, `Too many wrong codes from your network. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`, {
        'Retry-After': String(Math.ceil(leftMs / 1000)),
      });
    }
  }
  function wrongCode(keys) {
    for (const key of keys) {
      const seen = wrong.get(key);
      if (seen && now() - seen.since < WRONG_CODE_MS) { seen.count += 1; continue; }
      wrong.delete(key); // a new count goes to the back, so the oldest are first
      while (wrong.size >= MAX_ADDRESSES) wrong.delete(wrong.keys().next().value);
      wrong.set(key, { count: 1, since: now() });
    }
  }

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
    ['GET', /^\/$/, 'page', () => ({ status: 200, page: true, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Encoding': 'gzip' }, body: page.gzip, base64: true })],
    ['GET', /^\/api\/health$/, 'health', () => json(200, { ok: true, version })],

    ['POST', /^\/api\/session$/, 'sign-in', async (r) => {
      const { code: given } = fields(r.body, { code: 'string' });
      const ip = r.event?.requestContext?.http?.sourceIp ?? 'unknown';
      const counted = [networkOf(ip), siteOf(ip)].filter(Boolean);
      stopIfTooManyWrong(counted);
      const ok = typeof given === 'string' && given.length <= 200 && await withCode(r.trace, (c) => same(given.trim(), c));
      if (!ok) {
        wrongCode(counted);
        throw new Refusal(401, "That code doesn't match. Check it with your AWS admin, or ask a colleague for a new invite link.");
      }
      return { status: 204, cookies: [sessionCookie(await teamCode(r.trace))] };
    }],
    // Signing out ends this browser's session. A copy of the cookie elsewhere lasts until it expires or the team code
    // is changed, which signs everyone out.
    ['DELETE', /^\/api\/session$/, 'sign-out', () => ({ status: 204, cookies: [clearCookie()] })],
    ['GET', /^\/api\/session$/, 'session', () => json(200, { team, version, features }), { auth: true }],

    // The notes come in pages, newest first, the page asking for the next with `after`, as export does. Each is read at
    // half the cost (eventually consistent): the page shows a note it adds or changes from that request's own answer,
    // so it never waits for a read to catch up.
    ['GET', /^\/api\/notes$/, 'list', async (r) => {
      const after = afterOf(r);
      const { notes, more } = await timed(r.trace, 'dynamodb', () => store.list(PAGE_SIZE, { after, consistent: false }));
      return json(200, { notes: notes.map(shown), next: more && notes.length ? notes[notes.length - 1].id : null });
    }, { auth: true }],
    ['POST', /^\/api\/notes$/, 'add', async (r) => {
      const input = fields(r.body, { text: 'string', author: 'string' });
      const at = now();
      const note = { id: newId(at), text: noteText(input.text), author: authorName(input.author), pinned: false, created: at, updated: at };
      const added = await timed(r.trace, 'dynamodb', () => store.create(note, { max: MAX_NOTES }));
      if (!added) throw new Refusal(409, `Your team has ${MAX_NOTES.toLocaleString('en-US')} notes, the most it can keep. Delete some to add more.`);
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

    // Export comes in pages of Markdown, newest first, which the page joins into one file: one request never reads
    // more than the table's read cap allows in its 10 seconds, however many notes there are.
    ['GET', /^\/api\/export$/, 'export', async (r) => {
      const after = afterOf(r);
      const { notes, more } = await timed(r.trace, 'dynamodb', () => store.list(EXPORT_PAGE, { after, consistent: false }));
      return json(200, {
        markdown: `${after === null ? exportHeading({ team, at: now() }) : ''}${notes.map(exportNote).join('')}`,
        count: notes.length,
        next: more && notes.length ? notes[notes.length - 1].id : null,
      });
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
      method: METHODS.has(request.method) ? request.method : 'OTHER',
      status: out.status,
      ms,
      ...Object.fromEntries(Object.entries(trace).map(([k, v]) => [`${k}_ms`, Math.round(v)])),
      version,
      ...(out.failure ? { error: out.failure.name, detail: String(out.failure.message).slice(0, 300) } : {}),
    });
    // Each cookie goes in `cookies`, which API Gateway (and a function URL) sends as one Set-Cookie header each: a
    // header's value must be one string, so `headers` could carry only one.
    return {
      statusCode: out.status,
      headers: {
        ...baseHeaders(local),
        ...(out.page ? page.headers : { 'Cache-Control': 'no-store' }),
        'Server-Timing': timing,
        ...out.headers,
      },
      ...(out.cookies ? { cookies: out.cookies } : {}),
      isBase64Encoded: Boolean(out.base64),
      body: out.body ?? '',
    };
  }

  // networksRemembered is for tests: how many networks the wrong-code memory holds.
  return { handle, networksRemembered: () => wrong.size };
}

// ---- Requests ---------------------------------------------------------------------------------------------------

function json(status, value) {
  return { status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) };
}

/** The `after` a list or export page starts past: a note id, or null for the first page. */
function afterOf(request) {
  const after = new URLSearchParams(request.event?.rawQueryString ?? '').get('after');
  if (after !== null && !ID.test(after)) throw new Refusal(400, 'after must be a note id.');
  return after;
}

/**
 * The network a sign-in came from: an IPv4 address, or the first 64 bits of an IPv6 address, which is what one home or
 * office is given. Counting single IPv6 addresses would let one network send codes from billions of them.
 */
function networkOf(ip) {
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (v4 || !ip.includes(':')) return v4 ? v4[1] : ip;
  return `${groupsOf(ip).slice(0, 4).join(':')}::/64`;
}

/** The site an IPv6 sign-in came from: its first 48 bits, what one site or company is usually given. Null for IPv4. */
function siteOf(ip) {
  if (/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.test(ip) || !ip.includes(':')) return null;
  return `${groupsOf(ip).slice(0, 3).join(':')}::/48`;
}

/** An IPv6 address's eight groups, each without its leading zeros. */
function groupsOf(ip) {
  const [head, tail] = ip.toLowerCase().split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.map((g) => g.replace(/^0+(?=.)/, ''));
}

// API Gateway gives each cookie as one item of `cookies`, and says it joins several Cookie headers with commas: an item
// may hold more than one. No cookie value holds a comma or a semicolon (RFC 6265), so both split.
function cookieOf(event, name) {
  const all = [...(event?.cookies ?? []), String(event?.headers?.cookie ?? '')].flatMap((c) => String(c).split(/[;,]/));
  for (const c of all) {
    const at = c.indexOf('=');
    if (at > 0 && c.slice(0, at).trim() === name) return c.slice(at + 1).trim();
  }
  return null;
}

/**
 * Changes come only from this page. The cookie is SameSite=Strict, and a browser also says where a request came from:
 * Sec-Fetch-Site from every current browser, Origin from nearly all. Either one naming another site is refused.
 * `Origin: null` is let through: the page's own Referrer-Policy (no-referrer) can make a browser send it on the page's
 * own writes. From another site, current browsers send Sec-Fetch-Site with it, and SameSite=Strict keeps the cookie back.
 */
function crossSiteCheck(event) {
  const h = event?.headers ?? {};
  const site = h['sec-fetch-site'];
  if (site && site !== 'same-origin') throw new Refusal(403, 'Changes must come from the notes page itself.');
  const origin = h.origin;
  if (origin && origin !== 'null') {
    let host = null;
    try { host = new URL(origin).host; } catch { /* not a URL */ }
    // The page's own address: the Host header, or else the one API Gateway says it answered on.
    if (host !== (h.host ?? event?.requestContext?.domainName)) throw new Refusal(403, 'Changes must come from the notes page itself.');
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

// Line breaks and tabs stay; other control characters go, and half of an emoji on its own (which JSON can carry but is
// not text) becomes the replacement character. So every character is sent back as at most 4 bytes, or 2 for a quote
// mark, backslash, tab or line break, which deploy/cost.mjs relies on.
const clean = (text) => text.toWellFormed().replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');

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

// A transaction is also refused when a part was throttled, or when two people add or delete at the same moment (both
// change the count): the same "try again in a moment".
const BUSY_PARTS = ['ThrottlingError', 'ProvisionedThroughputExceeded', 'RequestLimitExceeded', 'TransactionConflict'];
const isThrottle = (err) => ['ProvisionedThroughputExceededException', 'ThrottlingException', 'RequestLimitExceeded', 'TooManyRequestsException'].includes(err?.name)
  || (err?.name === 'TransactionCanceledException' && (err.CancellationReasons ?? []).some((r) => BUSY_PARTS.includes(r?.Code)));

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

const utc = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
/** The export file's first lines. */
const exportHeading = ({ team, at }) => `# ${team}: shared notes\n\nExported ${utc(at)}, newest first.\n`;
/**
 * One note in the export file. Its text sits in a fenced block whose fence is longer than any run of its own
 * character in it, so nothing a note says becomes Markdown: no heading, link, image or HTML, and no fake note after
 * it. The fence is backticks or tildes, whichever is shorter: a note of 4,000 backticks then takes a fence of 3 tildes,
 * and the export stays within twice the bytes of the notes it read (deploy/cost.mjs). The name is escaped too.
 */
function exportNote(n) {
  const by = [n.author ? plainMarkdown(n.author) : 'No name', utc(n.created), n.updated !== n.created ? `edited ${utc(n.updated)}` : '', n.pinned ? 'pinned' : ''].filter(Boolean);
  const longest = (re) => Math.max(3, ...[...n.text.matchAll(re)].map((m) => m[0].length + 1));
  const [ticks, tildes] = [longest(/`+/g), longest(/~+/g)];
  const fence = ticks <= tildes ? '`'.repeat(ticks) : '~'.repeat(tildes);
  return `\n---\n\n**${by.join(' · ')}**\n\n${fence}text\n${n.text}\n${fence}\n`;
}
/** Text that Markdown shows as it is: each character that could start a link, an image, HTML or emphasis escaped. */
const plainMarkdown = (text) => text.replace(/[\\`*_{}[\]()#+\-.!|<>&~:@]/g, (c) => `\\${c}`);

// ---- The page ---------------------------------------------------------------------------------------------------

function readPage() {
  const read = (name) => fs.readFileSync(path.join(__dirname, 'page', name), 'utf8');
  return { html: read('index.html'), css: read('notes.css'), js: read('notes.js') };
}

const STYLE_TAG = '<link rel="stylesheet" href="notes.css">';
const SCRIPT_TAG = '<script src="notes.js" defer></script>';

/**
 * page/index.html links its stylesheet and script, so the files open in a browser as they are. Served, both are
 * inlined: one request loads the page, and the content policy allows exactly these two by their hashes. The page is
 * always sent compressed, a third of its size, whatever the request asks for: anyone can ask for it, and the
 * customer's AWS bill pays for every byte sent to the internet. Every browser reads gzip.
 */
function renderPage({ html, css, js }) {
  if (!html.includes(STYLE_TAG) || !html.includes(SCRIPT_TAG)) throw new Error('page/index.html must link notes.css and notes.js exactly once');
  const hash = (s) => `'sha256-${crypto.createHash('sha256').update(s).digest('base64')}'`;
  const body = html.replace(STYLE_TAG, () => `<style>${css}</style>`).replace(SCRIPT_TAG, () => `<script>${js}</script>`);
  return {
    html: body,
    gzip: zlib.gzipSync(body, { level: 9 }).toString('base64'),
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
    return { code: out.SecretString ?? '', version: out.VersionId ?? '' };
  };
}

/**
 * The notes in one DynamoDB table. Every note sits under the same partition key, sorted by id (oldest first), so one
 * query reads them newest first. A team's notes fit easily: a partition holds 10 GB. One more item, under its own
 * partition key, counts the notes: each add and delete changes it in the same transaction as the note.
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
  const COUNT = { pk: { S: 'count' }, sk: { S: 'notes' } };
  const count = (by, condition) => ({
    Update: {
      TableName: table,
      Key: COUNT,
      UpdateExpression: 'ADD #n :by',
      ExpressionAttributeNames: { '#n': 'n' },
      ExpressionAttributeValues: { ':by': { N: String(by) }, ...condition?.values },
      ...(condition ? { ConditionExpression: condition.expression } : {}),
    },
  });
  /** Which part of a cancelled transaction refused: the code of each, in order ('None' for a part that did not). */
  const refused = (err) => (err?.name === 'TransactionCanceledException' ? (err.CancellationReasons ?? []).map((r) => r?.Code) : []);

  return {
    // Newest first, from just after the note `after` when given. Export reads eventually consistent, at half the cost.
    async list(limit, { after = null, consistent = true } = {}) {
      const { db, client: c } = client();
      const notes = [];
      let start = after ? key(after) : undefined;
      do {
        const out = await c.send(new db.QueryCommand({
          TableName: table,
          KeyConditionExpression: '#pk = :pk',
          ExpressionAttributeNames: { '#pk': 'pk' },
          ExpressionAttributeValues: { ':pk': { S: 'notes' } },
          ScanIndexForward: false,
          ConsistentRead: consistent,
          Limit: Math.min(limit - notes.length, 1000),
          ExclusiveStartKey: start,
        }));
        notes.push(...(out.Items ?? []).map(toNote));
        start = out.LastEvaluatedKey;
      } while (start && notes.length < limit);
      return { notes, more: Boolean(start) };
    },
    // The note only if its id is new, and the count only while it is under `max`. False when the team has `max` notes.
    async create(note, { max }) {
      const { db, client: c } = client();
      try {
        await c.send(new db.TransactWriteItemsCommand({
          TransactItems: [
            {
              Put: {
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
              },
            },
            count(1, { expression: 'attribute_not_exists(#n) OR #n < :max', values: { ':max': { N: String(max) } } }),
          ],
        }));
        return true;
      } catch (err) {
        if (refused(err)[1] === 'ConditionalCheckFailed') return false;
        throw err;
      }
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
        await c.send(new db.TransactWriteItemsCommand({
          TransactItems: [
            { Delete: { TableName: table, Key: key(id), ConditionExpression: 'attribute_exists(sk)' } },
            count(-1),
          ],
        }));
        return true;
      } catch (err) {
        if (refused(err)[0] === 'ConditionalCheckFailed') return false;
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
exports.limits = { MAX_TEXT, MAX_AUTHOR, MAX_BODY_BYTES, MAX_NOTES, PAGE_SIZE, EXPORT_PAGE, SESSION_DAYS, CODE_CACHE_MS, REREAD_MS, MIN_CODE_LENGTH, WRONG_CODES, WRONG_CODES_SITE, WRONG_CODE_MS, MAX_ADDRESSES };
exports.networkOf = networkOf;
exports.siteOf = siteOf;
