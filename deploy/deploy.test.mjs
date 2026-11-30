// What customers run: the CloudFormation template, the Terraform module Nuon runs, the bundled app both carry, and the
// release script's bucket check. The template and the module must make the same app with the same limits.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { bundle, lambdaZip } from '../app/bundle.mjs';
import { memoryStore } from '../app/local.mjs';
import { OUTPUTS } from './build.mjs';
import { bucketProblems, fingerprint } from './cloudformation/release.mjs';
import { BACKUP_DAYS, build, DEFAULT_CONCURRENCY, DEFAULT_RATE, LATEST, MAX_CONCURRENCY, MAX_RATE, MAX_READS, MAX_WRITES, SAMPLE_CONNECTOR_ROLE_ARN, template, VERSIONS } from './cloudformation/template.mjs';
import { appConfig } from './nuon/nuon.mjs';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const CONNECTOR = 'arn:aws:iam::111122223333:role/tofu-status-connector';

/**
 * The template's parts as CloudFormation makes them with these parameter values: each Ref to one of them is its value,
 * every Fn::If decided by its Condition (only Fn::Not and Fn::Equals, all the template uses), and every AWS::NoValue
 * left out.
 */
function resolved(t, params) {
  const value = (v) => (v?.Ref !== undefined && Object.hasOwn(params, v.Ref) ? params[v.Ref] : v);
  const holds = (c) => {
    if (c['Fn::Not']) return !holds(c['Fn::Not'][0]);
    if (c['Fn::Equals']) return String(value(c['Fn::Equals'][0])) === String(value(c['Fn::Equals'][1]));
    throw new Error(`unexpected condition ${JSON.stringify(c)}`);
  };
  const NONE = Symbol('no value');
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk).filter((x) => x !== NONE);
    if (!v || typeof v !== 'object') return v;
    if (v.Ref === 'AWS::NoValue') return NONE;
    if (v.Ref !== undefined && Object.hasOwn(params, v.Ref)) return params[v.Ref];
    if (v['Fn::If']) {
      const [name, yes, no] = v['Fn::If'];
      return walk(holds(t.Conditions[name]) ? yes : no);
    }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]).filter(([, x]) => x !== NONE));
  };
  return walk(t.Resources);
}

test('the template has the eleven parts, and every part waits for the status reader', () => {
  const t = template({ version: 'v1', connectorRoleArn: CONNECTOR });
  const types = Object.fromEntries(Object.entries(t.Resources).map(([id, r]) => [id, r.Type]));
  assert.deepEqual(types, {
    NotesTable: 'AWS::DynamoDB::Table',
    TeamCodeSecret: 'AWS::SecretsManager::Secret',
    AppLogGroup: 'AWS::Logs::LogGroup',
    AppRole: 'AWS::IAM::Role',
    AppFunction: 'AWS::Lambda::Function',
    AppApi: 'AWS::ApiGatewayV2::Api',
    AppApiIntegration: 'AWS::ApiGatewayV2::Integration',
    AppApiRoute: 'AWS::ApiGatewayV2::Route',
    AppApiStage: 'AWS::ApiGatewayV2::Stage',
    AppApiInvokeAccess: 'AWS::Lambda::Permission',
    StatusReaderRole: 'AWS::IAM::Role',
  });
  for (const [id, r] of Object.entries(t.Resources)) {
    if (id === 'StatusReaderRole') assert.equal(r.DependsOn, undefined);
    else assert.ok(r.DependsOn.includes('StatusReaderRole'), id);
  }
  assert.deepEqual(t.Resources.AppFunction.DependsOn, ['StatusReaderRole', 'AppLogGroup']);
  assert.deepEqual(t.Resources.AppApiStage.DependsOn, ['StatusReaderRole', 'AppApiRoute'], 'the stage\'s first deployment holds the route');
});

