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
  assert.deepEqual(Object.keys(OUTPUTS), ['deploy/nuon/terraform/lambda.zip', 'deploy/nuon/terraform/sender-wait.zip']);
  for (const [file, make] of Object.entries(OUTPUTS)) {
    assert.ok(readFileSync(new URL(`../${file}`, import.meta.url)).equals(make()), `${file} is out of date: run npm run build`);
  }
});

test('each zip holds index.js alone, stored, readable by Lambda, with the right checksum', () => {
  for (const name of ['lambda.zip', 'sender-wait.zip']) {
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
  assert.deepEqual(statements(block('aws_iam_role_policy', 'sender_wait')), [
    { sid: 'OwnLogs', actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resource: '"${aws_cloudwatch_log_group.sender_wait.arn}:*"' },
    { sid: 'OwnSender', actions: ['ses:GetEmailIdentity'], resource: 'local.sender_arn' },
  ]);
  // The boundary names the same parts by the names the module gives them, so it exists before they do.
  assert.deepEqual(statements(block('aws_iam_policy', 'boundary')), [
    { sid: 'OwnLogs', actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resource: '["${local.arn}:logs:${local.where}:log-group:${local.log_group}:*", "${local.arn}:logs:${local.where}:log-group:${local.wait_logs}:*"]' },
    { sid: 'OwnTable', actions: ['dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'], resource: '"${local.arn}:dynamodb:${local.where}:table/${local.name}-notes"' },
    { sid: 'AccessPortal', actions: ['sso:ListInstances'], resource: '"*"' },
    { sid: 'SenderStatus', actions: ['ses:GetEmailIdentity'], resource: '"${local.arn}:ses:${local.where}:identity/*"' },
  ]);
  assert.match(tf, /log_group = "\/aws\/lambda\/\$\{local\.name\}-app"\n/);
  assert.match(tf, /wait_logs = "\/aws\/lambda\/\$\{local\.name\}-sender-wait"\n/);
  assert.match(block('aws_cloudwatch_log_group', 'app'), /name\s+= local\.log_group/);
  assert.match(block('aws_cloudwatch_log_group', 'sender_wait'), /name\s+= local\.wait_logs/);
  assert.match(block('aws_dynamodb_table', 'notes'), /name\s+= "\$\{local\.name\}-notes"/);
  assert.ok(!/cognito-idp:|secretsmanager:/.test(tf), 'no role here may call Cognito or read a secret');
});

test('the user pool: Essentials, sign-in by emailed code through SES from the admin\'s confirmed address, only an admin adds people', () => {
  const pool = block('aws_cognito_user_pool', 'staff');
  for (const line of [
    'user_pool_tier           = "ESSENTIALS"',
    'username_attributes      = ["email"]',
    'auto_verified_attributes = ["email"]',
    'deletion_protection      = "INACTIVE"',
    'case_sensitive = false',
    'attributes_require_verification_before_update = ["email"]',
    'allow_admin_create_user_only = true',
    'name     = "admin_only"',
    'allowed_first_auth_factors = ["PASSWORD", "EMAIL_OTP"]',
    'email_sending_account = "DEVELOPER"',
    'source_arn            = local.sender_arn',
    'from_email_address    = "Shared notes <${var.admin_email}>"',
    'depends_on = [aws_lambda_invocation.sender_wait_3]',
  ]) assert.ok(pool.includes(line), line);
  assert.ok(!/password_policy|lambda_config|sms_configuration|domain/.test(pool));
  // The setup stack makes the sender (deploy/nuon.test.mjs): the module names it by the admin's address in this account
  // and Region, and makes, changes and deletes no SES identity of its own.
  assert.match(tf, /^ {2}sender {5}= var\.admin_email\n {2}sender_arn = "\$\{local\.arn\}:ses:\$\{local\.where\}:identity\/\$\{var\.admin_email\}"\n/m);
  assert.ok(!/resource "aws_sesv?2?_/.test(tf), 'the module makes no SES resource');
  assert.ok(!/aws_cognito_user_pool_domain|aws_cognito_identity_provider/.test(tf), 'no hosted sign-in and no outside identity provider');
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
  const step = await pool.startSignIn('you@example.com');
  t.clock = SIGN_IN_MINUTES * 60_000;
  const { expiresIn } = await pool.answerCode({ username: step.username, session: step.session, code: t.inbox[0] });
  assert.equal(expiresIn, ACCESS_MINUTES * 60);
});

test('the AWS admin is made ahead with their address confirmed, and Cognito sends them no invitation and no password', () => {
  const admin = block('aws_cognito_user', 'admin');
  assert.match(admin, /username\s+= var\.admin_email\n/);
  assert.match(admin, /message_action = "SUPPRESS"/);
  assert.match(admin, /email\s+= var\.admin_email\s+email_verified = "true"/);
  assert.ok(!/password/.test(admin));
  const vars = read('./nuon/terraform/variables.tf');
  const [, pattern] = /variable "admin_email" \{[\s\S]*?regex\("((?:[^"\\]|\\.)+)", var\.admin_email\)/.exec(vars);
  const fits = (v) => new RegExp(JSON.parse(`"${pattern}"`), 'u').test(v);
  for (const ok of ['it-admin@example.com', 'Ada.Lovelace+notes@mail.example.co.uk', "o'brien@example.org"]) assert.ok(fits(ok), ok);
  for (const bad of ['', 'no-at-sign', 'two@@example.com', 'space in@example.com', 'it-admin@example', '<it-admin@example.com>', 'a@b.com\n']) assert.ok(!fits(bad), JSON.stringify(bad));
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
  assert.deepEqual(permissions, ['api']);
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
