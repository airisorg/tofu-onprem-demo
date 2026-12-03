// What customers run: the CloudFormation template, the Terraform module Nuon runs, the bundled app, and the release
// script's bucket check. The template and the module must make the same app with the same limits, except staff
// sign-in: the template's user pool, while the module keeps the release before it (its lambda.zip) and a team code.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { bundle } from '../app/bundle.mjs';
import { localCognito, memoryStore } from '../app/local.mjs';
import { OUTPUTS } from './build.mjs';
import { bucketProblems, fingerprint } from './cloudformation/release.mjs';
import { ACCESS_MINUTES, ADMIN_EMAIL_PATTERN, BACKUP_DAYS, build, DEFAULT_CONCURRENCY, DEFAULT_RATE, LATEST, MAX_CONCURRENCY, MAX_RATE, MAX_READS, MAX_WRITES, REFRESH_DAYS, SAMPLE_CONNECTOR_ROLE_ARN, SENDER_WAIT_CODE, SENDER_WAIT_MINUTES, SIGN_IN_MINUTES, template, VERSIONS } from './cloudformation/template.mjs';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const CONNECTOR = 'arn:aws:iam::111122223333:role/tofu-status-connector';
// The Nuon module's app: the build from before Cognito sign-in (commit 7f8a3dd), until the module makes a user pool.
const NUON_APP_SHA256 = '666057de8c5e6778ec5d974d9a2ce3267598c72bfc65066492c2b429ff37c2c8';
// A stack's id as CloudFormation fills in AWS::StackId (AWS's documentation example).
const SAMPLE_STACK_ID = 'arn:aws:cloudformation:us-east-2:123456789012:stack/shared-notes/51af3dc0-da77-11e4-872e-1234567db123';
/** A Fn::Join of Fn::Select and Fn::Split over AWS::StackId and AWS::Region, as CloudFormation works it out. */
function joined(v, pseudo = { 'AWS::StackId': SAMPLE_STACK_ID, 'AWS::Region': 'us-east-2' }) {
  if (typeof v === 'string') return v;
  if (v.Ref) return pseudo[v.Ref];
  if (v['Fn::Join']) return v['Fn::Join'][1].map((x) => joined(x, pseudo)).join(v['Fn::Join'][0]);
  if (v['Fn::Select']) return joined(v['Fn::Select'][1], pseudo)[v['Fn::Select'][0]];
  if (v['Fn::Split']) return joined(v['Fn::Split'][1], pseudo).split(v['Fn::Split'][0]);
  throw new Error(`unexpected ${JSON.stringify(v)}`);
}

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

