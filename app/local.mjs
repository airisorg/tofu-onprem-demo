// Runs Shared notes on this computer, with notes kept in memory: no AWS account needed.
//
//   npm start            then open the invite link it prints
//   PORT=9000 npm start
//
// The server is the same code that runs in Lambda (server.js); only the store, the team code and the cookie's
// Secure flag differ, because http://localhost is not https.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { createApp } = require('./server.js');

/** The store server.js uses, with notes in memory instead of DynamoDB. */
export function memoryStore() {
  const notes = new Map();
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
  };
}

/** A Node request as the event API Gateway's HTTP API sends the function (payload format 2.0, the $default stage). */
export function toEvent(req, body) {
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

export function serve({ port = Number(process.env.PORT ?? 8787), code = process.env.NOTES_CODE ?? randomBytes(16).toString('hex'), version = process.env.APP_VERSION ?? 'v2', log = console.log } = {}) {
  const app = createApp({
    env: { APP_VERSION: version, TEAM_NAME: process.env.TEAM_NAME ?? 'Our team' },
    store: memoryStore(),
    readTeamCode: async () => code,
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
      res.writeHead(out.statusCode, { ...out.headers, ...(out.cookies ? { 'Set-Cookie': out.cookies } : {}) });
      res.end(out.isBase64Encoded ? Buffer.from(out.body, 'base64') : out.body);
    });
  });
  server.listen(port, '127.0.0.1', () => {
    const at = server.address().port;
    log(`Shared notes (${version}) is running on this computer, with notes kept in memory.`);
    log(`  Open:      http://localhost:${at}/#join=${code}`);
    log(`  Team code: ${code}`);
  });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) serve();
