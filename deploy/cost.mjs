// What Shared notes costs in the customer's AWS bill, worked out from AWS's public prices and the template's own
// limits, so the figures in tofu/onboarding.*.json are calculated, not guessed. tofu/onboarding.test.mjs checks those files
// against this one. Prices: US East (Ohio), read on the date below; AWS bills by use, so a month is an estimate.
//
//   node deploy/cost.mjs     prints a typical month and the most a month can cost, line by line
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONCURRENCY, MAX_READS, MAX_WRITES, MEMORY_MB } from './cloudformation/template.mjs';

export const PRICES = Object.freeze({
  region: 'US East (Ohio)',
  read: '2026-11-27',
  lambdaPerMillionRequests: 0.2,
  lambdaPerGbSecond: 0.0000133334, // Arm
  dynamoPerMillionReads: 0.125, // on-demand read request units
  dynamoPerMillionWrites: 0.625, // on-demand write request units
  dynamoPerGbMonth: 0.25, // storage
  backupPerGbMonth: 0.2, // point-in-time recovery, whatever the period
  secretPerMonth: 0.4,
  secretPerTenThousandCalls: 0.05,
  logsPerGbWritten: 0.5,
  // Nuon's setup stack in the customer's account: its installer machine and the network it needs, always on.
  installerPerHour: 0.0376, // t3a.medium
  natGatewayPerHour: 0.045,
  publicIpv4PerHour: 0.005,
});

const HOURS = 730; // AWS's month
const SECONDS = HOURS * 3600;
const GB = 1e9; // decimal, which errs on the high side
const LOG_BYTES = 400; // one request's log line with Lambda's JSON wrapper and CloudWatch's per-line overhead, at most
const REREAD_SECONDS = 30; // app/server.js: a function instance reads the team code again at most this often
const cents = (usd) => Math.round(usd * 100) / 100;

/** A team of 20 on a working month: what each person does is a guess; the prices are AWS's. */
export const TYPICAL = Object.freeze({ people: 20, requestsPerPersonDay: 100, workdays: 21, readUnitsPerRequest: 3, secondsPerRequest: 0.03, notesPerPersonDay: 5, storedGb: 0.01 });

export function typicalMonth(p = PRICES, t = TYPICAL) {
  const requests = t.people * t.requestsPerPersonDay * t.workdays;
  const writes = t.people * t.notesPerPersonDay * t.workdays;
  const warmHours = 8 * t.workdays; // one instance, re-reading the code every 5 minutes while the team works
  return [
    { part: 'secret', usd: p.secretPerMonth + (warmHours * 12 / 10_000) * p.secretPerTenThousandCalls },
    { part: 'lambda', usd: requests / 1e6 * p.lambdaPerMillionRequests + requests * t.secondsPerRequest * (MEMORY_MB / 1024) * p.lambdaPerGbSecond, requests },
    { part: 'dynamodb', usd: requests * t.readUnitsPerRequest / 1e6 * p.dynamoPerMillionReads + writes / 1e6 * p.dynamoPerMillionWrites + t.storedGb * (p.dynamoPerGbMonth + p.backupPerGbMonth) },
    { part: 'logs', usd: requests * LOG_BYTES / GB * p.logsPerGbWritten },
  ].map((line) => ({ ...line, usd: Math.max(0.01, cents(line.usd)) }));
}

/**
 * The most one month can cost with `cap` requests at once: Lambda then allows at most 10 x cap requests a second,
 * each at most one instance's whole time; the table at its read and write limits all month, and filled by them.
 */
export function mostPerMonth(cap, p = PRICES) {
  const requests = 10 * cap * SECONDS;
  const filledGb = MAX_WRITES * 1024 * SECONDS / GB; // one write unit stores at most 1 KB
  const parts = {
    lambdaRequests: requests / 1e6 * p.lambdaPerMillionRequests,
    lambdaTime: cap * SECONDS * (MEMORY_MB / 1024) * p.lambdaPerGbSecond,
    logs: requests * LOG_BYTES / GB * p.logsPerGbWritten,
    dynamoRequests: MAX_READS * SECONDS / 1e6 * p.dynamoPerMillionReads + MAX_WRITES * SECONDS / 1e6 * p.dynamoPerMillionWrites,
    storage: filledGb * (p.dynamoPerGbMonth + p.backupPerGbMonth),
    secret: p.secretPerMonth + cap * (SECONDS / REREAD_SECONDS) / 10_000 * p.secretPerTenThousandCalls,
  };
  return { parts, filledGb, total: cents(Object.values(parts).reduce((a, b) => a + b, 0)) };
}

/** Nuon's installer, its network exit and that exit's public address, always on. */
export function nuonFixed(p = PRICES) {
  return {
    installer: cents(p.installerPerHour * HOURS),
    natGateway: cents(p.natGatewayPerHour * HOURS),
    publicIpv4: cents(p.publicIpv4PerHour * HOURS),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const typical = typicalMonth();
  console.log(`A typical month (team of ${TYPICAL.people}), prices for ${PRICES.region} read ${PRICES.read}:`);
  for (const l of typical) console.log(`  ${l.part.padEnd(10)} $${l.usd.toFixed(2)}`);
  console.log(`  total      $${cents(typical.reduce((a, l) => a + l.usd, 0)).toFixed(2)}`);
  for (const cap of [DEFAULT_CONCURRENCY, 10]) {
    const most = mostPerMonth(cap);
    console.log(`The most a month can cost with ${cap} requests at once: $${most.total.toFixed(2)}`);
    for (const [k, v] of Object.entries(most.parts)) console.log(`  ${k.padEnd(15)} $${v.toFixed(2)}`);
  }
  console.log('Nuon adds, always on:', nuonFixed());
}