test('the template has the twenty-one parts, and every part waits for the status reader', () => {
  const t = template({ version: 'v1', connectorRoleArn: CONNECTOR });
  const types = Object.fromEntries(Object.entries(t.Resources).map(([id, r]) => [id, r.Type]));
  assert.deepEqual(types, {
    NotesTable: 'AWS::DynamoDB::Table',
    StaffUserPool: 'AWS::Cognito::UserPool',
    StaffSignInDomain: 'AWS::Cognito::UserPoolDomain',
    StaffSignInBranding: 'AWS::Cognito::ManagedLoginBranding',
    StaffAppClient: 'AWS::Cognito::UserPoolClient',
    AdminUser: 'AWS::Cognito::UserPoolUser',
    SenderIdentity: 'AWS::SES::EmailIdentity',
    SenderWaitLogGroup: 'AWS::Logs::LogGroup',
    SenderWaitRole: 'AWS::IAM::Role',
    SenderWaitFunction: 'AWS::Lambda::Function',
    SenderWaitHandover: 'AWS::IAM::RolePolicy',
    SenderConfirmed: 'Custom::SenderConfirmed',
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
  assert.deepEqual(t.Resources.StaffSignInBranding.DependsOn, ['StatusReaderRole', 'StaffSignInDomain']);
  // Cognito refuses to make a pool whose sender nobody has confirmed: the second live install failed on it (11-30).
  assert.deepEqual(t.Resources.StaffUserPool.DependsOn, ['StatusReaderRole', 'SenderConfirmed']);
  // The team code is gone, with everything that read it.
  const text = JSON.stringify(t);
  for (const gone of ['SecretsManager', 'secretsmanager', 'TeamCode', 'TEAM_CODE', 'team code']) assert.ok(!text.includes(gone), gone);
});

test('the user pool: Essentials, sign-in by emailed code (passkeys switched on, a password allowed but given to nobody), only an admin adds people', () => {
  const pool = template({ version: 'v2' }).Resources.StaffUserPool;
  const { EmailConfiguration, ...rest } = pool.Properties;
  assert.deepEqual(rest, {
    UserPoolName: { 'Fn::Sub': '${AWS::StackName}-staff' },
    UserPoolTier: 'ESSENTIALS',
    UsernameAttributes: ['email'],
    UsernameConfiguration: { CaseSensitive: false },
    AutoVerifiedAttributes: ['email'],
    UserAttributeUpdateSettings: { AttributesRequireVerificationBeforeUpdate: ['email'] },
    AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    AccountRecoverySetting: { RecoveryMechanisms: [{ Name: 'admin_only', Priority: 1 }] },
    Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP', 'WEB_AUTHN'] } },
    WebAuthnUserVerification: 'preferred',
    DeletionProtection: 'INACTIVE',
  });
  assert.equal(pool.DeletionPolicy, undefined, 'deleting the stack deletes the pool');
  // Codes go out through SES in this account, from the sender identity the stack makes for AdminEmail.
  assert.deepEqual(EmailConfiguration, {
    EmailSendingAccount: 'DEVELOPER',
    SourceArn: { 'Fn::Sub': 'arn:${AWS::Partition}:ses:${AWS::Region}:${AWS::AccountId}:identity/${SenderIdentity}' },
    From: { 'Fn::Sub': 'Shared notes <${AdminEmail}>' },
  });
});

test('the sign-in domain is a Cognito prefix domain on managed login 2, named from the stack\'s own id, and the pool names no passkey relying party', () => {
  const r = template({ version: 'v2' }).Resources;
  assert.deepEqual(r.StaffSignInDomain.Properties, { UserPoolId: { Ref: 'StaffUserPool' }, Domain: { 'Fn::Join': ['', ['notes-', { 'Fn::Select': [2, { 'Fn::Split': ['/', { Ref: 'AWS::StackId' }] }] }]] }, ManagedLoginVersion: 2 });
  const prefix = joined(r.StaffSignInDomain.Properties.Domain);
  assert.equal(prefix, 'notes-51af3dc0-da77-11e4-872e-1234567db123');
  // Cognito's rules for a prefix (CreateUserPoolDomain's DomainType), and the words it keeps for itself.
  assert.match(prefix, /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
  assert.ok(!/aws|amazon|cognito/.test(prefix));
  // A stack id's last part is always 36 lowercase hex digits and hyphens: every stack's prefix fits.
  assert.equal(joined(r.StaffSignInDomain.Properties.Domain, { 'AWS::StackId': 'arn:aws-us-gov:cloudformation:us-gov-west-1:111122223333:stack/A-Very-Long-Stack-Name-With-Capitals/ffffffff-ffff-ffff-ffff-ffffffffffff' }).length, 42);
  // No relying-party id: the domain's full name (prefix + .auth.<Region>.amazoncognito.com) is 75 characters in
  // us-east-2, CloudFormation's schema for this property takes at most 63, and the first live install failed on it
  // ("#/WebAuthnRelyingPartyID: expected maxLength: 63, actual: 75", 11-30). The API's own type allows 127, so a
  // test against that limit passed. With a prefix domain alone, AWS needs none (a pool made live without one, 11-30).
  assert.equal(`${prefix}.auth.us-east-2.amazoncognito.com`.length, 75);
  assert.equal(Object.hasOwn(r.StaffUserPool.Properties, 'WebAuthnRelyingPartyID'), false);
  assert.deepEqual(r.StaffSignInBranding.Properties, { UserPoolId: { Ref: 'StaffUserPool' }, ClientId: { Ref: 'StaffAppClient' }, UseCognitoProvidedValues: true });
});

test('the app client signs in by code and refreshes, keeps no secret, hides who exists, revokes on sign-out, and its tokens last an hour', () => {
  const client = template({ version: 'v2' }).Resources.StaffAppClient.Properties;
  assert.deepEqual(client, {
    UserPoolId: { Ref: 'StaffUserPool' },
    ClientName: 'notes-page',
    GenerateSecret: false,
    ExplicitAuthFlows: ['ALLOW_USER_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'],
    PreventUserExistenceErrors: 'ENABLED',
    EnableTokenRevocation: true,
    AuthSessionValidity: 10,
    AccessTokenValidity: 60,
    IdTokenValidity: 60,
    RefreshTokenValidity: 30,
    TokenValidityUnits: { AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'days' },
  });
  assert.deepEqual([SIGN_IN_MINUTES, ACCESS_MINUTES, REFRESH_DAYS], [10, 60, 30]);
  // No hosted sign-in flow is open on this client: the page signs in through the function alone.
  for (const gone of ['AllowedOAuthFlows', 'CallbackURLs', 'AllowedOAuthFlowsUserPoolClient']) assert.equal(client[gone], undefined, gone);
  // The function's local stand-in keeps a sign-in open as long as the client does, and its tokens last as long.
  const t = { clock: 0, inbox: [] };
  const pool = localCognito({ now: () => t.clock, send: (to, code) => t.inbox.push(code) });
  assert.equal(pool.issuer.endsWith('us-east-2_LocalPool1'), true);
  return pool.startSignIn('you@example.com').then(async (step) => {
    t.clock = SIGN_IN_MINUTES * 60_000;
    const { expiresIn } = await pool.answerCode({ username: step.username, session: step.session, code: t.inbox[0] });
    assert.equal(expiresIn, ACCESS_MINUTES * 60);
    const late = await pool.startSignIn('you@example.com');
    t.clock += SIGN_IN_MINUTES * 60_000 + 1;
    await assert.rejects(pool.answerCode({ username: late.username, session: late.session, code: t.inbox[1] }), { name: 'NotAuthorizedException' });
  });
});

test('the IT admin is made ahead with AdminEmail, already confirmed, and Cognito sends them no invitation', () => {
  const t = template({ version: 'v2' });
  assert.deepEqual(t.Resources.AdminUser.Properties, {
    UserPoolId: { Ref: 'StaffUserPool' },
    Username: { Ref: 'AdminEmail' },
    UserAttributes: [{ Name: 'email', Value: { Ref: 'AdminEmail' } }, { Name: 'email_verified', Value: 'true' }],
    MessageAction: 'SUPPRESS',
  });
  assert.equal(t.Resources.AdminUser.Properties.TemporaryPassword, undefined, 'no password: a passwordless user');
  assert.deepEqual(t.Resources.SenderIdentity.Properties, { EmailIdentity: { Ref: 'AdminEmail' } });
});

test('the pool waits for the link AWS emails: a function only setup runs, which may read only this stack\'s sender and run itself again, and answers before CloudFormation stops waiting', () => {
  const r = template({ version: 'v2' }).Resources;
  // The sender the wait reads is the one the pool sends from.
  const sender = { 'Fn::Sub': 'arn:${AWS::Partition}:ses:${AWS::Region}:${AWS::AccountId}:identity/${SenderIdentity}' };
  assert.deepEqual(r.StaffUserPool.Properties.EmailConfiguration.SourceArn, sender);
  assert.deepEqual(r.SenderWaitLogGroup, {
    Type: 'AWS::Logs::LogGroup',
    DeletionPolicy: 'Delete',
    UpdateReplacePolicy: 'Delete',
    DependsOn: ['StatusReaderRole'],
    Properties: { LogGroupName: { 'Fn::Sub': '/aws/lambda/${AWS::StackName}-sender-wait' }, RetentionInDays: 7 },
  });
  assert.deepEqual(r.SenderWaitRole, {
    Type: 'AWS::IAM::Role',
    DependsOn: ['StatusReaderRole'],
    Properties: {
      Description: 'Shared notes setup: checks that the sign-in sender is confirmed, and writes its own logs',
      AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }] },
      Policies: [{
        PolicyName: 'sender-wait',
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            { Sid: 'OwnLogs', Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Resource: { 'Fn::GetAtt': ['SenderWaitLogGroup', 'Arn'] } },
            { Sid: 'OwnSender', Effect: 'Allow', Action: 'ses:GetEmailIdentity', Resource: sender },
          ],
        },
      }],
    },
  });
  // Lambda's longest run at its smallest size. deploy/sender-wait.test.mjs runs the code.
  assert.deepEqual(r.SenderWaitFunction, {
    Type: 'AWS::Lambda::Function',
    DependsOn: ['StatusReaderRole', 'SenderWaitLogGroup'],
    Properties: {
      FunctionName: { 'Fn::Sub': '${AWS::StackName}-sender-wait' },
      Description: 'Shared notes setup: waits until the sign-in sender is confirmed',
      Runtime: 'nodejs22.x',
      Architectures: ['arm64'],
      Handler: 'index.handler',
      MemorySize: 128,
      Timeout: 900,
      LoggingConfig: { LogFormat: 'JSON', ApplicationLogLevel: 'INFO', SystemLogLevel: 'WARN', LogGroup: { Ref: 'SenderWaitLogGroup' } },
      Role: { 'Fn::GetAtt': ['SenderWaitRole', 'Arn'] },
      Code: { ZipFile: SENDER_WAIT_CODE },
    },
  });
  // A wait longer than one 15-minute run hands itself on, so the role may run this one function.
  assert.deepEqual(r.SenderWaitHandover, {
    Type: 'AWS::IAM::RolePolicy',
    DependsOn: ['StatusReaderRole'],
    Properties: {
      RoleName: { Ref: 'SenderWaitRole' },
      PolicyName: 'sender-wait-handover',
      PolicyDocument: { Version: '2012-10-17', Statement: [{ Sid: 'OwnFunction', Effect: 'Allow', Action: 'lambda:InvokeFunction', Resource: { 'Fn::GetAtt': ['SenderWaitFunction', 'Arn'] } }] },
    },
  });
  for (const id of ['SenderWaitRole', 'SenderWaitHandover']) assert.ok(!JSON.stringify(r[id]).includes('*'), `${id}: no wildcard`);
  // CloudFormation asks the function once it may hand on, and waits an hour for the answer, its most: longer than the
  // wait, so a customer who never opens the link reads the wait's plain reason, not a timeout.
  assert.deepEqual(r.SenderConfirmed, {
    Type: 'Custom::SenderConfirmed',
    DependsOn: ['StatusReaderRole', 'SenderWaitHandover'],
    Properties: { ServiceToken: { 'Fn::GetAtt': ['SenderWaitFunction', 'Arn'] }, ServiceTimeout: 3600, Identity: { Ref: 'SenderIdentity' } },
  });
  assert.equal(SENDER_WAIT_MINUTES, 50);
  assert.ok(SENDER_WAIT_MINUTES * 60 < r.SenderConfirmed.Properties.ServiceTimeout);
});

