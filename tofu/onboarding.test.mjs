// The onboarding files are what the customer reads before setting anything up, so they must match what the template
// and the Terraform module really do, and their prices must be the ones deploy/cost.mjs works out. Tofu checks the
// files' shape when the vendor connects this repo; these tests check what only this repo knows.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { DEFAULT_RATE, MAX_RATE, SENDER_WAIT_MINUTES, template } from '../deploy/cloudformation/template.mjs';
import { mostPerMonth, nuonFixed, PRICES, setupWait, throttled, TYPICAL, typicalMonth, unthrottled } from '../deploy/cost.mjs';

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
    assert.equal(f.default, String(p.Default ?? ''), `${f.param}'s default`);
    // The template's own pattern, or that one with a blank allowed in front of it for a field the AWS admin must fill.
    if (f.pattern) assert.ok([p.AllowedPattern, `^$|${p.AllowedPattern}`].includes(f.pattern), `${f.param}'s pattern`);
    assert.ok(new RegExp(f.pattern, 'u').test(f.default), `${f.param}'s default fits its pattern`);
    for (const choice of f.choices ?? []) {
      assert.ok(Number(choice) >= p.MinValue && Number(choice) <= p.MaxValue, `${f.param} accepts ${choice}`);
    }
  }
  assert.equal(params.MaxConcurrentRequests.Default, DEFAULT_RATE);
  assert.equal(params.MaxConcurrentRequests.MaxValue, MAX_RATE);
});

test('the request setting is asked as a rate, as the API\'s throttle is one: requests a second, 3 or 0 (no throttle)', () => {
  const rate = step(cfn, 'settings').fields.find((f) => f.param === 'MaxConcurrentRequests');
  assert.deepEqual([rate.label, rate.default, rate.choices], ['Requests a second', String(DEFAULT_RATE), [String(DEFAULT_RATE), '0']]);
  assert.ok(rate.help.startsWith(`Keep ${DEFAULT_RATE}. AWS then lets ${DEFAULT_RATE} requests a second through`), rate.help);
  assert.ok(rate.help.includes('0 means no throttle'), 'what 0 does');
  // The throttle needs no Lambda quota: nothing tells a new account to choose 0, or to check its quotas first.
  assert.ok(!/at once|Service Quotas|concurrent executions|new account|choose 0/i.test(rate.help), rate.help);
  // "A team of 20 sends under one a second": the page asks for new notes every REFRESH_MS, the most it asks unprompted.
  const refreshMs = Number(/const REFRESH_MS = ([\d_]+);/.exec(read('../app/page/notes.js'))[1].replaceAll('_', ''));
  assert.ok(rate.help.includes(`A team of ${TYPICAL.people} sends under one a second.`) && TYPICAL.people * (1000 / refreshMs) < 1, `${refreshMs} ms`);
});

test('the settings ask the AWS admin\'s email last, prefilled with nothing, and the page says who adds people', () => {
  const fields = step(cfn, 'settings').fields;
  assert.deepEqual(fields.map((f) => f.param), ['TeamName', 'MaxConcurrentRequests', 'AdminEmail'], 'the admin email comes after the notes settings');
  const admin = fields.at(-1);
  assert.deepEqual([admin.label, admin.default], ['Your email', '']);
  assert.match(admin.help, /you sign in/i);
  // The stack makes AWS email the address a link, and makes the user pool only once it is opened. The page and AWS's
  // own form say so in the same words.
  const link = 'AWS emails it a link during setup: setup finishes once you open it.';
  assert.ok(admin.help.includes(link) && template({ version: 'v2', appCode: '' }).Parameters.AdminEmail.Description.includes(link), admin.help);
  assert.match(admin.help, /Use your work email\./);
  // Nowhere but the team step does the page call the person "your AWS admin": the setup steps speak to them.
  for (const s of cfn.steps.filter((x) => x.kind !== 'team')) for (const text of [s.body, ...(s.fields ?? []).map((x) => x.help)]) assert.ok(!/your AWS admin/i.test(text ?? ''), text);
});

