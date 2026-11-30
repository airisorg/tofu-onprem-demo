// Shared notes as one CloudFormation template, written as a JS object so each part can carry a comment. The customer
// creates one stack from it in their own AWS account; everything the app needs is in that stack, and deleting the
// stack removes it all. build.mjs writes it as JSON; release.mjs uploads a release for customers.
import { bundle } from '../../app/bundle.mjs';

/** The vendor's status job role. Releases name the real one (release.mjs --connector-role); this sample is AWS's. */
export const SAMPLE_CONNECTOR_ROLE_ARN = 'arn:aws:iam::123456789012:role/tofu-status-connector';

/** Most reads and writes a second the table accepts (DynamoDB on-demand maximum throughput). */
export const MAX_READS = 25;
export const MAX_WRITES = 5;
/** Days of point-in-time backups, the most DynamoDB keeps. The price is per GB whatever the period. */
export const BACKUP_DAYS = 35;
/** The API's throttle, in requests a second: the default, and the most the template accepts. 0 turns it off. */
export const DEFAULT_RATE = 3;
export const MAX_RATE = 10;
/**
 * The Terraform module's request setting (deploy/nuon/terraform): its default and its most, the same as this
 * template's parameter. Neither path reserves Lambda concurrency: AWS refuses a reservation in an account allowed
 * only 10 at once, as a new one is. The API's stage throttle caps the requests on both.
 */
export const DEFAULT_CONCURRENCY = 3;
export const MAX_CONCURRENCY = 10;
/** The function's size and longest run, which bound what each request can cost. */
export const MEMORY_MB = 256;
export const TIMEOUT_SECONDS = 10;
/**
 * Staff sign-in: how long Cognito keeps a sign-in open for its emailed code (the app client's AuthSessionValidity,
 * 3 to 15), how long an access token opens the notes, and how long the page may renew it without a new code.
 */
export const SIGN_IN_MINUTES = 10;
export const ACCESS_MINUTES = 60;
export const REFRESH_DAYS = 30;
/**
 * The IT admin's email, as AdminEmail takes it: one plain address. Three bounded runs and no repeated group, so a
 * long value is checked at once (Tofu's settings rules refuse patterns that can run without end).
 */
export const ADMIN_EMAIL_PATTERN = "^[A-Za-z0-9._%+'-]{1,64}@[A-Za-z0-9.-]{1,189}\\.[A-Za-z]{2,24}$";
/**
 * The most minutes setup waits for the AWS admin to open the link AWS emails them. SES sends nothing from an address
 * until its owner opens that link, and Cognito refuses to make a pool that would send from an unconfirmed one (the
 * second live install failed on it, 11-30). CloudFormation waits an hour at most for a custom resource, so the wait
 * stops sooner and says why.
 */
export const SENDER_WAIT_MINUTES = 50;
/**
 * The function that waits for that link. CommonJS, as Lambda's inline code (index.js) runs it, with only Node and the
 * AWS SDK that Lambda's Node.js runtime carries. A run lasts at most 15 minutes, so near the end of one it hands the
 * same request to a new run of itself until the address is confirmed or the time is up. Delete has nothing to undo:
 * CloudFormation deletes the sender identity itself.
 */