test('AdminEmail takes one plain address, has no default so AWS asks for it, and feeds only the admin user and the sender', () => {
  const t = template({ version: 'v2' });
  const p = t.Parameters.AdminEmail;
  assert.deepEqual([p.Type, p.MaxLength, p.AllowedPattern, p.Default], ['String', 254, ADMIN_EMAIL_PATTERN, undefined]);
  const fits = (v) => new RegExp(p.AllowedPattern, 'u').test(v);
  for (const ok of ['it-admin@example.com', 'Ada.Lovelace+notes@mail.example.co.uk', "o'brien@example.org"]) assert.ok(fits(ok), ok);
  for (const bad of ['', 'no-at-sign', 'two@@example.com', 'space in@example.com', 'it-admin@example', 'it-admin@example.c', '<it-admin@example.com>', 'a@b.com\n']) assert.ok(!fits(bad), JSON.stringify(bad));
  // Long values are checked at once: three bounded runs, no repeated group.
  const started = performance.now();
  fits(`${'a'.repeat(64)}@${'b.'.repeat(94)}!`);
  assert.ok(performance.now() - started < 50);
  assert.equal(t.Metadata['AWS::CloudFormation::Interface'].ParameterLabels.AdminEmail.default, 'Your email');
  assert.deepEqual(t.Metadata['AWS::CloudFormation::Interface'].ParameterGroups[0].Parameters, ['TeamName', 'AdminEmail', 'MaxConcurrentRequests']);
  const uses = Object.entries(t.Resources).filter(([, x]) => /"AdminEmail"|\$\{AdminEmail\}/.test(JSON.stringify(x))).map(([id]) => id);
  assert.deepEqual(uses, ['StaffUserPool', 'AdminUser', 'SenderIdentity'], 'the pool uses it only as the From address');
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

test('the app may touch only its own logs and table, and list IAM Identity Center instances for the access portal: Cognito\'s sign-in calls take no AWS permission', () => {
  const role = template({ version: 'v2' }).Resources.AppRole.Properties;
  assert.deepEqual(role.AssumeRolePolicyDocument.Statement, [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }]);
  assert.equal(role.ManagedPolicyArns, undefined);
  const statements = role.Policies.flatMap((p) => p.PolicyDocument.Statement);
  assert.deepEqual(statements, [
    { Sid: 'OwnLogs', Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Resource: { 'Fn::GetAtt': ['AppLogGroup', 'Arn'] } },
    { Sid: 'OwnTable', Effect: 'Allow', Action: ['dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'], Resource: { 'Fn::GetAtt': ['NotesTable', 'Arn'] } },
    // The one call the access portal takes. ListInstances has no resource type and no condition key, so "*" is the
    // narrowest resource AWS takes for it, and it is the only "*" here.
    { Sid: 'AccessPortal', Effect: 'Allow', Action: 'sso:ListInstances', Resource: '*' },
  ]);
  assert.ok(!JSON.stringify(role).includes('cognito'), 'no Cognito permission at all');
  assert.ok(!JSON.stringify(statements.filter((s) => s.Sid !== 'AccessPortal')).includes('*'));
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
  assert.deepEqual(Object.keys(fn.Environment.Variables).sort(), ['APP_VERSION', 'TABLE_NAME', 'TEAM_NAME', 'USER_POOL_CLIENT_ID', 'USER_POOL_ID']);
  assert.deepEqual([fn.Environment.Variables.USER_POOL_ID, fn.Environment.Variables.USER_POOL_CLIENT_ID], [{ Ref: 'StaffUserPool' }, { Ref: 'StaffAppClient' }]);
});

test('the web address is an HTTP API that hands every request to the function as payload format 2.0, and only it may call the function', () => {
  const r = template({ version: 'v2' }).Resources;
  assert.deepEqual(r.AppApi.Properties, { Name: { 'Fn::Sub': '${AWS::StackName}-app' }, Description: 'Shared notes by Tofu test vendor: the notes page and its API', ProtocolType: 'HTTP' });
  assert.deepEqual(r.AppApiIntegration.Properties, { ApiId: { Ref: 'AppApi' }, IntegrationType: 'AWS_PROXY', IntegrationUri: { 'Fn::GetAtt': ['AppFunction', 'Arn'] }, PayloadFormatVersion: '2.0' });
  // One route for every method and path, open to anyone: the app checks the Cognito sign-in itself, so the API needs
  // no authorizer, and its one throttle still covers every request.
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
  assert.deepEqual(Object.keys(outputs), ['AppUrl', 'Version', 'UserPoolId', 'NotesTable', 'Region']);
  assert.deepEqual(outputs.UserPoolId.Value, { Ref: 'StaffUserPool' });
  assert.deepEqual(outputs.AppUrl.Value, { 'Fn::GetAtt': ['AppApi', 'ApiEndpoint'] });
});

test('the API lets 3 requests a second through unless the customer sets 0, which leaves the stage with no throttle at all', () => {
  const t = template({ version: 'v2' });
  assert.deepEqual(Object.keys(t.Parameters), ['TeamName', 'MaxConcurrentRequests', 'AdminEmail', 'TofuStatusExternalId']);
  const p = t.Parameters.MaxConcurrentRequests;
  assert.deepEqual([p.Type, p.Default, p.MinValue, p.MaxValue], ['Number', 3, 0, 10]);
  assert.deepEqual([DEFAULT_RATE, MAX_RATE], [3, 10]);
  assert.match(p.Description, /requests a second/);
  assert.equal(t.Metadata['AWS::CloudFormation::Interface'].ParameterLabels.MaxConcurrentRequests.default, 'Requests a second');
  assert.deepEqual(t.Conditions, { ThrottleRequests: { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'MaxConcurrentRequests' }, '0'] }] } });
  // The $default route carries the throttle, as API Gateway applies it: a live test let 20 of 20 requests at once
  // through a stage default of 3 alone, and turned 16 of 40 away once the route had it too. The stage default holds
  // the same numbers. The whole stage is pinned, so no other route or setting can come in beside them.
  const stage = (value) => resolved(t, { MaxConcurrentRequests: value }).AppApiStage.Properties;
  const shape = (limits) => ({ ApiId: { Ref: 'AppApi' }, StageName: '$default', AutoDeploy: true, DefaultRouteSettings: limits, RouteSettings: { '$default': limits } });
  assert.deepEqual(stage('3'), shape({ ThrottlingRateLimit: '3', ThrottlingBurstLimit: '3' }));
  assert.deepEqual(stage('10'), shape({ ThrottlingRateLimit: '10', ThrottlingBurstLimit: '10' }));
  assert.deepEqual(stage('0'), shape({}), 'no rate and no burst on the route or the stage: the stage has no throttle of its own');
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

