// Proves the tests guard what they claim to: breaks each safety rule on purpose, one at a time, in a copy of this
// repo, and checks that `npm test` then fails. The list is in break-it.json. A "harmless" edit (a comment) must still
// pass, which shows a failure comes from the broken rule and not from the copy itself.
//
//   npm run prove                 every edit in break-it.json (about a minute)
//   npm run prove -- cookie       only the edits whose name contains "cookie"
//
// Each edit must match its file exactly once, so an edit that no longer fits the code is reported, not skipped.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const only = process.argv[2] ?? '';
const edits = JSON.parse(readFileSync(new URL('./break-it.json', import.meta.url), 'utf8')).filter((e) => e.name.includes(only));
const node = (args, cwd) => execFileSync(process.execPath, args, { cwd, stdio: 'pipe', timeout: 120_000 });

let problems = 0;
for (const edit of edits) {
  const dir = mkdtempSync(join(tmpdir(), 'break-it-'));
  try {
    cpSync(root, dir, { recursive: true, filter: (src) => !/[/\\](\.git|node_modules)([/\\]|$)/.test(src) });
    const file = join(dir, edit.file);
    const text = readFileSync(file, 'utf8');
    const count = text.split(edit.from).length - 1;
    if (count !== 1) {
      console.log(`NOT APPLIED  ${edit.name}: the edit matches ${edit.file} ${count} times, not once`);
      problems += 1;
      continue;
    }
    writeFileSync(file, text.replace(edit.from, edit.to));
    node(['deploy/build.mjs'], dir); // the app is bundled into the template; a stale bundle would fail every edit
    let passed = true;
    try { node(['--test'], dir); } catch { passed = false; }
    const ok = edit.harmless ? passed : !passed;
    if (!ok) problems += 1;
    console.log(`${ok ? 'ok  ' : 'BAD '}  ${edit.harmless ? 'still passes' : 'caught'}: ${edit.name}${ok ? '' : edit.harmless ? ' (tests FAILED on a harmless edit)' : ' (no test noticed)'}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(problems ? `${problems} problem(s) in ${edits.length} edits` : `all ${edits.length} edits behaved as expected`);
process.exitCode = problems ? 1 : 0;
