// Shared notes: a notes page for one team, running in the team's own AWS account.
//
// One Lambda function answers everything: the page (page/) and a small JSON API over one DynamoDB table. Staff sign in
// with their email: anyone with the page's address may. Cognito, in a user pool in the same account, emails them a
// one-time code, and the function swaps that code for Cognito's tokens. The page then sends the access token with each request, and the function checks it
// itself against the pool's public keys. Nothing here calls anything outside the account: DynamoDB and Cognito in its
// Region, and IAM Identity Center in any Region, for the AWS access portal the page's console links go through.
//
// Requests arrive as API Gateway's HTTP API sends them to a Lambda proxy integration, payload format 2.0, and each
// answer goes back in that format's shape: { statusCode, headers, isBase64Encoded, body }. A Lambda function URL uses
// the same format.
//
// In AWS this file runs as index.js with the page inlined (bundle.mjs). From source, `npm start` runs it with notes
// kept in memory and a stand-in for Cognito that prints the codes (local.mjs).
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PAGE = null; // bundle.mjs inlines page/ here; from source, readPage() reads the files

const MAX_BODY_BYTES = 16 * 1024;
const MAX_TEXT = 4000; // characters in one note
const MAX_AUTHOR = 60;
const MAX_NOTES = 5000; // notes a team can keep, so the table's size, and its bill, has a ceiling
const PAGE_SIZE = 50; // notes in one list answer: 50 of the longest notes are well under Lambda's 6 MB answer limit
const EXPORT_PAGE = 100; // notes in one export request: the page asks for pages until it has them all
// Sign-in codes one email address may ask for in one email day (below), and the seconds between two of them. A person
// needs about one a month: the page keeps them signed in for 30 days. Cognito also holds one address to 5 to 20 codes an
// hour, by its own reading of the risk (AWS's Cognito quotas page, read 2026-12-05).
const CODES_PER_DAY = 10;
const CODE_GAP_S = 60;
// Sign-in emails the whole page may send in one email day. Cognito sends them with its own email, which sends at most
// 50 a day for the AWS account and starts again at 09:00 UTC (AWS's Cognito quotas page, read 2026-12-05). The page
// counts its own a little under that, so it knows when they run out and when they come back, to the minute: Cognito
// says neither. Another user pool in the account spends from the same 50, so Cognito may still refuse first.
const EMAILS_PER_DAY = 45;
const DAY_STARTS_UTC_HOUR = 9;
const CODE_HOURS = 1; // a code works this long (Cognito's own, for the code it emails here)
const MAX_EMAIL = 254;
const MAX_TOKEN = 8192; // characters in an access or refresh token; Cognito's are about 1,000 and 1,800
const MAX_CHALLENGE = 400; // characters in the sign-in step the page hands back with the code
const KEYS_REREAD_MS = 5 * 60_000; // a token signed with a key this instance has not seen reads the keys again, at most this often
const CLOCK_SKEW_S = 60; // a token may say it was made up to a minute ahead of this clock
// The HTTP methods a log line names; any other is logged as OTHER, so a long made-up one cannot lengthen the line.
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const ID = /^[0-9a-z]{25}$/;

// What the page says when sign-in cannot go on.
const SIGN_IN = 'Sign in with your email.';
const WRONG_CODE = "That code doesn't match. Try again.";
const OLD_CODE = 'That code has expired.';
const USED_UP = 'Sign-in emails are used up for today.';
const TOO_MANY_TRIES = 'Too many tries. Wait an hour, then try again.';
const POOL_KEY = 'all'; // the whole page's count of emails, beside each address's (whose keys are 43-character hashes)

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

// Finding the AWS access portal (accessPortal): each call to IAM Identity Center gives up after this long, and there
// are at most three rounds of calls, so "where it runs" answers within about 5 seconds even when AWS does not.
const PORTAL_WAIT_MS = 1500;
// AWS's commercial Regions, where an organization may keep IAM Identity Center. The portal's address (awsapps.com) is
// theirs, so a function in another partition (AWS GovCloud, China) looks for none.
const PORTAL_REGIONS = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'ca-central-1', 'ca-west-1', 'mx-central-1', 'sa-east-1',
  'eu-west-1', 'eu-west-2', 'eu-west-3', 'eu-central-1', 'eu-central-2', 'eu-north-1', 'eu-south-1', 'eu-south-2',
  'af-south-1', 'il-central-1', 'me-south-1', 'me-central-1', 'ap-south-1', 'ap-south-2', 'ap-east-1', 'ap-east-2',
  'ap-southeast-1', 'ap-southeast-2', 'ap-southeast-3', 'ap-southeast-4', 'ap-southeast-5', 'ap-southeast-6',
  'ap-southeast-7', 'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3',
];

/** A failure the person can act on: the status code and the sentence the page shows. */
class Refusal extends Error {
  constructor(status, message, headers = {}, more = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
    this.more = more; // what else the page needs to show it: a reason, and when to try again
  }
}

/** The email day a moment falls in, named by the UTC date it starts on, and when it ends (at the next 09:00 UTC). */
function emailDay(at) {
  const day = new Date(at - DAY_STARTS_UTC_HOUR * 3_600_000).toISOString().slice(0, 10);
  return { day, ends: Date.parse(`${day}T00:00:00Z`) + (24 + DAY_STARTS_UTC_HOUR) * 3_600_000 };
}

