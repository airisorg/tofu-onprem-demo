// What customers run: the Terraform module Nuon runs (deploy/nuon/terraform) and the app it deploys (lambda.zip). The
// module must hand the app everything it reads, grant it only what it needs under its boundary, sign staff in through
// a Cognito user pool, and keep the limits deploy/cost.mjs prices. deploy/nuon.test.mjs checks the Nuon config around it.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { bundle } from '../app/bundle.mjs';
import { localCognito, memoryStore } from '../app/local.mjs';
import { OUTPUTS } from './build.mjs';
import { ACCESS_MINUTES, BACKUP_DAYS, DEFAULT_RATE, MAX_RATE, MAX_READS, MAX_WRITES, MEMORY_MB, REFRESH_DAYS, SIGN_IN_MINUTES, TIMEOUT_SECONDS } from './cost.mjs';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const tf = read('./nuon/terraform/main.tf');
const block = (type, name) => new RegExp(`resource "${type}" "${name}" \\{[\\s\\S]*?\\n\\}`).exec(tf)?.[0] ?? '';
/** The statements of a jsonencode({ ... Statement = [ ... ] }) in one block, as lines "Sid Action Resource". */
const statements = (text) => [...text.matchAll(/^\s*\{ Sid = "([A-Za-z]+)", Effect = "Allow", Action = (\[[^\]]*\]|"[^"]+"), Resource = (.+) \},?$/gm)]
  .map(([, sid, action, resource]) => ({ sid, actions: JSON.parse(action.startsWith('[') ? action : `[${action}]`), resource: resource.trim() }));

test('the committed zips match their sources (npm run build)', () => {
  assert.deepEqual(Object.keys(OUTPUTS), ['deploy/nuon/terraform/lambda.zip']);
  for (const [file, make] of Object.entries(OUTPUTS)) {
    assert.ok(readFileSync(new URL(`../${file}`, import.meta.url)).equals(make()), `${file} is out of date: run npm run build`);
  }
});

test('the zip holds index.js alone, stored, readable by Lambda, with the right checksum', () => {
  for (const name of ['lambda.zip']) {
    const zip = readFileSync(new URL(`./nuon/terraform/${name}`, import.meta.url));
    const nameLength = zip.readUInt16LE(26);
    const data = zip.subarray(30 + nameLength, 30 + nameLength + zip.readUInt32LE(18));
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    assert.equal(zip.subarray(30, 30 + nameLength).toString(), 'index.js');
    assert.equal(zip.readUInt16LE(8), 0, 'stored, not compressed');
    assert.equal(zip.readUInt32LE(14), crc32(data));
    const end = zip.length - 22;
    assert.equal(zip.readUInt32LE(end), 0x06054b50);
    assert.equal(zip.readUInt16LE(end + 10), 1, 'one file');
    const central = zip.readUInt32LE(end + 16);
    assert.equal(zip.readUInt32LE(central + 38) >>> 16, 0o100644, 'a regular file Lambda\'s user can read');
  }
  assert.ok(readFileSync(new URL('./nuon/terraform/lambda.zip', import.meta.url)).includes(bundle()), 'lambda.zip is today\'s app');
});

test('the bundled index.js runs on its own and serves the same page as the source', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shared-notes-bundle-'));
  try {
    writeFileSync(join(dir, 'index.js'), bundle());
    const require = createRequire(join(dir, 'index.js'));
    const built = require('./index.js');
    const source = createRequire(import.meta.url)('../app/server.js');
    const page = async (mod) => {
      const app = mod.createApp({ env: { APP_VERSION: 'v2' }, store: memoryStore(), cognito: localCognito(), log: () => {} });
      return app.handle({ rawPath: '/', headers: { host: 'example.com' }, requestContext: { http: { method: 'GET' } } });
    };
    const [a, b] = await Promise.all([page(built), page(source)]);
    assert.equal(a.statusCode, 200);
    assert.equal(a.body, b.body);
    assert.equal(typeof built.handler, 'function');
    assert.equal(typeof built.trigger, 'function', 'the user pool triggers\' handler, index.trigger');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the function gets every setting the app reads, the user pool and its client among them, and nothing else', () => {
  const server = read('../app/server.js');
  const reads = new Set([...server.matchAll(/\benv\.([A-Z_]+)/g)].map((m) => m[1]));
  const lambdaSets = new Set(['AWS_REGION', 'AWS_LAMBDA_FUNCTION_NAME']);
  const fn = block('aws_lambda_function', 'app');
  const given = [...fn.matchAll(/^\s{6}([A-Z_]+)\s*=/gm)].map((m) => m[1]).sort();
  assert.deepEqual(given, [...reads].filter((n) => !lambdaSets.has(n)).sort());
  assert.deepEqual(given, ['APP_VERSION', 'TABLE_NAME', 'TEAM_NAME', 'USER_POOL_CLIENT_ID', 'USER_POOL_ID']);
  assert.match(fn, /USER_POOL_ID\s*= aws_cognito_user_pool\.staff\.id/);
  assert.match(fn, /USER_POOL_CLIENT_ID = aws_cognito_user_pool_client\.page\.id/);
  for (const [key, value] of Object.entries({ runtime: '"nodejs22.x"', handler: '"index.handler"', memory_size: MEMORY_MB, timeout: TIMEOUT_SECONDS })) {
    assert.match(fn, new RegExp(`\\n\\s+${key}\\s+= ${value.toString().replace('.', '\\.')}\\n`), key);
  }
  assert.match(fn, /architectures = \["arm64"\]/);
  assert.match(fn, /logging_config \{\s*log_format\s*= "JSON"\s*application_log_level = "INFO"\s*system_log_level\s*= "WARN"\s*log_group\s*= aws_cloudwatch_log_group\.app\.name\s*\}/);
});

test('the team code is gone from every file a customer runs or reads', () => {
  const files = (dir) => readdirSync(new URL(dir, import.meta.url)).flatMap((n) => {
    const rel = `${dir}${n}`;
    if (/node_modules|\.git$/.test(rel)) return [];
    return statSync(new URL(rel, import.meta.url)).isDirectory() ? files(`${rel}/`) : [rel];
  });
  // Tests may name it, to check it is gone.
  for (const file of [...files('../app/'), ...files('./nuon/'), '../README.md'].filter((f) => !f.endsWith('.test.mjs'))) {
    const text = readFileSync(new URL(file, import.meta.url)).toString('latin1');
    for (const gone of ['TEAM_CODE', 'team_code', 'team code', 'Team code', 'secretsmanager', 'SecretsManager']) assert.ok(!text.includes(gone), `${file} still has ${gone}`);
  }
});

test('the app may touch only its own logs and table and list IAM Identity Center instances, under a boundary that holds the same', () => {
  assert.deepEqual(statements(block('aws_iam_role_policy', 'app')), [
    { sid: 'OwnLogs', actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resource: '"${aws_cloudwatch_log_group.app.arn}:*"' },
    { sid: 'OwnTable', actions: ['dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'], resource: 'aws_dynamodb_table.notes.arn' },
    // The one call the access portal takes: ListInstances has no resource type, so "*" is the narrowest AWS takes.
    { sid: 'AccessPortal', actions: ['sso:ListInstances'], resource: '"*"' },
  ]);
  // The pool's triggers read the table's sign-in counts, and write nothing.
  assert.deepEqual(statements(block('aws_iam_role_policy', 'triggers')), [
    { sid: 'OwnLogs', actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resource: '"${aws_cloudwatch_log_group.triggers.arn}:*"' },
    { sid: 'ReadCounts', actions: ['dynamodb:Query'], resource: 'aws_dynamodb_table.notes.arn' },
  ]);
  // The boundary names the same parts by the names the module gives them, so it exists before they do.
  assert.deepEqual(statements(block('aws_iam_policy', 'boundary')), [
    { sid: 'OwnLogs', actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resource: '["${local.arn}:logs:${local.where}:log-group:${local.log_group}:*", "${local.arn}:logs:${local.where}:log-group:${local.trigger_logs}:*"]' },
    { sid: 'OwnTable', actions: ['dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'], resource: '"${local.arn}:dynamodb:${local.where}:table/${local.name}-notes"' },
    { sid: 'AccessPortal', actions: ['sso:ListInstances'], resource: '"*"' },
  ]);
  assert.match(tf, /log_group {4}= "\/aws\/lambda\/\$\{local\.name\}-app"\n/);
  assert.match(tf, /trigger_logs = "\/aws\/lambda\/\$\{local\.name\}-triggers"\n/);
  assert.match(block('aws_cloudwatch_log_group', 'app'), /name\s+= local\.log_group/);
  assert.match(block('aws_cloudwatch_log_group', 'triggers'), /name\s+= local\.trigger_logs/);
  assert.ok(!/ses:|sender/.test(tf), 'nothing reads or waits for an SES sender');
  assert.match(block('aws_dynamodb_table', 'notes'), /name\s+= "\$\{local\.name\}-notes"/);
  assert.ok(!/cognito-idp:|secretsmanager:/.test(tf), 'no role here may call Cognito or read a secret');
});

test('the user pool: Essentials, anyone signs up, Cognito\'s own email sends the code, and the code is the only way in', () => {
  const pool = block('aws_cognito_user_pool', 'staff');
  for (const line of [
    'user_pool_tier           = "ESSENTIALS"',
    'username_attributes      = ["email"]',
    'auto_verified_attributes = ["email"]',
    'deletion_protection      = "INACTIVE"',
    'case_sensitive = false',
    'attributes_require_verification_before_update = ["email"]',
    'allow_admin_create_user_only = false',
    'name     = "verified_email"',
    'allowed_first_auth_factors = ["PASSWORD"]',
    'email_sending_account = "COGNITO_DEFAULT"',
    'default_email_option = "CONFIRM_WITH_CODE"',
    'email_subject        = "Your Shared Notes sign-in code"',
    'email_message        = "Your sign-in code: {####}. It works for 1 hour."',
    'pre_sign_up    = aws_lambda_function.triggers.arn',
    'custom_message = aws_lambda_function.triggers.arn',
  ]) assert.ok(pool.includes(line), line);
  // One way to recover an account, the emailed code: no phone, no admin.
  assert.equal(pool.match(/recovery_mechanism \{/g).length, 1);
  // No SES: no sender, no from address, nothing to confirm; and none of password_policy, SMS, hosted sign-in.
  assert.ok(!/source_arn|from_email_address|DEVELOPER|EMAIL_OTP|password_policy|sms_configuration|domain|depends_on/.test(pool));
  assert.ok(!/password/i.test(pool.replace(/allowed_first_auth_factors = \["PASSWORD"\]/, '')), 'no word of a password in what Cognito sends');
  assert.ok(!/resource "aws_sesv?2?_/.test(tf), 'the module makes no SES resource');
  assert.ok(!/aws_cognito_user_pool_domain|aws_cognito_identity_provider/.test(tf), 'no hosted sign-in and no outside identity provider');
});

test('the triggers function runs the app\'s own zip as index.trigger, with the table to read, and only this pool may call it', () => {
  const fn = block('aws_lambda_function', 'triggers');
  for (const [key, value] of Object.entries({ runtime: '"nodejs22.x"', handler: '"index.trigger"', memory_size: 128, timeout: 5 })) {
    assert.match(fn, new RegExp(`\\n\\s+${key}\\s+= ${value.toString().replace('.', '\\.')}\\s`), key);
  }
  assert.match(fn, /filename\s+= "\$\{path\.module\}\/lambda\.zip"/);
  assert.match(fn, /source_code_hash = filebase64sha256\("\$\{path\.module\}\/lambda\.zip"\)/);
  assert.deepEqual([...fn.matchAll(/^\s{6}([A-Z_]+)\s*=/gm)].map((m) => m[1]), ['TABLE_NAME'], 'the table, and not the pool: the pool names this function');
  assert.match(fn, /log_group\s+= aws_cloudwatch_log_group\.triggers\.name/);
  assert.match(block('aws_lambda_permission', 'cognito'), /function_name = aws_lambda_function\.triggers\.function_name\s*principal\s+= "cognito-idp\.amazonaws\.com"\s*source_arn\s+= aws_cognito_user_pool\.staff\.arn/);
  assert.ok(!/aws_lambda_invocation/.test(tf), 'nothing runs at deploy time');
});

test('the app client signs in by code and refreshes, keeps no secret, hides who exists, revokes on sign-out, and its tokens last an hour', async () => {
  const client = block('aws_cognito_user_pool_client', 'page');
  for (const line of [
    'user_pool_id                  = aws_cognito_user_pool.staff.id',
    'generate_secret               = false',
    'explicit_auth_flows           = ["ALLOW_USER_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"]',
    'prevent_user_existence_errors = "ENABLED"',
    'enable_token_revocation       = true',
    `auth_session_validity         = ${SIGN_IN_MINUTES}\n`,
    `access_token_validity         = ${ACCESS_MINUTES}\n`,
    `id_token_validity             = ${ACCESS_MINUTES}\n`,
    `refresh_token_validity        = ${REFRESH_DAYS}\n`,
    'access_token  = "minutes"', 'id_token      = "minutes"', 'refresh_token = "days"',
  ]) assert.ok(client.includes(line), line);
  assert.ok(!/allowed_oauth|callback_urls/.test(client), 'no hosted sign-in flow');
  // The function's local stand-in keeps a sign-in open as long as the client does, and its tokens last as long.
  const t = { clock: 0, inbox: [] };
  const pool = localCognito({ now: () => t.clock, send: (to, code) => t.inbox.push(code) });
  await pool.signUp('you@example.com');
  await pool.sendCode('you@example.com');
  const { expiresIn } = await pool.answerCode({ email: 'you@example.com', code: t.inbox[0] });
  assert.equal(expiresIn, ACCESS_MINUTES * 60);
});

test('nobody is made ahead, and no setting asks for an email: everyone signs up the same way', () => {
  assert.ok(!/resource "aws_cognito_user" /.test(tf));
  assert.ok(!/admin_email/.test(tf + read('./nuon/terraform/variables.tf') + read('./nuon/terraform/outputs.tf')));
});

test('the table caps its reads and writes and keeps 35 days of backups', () => {
  const table = block('aws_dynamodb_table', 'notes');
  assert.match(table, /billing_mode = "PAY_PER_REQUEST"/);
  assert.match(table, new RegExp(`max_read_request_units\\s*=\\s*${MAX_READS}\\n`));
  assert.match(table, new RegExp(`max_write_request_units\\s*=\\s*${MAX_WRITES}\\n`));
  assert.match(table, new RegExp(`recovery_period_in_days\\s*=\\s*${BACKUP_DAYS}\\n`));
  assert.ok(!/global_secondary_index/.test(table), 'one key, no indexes to pay for');
});

test('the web address is an HTTP API that hands every request to the function, and only it may call the function', () => {
  assert.match(block('aws_apigatewayv2_api', 'app'), /protocol_type = "HTTP"/);
  assert.match(block('aws_apigatewayv2_integration', 'app'), /integration_type\s+= "AWS_PROXY"[\s\S]*?integration_uri\s+= aws_lambda_function\.app\.invoke_arn[\s\S]*?payload_format_version = "2\.0"/);
  assert.match(block('aws_apigatewayv2_route', 'app'), /route_key\s+= "\$default"[\s\S]*?authorization_type = "NONE"/);
  assert.match(block('aws_apigatewayv2_stage', 'app'), /name\s+= "\$default"[\s\S]*?auto_deploy = true[\s\S]*?depends_on = \[aws_apigatewayv2_route\.app\]/);
  const permissions = [...tf.matchAll(/resource "aws_lambda_permission" "([a-z_]+)"/g)].map((m) => m[1]);
  assert.deepEqual(permissions, ['cognito', 'api']);
  assert.match(block('aws_lambda_permission', 'api'), /function_name = aws_lambda_function\.app\.function_name[\s\S]*?principal\s+= "apigateway\.amazonaws\.com"\s*source_arn\s+= "\$\{aws_apigatewayv2_api\.app\.execution_arn\}\/\*"/);
  const outputs = read('./nuon/terraform/outputs.tf');
  assert.deepEqual([...outputs.matchAll(/^output "([a-z_]+)"/gm)].map((m) => m[1]), ['app_url', 'version', 'user_pool_id', 'notes_table', 'region', 'resources_json']);
  assert.match(outputs, /output "app_url" \{[\s\S]*?value\s+= aws_apigatewayv2_api\.app\.api_endpoint/);
});

// A new AWS account refuses any reservation of Lambda capacity, so none may come back, and requests are capped by the
// stage's throttle, driven by the module's one request setting.
test('nothing reserves Lambda capacity or uses a function URL, and the stage throttle reads the setting', () => {
  const vars = read('./nuon/terraform/variables.tf');
  for (const text of [tf, vars, read('./nuon/terraform/outputs.tf')]) {
    for (const gone of ['reserved_concurrent', 'aws_lambda_function_url', 'function_url']) assert.ok(!text.includes(gone), gone);
  }
  const stage = block('aws_apigatewayv2_stage', 'app');
  assert.equal(stage.split('var.max_concurrent_requests').length - 1, 4, 'the stage reads the setting, twice in each of its two blocks');
  assert.equal(tf.split('var.max_concurrent_requests').length - 1, 4, 'and nothing else does');
  const dyn = (name) => new RegExp(`dynamic "${name}" \\{\\s*for_each = var\\.max_concurrent_requests == 0 \\? \\[\\] : \\[var\\.max_concurrent_requests\\]\\s*content \\{\\s*([^{}]*?)\\s*\\}\\s*\\}`)
    .exec(stage)?.[1].split('\n').map((line) => line.trim().replace(/\s+=\s+/, ' = '));
  assert.deepEqual(dyn('default_route_settings'), ['throttling_rate_limit = default_route_settings.value', 'throttling_burst_limit = default_route_settings.value']);
  assert.deepEqual(dyn('route_settings'), ['route_key = "$default"', 'throttling_rate_limit = route_settings.value', 'throttling_burst_limit = route_settings.value']);
  assert.match(vars, new RegExp(`variable "max_concurrent_requests" \\{[^}]*default\\s*= ${DEFAULT_RATE}\\n`));
  assert.ok(vars.includes(`var.max_concurrent_requests <= ${MAX_RATE} `), 'the module accepts the most it says');
});

test('the README\'s costs are the ones deploy/cost.mjs works out', async () => {
  const { mostPerMonth, nuonFixed, throttled, typicalMonth, unthrottled } = await import('./cost.mjs');
  const readme = read('../README.md');
  const usd = (n) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const row = (start) => readme.split('\n').find((l) => l.startsWith(`| ${start}`)) ?? '';
  const typical = typicalMonth().reduce((a, l) => a + l.usd, 0);
  assert.ok(row('A team of 20').includes(usd(Math.round(typical * 100) / 100)), 'typical month');
  assert.ok(row('The most it can cost with the throttle').endsWith(`| ${usd(mostPerMonth(throttled(DEFAULT_RATE)).total)} |`), 'throttled ceiling');
  assert.ok(row('The same with no throttle (').endsWith(`| ${usd(mostPerMonth(unthrottled(10)).total)} |`), 'new account ceiling');
  assert.ok(row('The same with no throttle, once').endsWith(`| ${usd(mostPerMonth(unthrottled(1000)).total)} |`), '1,000 at once ceiling');
  const fixed = Object.values(nuonFixed()).reduce((a, b) => a + b, 0);
  assert.ok(row('Nuon adds').endsWith(`| ${usd(Math.round(fixed * 100) / 100)} |`), 'Nuon fixed');
});

test('the installer\'s front page gives the month deploy/cost.mjs works out: Nuon\'s fixed parts plus the typical team', async () => {
  const { nuonFixed, typicalMonth } = await import('./cost.mjs');
  const { cost } = JSON.parse(read('./nuon/installer.json'));
  const fixed = Object.values(nuonFixed()).reduce((a, b) => a + b, 0);
  const typical = typicalMonth().reduce((a, l) => a + l.usd, 0);
  assert.equal(cost.monthly, Math.round(fixed + typical), 'about this much a month');
  assert.ok(cost.note.includes(`$${Math.round(fixed)} of it`), `the installer's part: ${cost.note}`);
  assert.ok(cost.note.includes(`a team of 20 adds about $${Math.round(typical)}`), `the team's part: ${cost.note}`);
});

test('the cost of the checks for changes is counted at the page\'s own pace', async () => {
  const { AWAY_CHECK_SECONDS, CHECK_SECONDS, IN_VIEW, QUIET_CHECK_SECONDS, checkRate, checksPerDay, mostPerMonth, tabsThatFit, throttled, typicalMonth } = await import('./cost.mjs');
  const page = read('../app/page/notes.js');
  const ms = (name) => Number(new RegExp(`const ${name} = ([\\d_]+);`).exec(page)?.[1].replaceAll('_', ''));
  assert.equal(ms('CHECK_MS'), CHECK_SECONDS * 1000, 'the page checks as often as the estimate counts while the person is active');
  assert.equal(ms('QUIET_CHECK_MS'), QUIET_CHECK_SECONDS * 1000, 'and after a quiet minute');
  assert.equal(ms('AWAY_CHECK_MS'), AWAY_CHECK_SECONDS * 1000, 'and after 5 quiet minutes');
  assert.equal(ms('QUIET_MS'), 60_000);
  assert.equal(ms('AWAY_MS'), 300_000);
  const readme = read('../README.md');
  for (const s of [CHECK_SECONDS, QUIET_CHECK_SECONDS, AWAY_CHECK_SECONDS]) assert.ok(readme.includes(`every ${s} seconds`), `the README says every ${s} seconds`);
  const hours = IN_VIEW.active + IN_VIEW.quiet + IN_VIEW.away;
  const n = (x) => x.toLocaleString('en-US');
  assert.equal(checksPerDay(IN_VIEW), 1800);
  assert.ok(readme.includes(`| A team of 20, each with the page in view ${hours} hours a workday (${n(checksPerDay(IN_VIEW))} checks for changes)`));
  assert.ok(readme.includes(`${n(checksPerDay(IN_VIEW))} checks, where a fixed 3 seconds would send ${n(hours * 3600 / CHECK_SECONDS)}`));
  // What fits in the throttle, as the README says it.
  assert.ok(readme.includes(`fits ${tabsThatFit(DEFAULT_RATE, 'active')} active\ntabs, ${tabsThatFit(DEFAULT_RATE, 'quiet')} quiet ones or ${tabsThatFit(DEFAULT_RATE, 'away')} away ones`));
  assert.deepEqual([tabsThatFit(DEFAULT_RATE, 'active'), tabsThatFit(MAX_RATE, 'active')], [4, 15]);
  const mix = { active: 5, quiet: 5, away: 10 };
  assert.equal(checkRate(mix).toFixed(2), '2.50');
  assert.ok(readme.includes(`uses ${Number(checkRate(mix).toFixed(1))} requests a second, ${Math.round(100 * checkRate(mix) / DEFAULT_RATE)}% of the throttle`));
  assert.ok(readme.includes(`need ${checkRate({ active: 20 }).toFixed(1)} a second`));
  const usd = (x) => `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  assert.ok(readme.includes(`from ${usd(mostPerMonth(throttled(DEFAULT_RATE)).total)} to ${usd(mostPerMonth(throttled(MAX_RATE)).total)}`), 'the proposal names both ceilings');
  // A month's checks: 20 people, 21 workdays, each billed by API Gateway and Lambda.
  const api = typicalMonth().find((l) => l.part === 'api');
  assert.equal(api.requests, 20 * 21 * (100 + checksPerDay(IN_VIEW)));
});