test('the committed template.json matches its source (npm run build)', () => {
  assert.deepEqual(Object.keys(OUTPUTS), ['deploy/cloudformation/template.json']);
  for (const [file, make] of Object.entries(OUTPUTS)) {
    assert.ok(readFileSync(new URL(`../${file}`, import.meta.url)).equals(make()), `${file} is out of date: run npm run build`);
  }
});

test('the Nuon module keeps the release before Cognito sign-in, byte for byte, until it makes a user pool of its own', () => {
  const zip = readFileSync(new URL('./nuon/terraform/lambda.zip', import.meta.url));
  assert.equal(createHash('sha256').update(zip).digest('hex'), NUON_APP_SHA256, 'lambda.zip is not remade until the module has a user pool');
  const tf = read('./nuon/terraform/main.tf');
  // The module hands that app what it reads, a team code, and no user pool; the template hands its app the pool.
  assert.ok(zip.includes('TEAM_CODE_SECRET_ARN') && !zip.includes('USER_POOL_ID'));
  assert.match(tf, /TEAM_CODE_SECRET_ARN\s*=\s*var\.team_code_secret_arn/);
  assert.ok(!/USER_POOL_ID|aws_cognito/.test(tf));
});

test('lambda.zip holds index.js alone, readable by Lambda, with the right checksum', () => {
  const zip = readFileSync(new URL('./nuon/terraform/lambda.zip', import.meta.url));
  const data = zip.subarray(30 + zip.readUInt16LE(26), 30 + zip.readUInt16LE(26) + zip.readUInt32LE(18));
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
      const app = mod.createApp({ env: { APP_VERSION: 'v2' }, store: memoryStore(), cognito: localCognito(), log: () => {} });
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
  // Every permission but the access portal's: the module's app (lambda.zip) is the build from before it, which looks
  // up no portal, so the module grants no IAM Identity Center read at all.
  for (const s of t.Resources.AppRole.Properties.Policies[0].PolicyDocument.Statement.filter((x) => x.Sid !== 'AccessPortal')) {
    const actions = [s.Action].flat().map((a) => `"${a}"`).join(', ');
    assert.ok(tf.includes(`Sid = "${s.Sid}", Effect = "Allow", Action = ${Array.isArray(s.Action) ? `[${actions}]` : actions}`), s.Sid);
  }
  assert.ok(!/"sso:|identitystore:/.test(tf));
  assert.ok(!readFileSync(new URL('./nuon/terraform/lambda.zip', import.meta.url)).includes('ListInstances'), 'its app looks up no portal');
  const fn = t.Resources.AppFunction.Properties;
  for (const [key, value] of Object.entries({ runtime: fn.Runtime, handler: fn.Handler, memory_size: fn.MemorySize, timeout: fn.Timeout })) {
    assert.match(tf, new RegExp(`${key}\\s*=\\s*"?${value}"?\\n`), key);
  }
  assert.match(tf, /architectures\s*=\s*\["arm64"\]/);
  // Every variable but the sign-in's: the module's app still signs in with its team code (see the Nuon test below).
  for (const name of Object.keys(fn.Environment.Variables).filter((n) => !n.startsWith('USER_POOL_'))) assert.match(tf, new RegExp(`\\b${name}\\s*=`), name);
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

// The Nuon path is the module, the vendor's app config, and the customer's onboarding file. A new AWS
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
    ...nuonConfigFiles().map((name) => [name, read(`./nuon/${name}`)]),
    ['onboarding.nuon.json', read('../tofu/onboarding.nuon.json')],
  ];
  for (const [name, text] of files) {
    for (const gone of ['reserved_concurrent', 'aws_lambda_function_url', 'function_url', 'AWS::Lambda::Url', 'InvokeFunctionUrl', 'Service Quotas', 'Concurrent executions']) {
      assert.ok(!text.includes(gone), `${name} still has ${gone}`);
    }
  }
  // The setting feeds the throttle and nothing else: the stage's two dynamic blocks read it twice each (the 0 test and
  // the value), and no other part of the module does. The $default route's block is the throttle API Gateway applies
  // (a live test let 20 of 20 requests at once through the stage default alone); the stage default holds the same
  // numbers. 0 leaves both blocks out, so the stage has no throttle of its own.
  const stage = /resource "aws_apigatewayv2_stage" "app" \{[\s\S]*?\n\}/.exec(tf)[0];
  assert.equal(stage.split('var.max_concurrent_requests').length - 1, 4, 'the stage reads the setting, twice in each of its two blocks');
  assert.equal(tf.split('var.max_concurrent_requests').length - 1, 4, 'and nothing else does');
  assert.equal(stage.split('dynamic "').length - 1, 2, 'two blocks: the stage default and the $default route');
  // Each block, line by line (spacing aside): left out at 0, else a rate a second and a burst of as many, and nothing more.
  const block = (name) => new RegExp(`dynamic "${name}" \\{\\s*for_each = var\\.max_concurrent_requests == 0 \\? \\[\\] : \\[var\\.max_concurrent_requests\\]\\s*content \\{\\s*([^{}]*?)\\s*\\}\\s*\\}`)
    .exec(stage)?.[1].split('\n').map((line) => line.trim().replace(/\s+=\s+/, ' = '));
  assert.deepEqual(block('default_route_settings'), ['throttling_rate_limit = default_route_settings.value', 'throttling_burst_limit = default_route_settings.value']);
  assert.deepEqual(block('route_settings'), ['route_key = "$default"', 'throttling_rate_limit = route_settings.value', 'throttling_burst_limit = route_settings.value']);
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

// Nuon's app config: the TOML files in deploy/nuon and the policies they name, in Nuon's documented layout. The
// Terraform module beside them is code, not config.
function nuonConfigFiles(dir = '') {
  return readdirSync(new URL(`./nuon/${dir}`, import.meta.url), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}${e.name}`;
    if (e.isDirectory()) return rel === 'terraform' ? [] : nuonConfigFiles(`${rel}/`);
    return [rel];
  }).sort();
}

/** The TOML Nuon's config files use here: tables, arrays of tables, strings (one line or triple-quoted), booleans, numbers, arrays. */
function toml(text) {
  const root = {};
  const walk = (path) => path.reduce((cur, key) => (Array.isArray(cur[key]) ? cur[key].at(-1) : (cur[key] ??= {})), root);
  let table = root;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    let m = /^\[\[([a-z_.]+)\]\]$/.exec(line);
    if (m) {
      const path = m[1].split('.');
      const parent = walk(path.slice(0, -1));
      (parent[path.at(-1)] ??= []).push((table = {}));
      continue;
    }
    if ((m = /^\[([a-z_.]+)\]$/.exec(line))) {
      table = walk(m[1].split('.'));
      continue;
    }
    m = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line);
    assert.ok(m, `not TOML this reader knows: ${line}`);
    assert.ok(!(m[1] in table), `${m[1]} is set twice`);
    if (m[2] === '"""') {
      const body = [];
      while (!lines[++i].includes('"""')) body.push(lines[i]);
      table[m[1]] = `${body.join('\n')}\n`;
    } else {
      table[m[1]] = JSON.parse(m[2]);
    }
  }
  return root;
}
const nuon = (file) => toml(read(`./nuon/${file}`));
const policy = (file) => JSON.parse(read(`./nuon/permissions/${file}`));
const list = (x) => [x].flat();
const glob = (pattern, value) => new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i').test(value);
const INSTALL = '{{.nuon.install.id}}';

test('Nuon\'s app config is a standard config folder: the files Nuon reads, with no API payload or sync script', () => {
  assert.deepEqual(nuonConfigFiles(), [
    'branch.toml',
    'components/0-shared-notes.toml',
    'inputs.toml',
    'metadata.toml',
    'permissions/boundary.json',
    'permissions/deprovision.toml',
    'permissions/maintenance.toml',
    'permissions/manage.json',
    'permissions/provision.toml',
    'permissions/teardown.json',
    'runner.toml',
    'sandbox.toml',
    'secrets.toml',
    'stack.toml',
  ]);
  const meta = nuon('metadata.toml');
  assert.equal(meta.display_name, 'Shared Notes');
  assert.ok(meta.version && meta.description && meta.readme.startsWith('# Shared Notes\n'));
  assert.equal(nuon('stack.toml').type, 'aws-cloudformation');
  assert.equal(nuon('runner.toml').runner_type, 'aws');
  // Nuon's own parts come at a fixed release, never a branch that moves under the customer.
  assert.match(nuon('runner.toml').init_script_url, /\/refs\/tags\/aws-v[0-9.]+\//);
  for (const key of ['vpc_nested_template_url', 'runner_nested_template_url']) assert.match(nuon('stack.toml')[key], /\/v[0-9.]+\//, key);
});

test('the component gives the module every variable it needs, built from the git branch the app branch tracks', () => {
  const component = nuon('components/0-shared-notes.toml');
  const branch = nuon('branch.toml');
  assert.deepEqual([component.name, component.type], ['shared_notes', 'terraform_module']);
  assert.equal(component.public_repo.directory, 'deploy/nuon/terraform');
  // Nuon builds the module from the branch run's own commit only when the component names the tracked branch.
  assert.equal(component.public_repo.repo, branch.public_repo.repo);
  assert.equal(component.public_repo.branch, branch.public_repo.branch);
  assert.equal(branch.public_repo.directory, 'deploy/nuon');
  assert.ok(branch.run.paths.some((p) => glob(p, 'deploy/nuon/terraform/main.tf')), 'a change to the module starts a run');
  assert.ok(!branch.run.paths.some((p) => glob(p, 'README.md')), 'a change to the README does not');
  assert.equal(branch.install_groups.filter((g) => g.default).length, 1, 'exactly one install group is the default');

  const vars = read('./nuon/terraform/variables.tf');
  const declared = [...vars.matchAll(/^variable "([a-z_]+)" \{([\s\S]*?)^\}/gm)].map(([, name, body]) => ({ name, required: !/\bdefault\s*=/.test(body) }));
  const given = Object.keys(component.vars);
  for (const v of declared.filter((d) => d.required)) assert.ok(given.includes(v.name), `the component passes ${v.name}`);
  for (const name of given) assert.ok(declared.some((d) => d.name === name), `variables.tf declares ${name}`);
  assert.equal(component.vars.install_id, INSTALL);
  assert.match(component.vars.app_version, /^v[0-9]+$/);

  // Each input the component reads is one the installer asks for, in a group it shows.
  const inputs = nuon('inputs.toml');
  for (const [, name] of JSON.stringify(component).matchAll(/\{\{\s*\.nuon\.install\.inputs\.([a-z_]+)\s*\}\}/g)) {
    assert.ok(inputs.input.some((i) => i.name === name), `inputs.toml has ${name}`);
  }
  for (const i of inputs.input) {
    assert.ok(inputs.group.some((g) => g.name === i.group && g.display_name && g.description), `${i.name}'s group is defined`);
    assert.ok(i.display_name && i.description, i.name);
  }
  // The team code is a secret the setup stack keeps in the customer's Secrets Manager, never an input Nuon stores: the
  // module gets only its ARN, from the stack's outputs.
  assert.ok(!inputs.input.some((i) => /code|secret|password|token/.test(i.name)), 'no input holds a secret');
  assert.equal(component.vars.team_code_secret_arn, '{{.nuon.install_stack.outputs.team_code_arn}}');
  const code = nuon('secrets.toml').secret.find((x) => x.name === 'team_code');
  assert.ok(code.required && !code.auto_generate && code.default === undefined, 'the AWS admin types it');
});