/** The refusal when the day's sign-in emails are used up: the page shows when they come back, in its own time zone. */
function usedUp(ends, at) {
  return new Refusal(429, USED_UP, { 'Retry-After': String(Math.max(1, Math.ceil((ends - at) / 1000))) }, { reason: 'used-up', resetAt: new Date(ends).toISOString() });
}

/**
 * The app. Tests and local.mjs pass their own store, Cognito, access portal and clock; in AWS everything comes from the
 * environment the Terraform module sets (deploy/nuon/terraform).
 */
function createApp({
  env = process.env,
  now = () => Date.now(),
  log = (line) => console.log(JSON.stringify(line)),
  store = dynamoStore({ table: env.TABLE_NAME, region: env.AWS_REGION }),
  cognito = cognitoClient({ region: env.AWS_REGION, poolId: env.USER_POOL_ID, clientId: env.USER_POOL_CLIENT_ID }),
  portal = accessPortal({ region: env.AWS_REGION }),
  local = false,
} = {}) {
  const version = env.APP_VERSION || 'v1';
  const team = env.TEAM_NAME || 'Our team';
  const features = { search: version !== 'v1' }; // v2 adds search
  const page = renderPage(PAGE ?? readPage());
  const session = () => ({ team, version, features });
  const verify = accessVerifier({ issuer: cognito.issuer, clientId: cognito.clientId, keys: cognito.keys, now });

  // A request is signed in when it carries an access token from this pool's app client that has not expired.
  async function signedIn(request) {
    const m = /^Bearer (\S+)$/.exec(String(request.event?.headers?.authorization ?? ''));
    return Boolean(m && await verify(m[1], request.trace));
  }

  // ---- Routes ---------------------------------------------------------------------------------------------------

  const routes = [
    ['GET', /^\/$/, 'page', (r) => (acceptsGzip(r.event?.headers?.['accept-encoding'])
      ? { status: 200, page: true, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }, body: page.gzip, base64: true }
      : { status: 200, page: true, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' }, body: page.html })],
    ['GET', /^\/api\/health$/, 'health', () => json(200, { ok: true, version })],

    // Sign-in, step one: Cognito emails the address a code. Anyone may sign in, so an address new to the pool is signed
    // up first; the pool's sign-up trigger confirms it without an email of its own. Each code is one email, counted
    // twice before it goes: for the address (a cap a day, and a gap between two) and for the whole page (EMAILS_PER_DAY).
    // The page gets back the step to hand in with the code, the address as Cognito shows it (a***@e***), and when it may
    // ask for another.
    ['POST', /^\/api\/sign-in$/, 'sign-in', async (r) => {
      const { email } = fields(r.body, { email: 'string' }, { all: true });
      const address = emailOf(email);
      const key = crypto.createHash('sha256').update(address).digest('base64url'); // the table never holds the address
      const at = now();
      const { day, ends } = emailDay(at);
      if (!await timed(r.trace, 'dynamodb', () => store.countCode(key, { day, max: CODES_PER_DAY }))) {
        throw new Refusal(429, `That email has had ${CODES_PER_DAY} codes today. Use the newest one.`, { 'Retry-After': String(Math.max(1, Math.ceil((ends - at) / 1000))) }, { reason: 'address-day', resetAt: new Date(ends).toISOString() });
      }
      const wait = await timed(r.trace, 'dynamodb', () => store.waitCode(key, { at, gapMs: CODE_GAP_S * 1000 }));
      if (wait > 0) {
        await timed(r.trace, 'dynamodb', () => store.uncountCode(key, { day }));
        const s = Math.ceil(wait / 1000);
        throw new Refusal(429, `You can ask for another code in ${s} seconds.`, { 'Retry-After': String(s) }, { reason: 'wait', retryAt: new Date(at + wait).toISOString() });
      }
      if (!await timed(r.trace, 'dynamodb', () => store.countCode(POOL_KEY, { day, max: EMAILS_PER_DAY }))) {
        await timed(r.trace, 'dynamodb', () => store.uncountCode(key, { day }));
        throw usedUp(ends, at);
      }
      try {
        await timed(r.trace, 'cognito', () => cognito.signUp(address));
        await timed(r.trace, 'cognito', () => cognito.sendCode(address));
      } catch (err) {
        // No code went out, so none is counted.
        await timed(r.trace, 'dynamodb', () => store.uncountCode(key, { day }));
        await timed(r.trace, 'dynamodb', () => store.uncountCode(POOL_KEY, { day }));
        if (err?.name === 'LimitExceededException') {
          // Cognito's own email is used up for the account (another user pool may share it): the page's count says so
          // too, until the day ends. Any other limit is this address's, an hour long.
          if (/daily|email limit/i.test(String(err.message))) {
            await timed(r.trace, 'dynamodb', () => store.fillCode(POOL_KEY, { day, max: EMAILS_PER_DAY }));
            throw usedUp(ends, at);
          }
          throw new Refusal(429, TOO_MANY_TRIES, { 'Retry-After': '3600' }, { reason: 'tries' });
        }
        throw err;
      }
      return json(200, { challenge: packChallenge(address), to: maskEmail(address), retryAt: new Date(at + CODE_GAP_S * 1000).toISOString(), hours: CODE_HOURS });
    }],
    // Step two: the code. Cognito checks it and answers with tokens; the page keeps them and sends the access token
    // with each request. The answer is the session the page shows, as GET /api/session gives it, with the tokens.
    ['POST', /^\/api\/session$/, 'session-start', async (r) => {
      const input = fields(r.body, { challenge: 'string', code: 'string' }, { all: true });
      const address = unpackChallenge(input.challenge);
      const code = input.code.replace(/\s+/g, '');
      if (!/^[0-9]{6,8}$/.test(code)) throw new Refusal(400, 'Enter the code from the email: 6 digits.');
      if (!address) throw new Refusal(401, OLD_CODE, {}, { reason: 'expired' });
      let tokens;
      try {
        tokens = await timed(r.trace, 'cognito', () => cognito.answerCode({ email: address, code }));
      } catch (err) {
        if (err?.name === 'CodeMismatchException') throw new Refusal(401, WRONG_CODE, {}, { reason: 'wrong' });
        if (['ExpiredCodeException', 'NotAuthorizedException', 'UserNotFoundException'].includes(err?.name)) throw new Refusal(401, OLD_CODE, {}, { reason: 'expired' });
        if (err?.name === 'LimitExceededException') throw new Refusal(429, TOO_MANY_TRIES, { 'Retry-After': '3600' }, { reason: 'tries' });
        throw err;
      }
      return json(200, { ...session(), tokens: { access: tokens.access, refresh: tokens.refresh, expiresIn: tokens.expiresIn } });
    }],
    // A new access token for the refresh token the page keeps (30 days), so nobody types a code every hour.
    ['POST', /^\/api\/session\/refresh$/, 'refresh', async (r) => {
      const { refresh } = fields(r.body, { refresh: 'string' }, { all: true });
      if (!tokenShaped(refresh)) throw new Refusal(401, SIGN_IN);
      let tokens;
      try {
        tokens = await timed(r.trace, 'cognito', () => cognito.refresh(refresh));
      } catch (err) {
        if (['NotAuthorizedException', 'UserNotFoundException'].includes(err?.name)) throw new Refusal(401, SIGN_IN);
        throw err;
      }
      return json(200, { ...session(), tokens: { access: tokens.access, expiresIn: tokens.expiresIn } });
    }],
    // Signing out revokes the refresh token in Cognito, and the page forgets both tokens. An access token already
    // handed out still opens the notes until it expires, within the hour.
    ['POST', /^\/api\/sign-out$/, 'sign-out', async (r) => {
      const { refresh } = fields(r.body, { refresh: 'string' }, { all: true });
      if (tokenShaped(refresh)) {
        try {
          await timed(r.trace, 'cognito', () => cognito.revoke(refresh));
        } catch (err) {
          // A token Cognito no longer takes is as good as revoked.
          if (!['UnauthorizedException', 'UnsupportedTokenTypeException', 'InvalidParameterException'].includes(err?.name)) throw err;
        }
      }
      return { status: 204 };
    }],
    ['GET', /^\/api\/session$/, 'session', () => json(200, session()), { auth: true }],

    // The notes come in pages, newest first, the page asking for the next with `after`, as export does. The first page
    // carries the notes' version, also as its ETag. The page asks again every few seconds with that version in
    // If-None-Match, and while nothing has changed the answer is 304 with no body, for one read of one small item.
    // The version is read before the notes and the notes then read consistently, so they are at least as new as the
    // version they go out with: an answer can never pair a new version with old notes, which would hide that change.
    // Later pages are read at half the cost (eventually consistent): the page shows a note it adds or changes from that
    // request's own answer, so it never waits for a read to catch up.
    ['GET', /^\/api\/notes$/, 'list', async (r) => {
      const after = afterOf(r);
      const version = after === null ? String(await timed(r.trace, 'dynamodb', () => store.version())) : null;
      const etag = version === null ? null : `"${version}"`;
      if (etag && ifNoneMatch(r.event).includes(etag)) return { status: 304, headers: { ETag: etag } };
      const { notes, more } = await timed(r.trace, 'dynamodb', () => store.list(PAGE_SIZE, { after, consistent: after === null }));
      const out = json(200, { notes: notes.map(shown), next: more && notes.length ? notes[notes.length - 1].id : null, ...(version === null ? {} : { version }) });
      return etag ? { ...out, headers: { ...out.headers, ETag: etag } } : out;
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
    // Where it runs, for the page's AWS panel. The access portal comes from AWS for the account the function runs in,
    // never from the request: the page's console links go through it.
    ['GET', /^\/api\/where$/, 'where', async (r) => {
      const here = where(env, r.context, local, version);
      if (!local) here.portal = await timed(r.trace, 'sso', () => portal(here.account));
      return json(200, here);
    }, { auth: true }],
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
      if (route.opts.auth && !(await signedIn(request))) throw new Refusal(401, SIGN_IN);
      if (method === 'POST' || method === 'PATCH') request.body = jsonBody(request.event);
      return { route: route.name, ...(await route.run(request, ...route.hit.slice(1))) };
    } catch (err) {
      return { route: route.name, ...refusal(err) };
    }
  }

  function refusal(err) {
    if (err instanceof Refusal) return { ...json(err.status, { error: err.message, ...err.more }), headers: { 'Content-Type': 'application/json', ...err.headers } };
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
    // One line per request: what was asked and how long each part took. Never a note, a name, an email address, a
    // code or a token: an error's own words are kept only with those taken out.
    log({
      route: out.route,
      method: METHODS.has(request.method) ? request.method : 'OTHER',
      status: out.status,
      ms,
      ...Object.fromEntries(Object.entries(trace).map(([k, v]) => [`${k}_ms`, Math.round(v)])),
      version,
      ...(out.failure ? { error: String(out.failure.name).slice(0, 60), detail: scrub(String(out.failure.message)).slice(0, 300) } : {}),
    });
    return {
      statusCode: out.status,
      headers: {
        ...baseHeaders(local),
        ...(out.page ? page.headers : { 'Cache-Control': 'no-store' }),
        'Server-Timing': timing,
        ...out.headers,
      },
      isBase64Encoded: Boolean(out.base64),
      body: out.body ?? '',
    };
  }

  return { handle };
}

// ---- Sign-in ----------------------------------------------------------------------------------------------------

/** An address as Cognito keeps it: trimmed and in lower case (the pool ignores case). */
function emailOf(value) {
  const address = value.trim().toLowerCase();
  if (address.length > MAX_EMAIL || !/^[^\s@]+@[^\s@]+$/.test(address)) throw new Refusal(400, 'Enter your email address, such as name@example.com.');
  return address;
}

/** The address as Cognito shows where it sent a code: the first letter of each side, a***@e***. */
function maskEmail(address) {
  const at = address.lastIndexOf('@');
  return `${address[0]}***@${address[at + 1]}***`;
}

/** The sign-in step the page hands back with the code: the address the code went to, in one opaque value. */
const packChallenge = (address) => Buffer.from(JSON.stringify({ e: address })).toString('base64url');
function unpackChallenge(text) {
  if (text.length > MAX_CHALLENGE || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  try {
    const { e } = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    return typeof e === 'string' ? emailOf(e) : null;
  } catch {
    return null;
  }
}

const tokenShaped = (text) => text.length <= MAX_TOKEN && /^[A-Za-z0-9_.+/=-]+$/.test(text);

/**
 * Checks Cognito access tokens the way AWS says to: a JSON Web Token signed with RS256 by one of the pool's keys, from
 * the pool's own issuer, made for this app client as an access token, and not expired. Node's own crypto does the
 * work, so the function carries no library. The keys come from the pool's public address once per instance, and again
 * at most every few minutes when a token names a key this instance has not seen: Cognito may add one.
 */
function accessVerifier({ issuer, clientId, keys, now = () => Date.now() }) {
  let known = new Map();
  let readAt = -Infinity;
  async function keyFor(kid, trace) {
    if (!known.has(kid) && now() - readAt >= KEYS_REREAD_MS) {
      readAt = now();
      const jwks = await timed(trace, 'cognito', keys);
      known = new Map();
      for (const jwk of Array.isArray(jwks) ? jwks : []) {
        if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string' || (jwk.use && jwk.use !== 'sig') || (jwk.alg && jwk.alg !== 'RS256')) continue;
        try { known.set(jwk.kid, crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' })); } catch { /* not a key */ }
      }
    }
    return known.get(kid) ?? null;
  }
  const part = (text) => { try { return JSON.parse(Buffer.from(text, 'base64url').toString('utf8')); } catch { return null; } };
  return async (token, trace = {}) => {
    if (typeof token !== 'string' || token.length > MAX_TOKEN) return null;
    const pieces = token.split('.');
    if (pieces.length !== 3 || pieces.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
    const [header, claims] = [part(pieces[0]), part(pieces[1])];
    if (header?.alg !== 'RS256' || typeof header.kid !== 'string' || !claims || typeof claims !== 'object') return null;
    const key = await keyFor(header.kid, trace);
    if (!key) return null;
    let signed = false;
    try { signed = crypto.verify('RSA-SHA256', Buffer.from(`${pieces[0]}.${pieces[1]}`), key, Buffer.from(pieces[2], 'base64url')); } catch { /* malformed */ }
    const at = now() / 1000;
    const fresh = Number.isFinite(claims.exp) && claims.exp > at && Number.isFinite(claims.iat) && claims.iat <= at + CLOCK_SKEW_S;
    return signed && fresh && claims.iss === issuer && claims.token_use === 'access' && claims.client_id === clientId ? claims : null;
  };
}

/** Error words with anything that could be an address, a code or a token taken out, for the log. */
const scrub = (text) => text.replace(/[^\s@'"]+@[^\s'"]+/g, '<address>').replace(/[A-Za-z0-9_+/=.-]{20,}/g, '<token>').replace(/\d{4,}/g, '<digits>');

// ---- Requests ---------------------------------------------------------------------------------------------------

function json(status, value) {
  return { status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) };
}

/** The versions a request's If-None-Match names, each as its quoted tag ("12"); a weak tag (W/"12") counts as the same. */
function ifNoneMatch(event) {
  const value = String(event?.headers?.['if-none-match'] ?? '').slice(0, 200);
  return value.split(',').map((t) => t.trim().replace(/^W\//, '')).filter(Boolean);
}

/** The `after` a list or export page starts past: a note id, or null for the first page. */
function afterOf(request) {
  const after = new URLSearchParams(request.event?.rawQueryString ?? '').get('after');
  if (after !== null && !ID.test(after)) throw new Refusal(400, 'after must be a note id.');
  return after;
}

/**
 * Changes come only from this page. A browser says where a request came from: Sec-Fetch-Site from every current
 * browser, Origin from nearly all. Either one naming another site is refused. `Origin: null` is let through: the page's
 * own Referrer-Policy (no-referrer) can make a browser send it on the page's own writes. Another site's page could not
 * sign its requests in anyway: the access token travels in a header that only this page's script sets.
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

/** The body's fields, each of the type given, and nothing else; with `all`, each one must be there. */
function fields(body, types, { all = false } = {}) {
  const out = {};
  for (const [key, value] of Object.entries(body ?? {})) {
    if (!Object.hasOwn(types, key)) throw new Refusal(400, `Unknown field: ${key.slice(0, 40)}.`);
    if (typeof value !== types[key]) throw new Refusal(400, `${key} must be a ${types[key]}.`);
    out[key] = value;
  }
  for (const key of all ? Object.keys(types) : []) if (!Object.hasOwn(out, key)) throw new Refusal(400, `Send ${key}.`);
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
    userPool: env.USER_POOL_ID ?? '',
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

/**
 * The page's script without the lines that are only a comment. They explain the source, and they were a tenth of the
 * page's compressed bytes, which the customer pays to send (ANSWER_BYTES caps any one answer). Such a line can be part
 * of a string only inside a template literal; server.test.mjs checks that none is.
 */
const withoutCommentLines = (js) => js.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');

const STYLE_TAG = '<link rel="stylesheet" href="notes.css">';
const SCRIPT_TAG = '<script src="notes.js" defer></script>';

/**
 * page/index.html links its stylesheet and script, so the files open in a browser as they are. Served, both are
 * inlined: one request loads the page, and the content policy allows exactly these two by their hashes. The page is
 * sent compressed, a third of its size, to every client that says it reads gzip (every browser does): the customer's AWS
 * bill pays for every byte sent to the internet. A client that does not say so (a plain curl) gets it as it is.
 */
/**
 * Whether an Accept-Encoding header takes gzip: gzip (or x-gzip) or * listed with a weight above 0, and gzip not refused
 * by name. No header takes nothing compressed.
 */
function acceptsGzip(header) {
  const ways = new Map();
  for (const part of String(header ?? '').toLowerCase().split(',').slice(0, 20)) {
    const [name, ...params] = part.trim().split(';').map((x) => x.trim());
    if (!name) continue;
    const q = params.find((p) => p.startsWith('q='));
    ways.set(name === 'x-gzip' ? 'gzip' : name, q ? Number(q.slice(2)) || 0 : 1);
  }
  if (ways.has('gzip')) return ways.get('gzip') > 0;
  return (ways.get('*') ?? 0) > 0;
}

function renderPage({ html, css, js: source }) {
  if (!html.includes(STYLE_TAG) || !html.includes(SCRIPT_TAG)) throw new Error('page/index.html must link notes.css and notes.js exactly once');
  const js = withoutCommentLines(source);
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

/**
 * The user pool, through its app client. Every call here is one of Cognito's public calls, which take no AWS permission
 * (Cognito reads no IAM policy for them), so the function's role holds none for Cognito. The pool's keys are public too,
 * at the issuer's own address.
 *
 * Cognito's own email (the pool sends no email through SES) cannot send its sign-in codes (EMAIL_OTP), but it can send
 * the code of a password reset. So that code is the sign-in code here: nobody ever knows a password. Sign-up gives a new
 * address a password nobody keeps, and the pool's sign-up trigger confirms it. Each code is a reset (ForgotPassword);
 * the pool's message trigger words its email as a sign-in code. The code then sets another password nobody keeps
 * (ConfirmForgotPassword), and the function signs in with it at once, in the same request, for the tokens.
 */
function cognitoClient({ region, poolId, clientId, load = () => require('@aws-sdk/client-cognito-identity-provider'), fetchKeys = getKeys }) {
  let sdk = null;
  const client = () => {
    if (!sdk) {
      const c = load();
      sdk = { c, client: new c.CognitoIdentityProviderClient({ region }) };
    }
    return sdk;
  };
  const issuer = `https://cognito-idp.${region}.amazonaws.com/${poolId}`;
  const tokens = (out) => {
    const a = out?.AuthenticationResult;
    // Anything but tokens (another challenge) means this sign-in cannot finish with a code.
    if (!a?.AccessToken) throw Object.assign(new Error(`Cognito asked for ${out?.ChallengeName ?? 'nothing'}, not a code`), { name: 'NotAuthorizedException' });
    return { access: a.AccessToken, refresh: a.RefreshToken, expiresIn: a.ExpiresIn };
  };
  return {
    issuer,
    clientId,
    // A new address joins the pool; one already in it is left as it is.
    async signUp(email) {
      const { c, client: cl } = client();
      try {
        await cl.send(new c.SignUpCommand({ ClientId: clientId, Username: email, Password: unusablePassword(), UserAttributes: [{ Name: 'email', Value: email }] }));
      } catch (err) {
        if (err?.name !== 'UsernameExistsException') throw err;
      }
    },
    // Cognito emails the address a code, from its own sender.
    async sendCode(email) {
      const { c, client: cl } = client();
      await cl.send(new c.ForgotPasswordCommand({ ClientId: clientId, Username: email }));
    },
    // The code, then a sign-in with the password it set, which is forgotten as soon as the tokens come back.
    async answerCode({ email, code }) {
      const { c, client: cl } = client();
      const password = unusablePassword();
      await cl.send(new c.ConfirmForgotPasswordCommand({ ClientId: clientId, Username: email, ConfirmationCode: code, Password: password }));
      return tokens(await cl.send(new c.InitiateAuthCommand({ AuthFlow: 'USER_AUTH', ClientId: clientId, AuthParameters: { USERNAME: email, PREFERRED_CHALLENGE: 'PASSWORD', PASSWORD: password } })));
    },
    async refresh(refreshToken) {
      const { c, client: cl } = client();
      return tokens(await cl.send(new c.InitiateAuthCommand({ AuthFlow: 'REFRESH_TOKEN_AUTH', ClientId: clientId, AuthParameters: { REFRESH_TOKEN: refreshToken } })));
    },
    async revoke(refreshToken) {
      const { c, client: cl } = client();
      await cl.send(new c.RevokeTokenCommand({ ClientId: clientId, Token: refreshToken }));
    },
    keys: () => fetchKeys(`${issuer}/.well-known/jwks.json`),
  };
}

/**
 * A password nobody keeps: 32 random bytes, then one of each kind of character Cognito's default password policy asks
 * for. It lives only inside one request.
 */
const unusablePassword = () => `${crypto.randomBytes(32).toString('base64url')}Aa1!`;

/** The pool's public keys (JWKS), within 3 seconds. */
async function getKeys(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`the user pool's keys answered ${res.status}`);
  return (await res.json())?.keys ?? [];
}

/**
 * The AWS access portal of the organization this account belongs to (IAM Identity Center), such as
 * https://d-1234567890.awsapps.com/start. A console link through it signs in to this account first; a console link
 * alone opens in whichever account the browser is signed in to. IAM Identity Center's ListInstances answers in each
 * Region with the instances kept there: the function's own Region is asked first, then us-east-1, then every other at
 * once; a Region missing from that list still asks itself and us-east-1, and another partition asks none. Only the
 * organization's instance counts: one this account owns itself (an account instance) cannot sign in to any AWS account,
 * and two different portals name neither. The answer comes from AWS alone and is never logged. A portal found, or none
 * when every Region answered, is kept for the life of the function's instance; when a Region did not answer in time,
 * the lookup runs again after PORTAL_RETRY_MS. Null keeps the page's plain console links.
 */
function accessPortal({ region, load = () => require('@aws-sdk/client-sso-admin'), waitMs = PORTAL_WAIT_MS, regions = PORTAL_REGIONS, now = Date.now }) {
  // One Region's answer: the organization portals it lists, or late when it did not answer in time.
  async function inRegion(sdk, where, account) {
    try {
      const client = new sdk.SSOAdminClient({ region: where });
      const out = await within(waitMs, (signal) => client.send(new sdk.ListInstancesCommand({}), { abortSignal: signal }));
      if (!out) return { late: true };
      return { portals: (out.Instances ?? []).filter((i) => i?.Status === 'ACTIVE' && /^\d{12}$/.test(i.OwnerAccountId ?? '')
        && i.OwnerAccountId !== account && /^d-[0-9a-f]{10}$/.test(i.IdentityStoreId ?? '')).map((i) => `https://${i.IdentityStoreId}.awsapps.com/start`) };
    } catch {
      return { portals: [] }; // no permission there, or a Region this account has not turned on
    }
  }
  async function lookup(account) {
    if (!region || OTHER_PARTITION.test(region)) return { portal: null };
    let sdk;
    try { sdk = load(); } catch { return { portal: null }; } // from source there is no AWS SDK, and no portal
    const asked = new Set();
    let late = false;
    for (const round of [[region], ['us-east-1'], regions]) {
      const fresh = round.filter((r) => !asked.has(r));
      fresh.forEach((r) => asked.add(r));
      const answers = await Promise.all(fresh.map((r) => inRegion(sdk, r, account)));
      late ||= answers.some((a) => a.late);
      const found = new Set(answers.flatMap((a) => a.portals ?? []));
      if (found.size === 1) return { portal: [...found][0] };
      if (found.size > 1) return { portal: null }; // two different portals: name neither
    }
    return { portal: null, late };
  }
  // A found portal, or none found with every Region answering, is kept for the instance's life; none found while a
  // Region did not answer in time is asked again after PORTAL_RETRY_MS.
  let kept = null;
  return async (account) => {
    if (!/^\d{12}$/.test(account ?? '')) return null;
    if (kept?.late && now() - kept.at >= PORTAL_RETRY_MS) kept = null;
    if (!kept) {
      const entry = { at: now(), late: false };
      entry.answer = lookup(account).then((a) => { entry.late = Boolean(a.late); return a.portal; });
      kept = entry;
    }
    return kept.answer;
  };
}
// Regions of AWS's other partitions (GovCloud, China, the isolated ones, the European Sovereign Cloud): their portals are
// not at awsapps.com.
const OTHER_PARTITION = /^(us-gov|cn|us-iso[a-z]*|eu-iso[a-z]*|eusc)-/;
const PORTAL_RETRY_MS = 10 * 60_000;

/** What `call` answers within `ms`, or null: once the time is up, the call is cancelled and not waited for. */
async function within(ms, call) {
  const abort = new AbortController();
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => { resolve(null); abort.abort(); }, ms); });
  try {
    return await Promise.race([call(abort.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The notes in one DynamoDB table. Every note sits under the same partition key, sorted by id (oldest first), so one
 * query reads them newest first. A team's notes fit easily: a partition holds 10 GB. One more item, under its own
 * partition key, counts the notes: each add and delete changes it in the same transaction as the note. It also keeps
 * the notes' version, which every add, change and delete moves on by one. Under a third
 * key, one item for each address that asked for sign-in codes today counts them; it holds a hash of the address, not
 * the address.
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
  // The same item keeps the notes' version (v): one more for each add, change and delete, so the page can ask whether
  // anything changed by reading this one small item (version).
  const count = (by, condition) => ({
    Update: {
      TableName: table,
      Key: COUNT,
      UpdateExpression: 'ADD #n :by, #v :one',
      ExpressionAttributeNames: { '#n': 'n', '#v': 'v' },
      ExpressionAttributeValues: { ':by': { N: String(by) }, ':one': { N: '1' }, ...condition?.values },
      ...(condition ? { ConditionExpression: condition.expression } : {}),
    },
  });
  /** Which part of a cancelled transaction refused: the code of each, in order ('None' for a part that did not). */
  const refused = (err) => (err?.name === 'TransactionCanceledException' ? (err.CancellationReasons ?? []).map((r) => r?.Code) : []);
  const codes = (hash) => ({ pk: { S: 'codes' }, sk: { S: hash } });
  const CODE_NAMES = { '#n': 'n', '#day': 'day' };
  /** One conditional write that may be refused: true when it was made. */
  const tried = async (command) => {
    try {
      await client().client.send(command);
      return true;
    } catch (err) {
      if (gone(err)) return false;
      throw err;
    }
  };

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
        // The version moves after the note has changed, never before: a page that sees the new version then reads
        // the changed note.
        await c.send(new db.UpdateItemCommand({
          TableName: table,
          Key: COUNT,
          UpdateExpression: 'ADD #v :one',
          ExpressionAttributeNames: { '#v': 'v' },
          ExpressionAttributeValues: { ':one': { N: '1' } },
        }));
        return toNote(out.Attributes);
      } catch (err) {
        if (gone(err)) return null;
        throw err;
      }
    },
    // The notes' version: 0 before the first note. Eventually consistent, as one small item: half a read unit. A
    // version read a moment late only means the page sees the change at its next ask.
    async version() {
      const { db, client: c } = client();
      const out = await c.send(new db.QueryCommand({
        TableName: table,
        KeyConditionExpression: '#pk = :pk AND #sk = :sk',
        ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk', '#v': 'v' },
        ExpressionAttributeValues: { ':pk': COUNT.pk, ':sk': COUNT.sk },
        ProjectionExpression: '#v',
        ConsistentRead: false,
        Limit: 1,
      }));
      return Number(out.Items?.[0]?.v?.N ?? 0);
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
    // One more sign-in code for an address today, unless it has had `max`: true when counted. Each write is
    // conditional, so two at once can never both take the last one. A first code on a new day starts the count again;
    // two firsts at once both end up counted, one by the second try.
    async countCode(hash, { day, max }) {
      const { db } = client();
      const more = () => tried(new db.UpdateItemCommand({
        TableName: table,
        Key: codes(hash),
        UpdateExpression: 'ADD #n :one',
        ConditionExpression: '#day = :day AND #n < :max',
        ExpressionAttributeNames: CODE_NAMES,
        ExpressionAttributeValues: { ':one': { N: '1' }, ':day': { S: day }, ':max': { N: String(max) } },
      }));
      const first = () => tried(new db.UpdateItemCommand({
        TableName: table,
        Key: codes(hash),
        UpdateExpression: 'SET #day = :day, #n = :one',
        ConditionExpression: 'attribute_not_exists(sk) OR #day <> :day',
        ExpressionAttributeNames: CODE_NAMES,
        ExpressionAttributeValues: { ':one': { N: '1' }, ':day': { S: day } },
      }));
      return (await more()) || (await first()) || more();
    },
    // The gap between two codes for one address: 0 when this one may go (and its time is kept), or how many
    // milliseconds are left. It is kept on the address's count of the day, made just before.
    async waitCode(hash, { at, gapMs }) {
      const { db, client: c } = client();
      try {
        await c.send(new db.UpdateItemCommand({
          TableName: table,
          Key: codes(hash),
          UpdateExpression: 'SET #at = :at',
          ConditionExpression: 'attribute_not_exists(#at) OR #at <= :since',
          ExpressionAttributeNames: { '#at': 'at' },
          ExpressionAttributeValues: { ':at': { N: String(at) }, ':since': { N: String(at - gapMs) } },
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }));
        return 0;
      } catch (err) {
        if (!gone(err)) throw err;
        return Math.max(1, Number(err.Item?.at?.N ?? at) + gapMs - at);
      }
    },
    // When the address's last code was counted (waitCode), or null: the pool's triggers read it. Read strongly
    // consistent, since it was written a moment ago.
    async codeAt(hash) {
      const { db, client: c } = client();
      const out = await c.send(new db.QueryCommand({
        TableName: table,
        KeyConditionExpression: '#pk = :pk AND #sk = :sk',
        ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
        ExpressionAttributeValues: { ':pk': { S: 'codes' }, ':sk': { S: hash } },
        ConsistentRead: true,
        Limit: 1,
      }));
      const at = out.Items?.[0]?.at?.N;
      return at === undefined ? null : Number(at);
    },
    // The count at its cap for the rest of the day: Cognito said its own emails are used up.
    async fillCode(hash, { day, max }) {
      const { db, client: c } = client();
      await c.send(new db.UpdateItemCommand({
        TableName: table,
        Key: codes(hash),
        UpdateExpression: 'SET #day = :day, #n = :max',
        ExpressionAttributeNames: CODE_NAMES,
        ExpressionAttributeValues: { ':day': { S: day }, ':max': { N: String(max) } },
      }));
    },
    // Takes back a count when no code went out. The item goes with the last one, so it leaves nothing in the table.
    async uncountCode(hash, { day }) {
      const { db } = client();
      const values = { ':one': { N: '1' }, ':day': { S: day } };
      if (await tried(new db.DeleteItemCommand({ TableName: table, Key: codes(hash), ConditionExpression: '#day = :day AND #n = :one', ExpressionAttributeNames: CODE_NAMES, ExpressionAttributeValues: values }))) return;
      await tried(new db.UpdateItemCommand({
        TableName: table,
        Key: codes(hash),
        UpdateExpression: 'ADD #n :less',
        ConditionExpression: '#day = :day AND #n > :one',
        ExpressionAttributeNames: CODE_NAMES,
        ExpressionAttributeValues: { ...values, ':less': { N: '-1' } },
      }));
    },
  };
}

// ---- Lambda -------------------------------------------------------------------------------------------------------

// ---- The user pool's triggers -------------------------------------------------------------------------------------

/**
 * The pool's two Lambda triggers, run by a function of their own (the module's `triggers`) from this same file.
 * Sign-up (PreSignUp_SignUp): a new address is confirmed at once, its email marked as verified, and Cognito sends no
 * email of its own; the sign-in code that follows proves the address. The code's email (CustomMessage_ForgotPassword)
 * reads as a sign-in code. Any other event passes as Cognito sent it.
 *
 * Both go ahead only for an address the app counted a moment ago (its code's time, kept by waitCode). The app client's
 * calls are public, so without this anyone could sign up addresses, or have Cognito email codes, straight through
 * Cognito, past the app's caps. A refusal here stops the call: Cognito sends nothing.
 */
const TRIGGER_WINDOW_MS = 2 * 60_000;
function createTrigger({ store, now = () => Date.now() }) {
  async function counted(event) {
    const email = String(event?.request?.userAttributes?.email ?? '').trim().toLowerCase();
    const at = email ? await store.codeAt(crypto.createHash('sha256').update(email).digest('base64url')) : null;
    if (!(at !== null && at <= now() + 5_000 && now() - at <= TRIGGER_WINDOW_MS)) throw new Error('Sign-in goes through the notes page.');
  }
  return async (event) => {
    const source = event?.triggerSource;
    if (source === 'PreSignUp_SignUp') {
      await counted(event);
      event.response = { ...event.response, autoConfirmUser: true, autoVerifyEmail: true };
    } else if (source === 'CustomMessage_ForgotPassword') {
      await counted(event);
      event.response = { ...event.response, ...codeEmail(event.request?.codeParameter ?? '{####}') };
    }
    return event;
  };
}

/** The sign-in code's email: the code, and how long it works. `code` is Cognito's placeholder, which it fills in. */
function codeEmail(code) {
  return {
    emailSubject: 'Your Shared Notes sign-in code',
    emailMessage: `<p>Your sign-in code:</p><p style="font-size:24px;font-weight:600;letter-spacing:2px">${code}</p><p>It works for ${CODE_HOURS} hour.</p>`,
  };
}

let app = null;
let onTrigger = null;
exports.handler = (event, context) => (app ??= createApp()).handle(event, context);
exports.trigger = (event) => (onTrigger ??= createTrigger({ store: dynamoStore({ table: process.env.TABLE_NAME, region: process.env.AWS_REGION }) }))(event);
exports.createTrigger = createTrigger;
exports.codeEmail = codeEmail;
exports.emailDay = emailDay;
exports.createApp = createApp;
exports.dynamoStore = dynamoStore;
exports.cognitoClient = cognitoClient;
exports.accessVerifier = accessVerifier;
exports.accessPortal = accessPortal;
exports.PORTAL_REGIONS = PORTAL_REGIONS;
exports.limits = { MAX_TEXT, MAX_AUTHOR, MAX_BODY_BYTES, MAX_NOTES, PAGE_SIZE, EXPORT_PAGE, CODES_PER_DAY, CODE_GAP_S, EMAILS_PER_DAY, DAY_STARTS_UTC_HOUR, CODE_HOURS, MAX_EMAIL, MAX_TOKEN, KEYS_REREAD_MS, CLOCK_SKEW_S, PORTAL_WAIT_MS };