test('the vendor can only read this stack, only through its own role and the customer\'s external id', () => {
  const reader = template({ version: 'v2', connectorRoleArn: CONNECTOR }).Resources.StatusReaderRole.Properties;
  // The vendor's account is the principal and the role's ARN a condition: IAM keeps a role named as a principal by its
  // internal id, so trust in the role itself would end when the vendor makes its job role again.
  assert.deepEqual(reader.AssumeRolePolicyDocument.Statement, [{
    Effect: 'Allow',
    Principal: { AWS: 'arn:aws:iam::111122223333:root' },
    Action: 'sts:AssumeRole',
    Condition: {
      StringEquals: { 'sts:ExternalId': { Ref: 'TofuStatusExternalId' } },
      ArnEquals: { 'aws:PrincipalArn': CONNECTOR },
    },
  }]);
  assert.ok(!JSON.stringify(reader.AssumeRolePolicyDocument).includes('*'), 'no wildcard lets in another role of that account');
  const gov = template({ version: 'v2', connectorRoleArn: 'arn:aws-us-gov:iam::111122223333:role/path/tofu-status-connector' }).Resources.StatusReaderRole.Properties;
  assert.deepEqual([gov.AssumeRolePolicyDocument.Statement[0].Principal, gov.AssumeRolePolicyDocument.Statement[0].Condition.ArnEquals], [
    { AWS: 'arn:aws-us-gov:iam::111122223333:root' }, { 'aws:PrincipalArn': 'arn:aws-us-gov:iam::111122223333:role/path/tofu-status-connector' },
  ]);
  // Only what the status job calls (DescribeStacks, DescribeStackEvents, ListStackResources): no DescribeStackResources.
  assert.deepEqual(reader.Policies, [{
    PolicyName: 'read-this-stack-only',
    PolicyDocument: {
      Version: '2012-10-17',
      Statement: [{
        Effect: 'Allow',
        Action: ['cloudformation:DescribeStacks', 'cloudformation:DescribeStackEvents', 'cloudformation:ListStackResources'],
        Resource: { Ref: 'AWS::StackId' },
      }],
    },
  }]);
  assert.equal(reader.ManagedPolicyArns, undefined);
  assert.deepEqual(reader.RoleName, { 'Fn::Sub': '${AWS::StackName}-tofu-status-reader' });
});

test('the app may touch only its own logs, table and team code', () => {
  const role = template({ version: 'v2' }).Resources.AppRole.Properties;
  assert.deepEqual(role.AssumeRolePolicyDocument.Statement, [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }]);
  assert.equal(role.ManagedPolicyArns, undefined);
  const statements = role.Policies.flatMap((p) => p.PolicyDocument.Statement);
  assert.deepEqual(statements.map((s) => [s.Sid, s.Action, s.Resource]), [
    ['OwnLogs', ['logs:CreateLogStream', 'logs:PutLogEvents'], { 'Fn::GetAtt': ['AppLogGroup', 'Arn'] }],
    ['OwnTable', ['dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'], { 'Fn::GetAtt': ['NotesTable', 'Arn'] }],
    ['TeamCode', 'secretsmanager:GetSecretValue', { Ref: 'TeamCodeSecret' }],
  ]);
  assert.ok(statements.every((s) => s.Effect === 'Allow' && !JSON.stringify(s).includes('*')));
});

test('the table caps its reads and writes, keeps 35 days of backups, and says plainly that removal deletes it', () => {
  const table = template({ version: 'v2' }).Resources.NotesTable;
  assert.equal(table.DeletionPolicy, 'Delete');
  assert.equal(table.UpdateReplacePolicy, 'Retain');
  assert.equal(table.Properties.BillingMode, 'PAY_PER_REQUEST');
  assert.deepEqual(table.Properties.OnDemandThroughput, { MaxReadRequestUnits: 25, MaxWriteRequestUnits: 5 });
  assert.deepEqual(table.Properties.PointInTimeRecoverySpecification, { PointInTimeRecoveryEnabled: true, RecoveryPeriodInDays: 35 });
  assert.equal(table.Properties.GlobalSecondaryIndexes, undefined, 'one key, no indexes to pay for');
});

