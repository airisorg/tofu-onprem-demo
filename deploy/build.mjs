// Remakes the built files this repo commits, from their sources:
//
//   deploy/nuon/terraform/lambda.zip        the app (app/server.js with app/page/ inlined), as index.js
//   deploy/nuon/terraform/sender-wait.zip   the first deploy's wait for the sign-in sender (deploy/sender-wait.js)
//
//   npm run build             write them
//   npm run build -- --check  change nothing; fail if one is out of date
//
// They are committed, not made by Terraform: Nuon plans and applies in separate jobs, so a zip made during the plan may
// be gone by the apply. The same sources always make the same bytes, and deploy/deploy.test.mjs fails on a stale one.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { lambdaZip, storedZip } from '../app/bundle.mjs';

export const OUTPUTS = {
  'deploy/nuon/terraform/lambda.zip': () => lambdaZip(),
  'deploy/nuon/terraform/sender-wait.zip': () => storedZip([['index.js', readFileSync(new URL('./sender-wait.js', import.meta.url))]]),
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
