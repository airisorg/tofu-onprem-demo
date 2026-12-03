// Runs Shared notes on this computer, with notes kept in memory: no AWS account needed.
//
//   npm start                              then open the address it prints and sign in as you@example.com
//   PORT=9000 NOTES_EMAIL=ada@example.com npm start
//
// The server is the same code that runs in Lambda (server.js); only the store and Cognito differ, and there is no AWS
// access portal for the panel's links to go through. Cognito is a stand-in here (localCognito) that keeps the one
// person who may sign in, and prints each sign-in code in this terminal where Cognito would email it. Its tokens are
// real JSON Web Tokens, signed with a key made at start, so the app checks them exactly as it checks Cognito's.
import { generateKeyPairSync, randomBytes, randomInt, randomUUID, sign } from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { createApp } = require('./server.js');

/** The store server.js uses, with notes in memory instead of DynamoDB. */
export function memoryStore() {
  const notes = new Map();
  const codes = new Map();
  const copy = (n) => ({ ...n });
  return {
    async list(limit, { after = null } = {}) {
      const all = [...notes.values()].sort((a, b) => (a.id < b.id ? 1 : -1)).filter((n) => after === null || n.id < after);
      return { notes: all.slice(0, limit).map(copy), more: all.length > limit };
    },
    async create(note, { max }) {
      if (notes.has(note.id)) throw Object.assign(new Error('exists'), { name: 'TransactionCanceledException' });
      if (notes.size >= max) return false;
      notes.set(note.id, copy(note));
      return true;
    },
    async update(id, changes, at) {
      const note = notes.get(id);
      if (!note) return null;
      Object.assign(note, changes, changes.text !== undefined ? { updated: at } : {});
      return copy(note);
    },
    async remove(id) {
      return notes.delete(id);
    },
    async countCode(hash, { day, max }) {
      const c = codes.get(hash);
      if (!c || c.day !== day) {
        codes.set(hash, { day, n: 1 });
        return true;
      }
      if (c.n >= max) return false;
      c.n += 1;
      return true;
    },
    async uncountCode(hash, { day }) {
      const c = codes.get(hash);
      if (!c || c.day !== day) return;
      if (c.n <= 1) codes.delete(hash);
      else c.n -= 1;
    },
    /** For tests: how many addresses the code counts hold. */
    codesKept: () => codes.size,
  };
}

// As the module's app client sets them: minutes a sign-in waits for its code, and minutes an access token lasts.
const STEP_MINUTES = 10;
const ACCESS_MINUTES = 60;
const b64url = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const fail = (name, message) => Object.assign(new Error(message), { name });
/** An address as Cognito shows where it sent a code: a***@e***. */
const masked = (email) => `${email[0]}***@${email.split('@')[1][0]}***`;

/**
 * A stand-in for the staff user pool and its app client, with the calls server.js makes (cognitoClient's shape) and
 * Cognito's own answers: an address with no sign-in is refused as Cognito refuses it when the app client hides who
 * exists (NotAuthorizedException), a wrong code is CodeMismatchException, and a sign-in step answered after the app
 * client's 10 minutes is NotAuthorizedException. `send` is where each code goes: this terminal, or a test's list.
 */