test('the function runs the bundled app with no reserved concurrency, which a new account refuses, and logs one line a request', () => {
  const t = template({ version: 'v2' });
  const fn = t.Resources.AppFunction.Properties;
  assert.equal(fn.Code.ZipFile, bundle());
  assert.ok(Buffer.byteLength(fn.Code.ZipFile) < 4 * 1024 * 1024, 'CloudFormation takes inline code up to 4 MB');
  // AWS: "Specified ReservedConcurrentExecutions for function decreases account's UnreservedConcurrentExecution below
  // its minimum value of [10]". No part of any release may reserve concurrency, or be a function URL.
  for (const version of Object.keys(VERSIONS)) {
    const text = JSON.stringify(template({ version }).Resources);
    for (const gone of ['ReservedConcurrentExecutions', 'AWS::Lambda::Url', 'FunctionUrl', 'InvokeFunctionUrl']) assert.ok(!text.includes(gone), `${version}: ${gone}`);
  }
  assert.deepEqual(fn.LoggingConfig, { LogFormat: 'JSON', ApplicationLogLevel: 'INFO', SystemLogLevel: 'WARN', LogGroup: { Ref: 'AppLogGroup' } });
  assert.deepEqual(Object.keys(fn.Environment.Variables).sort(), ['APP_VERSION', 'TABLE_NAME', 'TEAM_CODE_SECRET_ARN', 'TEAM_NAME']);
});

test('the web address is an HTTP API that hands every request to the function as payload format 2.0, and only it may call the function', () => {
  const r = template({ version: 'v2' }).Resources;
  assert.deepEqual(r.AppApi.Properties, { Name: { 'Fn::Sub': '${AWS::StackName}-app' }, Description: 'Shared notes by Tofu test vendor: the notes page and its API', ProtocolType: 'HTTP' });
  assert.deepEqual(r.AppApiIntegration.Properties, { ApiId: { Ref: 'AppApi' }, IntegrationType: 'AWS_PROXY', IntegrationUri: { 'Fn::GetAtt': ['AppFunction', 'Arn'] }, PayloadFormatVersion: '2.0' });
  // One route for every method and path, open to anyone: the app asks for the team code itself.
  assert.deepEqual(r.AppApiRoute.Properties, { ApiId: { Ref: 'AppApi' }, RouteKey: '$default', AuthorizationType: 'NONE', Target: { 'Fn::Sub': 'integrations/${AppApiIntegration}' } });
  assert.deepEqual([r.AppApiStage.Properties.ApiId, r.AppApiStage.Properties.StageName, r.AppApiStage.Properties.AutoDeploy], [{ Ref: 'AppApi' }, '$default', true]);
  // The function's only permission: API Gateway, for this API's own requests, and nobody else.
  const permissions = Object.values(r).filter((x) => x.Type === 'AWS::Lambda::Permission').map((x) => x.Properties);
  assert.deepEqual(permissions, [{
    FunctionName: { Ref: 'AppFunction' },
    Action: 'lambda:InvokeFunction',
    Principal: 'apigateway.amazonaws.com',
    SourceArn: { 'Fn::Sub': 'arn:${AWS::Partition}:execute-api:${AWS::Region}:${AWS::AccountId}:${AppApi}/*' },
  }]);
  // The status job reads every output; the notes page's address is now the API's.
  const outputs = template({ version: 'v2' }).Outputs;
  assert.deepEqual(Object.keys(outputs), ['AppUrl', 'Version', 'TeamCodeSecretArn', 'NotesTable', 'Region']);
  assert.deepEqual(outputs.AppUrl.Value, { 'Fn::GetAtt': ['AppApi', 'ApiEndpoint'] });
});

