// The onboarding files are what the customer reads before setting anything up, so they must match what the template
// and the Terraform module really do, and their prices must be the ones deploy/cost.mjs works out. Tofu checks the
// files' shape when the vendor connects this repo; these tests check what only this repo knows.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULT_CONCURRENCY, MAX_CONCURRENCY, template } from '../deploy/cloudformation/template.mjs';
import { mostPerMonth, nuonFixed, PRICES, typicalMonth } from '../deploy/cost.mjs';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const cfn = JSON.parse(read('./onboarding.cloudformation.json'));
const nuon = JSON.parse(read('./onboarding.nuon.json'));
const step = (file, kind) => file.steps.find((s) => s.kind === kind);
const usd = (n) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const sum = (lines) => Math.round(lines.reduce((a, l) => a + l.usd_per_month, 0) * 100) / 100;

test('each setting is a template parameter, with the same default and only values the template accepts', () => {
  const params = template({ version: 'v2' }).Parameters;
  for (const f of step(cfn, 'settings').fields) {
    const p = params[f.param];
    assert.ok(p, `${f.param} is a template parameter`);
    assert.equal(f.default, String(p.Default), `${f.param}'s default`);
    if (f.pattern) assert.equal(f.pattern, p.AllowedPattern, `${f.param}'s pattern`);
    for (const choice of f.choices ?? []) {
      assert.ok(Number(choice) >= p.MinValue && Number(choice) <= p.MaxValue, `${f.param} accepts ${choice}`);
    }
  }
  assert.equal(params.MaxConcurrentRequests.Default, DEFAULT_CONCURRENCY);
  assert.equal(params.MaxConcurrentRequests.MaxValue, MAX_CONCURRENCY);
});

test('an update keeps every setting the customer chose, and the setup status id', () => {
  const update = step(cfn, 'updates').items.find((i) => i.kind === 'command').run;
  const kept = [...update.matchAll(/ParameterKey=([A-Za-z]+),UsePreviousValue=true/g)].map((m) => m[1]);
  assert.deepEqual(kept.sort(), Object.keys(template({ version: 'v2' }).Parameters).sort());
});

test('the outputs the page uses are outputs the stack and the module really have', () => {
  const outputs = Object.keys(template({ version: 'v2' }).Outputs);
  for (const o of cfn.outputs) assert.ok(outputs.includes(o.name), o.name);
  const tf = read('../deploy/nuon/terraform/outputs.tf');
  for (const o of nuon.outputs) assert.match(tf, new RegExp(`^output "${o.name}"`, 'm'), o.name);
});

test('the CloudFormation costs are the calculated ones, and the most it can cost covers every choice offered', () => {
  const cost = step(cfn, 'cost');
  const typical = typicalMonth();
  assert.deepEqual(cost.lines.map((l) => l.usd_per_month), typical.map((l) => l.usd));
  assert.ok(cost.body.includes(`about ${usd(sum(cost.lines))} a month`), 'the body gives the typical total');
  assert.ok(cost.lines[1].note.includes(typical[1].requests.toLocaleString('en-US')), 'the Lambda line names the requests it assumes');
  // The offered caps are 3 and 0 (no cap of the stack's own). AWS keeps 100 of an account's limit unreserved, so it
  // refuses a cap of 3 in an account allowed 102 or fewer at once, as a new account is (10 at once). With 0 the
  // account's own limit is the cap, and AWS raises it as the account is used, to 1,000 by default: each has a ceiling.
  const offered = step(cfn, 'settings').fields.find((f) => f.param === 'MaxConcurrentRequests');
  assert.deepEqual(offered.choices, [String(DEFAULT_CONCURRENCY), '0']);
  assert.deepEqual([cost.ceiling.usd_per_month, cost.ceiling.with], [mostPerMonth(DEFAULT_CONCURRENCY).total, `with ${DEFAULT_CONCURRENCY} requests at once`]);
  assert.deepEqual(cost.other_ceilings.map((c) => [c.usd_per_month, c.with]), [
    [mostPerMonth(10).total, 'with no cap in a new account'],
    [mostPerMonth(1000).total, 'with no cap at 1,000 at once'],
  ]);
  assert.ok(offered.help.includes('choose 0 there') && offered.help.includes(`update the stack to ${DEFAULT_CONCURRENCY} once AWS allows it`), 'the help says when to choose 0, and when to leave it');
  // Tofu's limits for these texts: the page says "Most it can cost: $A with …, or $B with …".
  for (const c of [cost.ceiling, ...cost.other_ceilings]) assert.ok(c.label.length <= 120 && c.with.length <= 60, c.label);
  assert.ok(cost.source.includes(PRICES.region) && cost.source.includes(PRICES.read));
});

