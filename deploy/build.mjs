// Remakes the two built files this repo commits, from app/ and deploy/cloudformation/template.mjs:
//
//   deploy/cloudformation/template.json   the current release's template, as customers' AWS admins and Tofu read it
//   deploy/nuon/terraform/lambda.zip      the app for the Terraform module Nuon runs
//
//   npm run build            write both
//   npm run build -- --check  change nothing; fail if either is out of date
//
// Both are committed so anyone can read exactly what a customer runs, and so Nuon (which reads the module from GitHub)
// and Tofu (which reads the template at a commit) need no build step. The same sources always make the same bytes.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { lambdaZip } from '../app/bundle.mjs';
import { build, LATEST } from './cloudformation/template.mjs';

export const OUTPUTS = {
  'deploy/cloudformation/template.json': () => Buffer.from(build(LATEST)),
  'deploy/nuon/terraform/lambda.zip': () => lambdaZip(),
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
