// The setup's wait for the link AWS emails the AWS admin (SENDER_WAIT_CODE in the template), run as Lambda runs inline
// code: CommonJS, with only what Lambda's Node.js runtime carries. SES, Lambda and CloudFormation's answer address are
// fakes, and the clock moves only when the code checks or sleeps, so 50 minutes take a moment. deploy.test.mjs pins
// the parts around it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { SENDER_WAIT_CODE, SENDER_WAIT_MINUTES, template } from './cloudformation/template.mjs';
import { setupWait } from './cost.mjs';

const { SenderConfirmed, SenderWaitFunction } = template({ version: 'v2', appCode: '' }).Resources;
const RUN_MS = SenderWaitFunction.Properties.Timeout * 1000; // Lambda stops a run after this long
const CHECK_MS = 50; // one SES check, so the clock moves even if the code stops sleeping
const START = Date.UTC(2026, 10, 30, 12);
const FUNCTION_ARN = 'arn:aws:lambda:us-east-2:123456789012:function:shared-notes-sender-wait';
const ADDRESS = 'it-admin@example.com';

/** CloudFormation's request for SenderConfirmed, as it sends one (the presigned answer address shortened). */
const request = (RequestType, more = {}) => ({
  RequestType,
  ServiceToken: FUNCTION_ARN,
  ResponseURL: 'https://cloudformation-custom-resource-response-useast2.s3.us-east-2.amazonaws.com/sample?X-Amz-Signature=abc',
  StackId: 'arn:aws:cloudformation:us-east-2:123456789012:stack/shared-notes/51af3dc0-da77-11e4-872e-1234567db123',
  RequestId: 'sample-request-1',
  LogicalResourceId: 'SenderConfirmed',
  ResourceType: 'Custom::SenderConfirmed',
  ResourceProperties: { ServiceToken: FUNCTION_ARN, ServiceTimeout: '3600', Identity: ADDRESS },
  ...more,
});

/**
 * The function, loaded once as Lambda loads index.js, in an account where SES says the address is confirmed from its
 * `confirmAt`th check on, or refuses every check with `sesError`. run(event) is one run of it, of at most RUN_MS.
 * What the code hands the fakes is copied out of its own context, whose objects strict equality would not match.
 */
