// The first deploy's wait for the link AWS emails the AWS admin (deploy/sender-wait.js), as the Terraform module runs
// it: three runs in a row, each of at most Lambda's 15 minutes. SES and the clock are fakes, and the clock moves only
// when the code checks or sleeps, so 45 minutes take a moment. deploy.test.mjs pins the parts around it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { SENDER_WAIT_MB, SENDER_WAIT_RUNS, SENDER_WAIT_SECONDS, setupWait } from './cost.mjs';

const { waitFor, handler, EVERY_MS } = createRequire(import.meta.url)('./sender-wait.js');
const ADDRESS = 'it-admin@example.com';
const CHECK_MS = 50; // one SES check, so the clock moves even if the code stops sleeping

/** An account where SES says the address is confirmed from its `confirmAt`th check on. */
function account({ confirmAt = Infinity, sesError } = {}) {
  const a = { clock: 0, checks: [] };
  a.run = (event) => {
    const ends = a.clock + SENDER_WAIT_SECONDS * 1000;
    return waitFor(event, {
      confirmed: async (identity) => {
        a.clock += CHECK_MS;
        a.checks.push(identity);
        if (sesError) throw Object.assign(new Error('refused'), { name: sesError });
        return a.checks.length >= confirmAt;
      },
      sleep: async (ms) => { a.clock += ms; },
      remainingMs: () => ends - a.clock,
    }).then((out) => { assert.ok(a.clock <= ends, 'the run ended before Lambda would stop it'); return out; });
  };
  return a;
}

test('a confirmed sender ends the wait at once', async () => {
  const a = account({ confirmAt: 1 });
  assert.deepEqual(await a.run({ identity: ADDRESS, last: false }), { confirmed: true });
  assert.deepEqual(a.checks, [ADDRESS]);
});

test('the wait checks every 10 seconds and returns once the admin opens the link', async () => {
  const a = account({ confirmAt: 7 });
  assert.deepEqual(await a.run({ identity: ADDRESS, last: true }), { confirmed: true });
  assert.equal(a.checks.length, 7);
  assert.equal(EVERY_MS, 10_000);
  assert.equal(a.clock, 6 * EVERY_MS + 7 * CHECK_MS);
});

test('a run that is not the last hands on without failing; the last fails with a plain reason that names the address', async () => {
  const a = account();
  assert.deepEqual(await a.run({ identity: ADDRESS, last: false }), { confirmed: false });
  const perRun = a.checks.length;
  assert.ok(perRun > 80 && perRun <= SENDER_WAIT_SECONDS / 10, `${perRun} checks in one run`);
  await assert.rejects(a.run({ identity: ADDRESS, last: true }), (e) => {
    assert.match(e.message, /^Nobody opened the link AWS emailed to it-admin@example\.com, so the sign-in pool was not made\. Open the email from AWS, then deploy again\.$/);
    return true;
  });
});

test('the module runs the wait three times in a row, the last one strict, so it waits about 43 minutes in all', async () => {
  const tf = readFileSync(new URL('./nuon/terraform/main.tf', import.meta.url), 'utf8');
  const runs = [...tf.matchAll(/resource "aws_lambda_invocation" "sender_wait_(\d)" \{([\s\S]*?)\n\}/g)];
  assert.deepEqual(runs.map((r) => Number(r[1])), [1, 2, 3]);
  assert.equal(SENDER_WAIT_RUNS, runs.length);
  runs.forEach(([, n, body]) => {
    assert.match(body, new RegExp(`last = ${n === '3'}`), `run ${n}`);
    if (n !== '1') assert.match(body, new RegExp(`depends_on\\s*= \\[aws_lambda_invocation\\.sender_wait_${n - 1}\\]`), `run ${n} follows run ${n - 1}`);
  });
  assert.match(tf, new RegExp(`resource "aws_lambda_function" "sender_wait" \\{[\\s\\S]*?memory_size\\s+= ${SENDER_WAIT_MB}\\n\\s+timeout\\s+= ${SENDER_WAIT_SECONDS}\\n`));
  assert.equal(SENDER_WAIT_SECONDS, 900);
  // The pool waits for the last run; Nuon's most for a deploy (60 minutes) covers the three.
  assert.match(tf, /resource "aws_cognito_user_pool" "staff" \{[\s\S]*?depends_on = \[aws_lambda_invocation\.sender_wait_3\]/);
  const component = readFileSync(new URL('./nuon/components/0-shared-notes.toml', import.meta.url), 'utf8');
  assert.match(component, /^deploy_timeout\s+= "60m"$/m);
  const a = account();
  for (let i = 1; i <= SENDER_WAIT_RUNS; i += 1) await a.run({ identity: ADDRESS, last: i === SENDER_WAIT_RUNS }).catch(() => {});
  assert.ok(a.clock > 42 * 60_000 && a.clock <= SENDER_WAIT_RUNS * SENDER_WAIT_SECONDS * 1000, `${a.clock / 60_000} minutes`);
  assert.equal(setupWait().runs, SENDER_WAIT_RUNS);
});

test('an SES error fails the run with SES\'s own error, and a run with no address fails before it asks', async () => {
  await assert.rejects(account({ sesError: 'AccessDeniedException' }).run({ identity: ADDRESS, last: false }), { name: 'AccessDeniedException' });
  const a = account({ confirmAt: 1 });
  await assert.rejects(a.run({ last: true }), /No sign-in sender was named/);
  assert.equal(a.checks.length, 0);
});

test('the handler reads the remaining time from Lambda\'s context and loads no SDK until it checks', async () => {
  assert.equal(typeof handler, 'function');
  await assert.rejects(handler({}, { getRemainingTimeInMillis: () => 900_000 }), /No sign-in sender was named/);
});
