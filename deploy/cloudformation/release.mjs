// Publishes one release of Shared notes for customers: builds its template with the vendor's status job role, and
// uploads it to the vendor's S3 bucket. The status job finds it there and offers it on each customer's page; nothing
// changes in a customer's account until their AWS admin applies it.
//
//   npm run release -- <version> --bucket <name> --connector-role <arn> [--region us-east-1] [--profile <aws profile>]
//
// It uses the AWS CLI with your own sign-in. The bucket must be private and keep versions: each release is then one
// fixed object version, so the address a customer is offered always means the same bytes. Example:
//
//   npm run release -- v2 --bucket example-vendor-releases --connector-role arn:aws:iam::123456789012:role/tofu-status-connector
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build, VERSIONS } from './template.mjs';

const USAGE = `usage: npm run release -- <${Object.keys(VERSIONS).join('|')}> --bucket <name> --connector-role <arn> [--region <region>] [--profile <profile>]`;
const PREFIX = 'releases/';

function aws(args, { profile, region }) {
  const out = execFileSync('aws', [...args, '--region', region, '--output', 'json', ...(profile ? ['--profile', profile] : [])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return out.trim() ? JSON.parse(out) : {};
}

/** The fingerprint a customer's page shows for a template: SHA-256 of its JSON with keys sorted, so spacing and key order don't change it. */
export function fingerprint(json) {
  const sorted = (v) => (Array.isArray(v) ? v.map(sorted)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
  return createHash('sha256').update(JSON.stringify(sorted(JSON.parse(json)))).digest('hex');
}

/** The bucket must keep versions and block every kind of public access; anything else is refused before an upload. */
export function bucketProblems({ versioning, publicAccess }) {
  const problems = [];
  if (versioning?.Status !== 'Enabled') problems.push('turn on versioning, so each release stays one fixed object version');
  const block = publicAccess?.PublicAccessBlockConfiguration ?? {};
  const all = ['BlockPublicAcls', 'IgnorePublicAcls', 'BlockPublicPolicy', 'RestrictPublicBuckets'].every((k) => block[k] === true);
  if (!all) problems.push('block all public access: templates are read by the customer\'s AWS sign-in, never by the public');
  return problems;
}

function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { bucket: { type: 'string' }, 'connector-role': { type: 'string' }, region: { type: 'string', default: 'us-east-1' }, profile: { type: 'string' } },
  });
  const [version] = positionals;
  if (positionals.length !== 1 || !VERSIONS[version] || !values.bucket || !values['connector-role']) {
    console.error(USAGE);
    return 2;
  }
  const opts = { profile: values.profile, region: values.region };
  const bucket = values.bucket;

  const problems = bucketProblems({
    versioning: aws(['s3api', 'get-bucket-versioning', '--bucket', bucket], opts),
    publicAccess: (() => { try { return aws(['s3api', 'get-public-access-block', '--bucket', bucket], opts); } catch { return null; } })(),
  });
  if (problems.length) {
    console.error(`Not uploading: in bucket ${bucket}, ${problems.join('; and ')}.`);
    return 1;
  }

  const json = build(version, { connectorRoleArn: values['connector-role'] });
  const dir = mkdtempSync(join(tmpdir(), 'shared-notes-release-'));
  try {
    const file = join(dir, `${version}.json`);
    writeFileSync(file, json);
    const key = `${PREFIX}${version}.json`;
    const put = aws(['s3api', 'put-object', '--bucket', bucket, '--key', key, '--body', file, '--content-type', 'application/json',
      '--metadata', JSON.stringify({ 'app-version': VERSIONS[version].app, summary: VERSIONS[version].summary })], opts);
    const url = `https://${bucket}.s3.${values.region}.amazonaws.com/${key}?versionId=${encodeURIComponent(put.VersionId)}`;
    console.log(`Released ${version}: ${VERSIONS[version].summary}`);
    console.log(`  fingerprint  ${fingerprint(json)}  (customers' pages show this)`);
    console.log(`  file sha256  ${createHash('sha256').update(json).digest('hex')}`);
    console.log(`  template     ${url}`);
    if (VERSIONS[version].broken) console.log(`  note         ${version} is broken on purpose, to show AWS rolling an update back.`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