test('the roles Nuon makes hold no AdministratorAccess, only this install\'s parts, and nothing beyond their boundary', () => {
  for (const name of nuonConfigFiles()) assert.ok(!read(`./nuon/${name}`).includes('AdministratorAccess'), name);
  const roles = ['provision', 'maintenance', 'deprovision'].map((type) => ({ type, ...nuon(`permissions/${type}.toml`) }));
  const boundary = policy('boundary.json').Statement;
  for (const role of roles) {
    assert.equal(role.name, `${INSTALL}-${role.type}`);
    assert.equal(role.permissions_boundary, './boundary.json', `${role.type} has the boundary`);
    assert.ok(role.policies.length && role.policies.every((p) => !p.managed_policy_name && /^\.\/[a-z]+\.json$/.test(p.contents)), role.type);
    for (const p of role.policies) {
      assert.ok(existsSync(new URL(`./nuon/permissions/${p.contents}`, import.meta.url)), p.contents);
      for (const s of policy(p.contents).Statement) {
        assert.equal(s.Effect, 'Allow');
        for (const action of list(s.Action)) {
          assert.ok(!/^\*$|:\*$/.test(action), `${role.type} grants every ${action}`);
          for (const resource of list(s.Resource)) {
            // This install's own parts, but for an HTTP API and a hosted zone, whose ids come only when they are made,
            // and the reads and creates that name no resource.
            if (resource === '*') {
              assert.ok(/^(ec2:Describe|logs:DescribeLogGroups$|route53:(GetChange|CreateHostedZone)$)/.test(action) || (action.startsWith('kms:') && s.Condition?.StringLike?.['kms:ViaService']), `${role.type}: ${action} on *`);
            } else {
              assert.ok(resource.includes(INSTALL) || /^arn:aws:apigateway:\*::\/(apis|apis\/\*|tags\/\*)$|^arn:aws:route53:::hostedzone\/\*$/.test(resource), `${role.type}: ${action} on ${resource}`);
            }
            const within = boundary.some((b) => list(b.Action).some((a) => glob(a, action)) && list(b.Resource).some((r) => glob(r, resource)) && JSON.stringify(b.Condition) === JSON.stringify(s.Condition));
            assert.ok(within, `${role.type}: ${action} on ${resource} is beyond the boundary`);
          }
        }
      }
    }
  }
  // A role may attach a policy to a Nuon role only for the sandbox's registry access, may hand the app's role only to
  // Lambda, and may never touch a boundary, a user or an access key.
  for (const s of [...policy('manage.json').Statement, ...policy('teardown.json').Statement, ...boundary]) {
    if (list(s.Action).some((a) => /^iam:(Attach|Detach)RolePolicy$/.test(a))) assert.deepEqual(s.Condition, { ArnLike: { 'iam:PolicyARN': `arn:aws:iam::*:policy/ecr-access-${INSTALL}` } });
    if (list(s.Action).includes('iam:PassRole')) assert.deepEqual(s.Condition, { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } });
    assert.ok(!list(s.Action).some((a) => /PermissionsBoundary|^iam:\*|^iam:.*User|AccessKey/.test(a)), s.Sid);
  }
});

test('the deprovision role can only read and delete', () => {
  for (const s of policy('teardown.json').Statement) {
    for (const action of list(s.Action)) assert.match(action, /:(Get|List|Describe|Delete|Detach|Remove|Retire|BatchDelete)|^apigateway:(GET|DELETE)$/, action);
  }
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