test('the Nuon costs add Nuon\'s always-on parts and its own secret to the same app', () => {
  const cost = step(nuon, 'cost');
  const fixed = nuonFixed();
  const [installer, nat, ip, secrets, ...app] = cost.lines.map((l) => l.usd_per_month);
  assert.deepEqual([installer, nat, ip], [fixed.installer, fixed.natGateway, fixed.publicIpv4]);
  const typical = typicalMonth();
  assert.equal(secrets, Math.round((typical[0].usd + PRICES.secretPerMonth) * 100) / 100);
  assert.deepEqual(app, typical.slice(1).map((l) => l.usd));
  assert.ok(cost.body.includes(`about ${usd(sum(cost.lines))} a month`));
  const ceiling = mostPerMonth(DEFAULT_CONCURRENCY).total + PRICES.secretPerMonth + fixed.installer + fixed.natGateway + fixed.publicIpv4;
  assert.equal(cost.ceiling.usd_per_month, Math.round(ceiling * 100) / 100);
  assert.equal(cost.ceiling.with, `with ${DEFAULT_CONCURRENCY} requests at once`, 'the module fixes the cap at 3');
});

test('every step but the team list is read by the AWS admin alone, so it speaks to them as "you"', () => {
  for (const f of [cfn, nuon]) {
    for (const s of f.steps.filter((x) => x.kind !== 'team')) {
      for (const text of [s.body, ...(s.fields ?? []).map((x) => x.help)]) assert.ok(!/your AWS admin/i.test(text ?? ''), `${f.engine} ${s.kind}: ${text}`);
    }
  }
});

test('each file names a source that is in this repo, and the brand is the app\'s own accent', () => {
  assert.equal(cfn.source.template, 'deploy/cloudformation/template.json');
  assert.equal(nuon.source.outputs, 'deploy/nuon/terraform/outputs.tf');
  assert.ok(JSON.parse(read(`../${cfn.source.template}`)).Outputs.Version, 'the committed template is a built one, with its version');
  assert.match(read(`../${nuon.source.outputs}`), /output "resources_json"/);
  const accent = /--accent: (#[0-9a-f]{6})/.exec(read('../app/page/notes.css'))[1];
  for (const f of [cfn, nuon]) assert.deepEqual([f.vendor.color, f.vendor.mark], [accent, 'TV']);
});

test('the two files describe the same app and vendor, and name no real account or address', () => {
  assert.deepEqual(cfn.app.name, nuon.app.name);
  assert.deepEqual(cfn.vendor.name, nuon.vendor.name);
  for (const text of [read('./onboarding.cloudformation.json'), read('./onboarding.nuon.json')]) {
    for (const account of text.match(/\b\d{12}\b/g) ?? []) assert.ok(['123456789012', '111122223333'].includes(account), account);
    for (const email of text.match(/[\w.+-]+@[\w.-]+/g) ?? []) assert.match(email, /@example\.(com|org)$/, email);
  }
});

test('the files say what the ceilings leave out, what choosing no cap risks, and what removal keeps', () => {
  const caveat = /Not counted:[^.]*AWS's own answers to requests over the cap,? (and|with) their TLS handshakes/;
  for (const [name, file] of [['cloudformation', cfn], ['nuon', nuon]]) assert.match(step(file, 'cost').source, caveat, name);
  const cap = step(cfn, 'settings').fields.find((f) => f.param === 'MaxConcurrentRequests');
  assert.match(cap.help, /With 0, a flood can slow your other Lambda functions too\./, 'no cap shares the account\'s capacity');
  for (const [name, file] of [['cloudformation', cfn], ['nuon', nuon]]) assert.match(step(file, 'removal').body, /backup of the table in your account for 35 days/, name);
  const readme = read('../README.md');
  assert.match(readme, /shares the account's Lambda capacity in that Region/);
  assert.ok(!/too long to guess/.test(readme), 'a typed code is only as strong as the person makes it');
});

test('the texts promise only what happens: no progress while AWS builds, every step of AWS\'s update, and what the vendor could read', () => {
  // The status job reads every 5 minutes and AWS builds in about 2, so the page often goes straight to running.
  assert.ok(!/progress/i.test(step(cfn, 'launch').body), step(cfn, 'launch').body);
  const updates = step(cfn, 'updates');
  assert.ok(updates.body.includes('Choose Next twice, tick the IAM box at the bottom of step 3, then Next and Submit.'), 'the step AWS refuses an update without');
  assert.equal(updates.items.find((i) => i.kind === 'console').label, 'Open the stack in AWS', 'the console opens the stack, not its update');
  const cap = step(cfn, 'settings').fields.find((f) => f.param === 'MaxConcurrentRequests');
  assert.ok(cap.help.includes('Service Quotas shows Lambda concurrent executions as 10') && cap.help.includes('(see the estimate)'), 'how to tell, and where its cost is');
  const team = step(cfn, 'settings').fields.find((f) => f.param === 'TeamName');
  assert.ok(team.help.includes('1 to 40 letters, digits, spaces, dots, underscores or hyphens'));
  const how = nuon.steps.find((s) => s.kind === 'text').body;
  assert.ok(!/as they read your notes/.test(how) && how.includes('could read it and your notes'), 'the vendor could read the notes; it is not said to do so');
  assert.ok(!step(nuon, 'launch').body.includes('This page shows the progress.'), 'Nuon launch makes no broken progress promise');
  assert.ok(step(nuon, 'launch').body.includes('Concurrent executions') && step(nuon, 'launch').body.includes('102'));
  assert.ok(step(nuon, 'removal').body.includes(nuon.vendor.support_email));
});