export function localCognito({
  region = 'us-east-2',
  poolId = 'us-east-2_LocalPool1',
  clientId = 'local0app0client0000000000',
  users = ['you@example.com'],
  now = () => Date.now(),
  send = () => {},
} = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomBytes(8).toString('hex');
  const issuer = `https://cognito-idp.${region}.amazonaws.com/${poolId}`;
  const people = new Map();
  const steps = new Map(); // Cognito's session for each sign-in waiting for its code
  const refreshes = new Map(); // each refresh token, and whose it is
  const add = (email) => people.set(email.toLowerCase(), { sub: randomUUID(), email: email.toLowerCase() });
  users.forEach(add);
  const bySub = (sub) => [...people.values()].find((p) => p.sub === sub);
  /** A token signed with this pool's key, with any claims a test gives. */
  const token = (claims, { key = privateKey, header = { kid, alg: 'RS256' } } = {}) => {
    const body = `${b64url(header)}.${b64url(claims)}`;
    return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
  };
  // An access token as Cognito makes them: its claims, from this pool, for this app client.
  const accessFor = (person) => {
    const iat = Math.floor(now() / 1000);
    return token({ sub: person.sub, iss: issuer, client_id: clientId, origin_jti: randomUUID(), event_id: randomUUID(), token_use: 'access', scope: 'aws.cognito.signin.user.admin', auth_time: iat, exp: iat + ACCESS_MINUTES * 60, iat, jti: randomUUID(), username: person.sub });
  };
  return {
    issuer,
    clientId,
    async startSignIn(email) {
      const person = people.get(email.toLowerCase());
      if (!person) throw fail('NotAuthorizedException', 'Incorrect username or password.');
      const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
      const session = randomBytes(96).toString('base64');
      steps.set(session, { sub: person.sub, code, at: now(), tries: 0 });
      send(person.email, code);
      return { session, username: person.sub, to: masked(person.email) };
    },
    async answerCode({ username, session, code }) {
      const step = steps.get(session);
      if (!step || step.sub !== username) throw fail('NotAuthorizedException', 'Invalid session for the user.');
      if (now() - step.at > STEP_MINUTES * 60_000) {
        steps.delete(session);
        throw fail('NotAuthorizedException', 'Invalid session for the user, session is expired.');
      }
      if (code !== step.code) {
        step.tries += 1;
        if (step.tries >= 3) steps.delete(session);
        throw fail('CodeMismatchException', 'Invalid code received for user');
      }
      steps.delete(session);
      const person = bySub(step.sub);
      if (!person) throw fail('UserNotFoundException', 'User does not exist.');
      const refresh = `${randomBytes(48).toString('base64url')}.${randomBytes(48).toString('base64url')}`;
      refreshes.set(refresh, person.sub);
      return { access: accessFor(person), refresh, expiresIn: ACCESS_MINUTES * 60 };
    },
    async refresh(refreshToken) {
      const person = bySub(refreshes.get(refreshToken));
      if (!person) throw fail('NotAuthorizedException', 'Invalid Refresh Token');
      return { access: accessFor(person), refresh: undefined, expiresIn: ACCESS_MINUTES * 60 };
    },
    async revoke(refreshToken) {
      refreshes.delete(refreshToken);
    },
    async keys() {
      return [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }];
    },
    // For tests: what an AWS admin changes in the pool, and tokens with chosen claims or keys.
    invite: add,
    removePerson: (email) => {
      const person = people.get(email.toLowerCase());
      people.delete(email.toLowerCase());
      for (const [t, sub] of refreshes) if (sub === person?.sub) refreshes.delete(t);
    },
    token,
    accessFor: (email) => accessFor(people.get(email.toLowerCase())),
    subOf: (email) => people.get(email.toLowerCase())?.sub,
  };
}

/** A Node request as the event API Gateway's HTTP API sends the function (payload format 2.0, the $default stage). */
function toEvent(req, body) {
  const url = new URL(req.url, 'http://localhost');
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : v]));
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: url.pathname,
    rawQueryString: url.search.slice(1),
    headers,
    cookies: headers.cookie ? headers.cookie.split(';').map((c) => c.trim()) : undefined,
    requestContext: {
      domainName: headers.host ?? 'localhost',
      http: { method: req.method, path: url.pathname, protocol: `HTTP/${req.httpVersion}`, sourceIp: req.socket.remoteAddress, userAgent: headers['user-agent'] ?? '' },
      routeKey: '$default',
      stage: '$default',
    },
    body: body.toString('base64'),
    isBase64Encoded: true,
  };
}

export function serve({ port = Number(process.env.PORT ?? 8787), email = process.env.NOTES_EMAIL ?? 'you@example.com', version = process.env.APP_VERSION ?? 'v2', log = console.log } = {}) {
  const app = createApp({
    env: { APP_VERSION: version, TEAM_NAME: process.env.TEAM_NAME ?? 'Our team' },
    store: memoryStore(),
    cognito: localCognito({ users: [email], send: (to, code) => log(`  Sign-in code for ${to}: ${code}  (Cognito emails it; here it prints)`) }),
    portal: async () => null, // no AWS access portal on this computer
    local: true,
  });
  const server = http.createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) req.destroy();
      else chunks.push(c);
    });
    req.on('end', async () => {
      let out;
      try {
        out = await app.handle(toEvent(req, Buffer.concat(chunks)), {});
      } catch {
        // A request Node takes but no URL parser reads (a path of "//", say) is answered, and the server keeps its notes.
        out = { statusCode: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Bad request' };
      }
      res.writeHead(out.statusCode, out.headers);
      res.end(out.isBase64Encoded ? Buffer.from(out.body, 'base64') : out.body);
    });
  });
  server.listen(port, '127.0.0.1', () => {
    const at = server.address().port;
    log(`Shared notes (${version}) is running on this computer, with notes kept in memory.`);
    log(`  Open:      http://localhost:${at}/`);
    log(`  Sign in as ${email}. Each code the page asks for prints here, where Cognito would email it.`);
  });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) serve();
