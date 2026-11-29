// What Shared notes costs in the customer's AWS bill, worked out from AWS's public prices and the template's own
// limits, so the figures in tofu/onboarding.*.json are calculated, not guessed. tofu/onboarding.test.mjs checks those files
// against this one. Prices: US East (Ohio), read on the date below; AWS bills by use, so a month is an estimate.
//
//   node deploy/cost.mjs     prints a typical month and the most a month can cost, line by line
//
// The two ways of shipping differ at the web address. The CloudFormation stack puts an API Gateway HTTP API in front
// of the function, whose throttle caps requests a second; the Nuon module still gives the function a function URL and
// caps requests at once with reserved concurrency. So each has its own typical month and its own ceilings.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONCURRENCY, DEFAULT_RATE, MAX_READS, MAX_WRITES, MEMORY_MB, TIMEOUT_SECONDS } from './cloudformation/template.mjs';

const { limits } = createRequire(import.meta.url)('../app/server.js');

export const PRICES = Object.freeze({
  region: 'US East (Ohio)',
  read: '2026-11-27',
  // API Gateway's HTTP API, per million requests: $1.00 for a month's first 300 million, less past that, which is not
  // taken off here. This one figure is from a later reading than the date above.
  apiPerMillionRequests: 1,
  lambdaPerMillionRequests: 0.2,
  lambdaPerGbSecond: 0.0000133334, // Arm
  dynamoPerMillionReads: 0.125, // on-demand read request units
  dynamoPerMillionWrites: 0.625, // on-demand write request units
  dynamoPerGbMonth: 0.25, // storage
  backupPerGbMonth: 0.2, // point-in-time recovery, whatever the period
  secretPerMonth: 0.4,
  secretPerTenThousandCalls: 0.05,
  logsPerGbWritten: 0.5,
  // Data sent from the Region to the internet, by the GB a month: [up to, price]. Lambda bills its answers at these
  // rates. Read 2026-11-28 from AWS's price list for data transfer. Every account's first 100 GB a month across AWS
  // are free; that is not taken off here, since the account may use them elsewhere.
  dataOutTiers: Object.freeze([[10_240, 0.09], [51_200, 0.085], [153_600, 0.07], [Infinity, 0.05]]),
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

// What the app sends to the internet. An answer that carries no note is at most the page (GET /, always compressed)
// with its headers, ANSWER_BYTES. Each request may come on a new connection, whose TLS handshake sends about 5.4 KB
// (measured from a function URL on 2026-11-28, before the API went in front of it, and not measured again from the
// API's address; AWS does not say whether it bills these bytes, so they are counted), and every packet carries its own
// IP and TCP headers. API Gateway bills what it sends at the same data transfer prices.
export const ANSWER_BYTES = 15_000;
const TLS_BYTES = 6_000;
const PACKET_OVERHEAD = 1.06; // 52 to 72 bytes of headers in each packet of up to 1,500
// An answer that carries notes sends at most ANSWER_BYTES more than JSON_GROWTH times the bytes of the notes it read or
// wrote, as DynamoDB counts them: in JSON a quote mark or a line break takes two bytes, and a short note's id and times
// take more than they do in the table. So each request is counted at ANSWER_BYTES, and the table's caps bound the rest.
// app/aws.test.mjs checks every kind of answer with the worst notes. Every read the app makes is eventually
// consistent: 8 KB a read unit.
export const JSON_GROWTH = 2;
const READ_UNIT_BYTES = 8 * 1024;
const WRITE_UNIT_BYTES = 1024;
// The most room one note takes in the table, as DynamoDB bills it: at most 4 bytes for each character of its text and
// name, plus its key, its times, its attributes' names and DynamoDB's own 100 bytes an item. app/aws.test.mjs checks
// the longest note fits.
export const ITEM_BYTES = 4 * (limits.MAX_TEXT + limits.MAX_AUTHOR) + 200;
// API Gateway bills an HTTP API request in 512 KB steps, and takes a request of up to 10 MB: one request can count as
// 20. The app refuses a body over 16 KB, but only once API Gateway has passed it on, so a ceiling counts every request
// API Gateway takes at 20. A typical request is a few KB and counts once.
const API_STEP_BYTES = 512 * 1024;
const API_MOST_REQUEST_BYTES = 10 * 1024 * 1024;
export const API_STEPS_PER_REQUEST = Math.ceil(API_MOST_REQUEST_BYTES / API_STEP_BYTES);
// With no throttle of its own, the API takes what API Gateway allows one account in a Region, across all its APIs:
// 10,000 requests a second, AWS's default.
export const API_ACCOUNT_PER_SECOND = 10_000;

/** What sending `gb` to the internet in one month costs, each tier at its own price. */
export function dataOutUsd(gb, tiers = PRICES.dataOutTiers) {
  let usd = 0;
  let from = 0;
  for (const [upTo, price] of tiers) {
    usd += Math.max(0, Math.min(gb, upTo) - from) * price;
    from = upTo;
  }
  return usd;
}

/**
 * A team of 20 on a working month: what each person does is a guess; the prices are AWS's. Most requests are the
 * page's refresh every 30 seconds, whose answer is the newest 50 notes: about 23 KB when notes are 300 characters.
 */
export const TYPICAL = Object.freeze({ people: 20, requestsPerPersonDay: 100, workdays: 21, readUnitsPerRequest: 3, secondsPerRequest: 0.03, notesPerPersonDay: 5, storedGb: 0.01, bytesPerRequest: 24_000 });

/**
 * The typical month, line by line. With `api` (the CloudFormation stack) each request also passes through API
 * Gateway, once each: its line comes after Lambda's. Without it (the Nuon module's function URL) there is no such line.
 */
export function typicalMonth(p = PRICES, t = TYPICAL, { api = true } = {}) {
  const requests = t.people * t.requestsPerPersonDay * t.workdays;
  const writes = t.people * t.notesPerPersonDay * t.workdays;
  const warmHours = 8 * t.workdays; // one instance, re-reading the code every 5 minutes while the team works
  return [
    { part: 'secret', usd: p.secretPerMonth + (warmHours * 12 / 10_000) * p.secretPerTenThousandCalls },
    { part: 'lambda', usd: requests / 1e6 * p.lambdaPerMillionRequests + requests * t.secondsPerRequest * (MEMORY_MB / 1024) * p.lambdaPerGbSecond, requests },
    ...(api ? [{ part: 'api', usd: requests / 1e6 * p.apiPerMillionRequests, requests }] : []),
    { part: 'dynamodb', usd: requests * t.readUnitsPerRequest / 1e6 * p.dynamoPerMillionReads + writes / 1e6 * p.dynamoPerMillionWrites + t.storedGb * (p.dynamoPerGbMonth + p.backupPerGbMonth) },
    { part: 'logs', usd: requests * LOG_BYTES / GB * p.logsPerGbWritten },
    { part: 'data out', usd: dataOutUsd(requests * t.bytesPerRequest * PACKET_OVERHEAD / GB, p.dataOutTiers) },
  ].map((line) => ({ ...line, usd: Math.max(0.01, cents(line.usd)) }));
}

/** How a setup bounds the requests: the Nuon module's reserved concurrency. Lambda allows 10 a second for each one. */
export const reserved = (cap) => ({ perSecond: 10 * cap, atOnce: cap, apiPerSecond: 0 });
/**
 * The CloudFormation stack's API throttle at `rate` a second. Each request may run the function's whole timeout, so
 * as many as rate x timeout may run at once: an account that allows fewer runs fewer, so this is the most.
 */
export const throttled = (rate) => ({ perSecond: rate, atOnce: rate * TIMEOUT_SECONDS, apiPerSecond: rate });
/**
 * The CloudFormation stack with no throttle, in an account that runs at most `atOnce` Lambda functions at once. The
 * function answers what Lambda then allows (10 a second for each); API Gateway still takes, and bills, every request
 * up to its own limit for the account, answering itself those the function cannot take.
 */
export const unthrottled = (atOnce) => ({ perSecond: Math.min(10 * atOnce, API_ACCOUNT_PER_SECOND), atOnce, apiPerSecond: API_ACCOUNT_PER_SECOND });

/**
 * The most one month can cost when the function answers at most `perSecond` requests a second, at most `atOnce` at a
 * time, each for one instance's whole time and each sending the most an answer can; when API Gateway takes and bills
 * `apiPerSecond` a second, each as the largest request it takes (API_STEPS_PER_REQUEST); and the table at its read and
 * write limits all month, holding as many notes as the app keeps (MAX_NOTES), each as long as it can be.
 * Not counted: requests over the cap or the throttle, which AWS turns away, and the answers AWS sends itself (to
 * those, and to requests the function cannot take), with their TLS handshakes.
 */
export function mostPerMonth({ perSecond, atOnce, apiPerSecond = 0 }, p = PRICES) {
  const requests = perSecond * SECONDS;
  const filledGb = limits.MAX_NOTES * ITEM_BYTES / GB;
  const answersGb = requests * (ANSWER_BYTES + TLS_BYTES) * PACKET_OVERHEAD / GB;
  const notesGb = (MAX_READS * READ_UNIT_BYTES + MAX_WRITES * WRITE_UNIT_BYTES) * JSON_GROWTH * PACKET_OVERHEAD * SECONDS / GB;
  const parts = {
    ...(apiPerSecond ? { apiRequests: apiPerSecond * SECONDS * API_STEPS_PER_REQUEST / 1e6 * p.apiPerMillionRequests } : {}),
    lambdaRequests: requests / 1e6 * p.lambdaPerMillionRequests,
    lambdaTime: atOnce * SECONDS * (MEMORY_MB / 1024) * p.lambdaPerGbSecond,
    logs: requests * LOG_BYTES / GB * p.logsPerGbWritten,
    dynamoRequests: MAX_READS * SECONDS / 1e6 * p.dynamoPerMillionReads + MAX_WRITES * SECONDS / 1e6 * p.dynamoPerMillionWrites,
    storage: filledGb * (p.dynamoPerGbMonth + p.backupPerGbMonth),
    secret: p.secretPerMonth + atOnce * (SECONDS / REREAD_SECONDS) / 10_000 * p.secretPerTenThousandCalls,
    dataOut: dataOutUsd(answersGb + notesGb, p.dataOutTiers),
  };
  return { parts, filledGb, dataOutGb: answersGb + notesGb, total: cents(Object.values(parts).reduce((a, b) => a + b, 0)) };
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
  for (const [name, api] of [['CloudFormation', true], ['Nuon', false]]) {
    const typical = typicalMonth(PRICES, TYPICAL, { api });
    console.log(`A typical month with ${name} (team of ${TYPICAL.people}), prices for ${PRICES.region} read ${PRICES.read}:`);
    for (const l of typical) console.log(`  ${l.part.padEnd(10)} $${l.usd.toFixed(2)}`);
    console.log(`  total      $${cents(typical.reduce((a, l) => a + l.usd, 0)).toFixed(2)}`);
  }
  const ceilings = [
    [`CloudFormation, the throttle at ${DEFAULT_RATE} requests a second`, throttled(DEFAULT_RATE)],
    ['CloudFormation, no throttle, 10 at once (a new account)', unthrottled(10)],
    ['CloudFormation, no throttle, 1,000 at once', unthrottled(1000)],
    [`Nuon, ${DEFAULT_CONCURRENCY} requests at once`, reserved(DEFAULT_CONCURRENCY)],
  ];
  for (const [what, bound] of ceilings) {
    const most = mostPerMonth(bound);
    console.log(`The most a month can cost with ${what}: $${most.total.toFixed(2)}`);
    for (const [k, v] of Object.entries(most.parts)) console.log(`  ${k.padEnd(15)} $${v.toFixed(2)}`);
  }
  console.log('Nuon adds, always on:', nuonFixed());
}