export const SENDER_WAIT_CODE = `'use strict';
const https = require('node:https');
const { SESv2Client, GetEmailIdentityCommand } = require('@aws-sdk/client-sesv2');
const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');
const ses = new SESv2Client({});
const lambda = new LambdaClient({});
const GIVE_UP_MS = ${SENDER_WAIT_MINUTES} * 60 * 1000;
const EVERY_MS = 10 * 1000;

function answer(event, status, reason) {
  const body = JSON.stringify({
    Status: status, Reason: reason, PhysicalResourceId: event.PhysicalResourceId || 'sender-confirmed',
    StackId: event.StackId, RequestId: event.RequestId, LogicalResourceId: event.LogicalResourceId, Data: {},
  });
  const url = new URL(event.ResponseURL);
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: url.hostname, path: url.pathname + url.search, method: 'PUT',
      headers: { 'content-type': '', 'content-length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end(body);
  });
}

async function confirmed(identity) {
  const out = await ses.send(new GetEmailIdentityCommand({ EmailIdentity: identity }));
  return out.VerifiedForSendingStatus === true;
}

exports.handler = async (event, context) => {
  const identity = String((event.ResourceProperties || {}).Identity || '');
  try {
    if (event.RequestType === 'Delete') return await answer(event, 'SUCCESS', 'Nothing to undo.');
    const since = Number(event.WaitingSince) || Date.now();
    while (context.getRemainingTimeInMillis() > 60 * 1000) {
      if (await confirmed(identity)) return await answer(event, 'SUCCESS', 'The sign-in sender is confirmed.');
      if (Date.now() - since > GIVE_UP_MS) {
        return await answer(event, 'FAILED', 'Nobody opened the link AWS emailed to ' + identity + ' within ${SENDER_WAIT_MINUTES} minutes, so the sign-in pool was not made. Install again, and open the email from AWS when it arrives.');
      }
      await new Promise((resolve) => setTimeout(resolve, EVERY_MS));
    }
    await lambda.send(new InvokeCommand({ FunctionName: context.invokedFunctionArn, InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ ...event, WaitingSince: since })) }));
  } catch (error) {
    await answer(event, 'FAILED', 'Could not check the sign-in sender in SES: ' + String((error && (error.name || error.message)) || error).slice(0, 200));
  }
};
`;

/**
 * The releases. v3 is broken on purpose: v2 plus a function layer that does not exist, a mistake no template check
 * catches. AWS refuses it only while it applies the update, then rolls the stack back to v2. The demo shows that.
 */
export const VERSIONS = Object.freeze({
  v1: Object.freeze({ app: 'v1', broken: false, summary: 'The first release: write, edit, pin and export notes.' }),
  v2: Object.freeze({ app: 'v2', broken: false, summary: 'Adds search. The same parts and permissions as v1.' }),
  v3: Object.freeze({ app: 'v2', broken: true, summary: 'For the demo only: refers to a part that does not exist, so AWS stops the update and puts v2 back.' }),
});
export const LATEST = 'v2';

const MISSING_LAYER = 'arn:aws:lambda:${AWS::Region}:123456789012:layer:notes-helpers:1';

const ref = (name) => ({ Ref: name });
/**
 * The sign-in domain's prefix. Cognito's prefix domains are shared by every AWS account in a Region, so the prefix is
 * this stack's own id (the last part of its ARN), which no other stack has: lowercase hex and hyphens, as Cognito takes,
 * and never one of the words it keeps for itself (aws, amazon, cognito).
 */
const STACK_UUID = { 'Fn::Select': [2, { 'Fn::Split': ['/', { Ref: 'AWS::StackId' }] }] };
const SIGN_IN_PREFIX = { 'Fn::Join': ['', ['notes-', STACK_UUID]] };
const getAtt = (resource, attribute) => ({ 'Fn::GetAtt': [resource, attribute] });
const sub = (text) => ({ 'Fn::Sub': text });
const policy = (...Statement) => ({ Version: '2012-10-17', Statement });
/**
 * The API's throttle (MaxConcurrentRequests): that many requests a second, and a burst of as many. With 0 the
 * ThrottleRequests condition is false and both numbers are left out. A new object each time it is used.
 */
const throttle = () => ({
  ThrottlingRateLimit: { 'Fn::If': ['ThrottleRequests', ref('MaxConcurrentRequests'), ref('AWS::NoValue')] },
  ThrottlingBurstLimit: { 'Fn::If': ['ThrottleRequests', ref('MaxConcurrentRequests'), ref('AWS::NoValue')] },
});