function account({ confirmAt = Infinity, sesError } = {}) {
  const a = { clock: START, required: [], checks: [], answers: [], handovers: [] };
  const fakes = {
    'node:https': {
      request(options, onResponse) {
        return {
          on() { return this; },
          end(body) {
            a.answers.push({ at: a.clock, options: JSON.parse(JSON.stringify(options)), bytes: Buffer.byteLength(body), body: JSON.parse(body) });
            onResponse({ resume() {}, on(name, then) { if (name === 'end') then(); return this; } });
          },
        };
      },
    },
    '@aws-sdk/client-sesv2': {
      GetEmailIdentityCommand: class { constructor(input) { this.input = input; } },
      SESv2Client: class {
        async send(command) {
          a.clock += CHECK_MS;
          a.checks.push({ ...command.input });
          if (sesError) throw Object.assign(new Error('refused'), { name: sesError });
          return { IdentityType: 'EMAIL_ADDRESS', VerifiedForSendingStatus: a.checks.length >= confirmAt };
        }
      },
    },
    '@aws-sdk/client-lambda': {
      InvokeCommand: class { constructor(input) { this.input = input; } },
      LambdaClient: class { async send(command) { a.handovers.push({ ...command.input }); return { StatusCode: 202 }; } },
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(SENDER_WAIT_CODE, {
    module, exports: module.exports, Buffer, URL, console: { log() {}, info() {}, warn() {}, error() {} },
    require: (name) => { a.required.push(name); if (!fakes[name]) throw new Error(`Cannot find module '${name}'`); return fakes[name]; },
    Date: { now: () => a.clock },
    setTimeout: (then, ms) => { a.clock += ms; then(); },
  });
  a.run = async (event) => {
    const start = a.clock;
    const [answers, handovers] = [a.answers.length, a.handovers.length];
    await module.exports.handler(event, { invokedFunctionArn: FUNCTION_ARN, getRemainingTimeInMillis: () => start + RUN_MS - a.clock });
    return { ms: a.clock - start, answers: a.answers.slice(answers), handovers: a.handovers.slice(handovers) };
  };
  return a;
}

const payload = (handover) => JSON.parse(Buffer.from(handover.Payload).toString());

/** CloudFormation's request and each run it leads to, every run handed what the one before passed on. */
async function setup(a, event) {
  const runs = [];
  // Ten runs take over two hours, twice CloudFormation's longest wait: a wait that never ends stops here.
  for (let next = event; next && runs.length < 10;) {
    const run = await a.run(next);
    runs.push(run);
    next = run.handovers[0] && payload(run.handovers[0]);
  }
  return runs;
}

test('the wait asks SES about the sender every 10 seconds, and once it is confirmed answers SUCCESS by a PUT with an empty content type, which the presigned address CloudFormation gives takes', async () => {
  const a = account({ confirmAt: 3 });
  const runs = await setup(a, request('Create'));
  assert.equal(runs.length, 1);
  assert.deepEqual(a.checks, Array(3).fill({ EmailIdentity: ADDRESS }));
  assert.equal(runs[0].ms, 2 * 10_000 + 3 * CHECK_MS);
  assert.deepEqual(runs[0].handovers, []);
  assert.equal(runs[0].answers.length, 1);
  const [{ options, bytes, body }] = runs[0].answers;
  assert.deepEqual(options, {
    hostname: 'cloudformation-custom-resource-response-useast2.s3.us-east-2.amazonaws.com',
    path: '/sample?X-Amz-Signature=abc',
    method: 'PUT',
    headers: { 'content-type': '', 'content-length': bytes },
  });
  assert.deepEqual(body, {
    Status: 'SUCCESS', Reason: 'The sign-in sender is confirmed.', PhysicalResourceId: 'sender-confirmed',
    StackId: request('Create').StackId, RequestId: 'sample-request-1', LogicalResourceId: 'SenderConfirmed', Data: {},
  });
  // A new AdminEmail makes a new sender, so an update waits for its link the same way, and keeps the part's id so
  // CloudFormation replaces nothing.
  const b = account({ confirmAt: 2 });
  const now = { ...request('Update').ResourceProperties, Identity: 'new-admin@example.com' };
  const updated = await setup(b, request('Update', { PhysicalResourceId: 'sender-confirmed', ResourceProperties: now, OldResourceProperties: request('Update').ResourceProperties }));
  assert.deepEqual(b.checks, Array(2).fill({ EmailIdentity: 'new-admin@example.com' }));
  assert.deepEqual(updated.flatMap((r) => r.answers).map((x) => [x.body.Status, x.body.PhysicalResourceId]), [['SUCCESS', 'sender-confirmed']]);
});

test('deleting answers SUCCESS at once and asks SES nothing: CloudFormation deletes the sender itself', async () => {
  const a = account();
  const runs = await setup(a, request('Delete', { PhysicalResourceId: 'sender-confirmed' }));
  assert.deepEqual([runs.length, a.checks.length, runs[0].ms, runs[0].handovers.length], [1, 0, 0, 0]);
  assert.deepEqual(runs[0].answers.map((x) => [x.body.Status, x.body.Reason, x.body.PhysicalResourceId]), [['SUCCESS', 'Nothing to undo.', 'sender-confirmed']]);
});

test('near the end of its 15 minutes a run answers nothing and hands the same request to a new run of itself, with when the wait began', async () => {
  const a = account();
  const first = await a.run(request('Create'));
  assert.deepEqual(first.answers, []);
  assert.ok(first.ms < RUN_MS && first.ms > RUN_MS - 60_000, `${first.ms} ms: in its last minute, before Lambda stops it`);
  assert.equal(first.handovers.length, 1);
  const { Payload, ...invoke } = first.handovers[0];
  assert.deepEqual(invoke, { FunctionName: FUNCTION_ARN, InvocationType: 'Event' }, 'itself, without waiting for the new run');
  assert.deepEqual(payload(first.handovers[0]), { ...request('Create'), WaitingSince: START });
  // The next run keeps that time, so the limit counts from the first run.
  const second = await a.run(payload(first.handovers[0]));
  assert.equal(payload(second.handovers[0]).WaitingSince, START);
  // A wait longer than one run ends in whichever run sees the address confirmed.
  const b = account({ confirmAt: 120 });
  const runs = await setup(b, request('Create'));
  assert.deepEqual(runs.map((r) => [r.answers.length, r.handovers.length]), [[0, 1], [1, 0]]);
  assert.equal(runs[1].answers[0].body.Status, 'SUCCESS');
});

test('past SENDER_WAIT_MINUTES the wait answers FAILED in plain words that name the address, minutes before CloudFormation stops waiting, and costs no more than deploy/cost.mjs counts', async () => {
  const reason = `Nobody opened the link AWS emailed to ${ADDRESS} within ${SENDER_WAIT_MINUTES} minutes, so the sign-in pool was not made. Install again, and open the email from AWS when it arrives.`;
  const a = account();
  const runs = await setup(a, request('Create'));
  const answers = runs.flatMap((r) => r.answers);
  assert.deepEqual(answers.map((x) => [x.body.Status, x.body.Reason]), [['FAILED', reason]]);
  // At its first check past the limit, which leaves five minutes and more of CloudFormation's wait (ServiceTimeout) for
  // the handovers' own delays.
  const waited = answers[0].at - START;
  assert.ok(waited > SENDER_WAIT_MINUTES * 60_000 && waited <= SENDER_WAIT_MINUTES * 60_000 + 10_000 + CHECK_MS, `${waited} ms`);
  assert.ok(SenderConfirmed.Properties.ServiceTimeout * 1000 - waited >= 5 * 60_000, `${waited} ms`);
  assert.ok(runs.every((r) => r.ms < RUN_MS), 'no run outlives Lambda\'s limit');
  const cost = setupWait();
  assert.ok(runs.length <= cost.runs && runs.reduce((ms, r) => ms + r.ms, 0) <= cost.seconds * 1000, `${runs.length} runs`);
  // A run handed a wait already past the limit answers at its first check.
  const late = await account().run({ ...request('Create'), WaitingSince: START - SENDER_WAIT_MINUTES * 60_000 - 1 });
  assert.deepEqual([late.ms, late.handovers.length, ...late.answers.map((x) => x.body.Reason)], [CHECK_MS, 0, reason]);
});

test('an SES error answers FAILED at once with the error\'s name, so setup never hangs on it', async () => {
  const a = account({ sesError: 'AccessDeniedException' });
  const runs = await setup(a, request('Create'));
  assert.deepEqual([runs.length, a.checks.length, runs[0].handovers.length], [1, 1, 0]);
  assert.deepEqual(runs[0].answers.map((x) => [x.body.Status, x.body.Reason]), [['FAILED', 'Could not check the sign-in sender in SES: AccessDeniedException']]);
});

test('the code needs only what Lambda\'s Node.js runtime carries: node:https and the AWS SDK\'s SES and Lambda clients', async () => {
  // Inline code has no node_modules: anything else fails before the function can answer, and CloudFormation then waits
  // its whole hour. A wait across two runs uses every part of the code.
  const a = account({ confirmAt: 100 });
  assert.equal((await setup(a, request('Create'))).length, 2);
  assert.deepEqual(a.required, ['node:https', '@aws-sdk/client-sesv2', '@aws-sdk/client-lambda']);
  assert.equal(SenderWaitFunction.Properties.Runtime, 'nodejs22.x');
});