test('the API lets 3 requests a second through unless the customer sets 0, which leaves the stage with no throttle at all', () => {
  const t = template({ version: 'v2' });
  assert.deepEqual(Object.keys(t.Parameters), ['TeamName', 'MaxConcurrentRequests', 'TofuStatusExternalId']);
  const p = t.Parameters.MaxConcurrentRequests;
  assert.deepEqual([p.Type, p.Default, p.MinValue, p.MaxValue], ['Number', 3, 0, 10]);
  assert.deepEqual([DEFAULT_RATE, MAX_RATE], [3, 10]);
  assert.match(p.Description, /requests a second/);
  assert.equal(t.Metadata['AWS::CloudFormation::Interface'].ParameterLabels.MaxConcurrentRequests.default, 'Requests a second');
  assert.deepEqual(t.Conditions, { ThrottleRequests: { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'MaxConcurrentRequests' }, '0'] }] } });
  const settings = (value) => resolved(t, { MaxConcurrentRequests: value }).AppApiStage.Properties.DefaultRouteSettings;
  assert.deepEqual(settings('3'), { ThrottlingRateLimit: '3', ThrottlingBurstLimit: '3' });
  assert.deepEqual(settings('10'), { ThrottlingRateLimit: '10', ThrottlingBurstLimit: '10' });
  assert.deepEqual(settings('0'), {}, 'no rate and no burst: the stage has no throttle of its own');
  // The setting feeds the throttle and nothing else.
  const uses = Object.entries(t.Resources).filter(([, x]) => JSON.stringify(x).includes('"MaxConcurrentRequests"')).map(([id]) => id);
  assert.deepEqual(uses, ['AppApiStage']);
});

test('v1 and v2 differ only in the app version; v3 adds a layer that does not exist', () => {
  const strip = (t) => JSON.stringify(t).replaceAll('"APP_VERSION":"v1"', '"APP_VERSION":"v2"').replaceAll('"Value":"v1"', '"Value":"v2"');
  const [v1, v2, v3] = ['v1', 'v2', 'v3'].map((version) => template({ version }));
  assert.equal(strip(v1), JSON.stringify(v2));
  assert.equal(v1.Resources.AppFunction.Properties.Environment.Variables.APP_VERSION, 'v1');
  assert.equal(v3.Resources.AppFunction.Properties.Environment.Variables.APP_VERSION, 'v2');
  assert.deepEqual(v3.Resources.AppFunction.Properties.Layers, [{ 'Fn::Sub': 'arn:aws:lambda:${AWS::Region}:123456789012:layer:notes-helpers:1' }]);
  delete v3.Resources.AppFunction.Properties.Layers;
  assert.deepEqual(v3, v2);
  assert.equal(LATEST, 'v2');
  assert.ok(VERSIONS.v3.broken && !VERSIONS.v2.broken && !VERSIONS.v1.broken);
});

test('a build is the same bytes every time, and refuses an unknown version or a role that is not a role', () => {
  assert.equal(build('v2', { connectorRoleArn: CONNECTOR }), build('v2', { connectorRoleArn: CONNECTOR }));
  assert.ok(build('v2').endsWith('}\n'));
  assert.ok(build('v2').includes(SAMPLE_CONNECTOR_ROLE_ARN));
  assert.ok(Buffer.byteLength(build('v3')) < 1024 * 1024, 'CloudFormation reads templates from S3 up to 1 MB');
  assert.throws(() => build('v9'), /unknown version "v9"/);
  for (const bad of ['arn:aws:iam::111122223333:user/alice', 'arn:aws:iam::1111:role/x', 'role/x', 'arn:aws:iam::111122223333:role/x"}']) {
    assert.throws(() => build('v2', { connectorRoleArn: bad }), /not an IAM role ARN/, bad);
  }
});

test('the committed template.json and lambda.zip match their sources (npm run build)', () => {
  for (const [file, make] of Object.entries(OUTPUTS)) {
    assert.ok(readFileSync(new URL(`../${file}`, import.meta.url)).equals(make()), `${file} is out of date: run npm run build`);
  }
});

test('lambda.zip holds index.js alone, readable by Lambda, with the right checksum', () => {
  const zip = lambdaZip();
  const data = Buffer.from(bundle());
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const nameLength = zip.readUInt16LE(26);
  assert.equal(zip.subarray(30, 30 + nameLength).toString(), 'index.js');
  assert.equal(zip.readUInt16LE(8), 0, 'stored, not compressed');
  assert.equal(zip.readUInt32LE(14), crc32(data));
  assert.ok(zip.subarray(30 + nameLength, 30 + nameLength + data.length).equals(data));
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  assert.equal(zip.readUInt16LE(end + 10), 1, 'one file');
  const central = zip.readUInt32LE(end + 16);
  assert.equal(zip.readUInt32LE(central), 0x02014b50);
  assert.equal(zip.readUInt32LE(central + 38) >>> 16, 0o100644, 'a regular file Lambda\'s user can read');
});

