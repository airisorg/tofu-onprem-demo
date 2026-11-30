// Remakes the built file this repo commits, from app/ and deploy/cloudformation/template.mjs:
//
//   deploy/cloudformation/template.json   the current release's template, as customers' AWS admins and Tofu read it
//
//   npm run build            write it
//   npm run build -- --check  change nothing; fail if it is out of date
//
// It is committed so anyone can read exactly what a customer runs, and so Tofu (which reads the template at a commit)
// needs no build step. The same sources always make the same bytes.
//
// deploy/nuon/terraform/lambda.zip, the app for the Terraform module Nuon runs, is not remade for now. The module
// still hands the app a team code and no user pool, so it keeps the build from before Cognito sign-in (commit
// 7f8a3dd), and deploy/deploy.test.mjs holds it to those bytes. Once the module makes a user pool of its own, put it
// back here: 'deploy/nuon/terraform/lambda.zip': () => lambdaZip().
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build, LATEST } from './cloudformation/template.mjs';

export const OUTPUTS = {
  'deploy/cloudformation/template.json': () => Buffer.from(build(LATEST)),
};

const root = new URL('../', import.meta.url);
const sha = (b) => createHash('sha256').update(b).digest('hex');

function main(check) {
  let stale = 0;
  for (const [file, make] of Object.entries(OUTPUTS)) {
    const want = make();
    const path = fileURLToPath(new URL(file, root));
    let have = null;
    try { have = readFileSync(path); } catch { /* not built yet */ }
    if (have?.equals(want)) {
      console.log(`up to date  ${sha(want).slice(0, 12)}  ${file}`);
    } else if (check) {
      stale += 1;
      console.error(`out of date               ${file}: run npm run build`);
    } else {
      writeFileSync(path, want);
      console.log(`written     ${sha(want).slice(0, 12)}  ${file}`);
    }
  }
  return stale ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.includes('--check'));
