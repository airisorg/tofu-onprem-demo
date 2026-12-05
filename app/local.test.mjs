// The local server (local.mjs), which runs the same app on this computer with notes kept in memory.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { serve } from './local.mjs';

/** One request to the local server: its status and its body read as JSON when it is JSON. */
function ask(port, method, path, { body, token } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), 'sec-fetch-site': 'same-origin' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, data: /json/.test(res.headers['content-type'] ?? '') && text ? JSON.parse(text) : text });
      });
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

test('a request no URL parser can read is answered with 400, and the server keeps running with its notes', async () => {
  const server = serve({ port: 0, log: () => {} });
  await once(server, 'listening');
  const { port } = server.address();
  try {
    assert.equal((await ask(port, 'GET', '//')).status, 400);
    assert.equal((await ask(port, 'GET', '/api/health')).status, 200, 'the same server still answers');
  } finally {
    server.close();
  }
});

test('on this computer anyone signs in with the code it prints, where Cognito would email it', async () => {
  const printed = [];
  const server = serve({ port: 0, log: (line) => printed.push(line) });
  await once(server, 'listening');
  const { port } = server.address();
  try {
    assert.ok(printed.some((l) => l.includes('Sign in with any email')), printed.join('\n'));
    const asked = await ask(port, 'POST', '/api/sign-in', { body: { email: 'you@example.com' } });
    assert.equal(asked.status, 200);
    const code = /Sign-in code for you@example\.com: (\d{6})/.exec(printed.join('\n'))?.[1];
    assert.ok(code, 'the code is printed here');
    assert.equal((await ask(port, 'POST', '/api/session', { body: { challenge: asked.data.challenge, code: code === '000000' ? '000001' : '000000' } })).status, 401, 'a wrong code');
    const signedIn = await ask(port, 'POST', '/api/session', { body: { challenge: asked.data.challenge, code } });
    assert.equal(signedIn.status, 200);
    assert.equal(signedIn.headers['set-cookie'], undefined, 'no cookie, here either');
    const token = signedIn.data.tokens.access;
    assert.equal((await ask(port, 'POST', '/api/notes', { body: { text: 'On this computer' }, token })).status, 201);
    assert.deepEqual((await ask(port, 'GET', '/api/notes', { token })).data.notes.map((n) => n.text), ['On this computer']);
    assert.equal((await ask(port, 'GET', '/api/notes')).status, 401);
    // Someone else, signed up just now, sees the same note.
    const other = await ask(port, 'POST', '/api/sign-in', { body: { email: 'someone.else@example.com' } });
    const otherCode = /Sign-in code for someone\.else@example\.com: (\d{6})/.exec(printed.join('\n'))?.[1];
    const theirs = await ask(port, 'POST', '/api/session', { body: { challenge: other.data.challenge, code: otherCode } });
    assert.deepEqual((await ask(port, 'GET', '/api/notes', { token: theirs.data.tokens.access })).data.notes.map((n) => n.text), ['On this computer']);
  } finally {
    server.close();
  }
});