/** The template for one release. appCode is the bundled app (app/bundle.mjs), inlined as the function's code. */
export function template({ version, connectorRoleArn = SAMPLE_CONNECTOR_ROLE_ARN, appCode = bundle() }) {
  const release = VERSIONS[version];
  if (!release) throw new Error(`unknown version ${JSON.stringify(version)}: use one of ${Object.keys(VERSIONS).join(', ')}`);
  const role = /^arn:(aws[a-z-]*):iam::(\d{12}):role\/[\w+=,.@/-]{1,512}$/.exec(connectorRoleArn);
  if (!role) throw new Error(`not an IAM role ARN: ${connectorRoleArn}`);
  const vendorAccount = `arn:${role[1]}:iam::${role[2]}:root`;

  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: 'Shared notes by Tofu test vendor: a notes page, its API and its table, all in this AWS account.',
    Metadata: {
      'AWS::CloudFormation::Interface': {
        ParameterGroups: [
          { Label: { default: 'Your notes' }, Parameters: ['TeamName', 'AdminEmail', 'MaxConcurrentRequests'] },
          { Label: { default: 'Set by your setup link' }, Parameters: ['TofuStatusExternalId'] },
        ],
        ParameterLabels: {
          TeamName: { default: 'Team name' },
          AdminEmail: { default: 'Your email' },
          MaxConcurrentRequests: { default: 'Requests a second' },
          TofuStatusExternalId: { default: 'Setup status id' },
        },
      },
    },

    Conditions: {
      ThrottleRequests: { 'Fn::Not': [{ 'Fn::Equals': [ref('MaxConcurrentRequests'), '0'] }] },
    },

    Parameters: {
      TeamName: {
        Type: 'String',
        Default: 'Our team',
        AllowedPattern: '^[A-Za-z0-9 ._-]{1,40}$',
        ConstraintDescription: 'Use 1 to 40 letters, digits, spaces, dots, underscores or hyphens.',
        Description: 'Shown at the top of the notes page.',
      },
      // Every request to the public web address costs a little, even one the app turns away. The API lets this many a
      // second through to the function (its stage throttle) and answers the rest itself with 429 Too Many Requests, so
      // a flood of requests is slowed down instead of billed at full speed (deploy/cost.mjs works out the most a month
      // can cost). The throttle needs no Lambda quota, so every account takes it. 0 turns it off: the account's own
      // limits apply. The name is older than the throttle; links and updates keep using it.
      MaxConcurrentRequests: {
        Type: 'Number',
        Default: DEFAULT_RATE,
        MinValue: 0,
        MaxValue: MAX_RATE,
        ConstraintDescription: `Use a number from 0 to ${MAX_RATE}.`,
        Description: 'The most requests a second the notes page answers: AWS asks faster ones to wait, and the page tries again. 0 means no throttle of its own.',
      },
      // The person who sets the stack up signs in first, with this address: the stack makes their Cognito user, and
      // SES sends everyone's sign-in codes from it once they confirm it (AWS emails it a link). No default: AWS asks
      // for it.
      AdminEmail: {
        Type: 'String',
        MaxLength: 254,
        AllowedPattern: ADMIN_EMAIL_PATTERN,
        ConstraintDescription: 'Use your work email address, such as it-admin@example.com.',
        Description: "Your work email. You sign in to the notes page with it first, and the team's sign-in codes come from it. AWS emails it a link during setup: setup finishes once you open it.",
      },
      TofuStatusExternalId: {
        Type: 'String',
        AllowedPattern: '^[A-Za-z0-9_+=,.@:/-]{16,128}$',
        ConstraintDescription: 'Keep the value your setup link filled in.',
        Description: "Filled in by your setup link. It lets Tofu test vendor read this stack's setup status, settings and outputs, such as the notes page's address, but never your notes or who signs in. Leave it as it is.",
      },
    },

    Resources: readerFirst({
      // The notes. On-demand, so an idle table costs only its storage, with a most-per-second cap so a runaway script
      // or a flood of requests cannot run up the bill. Point-in-time backups let the AWS admin restore the table as it
      // was at any second of the last 35 days. Deleting the stack deletes the table; DynamoDB then keeps one backup of
      // it in this account for 35 days at no charge, and deletes that too. If a later release ever had to replace the
      // table, the old one is kept (UpdateReplacePolicy) rather than deleted.
      NotesTable: {
        Type: 'AWS::DynamoDB::Table',
        DeletionPolicy: 'Delete',
        UpdateReplacePolicy: 'Retain',
        Properties: {
          TableName: sub('${AWS::StackName}-notes'),
          BillingMode: 'PAY_PER_REQUEST',
          OnDemandThroughput: { MaxReadRequestUnits: MAX_READS, MaxWriteRequestUnits: MAX_WRITES },
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
          PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true, RecoveryPeriodInDays: BACKUP_DAYS },
          SSESpecification: { SSEEnabled: true }, // encrypted with the account's AWS managed key for DynamoDB
        },
      },

      // Who may sign in: a Cognito user pool on the Essentials plan, which choice-based sign-in needs. Staff sign in
      // with a code Cognito emails them (EMAIL_OTP). Passkeys (WEB_AUTHN) are switched on for a later release. They
      // set no relying-party id: AWS takes at most 63 characters there, this pool's sign-in domain (below) is 75 long,
      // and that failed the first live install; with a prefix domain alone, none is needed (tried live, 11-30).
      // PASSWORD stays in the list, as Cognito's choice-based sign-in keeps it, but nobody is given a password, and
      // only an admin can reset one. Only an admin adds people: nobody signs themselves up. Deleting the stack deletes
      // the pool and everyone in it.
      StaffUserPool: {
        Type: 'AWS::Cognito::UserPool',
        // Only once the AWS admin has opened the link AWS emailed them: Cognito refuses an unconfirmed sender.
        DependsOn: ['SenderConfirmed'],
        Properties: {
          UserPoolName: sub('${AWS::StackName}-staff'),
          UserPoolTier: 'ESSENTIALS',
          UsernameAttributes: ['email'],
          UsernameConfiguration: { CaseSensitive: false },
          AutoVerifiedAttributes: ['email'],
          UserAttributeUpdateSettings: { AttributesRequireVerificationBeforeUpdate: ['email'] },
          AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
          AccountRecoverySetting: { RecoveryMechanisms: [{ Name: 'admin_only', Priority: 1 }] },
          Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP', 'WEB_AUTHN'] } },
          WebAuthnUserVerification: 'preferred',
          // Emailed codes need SES: Cognito's own sender cannot send them. Cognito sends through SES in this account,
          // from the sender below, and makes its own service-linked role in the account to do so. The pool is made
          // only once the sender is confirmed (SenderConfirmed). While the account is in SES's sandbox, SES sends only
          // to confirmed addresses: the admin's own, until the admin confirms colleagues or asks AWS for production use.
          EmailConfiguration: {
            EmailSendingAccount: 'DEVELOPER',
            SourceArn: sub('arn:${AWS::Partition}:ses:${AWS::Region}:${AWS::AccountId}:identity/${SenderIdentity}'),
            From: sub('Shared notes <${AdminEmail}>'),
          },
          DeletionProtection: 'INACTIVE',
        },
      },
      // Cognito's sign-in pages (managed login, version 2) at a prefix domain of its own: nothing to set up in DNS.
      // The notes page signs in through its own server instead; the domain is the passkeys' relying party.
      StaffSignInDomain: {
        Type: 'AWS::Cognito::UserPoolDomain',
        Properties: { UserPoolId: ref('StaffUserPool'), Domain: SIGN_IN_PREFIX, ManagedLoginVersion: 2 },
      },
      // Managed login needs a style for each app client that uses it: Cognito's own.
      StaffSignInBranding: {
        Type: 'AWS::Cognito::ManagedLoginBranding',
        DependsOn: ['StaffSignInDomain'],
        Properties: { UserPoolId: ref('StaffUserPool'), ClientId: ref('StaffAppClient'), UseCognitoProvidedValues: true },
      },
      // The notes page's own client of the pool. The function signs people in with it by emailed code (USER_AUTH) and
      // renews their access (REFRESH_TOKEN_AUTH); nothing else. It keeps no secret: there would be nowhere to keep one
      // but the function's settings. It answers an address with no sign-in as it answers a wrong one, revokes a
      // refresh token on sign-out, keeps a sign-in open 10 minutes for its code, and its access tokens last an hour.
      StaffAppClient: {
        Type: 'AWS::Cognito::UserPoolClient',
        Properties: {
          UserPoolId: ref('StaffUserPool'),
          ClientName: 'notes-page',
          GenerateSecret: false,
          ExplicitAuthFlows: ['ALLOW_USER_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'],
          PreventUserExistenceErrors: 'ENABLED',
          EnableTokenRevocation: true,
          AuthSessionValidity: SIGN_IN_MINUTES,
          AccessTokenValidity: ACCESS_MINUTES,
          IdTokenValidity: ACCESS_MINUTES,
          RefreshTokenValidity: REFRESH_DAYS,
          TokenValidityUnits: { AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'days' },
        },
      },
      // The person who set the stack up, made ahead with their address already confirmed, so they can sign in at once
      // with an emailed code. Cognito sends them no invitation and gives them no password.
      AdminUser: {
        Type: 'AWS::Cognito::UserPoolUser',
        Properties: {
          UserPoolId: ref('StaffUserPool'),
          Username: ref('AdminEmail'),
          UserAttributes: [{ Name: 'email', Value: ref('AdminEmail') }, { Name: 'email_verified', Value: 'true' }],
          MessageAction: 'SUPPRESS',
        },
      },
      // The address SES sends the sign-in codes from. Making it sends that address an email from AWS with a link;
      // SES sends nothing from it until someone opens that link, so the four parts below wait for that.
      SenderIdentity: {
        Type: 'AWS::SES::EmailIdentity',
        Properties: { EmailIdentity: ref('AdminEmail') },
      },
      // The wait for that link: a function that checks the sender every 10 seconds, at most SENDER_WAIT_MINUTES, and
      // answers CloudFormation once it is confirmed. It runs only while the stack is set up.
      SenderWaitLogGroup: {
        Type: 'AWS::Logs::LogGroup',
        DeletionPolicy: 'Delete',
        UpdateReplacePolicy: 'Delete',
        Properties: { LogGroupName: sub('/aws/lambda/${AWS::StackName}-sender-wait'), RetentionInDays: 7 },
      },
      SenderWaitRole: {
        Type: 'AWS::IAM::Role',
        Properties: {
          Description: 'Shared notes setup: checks that the sign-in sender is confirmed, and writes its own logs',
          AssumeRolePolicyDocument: policy({ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }),
          Policies: [{
            PolicyName: 'sender-wait',
            PolicyDocument: policy(
              { Sid: 'OwnLogs', Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Resource: getAtt('SenderWaitLogGroup', 'Arn') },
              { Sid: 'OwnSender', Effect: 'Allow', Action: 'ses:GetEmailIdentity', Resource: sub('arn:${AWS::Partition}:ses:${AWS::Region}:${AWS::AccountId}:identity/${SenderIdentity}') },
            ),
          }],
        },
      },
      SenderWaitFunction: {
        Type: 'AWS::Lambda::Function',
        DependsOn: ['SenderWaitLogGroup'],
        Properties: {
          FunctionName: sub('${AWS::StackName}-sender-wait'),
          Description: 'Shared notes setup: waits until the sign-in sender is confirmed',
          Runtime: 'nodejs22.x',
          Architectures: ['arm64'],
          Handler: 'index.handler',
          MemorySize: 128,
          Timeout: 900,
          LoggingConfig: { LogFormat: 'JSON', ApplicationLogLevel: 'INFO', SystemLogLevel: 'WARN', LogGroup: ref('SenderWaitLogGroup') },
          Role: getAtt('SenderWaitRole', 'Arn'),
          Code: { ZipFile: SENDER_WAIT_CODE },
        },
      },
      // Its one other permission, apart so it can name the function (which names the role): to hand a long wait on to
      // a new run of itself.
      SenderWaitHandover: {
        Type: 'AWS::IAM::RolePolicy',
        Properties: {
          RoleName: ref('SenderWaitRole'),
          PolicyName: 'sender-wait-handover',
          PolicyDocument: policy({ Sid: 'OwnFunction', Effect: 'Allow', Action: 'lambda:InvokeFunction', Resource: getAtt('SenderWaitFunction', 'Arn') }),
        },
      },
      SenderConfirmed: {
        Type: 'Custom::SenderConfirmed',
        DependsOn: ['SenderWaitHandover'],
        Properties: { ServiceToken: getAtt('SenderWaitFunction', 'Arn'), ServiceTimeout: 3600, Identity: ref('SenderIdentity') },
      },

      AppLogGroup: {
        Type: 'AWS::Logs::LogGroup',
        DeletionPolicy: 'Delete',
        UpdateReplacePolicy: 'Delete',
        Properties: { LogGroupName: sub('/aws/lambda/${AWS::StackName}-app'), RetentionInDays: 7 },
      },
      // The function may write its own logs, read and write its own table, and list the IAM Identity Center instances
      // the account can see, to find the AWS access portal its console links go through. Nothing else: Cognito's
      // sign-in calls take no AWS permission.
      AppRole: {
        Type: 'AWS::IAM::Role',
        Properties: {
          Description: 'Shared notes app: its own logs and its own table, and the AWS access portal its links go through',
          AssumeRolePolicyDocument: policy({ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }),
          Policies: [{
            PolicyName: 'notes-app',
            PolicyDocument: policy(
              // The log group's Arn attribute ends in :*, which covers its log streams.
              { Sid: 'OwnLogs', Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Resource: getAtt('AppLogGroup', 'Arn') },
              { Sid: 'OwnTable', Effect: 'Allow', Action: ['dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'], Resource: getAtt('NotesTable', 'Arn') },
              // A read of the instances' ids and owners, not of who may sign in. ListInstances has no resource type and no
              // condition key, so AWS takes it only with Resource "*".
              { Sid: 'AccessPortal', Effect: 'Allow', Action: 'sso:ListInstances', Resource: '*' },
            ),
          }],
        },
      },
      AppFunction: {
        Type: 'AWS::Lambda::Function',
        // The log group first, so Lambda never makes one without a retention period.
        DependsOn: ['AppLogGroup'],
        Properties: {
          FunctionName: sub('${AWS::StackName}-app'),
          Description: 'Shared notes by Tofu test vendor',
          Runtime: 'nodejs22.x',
          Architectures: ['arm64'],
          Handler: 'index.handler',
          MemorySize: MEMORY_MB,
          Timeout: TIMEOUT_SECONDS,
          // No ReservedConcurrentExecutions: an account allowed only 10 runs at once, as a new one is, refuses any.
          // The API's throttle (AppApiStage) caps the requests instead.
          // The app writes one line per request. Lambda's own start and report lines are left out (WARN keeps only
          // its warnings): they would be most of the log bill, and the app's line already carries the time taken.
          LoggingConfig: { LogFormat: 'JSON', ApplicationLogLevel: 'INFO', SystemLogLevel: 'WARN', LogGroup: ref('AppLogGroup') },
          Role: getAtt('AppRole', 'Arn'),
          Code: { ZipFile: appCode }, // Lambda saves this as index.js
          ...(release.broken ? {
            // The deliberate mistake in v3: a layer version that does not exist. CloudFormation accepts the template,
            // and Lambda refuses the layer only while the update runs, so the stack rolls back to v2.
            Layers: [sub(MISSING_LAYER)],
          } : {}),
          // AWS_REGION is not here: Lambda sets it for every function and does not let a template set it.
          Environment: {
            Variables: {
              APP_VERSION: release.app,
              TEAM_NAME: ref('TeamName'),
              TABLE_NAME: ref('NotesTable'),
              USER_POOL_ID: ref('StaffUserPool'),
              USER_POOL_CLIENT_ID: ref('StaffAppClient'),
            },
          },
        },
      },
      // The public web address: an HTTP API, API Gateway's cheapest kind, that hands every request to the function as
      // it comes (payload format 2.0) and sends back the function's answer. Anyone may call it; the app asks for a
      // Cognito sign-in before it shows or changes any note.
      AppApi: {
        Type: 'AWS::ApiGatewayV2::Api',
        Properties: {
          Name: sub('${AWS::StackName}-app'),
          Description: 'Shared notes by Tofu test vendor: the notes page and its API',
          ProtocolType: 'HTTP',
        },
      },
      AppApiIntegration: {
        Type: 'AWS::ApiGatewayV2::Integration',
        Properties: { ApiId: ref('AppApi'), IntegrationType: 'AWS_PROXY', IntegrationUri: getAtt('AppFunction', 'Arn'), PayloadFormatVersion: '2.0' },
      },
      // One route for every method and path: the app answers 404 or 405 itself.
      AppApiRoute: {
        Type: 'AWS::ApiGatewayV2::Route',
        Properties: { ApiId: ref('AppApi'), RouteKey: '$default', AuthorizationType: 'NONE', Target: sub('integrations/${AppApiIntegration}') },
      },
      // The $default stage serves the API at its own address with no path before the app's, and takes each change at
      // once. Its throttle is the cap on requests (see MaxConcurrentRequests): a rate a second, and a burst of as many.
      // API Gateway applies it only when the $default route carries it (RouteSettings): a live test let 20 of 20
      // requests at once through a stage default of 3 alone. The stage default holds the same numbers, so the console
      // shows them there too. With 0 the rate and the burst are left out of both, so the stage has no throttle of its own.
      AppApiStage: {
        Type: 'AWS::ApiGatewayV2::Stage',
        DependsOn: ['AppApiRoute'],
        Properties: {
          ApiId: ref('AppApi'),
          StageName: '$default',
          AutoDeploy: true,
          DefaultRouteSettings: throttle(),
          RouteSettings: { '$default': throttle() },
        },
      },
      // API Gateway may call the function, and only for this API: SourceArn holds it to the API's own requests.
      AppApiInvokeAccess: {
        Type: 'AWS::Lambda::Permission',
        Properties: {
          FunctionName: ref('AppFunction'),
          Action: 'lambda:InvokeFunction',
          Principal: 'apigateway.amazonaws.com',
          SourceArn: sub('arn:${AWS::Partition}:execute-api:${AWS::Region}:${AWS::AccountId}:${AppApi}/*'),
        },
      },

      // The vendor's only way in: read this stack's status, settings, outputs and list of parts; never the table, the
      // user pool or the logs. Its trust lets in one role of the vendor's, by its ARN (aws:PrincipalArn), with the external id from the customer's setup link, and deleting the
      // stack deletes the role. The principal is the vendor's account, not the role itself: IAM keeps a role named as a
      // principal by its internal id, so a job role the vendor deletes and makes again (same name, new id) would no
      // longer get in. The condition still lets in no other role or user of that account. A release names the vendor's
      // real role (release.mjs --connector-role). Stack names of up to 45 characters keep this name within IAM's 64.
      StatusReaderRole: {
        Type: 'AWS::IAM::Role',
        Properties: {
          RoleName: sub('${AWS::StackName}-tofu-status-reader'),
          Description: "Lets Tofu test vendor read this stack's status, settings, outputs and list of parts, and nothing else",
          MaxSessionDuration: 3600,
          AssumeRolePolicyDocument: policy({
            Effect: 'Allow',
            Principal: { AWS: vendorAccount },
            Action: 'sts:AssumeRole',
            Condition: {
              StringEquals: { 'sts:ExternalId': ref('TofuStatusExternalId') },
              ArnEquals: { 'aws:PrincipalArn': connectorRoleArn },
            },
          }),
          Policies: [{
            PolicyName: 'read-this-stack-only',
            PolicyDocument: policy({
              Effect: 'Allow',
              // What the status job calls (DescribeStacks, DescribeStackEvents, ListStackResources), and no more.
              Action: [
                'cloudformation:DescribeStacks',
                'cloudformation:DescribeStackEvents',
                'cloudformation:ListStackResources',
              ],
              Resource: ref('AWS::StackId'),
            }),
          }],
        },
      },
    }),

    Outputs: {
      // The $default stage's address is the API's own: https://<API id>.execute-api.<Region>.amazonaws.com
      AppUrl: { Description: 'Open this page and sign in with your email.', Value: getAtt('AppApi', 'ApiEndpoint') },
      Version: { Description: 'The Shared notes version this stack runs.', Value: release.app },
      UserPoolId: { Description: 'The Cognito user pool of who may sign in. Add colleagues to it.', Value: ref('StaffUserPool') },
      NotesTable: { Description: 'The DynamoDB table that holds the notes.', Value: ref('NotesTable') },
      Region: { Description: 'The AWS Region this stack runs in.', Value: ref('AWS::Region') },
    },
  };
}

/**
 * Every part but the status reader waits for it. CloudFormation then makes the reader first and deletes it last, so
 * the vendor can show the customer the whole setup and the whole removal, and loses its read access only when nothing
 * else of the stack is left.
 */
function readerFirst(resources) {
  return Object.fromEntries(Object.entries(resources).map(([id, r]) => [id, id === 'StatusReaderRole' ? r
    : { ...r, DependsOn: [...new Set(['StatusReaderRole', ...[r.DependsOn ?? []].flat()])] }]));
}

/** The template for one release as pretty JSON with a final newline: the same inputs always give the same bytes. */
export function build(version, { connectorRoleArn = SAMPLE_CONNECTOR_ROLE_ARN } = {}) {
  return `${JSON.stringify(template({ version, connectorRoleArn }), null, 2)}\n`;
}