test('the bundled index.js runs on its own and serves the same page as the source', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shared-notes-bundle-'));
  try {
    writeFileSync(join(dir, 'index.js'), bundle());
    const require = createRequire(join(dir, 'index.js'));
    const built = require('./index.js');
    const source = createRequire(import.meta.url)('../app/server.js');
    const page = async (mod) => {
      const app = mod.createApp({ env: { APP_VERSION: 'v2' }, store: memoryStore(), readTeamCode: async () => 'x'.repeat(24), log: () => {} });
      return app.handle({ rawPath: '/', headers: { host: 'example.com' }, requestContext: { http: { method: 'GET' } } });
    };
    const [a, b] = await Promise.all([page(built), page(source)]);
    assert.equal(a.statusCode, 200);
    assert.equal(a.body, b.body);
    assert.equal(a.headers['Content-Security-Policy'], b.headers['Content-Security-Policy']);
    assert.equal(typeof built.handler, 'function');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Both ways of shipping now make the same app by the same means: an HTTP API whose stage throttle caps requests a
// second, so nothing reserves Lambda capacity, which a new account refuses.
test('the Terraform module makes the same app as the template, with the same table, function and permissions', () => {
  const tf = read('./nuon/terraform/main.tf');
  const t = template({ version: 'v2' });
  assert.match(tf, new RegExp(`max_read_request_units\\s*=\\s*${MAX_READS}\\b`));
  assert.match(tf, new RegExp(`max_write_request_units\\s*=\\s*${MAX_WRITES}\\b`));
  assert.match(tf, new RegExp(`recovery_period_in_days\\s*=\\s*${BACKUP_DAYS}\\b`));
  assert.match(tf, /billing_mode\s*=\s*"PAY_PER_REQUEST"/);
  for (const s of t.Resources.AppRole.Properties.Policies[0].PolicyDocument.Statement) {
    const actions = [s.Action].flat().map((a) => `"${a}"`).join(', ');
    assert.ok(tf.includes(`Sid = "${s.Sid}", Effect = "Allow", Action = ${Array.isArray(s.Action) ? `[${actions}]` : actions}`), s.Sid);
  }
  const fn = t.Resources.AppFunction.Properties;
  for (const [key, value] of Object.entries({ runtime: fn.Runtime, handler: fn.Handler, memory_size: fn.MemorySize, timeout: fn.Timeout })) {
    assert.match(tf, new RegExp(`${key}\\s*=\\s*"?${value}"?\\n`), key);
  }
  assert.match(tf, /architectures\s*=\s*\["arm64"\]/);
  for (const name of Object.keys(fn.Environment.Variables)) assert.match(tf, new RegExp(`\\b${name}\\s*=`), name);
  assert.match(tf, /logging_config \{\s*log_format\s*= "JSON"\s*application_log_level = "INFO"\s*system_log_level\s*= "WARN"\s*log_group\s*= aws_cloudwatch_log_group\.app\.name\s*\}/);
  // The web address, as the template builds it: an HTTP API that proxies every request to the function as payload
  // format 2.0, one $default route open to anyone, a $default stage, and one permission for this API's requests only.
  assert.match(tf, /resource "aws_apigatewayv2_api" "app" \{\s*name\s+= "\$\{local\.name\}-app"\s*description\s+= "Shared notes by Tofu test vendor: the notes page and its API"\s*protocol_type = "HTTP"\s*\}/);
  assert.match(tf, /resource "aws_apigatewayv2_integration" "app" \{[\s\S]*?integration_type\s+= "AWS_PROXY"[\s\S]*?integration_uri\s+= aws_lambda_function\.app\.invoke_arn[\s\S]*?payload_format_version = "2\.0"[\s\S]*?\n\}/);
  assert.match(tf, /resource "aws_apigatewayv2_route" "app" \{[\s\S]*?route_key\s+= "\$default"[\s\S]*?authorization_type = "NONE"[\s\S]*?target\s+= "integrations\/\$\{aws_apigatewayv2_integration\.app\.id\}"/);
  assert.match(tf, /resource "aws_apigatewayv2_stage" "app" \{[\s\S]*?name\s+= "\$default"[\s\S]*?auto_deploy = true[\s\S]*?depends_on = \[aws_apigatewayv2_route\.app\]/);
  assert.match(tf, /resource "aws_lambda_permission" "api" \{[\s\S]*?principal\s+= "apigateway\.amazonaws\.com"[\s\S]*?source_arn\s+= "\$\{aws_apigatewayv2_api\.app\.execution_arn\}\/\*"/);
  // The same setting, default and most, as the template's parameter.
  const vars = read('./nuon/terraform/variables.tf');
  assert.match(vars, new RegExp(`variable "max_concurrent_requests" \\{[^}]*default\\s*= ${DEFAULT_CONCURRENCY}\\n`));
  assert.ok(vars.includes(`var.max_concurrent_requests <= ${MAX_CONCURRENCY} `), 'the module accepts the most it says');
  assert.deepEqual([DEFAULT_CONCURRENCY, MAX_CONCURRENCY, DEFAULT_RATE, MAX_RATE], [3, 10, 3, 10]);
});

// The Nuon path is the module, the vendor's app config and commands, and the customer's onboarding file. A new AWS
// account refuses any reservation of Lambda capacity, so none may come back there, and requests are capped the way
// the template caps them: the stage's throttle, driven by the module's one request setting.
test('no part of the Nuon path reserves Lambda capacity or uses a function URL, and the stage throttle reads the setting', () => {
  const tf = read('./nuon/terraform/main.tf');
  const vars = read('./nuon/terraform/variables.tf');
  const outputs = read('./nuon/terraform/outputs.tf');
  const files = [
    ['terraform/main.tf', tf],
    ['terraform/variables.tf', vars],
    ['terraform/outputs.tf', outputs],
    ['terraform/versions.tf', read('./nuon/terraform/versions.tf')],
    ['app.json', read('./nuon/app.json')],
    ['nuon.mjs', read('./nuon/nuon.mjs')],
    ['onboarding.nuon.json', read('../tofu/onboarding.nuon.json')],
  ];
  for (const [name, text] of files) {
    for (const gone of ['reserved_concurrent', 'aws_lambda_function_url', 'function_url', 'AWS::Lambda::Url', 'InvokeFunctionUrl', 'Service Quotas', 'Concurrent executions']) {
      assert.ok(!text.includes(gone), `${name} still has ${gone}`);
    }
  }
  // The setting feeds the throttle and nothing else: the dynamic block reads it twice (the 0 test and the value),
  // and no other part of the module does. 0 leaves the block out, so the stage has no throttle of its own.
  const stage = /resource "aws_apigatewayv2_stage" "app" \{[\s\S]*?\n\}/.exec(tf)[0];
  assert.equal(stage.split('var.max_concurrent_requests').length - 1, 2, 'the stage reads the setting');
  assert.equal(tf.split('var.max_concurrent_requests').length - 1, 2, 'and nothing else does');
  assert.match(stage, /for_each = var\.max_concurrent_requests == 0 \? \[\] : \[var\.max_concurrent_requests\]/);
  assert.match(stage, /throttling_rate_limit\s+= default_route_settings\.value\n\s*throttling_burst_limit = default_route_settings\.value/, 'a rate a second and a burst of as many');
  // The page opens at the API's own address, as the template's does, and the list of parts keeps CloudFormation's names.
  assert.match(outputs, /output "app_url" \{[\s\S]*?value\s+= aws_apigatewayv2_api\.app\.api_endpoint/);
  assert.match(outputs, /\{ type = "AWS::ApiGatewayV2::Api", id = aws_apigatewayv2_api\.app\.id \}/);
  for (const name of ['app_url', 'version', 'notes_table', 'team_code_secret_arn', 'region', 'resources_json']) {
    assert.match(outputs, new RegExp(`^output "${name}"`, 'm'), name);
  }
});

test('the module takes only one secret\'s ARN for the team code, never a wildcard that would let the app read every secret', () => {
  const vars = read('./nuon/terraform/variables.tf');
  const [, pattern] = /variable "team_code_secret_arn" \{[\s\S]*?regex\("([^"]+)", var\.team_code_secret_arn\)/.exec(vars);
  const ok = (arn) => new RegExp(pattern).test(arn);
  assert.ok(ok('arn:aws:secretsmanager:us-east-2:111122223333:secret:shared-notes-team-code-AbCdEf'));
  for (const arn of ['arn:aws:secretsmanager:us-east-2:111122223333:secret:*', 'arn:aws:secretsmanager:us-east-2:111122223333:secret:shared-*', 'arn:aws:secretsmanager:us-east-2:111122223333:secret:', 'arn:aws:secretsmanager:*:111122223333:secret:x']) {
    assert.ok(!ok(arn), arn);
  }
});

test('Nuon\'s app config gives the module every variable it needs, and nothing it does not declare', () => {
  const vars = read('./nuon/terraform/variables.tf');
  const declared = [...vars.matchAll(/^variable "([a-z_]+)" \{([\s\S]*?)^\}/gm)].map(([, name, body]) => ({ name, required: !/\bdefault\s*=/.test(body) }));
  const cfg = appConfig('v2', 'example-vendor/notes');
  const component = cfg.Components.find((c) => c.Name === 'shared_notes').TerraformModule;
  assert.equal(component.PublicRepo.Repo, 'example-vendor/notes');
  assert.equal(component.PublicRepo.Directory, 'deploy/nuon/terraform');
  assert.equal(component.VarsMap.app_version, 'v2');
  const given = Object.keys(component.VarsMap);
  for (const v of declared.filter((d) => d.required)) assert.ok(given.includes(v.name), `app.json passes ${v.name}`);
  for (const name of given) assert.ok(declared.some((d) => d.name === name), `variables.tf declares ${name}`);
  assert.throws(() => appConfig('latest'), /give the version/);
  assert.throws(() => appConfig('v2', 'https://evil.example.com/x'), /owner\/repo/);
  const outputs = read('./nuon/terraform/outputs.tf');
  assert.ok(!/output "[a-z_]*(code|password|token)"/.test(outputs), 'no output named for a secret');
});

test('a release goes only to a private bucket that keeps versions', () => {
  const closed = { PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true } };
  assert.deepEqual(bucketProblems({ versioning: { Status: 'Enabled' }, publicAccess: closed }), []);
  assert.equal(bucketProblems({ versioning: {}, publicAccess: closed }).length, 1);
  assert.equal(bucketProblems({ versioning: { Status: 'Suspended' }, publicAccess: closed }).length, 1);
  const open = structuredClone(closed);
  open.PublicAccessBlockConfiguration.RestrictPublicBuckets = false;
  assert.equal(bucketProblems({ versioning: { Status: 'Enabled' }, publicAccess: open }).length, 1);
  assert.equal(bucketProblems({ versioning: { Status: 'Enabled' }, publicAccess: null }).length, 1);
});

test('the release fingerprint ignores spacing and key order, and changes with the content', () => {
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  assert.equal(fingerprint('{ "b": 1, "a": [ { "d": 2, "c": 3 } ] }'), sha('{"a":[{"c":3,"d":2}],"b":1}'));
  const json = build('v2', { connectorRoleArn: CONNECTOR });
  assert.equal(fingerprint(JSON.stringify(JSON.parse(json))), fingerprint(json));
  assert.notEqual(fingerprint(json), sha(json), 'the page shows the content fingerprint, not the file bytes');
  assert.notEqual(fingerprint(build('v1', { connectorRoleArn: CONNECTOR })), fingerprint(json));
});