test('the use step adds colleagues in the user pool, confirms their address in SES while the account is in its sandbox, and asks AWS for production access', () => {
  const items = step(cfn, 'use').items;
  assert.equal(items.find((i) => i.kind === 'console'), undefined, 'no console link: the page cannot open a Cognito user pool');
  const runs = items.filter((i) => i.kind === 'command');
  assert.equal(runs.length, 3);
  assert.match(runs[0].run, /^aws cognito-idp admin-create-user --region \{\{region\}\} --user-pool-id \{\{UserPoolId\}\} --username colleague@example\.com --user-attributes Name=email,Value=colleague@example\.com Name=email_verified,Value=true --message-action SUPPRESS$/);
  assert.match(runs[1].run, /^aws sesv2 create-email-identity --region \{\{region\}\} --email-identity colleague@example\.com$/);
  assert.match(runs[2].run, /^aws sesv2 put-account-details --region \{\{region\}\} --production-access-enabled --mail-type TRANSACTIONAL --website-url \{\{AppUrl\}\}$/);
  // The SES sandbox, and what leaves it, said plainly.
  const body = step(cfn, 'use').body;
  assert.match(body, /SES's sandbox, codes reach only confirmed addresses/);
  assert.match(body, /ask AWS for production access/);
  for (const text of [body, ...items.map((i) => i.label)]) assert.ok(!/team code|invite|Secrets Manager/i.test(text), text);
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

test('the CloudFormation costs are the calculated ones: Cognito and SES in place of the secret, and the most it can cost covers every choice offered', () => {
  const cost = step(cfn, 'cost');
  const typical = typicalMonth();
  assert.deepEqual(typical.map((l) => l.part), ['cognito', 'email', 'lambda', 'api', 'dynamodb', 'logs', 'data out'], 'sign-in comes first: Cognito, then the emails');
  assert.deepEqual(cost.lines.map((l) => l.usd_per_month), typical.map((l) => l.usd));
  assert.ok(cost.body.includes(`about ${usd(sum(cost.lines))} a month`), 'the body gives the typical total');
  // The sign-in lines say what they price: a person a month, and the codes.
  assert.ok(cost.lines[0].note.startsWith(`$${PRICES.cognitoPerActiveUser} a month for each person who signs in`), cost.lines[0].note);
  assert.ok(cost.lines[0].note.includes(PRICES.cognitoFreeActiveUsers.toLocaleString('en-US')), 'the free tier, and that other pools may use it');
  assert.ok(cost.lines[1].note.startsWith(`$${PRICES.sesPerThousandEmails.toFixed(2)} per 1,000 emails`), cost.lines[1].note);
  assert.ok(cost.lines[1].note.includes(`${typical.find((l) => l.part === 'email').emails} codes a month`), 'the codes it assumes');
  for (const i of [2, 3]) assert.ok(cost.lines[i].note.includes(typical[i].requests.toLocaleString('en-US')), `the ${typical[i].part} line names the requests it assumes`);
  assert.match(cost.lines[3].label, /\(API Gateway\)$/);
  assert.ok(cost.lines[3].note.startsWith(`$${PRICES.apiPerMillionRequests.toFixed(2)} per million requests`), cost.lines[3].note);
  assert.ok(!JSON.stringify(cost).includes('Secrets Manager'), 'the team code is gone from the cost too');
  // The offered choices are a throttle of 3 a second and 0 (no throttle). The throttle bounds what reaches the
  // function, but not how long each request runs: up to the function's timeout, so 30 may run at once. With 0, API
  // Gateway takes and bills what it allows the account (10,000 a second), and Lambda runs what the account allows: 10
  // at once in a new account, 1,000 by default once AWS raises it. Each has a ceiling.
  const offered = step(cfn, 'settings').fields.find((f) => f.param === 'MaxConcurrentRequests');
  assert.deepEqual(offered.choices, [String(DEFAULT_RATE), '0']);
  assert.deepEqual([cost.ceiling.usd_per_month, cost.ceiling.with], [mostPerMonth(throttled(DEFAULT_RATE)).total, `with the throttle at ${DEFAULT_RATE} requests a second`]);
  assert.ok(cost.ceiling.label.startsWith(`Most it can cost with the throttle at ${DEFAULT_RATE} a second:`) && cost.ceiling.label.includes('20 people'), 'the ceiling says it assumes the throttle and a team');
  assert.deepEqual(cost.other_ceilings.map((c) => [c.usd_per_month, c.with]), [
    [mostPerMonth(unthrottled(10)).total, 'with no throttle in a new account'],
    [mostPerMonth(unthrottled(1000)).total, 'with no throttle at 1,000 at once'],
  ]);
  // Tofu's limits for these texts: the page says "Most it can cost: $A with …, or $B with …".
  for (const c of [cost.ceiling, ...cost.other_ceilings]) assert.ok(c.label.length <= 120 && c.with.length <= 60, c.label);
  assert.ok(cost.source.includes(PRICES.region) && cost.source.includes(PRICES.read) && cost.source.includes('2026-11-29'), 'when each reading was made');
});

test('the ceilings count the codes: 20 people, each sent every code an address may have a day, which is what bounds the emails', () => {
  const at3 = mostPerMonth(throttled(DEFAULT_RATE));
  const { limits } = createRequire(import.meta.url)('../app/server.js');
  assert.equal(at3.people, 20);
  assert.equal(at3.emails, 20 * limits.CODES_PER_DAY * Math.ceil(730 / 24 + 1), 'people x the app\'s daily cap x the month\'s days');
  assert.equal(at3.parts.email, Math.round(at3.emails / 1000 * PRICES.sesPerThousandEmails * 100) / 100, 'priced to the cent, as the other lines are');
  assert.equal(at3.parts.cognito, 20 * PRICES.cognitoPerActiveUser);
  // Without the cap, one address alone could ask at the throttle all month: hundreds of dollars of email. With it, the
  // emails stay a dollar or so.
  assert.ok(at3.parts.email < 2, `the email ceiling is bounded: ${at3.parts.email}`);
});

test('the setup\'s wait for the link costs under a cent, once: a typical month has none of it, and every CloudFormation ceiling counts it', () => {
  const wait = setupWait();
  // SENDER_WAIT_MINUTES and a minute more at 128 MB, in 15-minute runs that each hand on with a minute left.
  assert.deepEqual([wait.seconds, wait.runs], [(SENDER_WAIT_MINUTES + 1) * 60, 4]);
  assert.ok(wait.usd < 0.01, `${wait.usd}`);
  assert.ok(step(cfn, 'cost').body.includes('Setup adds under a cent, once, while it waits for you to open the link AWS emails you.'));
  for (const bound of [throttled(DEFAULT_RATE), unthrottled(10), unthrottled(1000)]) assert.equal(mostPerMonth(bound).parts.setupWait, Math.round(wait.usd * 100) / 100);
  assert.equal(mostPerMonth(throttled(DEFAULT_RATE), PRICES, { signIn: 'team code' }).parts.setupWait, undefined, 'the Nuon module makes no user pool, so it waits for no link');
});

test('the ceilings count what the throttle leaves open: each request may run the whole timeout, and API Gateway bills a large one more than once', () => {
  const at3 = mostPerMonth(throttled(DEFAULT_RATE));
  const month = 730 * 3600;
  // 3 a second, each request held 10 seconds at most: 30 instances' time, and 20 steps of 512 KB for each request.
  assert.equal(Math.round(at3.parts.apiRequests * 100) / 100, Math.round(DEFAULT_RATE * month * 20 / 1e6 * PRICES.apiPerMillionRequests * 100) / 100);
  assert.equal(Math.round(at3.parts.lambdaTime * 100) / 100, Math.round(DEFAULT_RATE * 10 * month * 0.25 * PRICES.lambdaPerGbSecond * 100) / 100);
  // With no throttle, API Gateway's own limit for the account is what bounds its bill, whatever Lambda allows.
  assert.equal(mostPerMonth(unthrottled(10)).parts.apiRequests, mostPerMonth(unthrottled(1000)).parts.apiRequests);
  assert.ok(mostPerMonth(unthrottled(10)).total > 100 * at3.total, 'no throttle costs far more');
  // The typical month counts each request once: its requests are a few KB.
  assert.equal(typicalMonth().find((l) => l.part === 'api').usd, Math.round(TYPICAL.people * TYPICAL.requestsPerPersonDay * TYPICAL.workdays / 1e6 * PRICES.apiPerMillionRequests * 100) / 100);
});

test('the Nuon costs add Nuon\'s always-on parts and its own secret to the same app, API and throttle included', () => {
  const cost = step(nuon, 'cost');
  const fixed = nuonFixed();
  const [installer, nat, ip, secrets, ...app] = cost.lines.map((l) => l.usd_per_month);
  assert.deepEqual([installer, nat, ip], [fixed.installer, fixed.natGateway, fixed.publicIpv4]);
  // That path's app still signs in with a team code, so its app lines are the ones without Cognito and SES.
  const typical = typicalMonth(PRICES, TYPICAL, { signIn: 'team code' });
  assert.ok(typical.some((l) => l.part === 'api'), 'the Nuon module fronts the function with the same API Gateway');
  assert.equal(secrets, Math.round((typical[0].usd + PRICES.secretPerMonth) * 100) / 100);
  assert.deepEqual(app, typical.slice(1).map((l) => l.usd));
  assert.ok(cost.body.includes(`about ${usd(sum(cost.lines))} a month`));
  const ceiling = mostPerMonth(throttled(DEFAULT_RATE), PRICES, { signIn: 'team code' }).total + PRICES.secretPerMonth + fixed.installer + fixed.natGateway + fixed.publicIpv4;
  assert.equal(cost.ceiling.usd_per_month, Math.round(ceiling * 100) / 100);
  assert.equal(cost.ceiling.with, `with the throttle at ${DEFAULT_RATE} requests a second`, 'the module\'s default throttle');
});

test('every cost line and ceiling fits the page\'s limits in both files', () => {
  for (const [name, file] of [['cloudformation', cfn], ['nuon', nuon]]) {
    const cost = step(file, 'cost');
    assert.ok(cost.title.length <= 80 && cost.body.length <= 600 && cost.source.length <= 300 && cost.lines.length <= 12, name);
    for (const l of cost.lines) assert.ok(l.label.length <= 120 && (l.note ?? '').length <= 200, `${name}: ${l.label}`);
    for (const c of [cost.ceiling, ...(cost.other_ceilings ?? [])]) assert.ok(c.label.length <= 120 && c.with.length <= 60, `${name}: ${c.label}`);
  }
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

test('the files say what the ceilings leave out, what choosing no throttle risks, and what removal keeps', () => {
  assert.match(step(cfn, 'cost').source, /Not counted: requests over the throttle, which AWS turns away, and the answers AWS sends itself, with their TLS handshakes\./, 'cloudformation');
  assert.match(step(cfn, 'removal').body, /your notes and the user pool of who signs in included/, 'removal deletes the pool too');
  assert.match(step(cfn, 'removal').body, /Cognito's own role for sending email through SES stays/, 'the service-linked role AWS makes is not the stack\'s to delete');
  assert.match(step(nuon, 'cost').source, /Not counted:[^.]*answers AWS sends itself to requests over the throttle,? with their TLS handshakes/, 'nuon');
  const cap = step(cfn, 'settings').fields.find((f) => f.param === 'MaxConcurrentRequests');
  assert.match(cap.help, /0 means no throttle: a flood is billed in full \(see the estimate\) and can slow your other Lambda functions too\./, 'no throttle shares the account\'s capacity');
  for (const [name, file] of [['cloudformation', cfn], ['nuon', nuon]]) assert.match(step(file, 'removal').body, /backup of the table in your account for 35 days/, name);
  const readme = read('../README.md');
  assert.match(readme, /shares the account's Lambda capacity in that Region/);
  assert.ok(!/too long to guess/.test(readme), 'a typed code is only as strong as the person makes it');
});

test('the texts promise only what happens: no progress while AWS builds, every step of AWS\'s update, and what the vendor could read', () => {
  // The status job reads every 5 minutes and AWS builds in about 2, so the page often goes straight to running.
  assert.ok(!/progress/i.test(step(cfn, 'launch').body), step(cfn, 'launch').body);
  // Setup waits at most SENDER_WAIT_MINUTES for the link AWS emails, so the launch step gives that time. By the use
  // step the link has been opened, so that step does not ask for it.
  assert.ok(step(cfn, 'launch').body.endsWith(`AWS then emails that address a link. Open it within ${SENDER_WAIT_MINUTES} minutes: setup waits for it.`), step(cfn, 'launch').body);
  assert.ok(!/email from Amazon Web Services|its link/.test(step(cfn, 'use').body), step(cfn, 'use').body);
  const updates = step(cfn, 'updates');
  assert.ok(updates.body.includes('Choose Next twice, tick the IAM box at the bottom of step 3, then Next and Submit.'), 'the step AWS refuses an update without');
  assert.equal(updates.items.find((i) => i.kind === 'console').label, 'Open the stack in AWS', 'the console opens the stack, not its update');
  const cap = step(cfn, 'settings').fields.find((f) => f.param === 'MaxConcurrentRequests');
  assert.ok(cap.help.includes('A team of 20 sends under one a second.') && cap.help.includes('(see the estimate)'), 'what a team needs, and where no throttle\'s cost is');
  const team = step(cfn, 'settings').fields.find((f) => f.param === 'TeamName');
  assert.ok(team.help.includes('1 to 40 letters, digits, spaces, dots, underscores or hyphens'));
  const how = nuon.steps.find((s) => s.kind === 'text').body;
  assert.ok(!/as they read your notes/.test(how) && how.includes('could read it and your notes'), 'the vendor could read the notes; it is not said to do so');
  assert.ok(!step(nuon, 'launch').body.includes('This page shows the progress.'), 'Nuon launch makes no broken progress promise');
  // The API's throttle needs no Lambda quota, so a new account installs without raising anything first.
  const launch = step(nuon, 'launch').body;
  assert.ok(!/Service Quotas|Concurrent executions|quota|raise/i.test(launch), launch);
  assert.ok(launch.includes('at least 20 characters') && launch.includes('Create stack'), 'the team code and the button');
  assert.ok(step(nuon, 'removal').body.includes(nuon.vendor.support_email));
});
