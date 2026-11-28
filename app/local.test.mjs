// The local server (local.mjs), which runs the same app on this computer with notes kept in memory.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { serve } from './local.mjs';

test('a request no URL parser can read is answered with 400, and the server keeps running with its notes', async () => {
  const server = serve({ port: 0, code: 'sample-local-team-code-0123', log: () => {} });
  await once(server, 'listening');
  const { port } = server.address();
  const status = (path) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  try {
    assert.equal(await status('//'), 400);
    assert.equal(await status('/api/health'), 200, 'the same server still answers');
  } finally {
    server.close();
  }
});
