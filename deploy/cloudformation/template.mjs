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
/** The function's cap on requests at once: the default, and the most the template accepts. 0 turns the cap off. */
export const DEFAULT_CONCURRENCY = 3;
export const MAX_CONCURRENCY = 10;
/** The function's size and longest run, which bound what each request can cost. */
export const MEMORY_MB = 256;
export const TIMEOUT_SECONDS = 10;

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
const getAtt = (resource, attribute) => ({ 'Fn::GetAtt': [resource, attribute] });
const sub = (text) => ({ 'Fn::Sub': text });
const policy = (...Statement) => ({ Version: '2012-10-17', Statement });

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
          { Label: { default: 'Your notes' }, Parameters: ['TeamName', 'MaxConcurrentRequests'] },
          { Label: { default: 'Set by your setup link' }, Parameters: ['TofuStatusExternalId'] },
        ],
        ParameterLabels: {
          TeamName: { default: 'Team name' },
          MaxConcurrentRequests: { default: 'Most requests at once' },
          TofuStatusExternalId: { default: 'Setup status id' },
        },
      },
    },

    Conditions: {
      CapRequests: { 'Fn::Not': [{ 'Fn::Equals': [ref('MaxConcurrentRequests'), '0'] }] },
    },

    Parameters: {
      TeamName: {
        Type: 'String',
        Default: 'Our team',
        AllowedPattern: '^[A-Za-z0-9 ._-]{1,40}$',
        ConstraintDescription: 'Use 1 to 40 letters, digits, spaces, dots, underscores or hyphens.',
        Description: 'Shown at the top of the notes page.',
      },
      // Every request to the public web address costs a little, even one the app turns away. This caps how many run
      // at once, and Lambda then also allows at most 10 times as many a second, so a flood of requests is slowed down
      // instead of billed at full speed (deploy/cost.mjs works out the most a month can cost). AWS keeps 100 of an
      // account's concurrent Lambda runs unreserved, so an account allowed fewer than 100 + this number (new accounts
      // start at 10) refuses the cap; 0 turns it off, and the account's own limit applies.
      MaxConcurrentRequests: {
        Type: 'Number',
        Default: DEFAULT_CONCURRENCY,
        MinValue: 0,
        MaxValue: MAX_CONCURRENCY,
        ConstraintDescription: `Use a number from 0 to ${MAX_CONCURRENCY}.`,
        Description: 'The most requests the app answers at once. 0 means no limit of its own: use 0 only if AWS refuses the cap, as new accounts that can run only 10 Lambda functions at once do.',
      },
      TofuStatusExternalId: {
        Type: 'String',
        AllowedPattern: '^[A-Za-z0-9_+=,.@:/-]{16,128}$',
        ConstraintDescription: 'Keep the value your setup link filled in.',
        Description: "Filled in by your setup link. It lets Tofu test vendor read this stack's setup status, settings and outputs, such as the notes page's address, but never your notes or team code. Leave it as it is.",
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

      // The code the team types into the page. AWS makes it up and keeps it in this account. The app reads it to check
      // sign-ins and puts it only in invite links for people already signed in; it sends it nowhere else. A release
      // could read it as it reads the notes, so each release the customer takes is code they trust.
      TeamCodeSecret: {
        Type: 'AWS::SecretsManager::Secret',
        Properties: {
          Name: sub('${AWS::StackName}/team-code'),
          Description: 'The team code for Shared notes. Anyone who has it can read and change your notes. Rotate it to sign everyone out.',
          GenerateSecretString: { PasswordLength: 32, ExcludePunctuation: true },
        },
      },

      AppLogGroup: {
        Type: 'AWS::Logs::LogGroup',
        DeletionPolicy: 'Delete',
        UpdateReplacePolicy: 'Delete',
        Properties: { LogGroupName: sub('/aws/lambda/${AWS::StackName}-app'), RetentionInDays: 7 },
      },
      // The function may write its own logs, read and write its own table, and read the team code. Nothing else.
      AppRole: {
        Type: 'AWS::IAM::Role',
        Properties: {
          Description: 'Shared notes app: its own logs, its own table and its team code',
          AssumeRolePolicyDocument: policy({ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }),
          Policies: [{
            PolicyName: 'notes-app',
            PolicyDocument: policy(
              // The log group's Arn attribute ends in :*, which covers its log streams.
              { Sid: 'OwnLogs', Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Resource: getAtt('AppLogGroup', 'Arn') },
              { Sid: 'OwnTable', Effect: 'Allow', Action: ['dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'], Resource: getAtt('NotesTable', 'Arn') },
              { Sid: 'TeamCode', Effect: 'Allow', Action: 'secretsmanager:GetSecretValue', Resource: ref('TeamCodeSecret') },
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
          ReservedConcurrentExecutions: { 'Fn::If': ['CapRequests', ref('MaxConcurrentRequests'), ref('AWS::NoValue')] },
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
              TEAM_CODE_SECRET_ARN: ref('TeamCodeSecret'),
            },
          },
        },
      },
      // A public web address. The app asks for the team code before it shows or changes any note.
      AppFunctionUrl: {
        Type: 'AWS::Lambda::Url',
        Properties: { TargetFunctionArn: getAtt('AppFunction', 'Arn'), AuthType: 'NONE' },
      },
      // Since October 2025 a public function URL needs two statements in the function's policy: InvokeFunctionUrl for
      // the URL, and InvokeFunction limited to calls that arrive through a function URL. CloudFormation adds neither.
      AppFunctionUrlPublicAccess: {
        Type: 'AWS::Lambda::Permission',
        Properties: { FunctionName: ref('AppFunction'), Action: 'lambda:InvokeFunctionUrl', Principal: '*', FunctionUrlAuthType: 'NONE' },
      },
      AppFunctionUrlInvokeAccess: {
        Type: 'AWS::Lambda::Permission',
        Properties: { FunctionName: ref('AppFunction'), Action: 'lambda:InvokeFunction', Principal: '*', InvokedViaFunctionUrl: true },
      },

      // The vendor's only way in: read this stack's status, settings, outputs and list of parts; never the table, the
      // secret or the logs. Its trust lets in one role of the vendor's, by its ARN (aws:PrincipalArn), with the external id from the customer's setup link, and deleting the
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
      AppUrl: { Description: 'Open this page and enter your team code.', Value: getAtt('AppFunctionUrl', 'FunctionUrl') },
      Version: { Description: 'The Shared notes version this stack runs.', Value: release.app },
      TeamCodeSecretArn: { Description: 'Your team code is in this Secrets Manager secret.', Value: ref('TeamCodeSecret') },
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
