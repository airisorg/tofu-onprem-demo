// What Shared notes costs in the customer's AWS bill, worked out from AWS's public prices and the Terraform module's own
// limits (deploy/nuon/terraform), so the figures in the README are calculated, not guessed. deploy/deploy.test.mjs
// checks that the module still has these limits. Prices: US East (Ohio), read on the date below; AWS bills by use, so a
// month is an estimate.
//
//   npm run cost     prints a typical month and the most a month can cost, line by line
//
// The module makes an API Gateway HTTP API in front of the function, whose stage throttle caps requests a second; the
// function; a DynamoDB table; and a Cognito user pool that emails each sign-in code with Cognito's own email, which
// costs nothing. Nuon's setup stack adds an installer machine and its network, always on.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/** Most reads and writes a second the table accepts (DynamoDB on-demand maximum throughput), and days of backups. */
export const MAX_READS = 25;
export const MAX_WRITES = 5;
export const BACKUP_DAYS = 35;
/** The API's throttle, in requests a second (max_concurrent_requests): the default, and the most the module accepts. */
export const DEFAULT_RATE = 3;
export const MAX_RATE = 10;
/** The function's size and longest run, which bound what each request can cost. */
export const MEMORY_MB = 256;
export const TIMEOUT_SECONDS = 10;
/** Sign-in: minutes a sign-in stays open (the app client's), minutes an access token lasts, days a sign-in renews. */
export const SIGN_IN_MINUTES = 10;
export const ACCESS_MINUTES = 60;
export const REFRESH_DAYS = 30;

const { limits } = createRequire(import.meta.url)('../app/server.js');

const PRICES = Object.freeze({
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
  // Cognito user pools on the Essentials plan, for each monthly active user: anyone made, signed in, signed out or
  // renewing a sign-in that month. $0.015 past a free 10,000 a month, which belong to the account (or its AWS
  // organization) across all its user pools and do not expire. The free ones are not taken off here, since other
  // pools in the account may use them. Read 2026-11-29 from aws.amazon.com/cognito/pricing.
  cognitoPerActiveUser: 0.015,
  cognitoFreeActiveUsers: 10_000,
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
const DAYS_TOUCHED = Math.ceil(HOURS / 24) + 1; // a month of 730 hours touches at most 32 email days, each with its own codes
const CODE_ITEM_BYTES = 200; // one address's count of the day's codes in the table, with DynamoDB's own 100 bytes
const WRITES_PER_CODE = 5; // the address's count (up to 2 tries), its gap, and the page's count (up to 2 tries)
const cents = (usd) => Math.round(usd * 100) / 100;

// What the app sends to the internet. An answer that carries no note is at most the page (GET /, always compressed)
// with its headers, ANSWER_BYTES. Each request may come on a new connection, whose TLS handshake sends about 5.4 KB
// (measured from a function URL on 2026-11-28, before the API went in front of it, and not measured again from the
// API's address; AWS does not say whether it bills these bytes, so they are counted), and every packet carries its own
// IP and TCP headers. API Gateway bills what it sends at the same data transfer prices.
export const ANSWER_BYTES = 19_000;
// The page's check for changes, while nothing has changed: a 304 with no body, its headers and API Gateway's.
export const CHECK_BYTES = 1_000;
// How often a page in view checks for changes (app/page/notes.js CHECK_MS, QUIET_CHECK_MS, AWAY_CHECK_MS): every 3
// seconds while the person is active (an input, a click, scrolling or focus in the last minute), every 10 after a quiet
// minute, every 30 after 5 quiet minutes; never while the tab is hidden.
export const CHECK_SECONDS = 3;
export const QUIET_CHECK_SECONDS = 10;
export const AWAY_CHECK_SECONDS = 30;
// A typical person's tab in view on a workday, in hours at each pace: 4 hours in view, of which 1 active, 1 quiet for a
// minute or more, and 2 away for 5 minutes or more. A guess, like the rest of what people do here.
export const IN_VIEW = Object.freeze({ active: 1, quiet: 1, away: 2 });
/** Requests a second that tabs in view send to check for changes, given how many are active, quiet and away. */
export const checkRate = ({ active = 0, quiet = 0, away = 0 }) => active / CHECK_SECONDS + quiet / QUIET_CHECK_SECONDS + away / AWAY_CHECK_SECONDS;
/** A person's checks in a workday, from their hours in view at each pace. */
export const checksPerDay = (hours = IN_VIEW) => Math.round(checkRate(hours) * 3600);
/** How many tabs, all at one pace, fit in `share` of the throttle at `rate` a second. */
export const tabsThatFit = (rate, pace, share = 0.5) => Math.floor(rate * share / checkRate({ [pace]: 1 }) + 1e-9);
const TLS_BYTES = 6_000;
const PACKET_OVERHEAD = 1.06; // 52 to 72 bytes of headers in each packet of up to 1,500
// An answer that carries notes sends at most ANSWER_BYTES more than JSON_GROWTH times the bytes of the notes it read or
// wrote, as DynamoDB counts them: in JSON a quote mark or a line break takes two bytes, and a short note's id and times
// take more than they do in the table. So each request is counted at ANSWER_BYTES, and the table's caps bound the rest.
// app/aws.test.mjs checks every kind of answer with the worst notes. The reads are eventually consistent, 8 KB a read
// unit, except a list's first page, read consistently (4 KB a unit) so it is never older than the version it carries.
// That first page goes out only when a note has changed; counting every unit at 8 KB errs high.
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
const API_STEPS_PER_REQUEST = Math.ceil(API_MOST_REQUEST_BYTES / API_STEP_BYTES);
// With no throttle of its own, the API takes what API Gateway allows one account in a Region, across all its APIs:
// 10,000 requests a second, AWS's default.
const API_ACCOUNT_PER_SECOND = 10_000;

/** What sending `gb` to the internet in one month costs, each tier at its own price. */
function dataOutUsd(gb, tiers = PRICES.dataOutTiers) {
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
 * page's check for changes while its tab is in view, never while it is hidden: here a tab in view 4 hours a workday
 * (IN_VIEW), 1,800 checks, where a fixed 3 seconds would send 4,800. While nothing has changed a check is an empty 304
 * after one read of one small item.
 * The other requests are mostly the notes read again after someone changed one: the newest 50 notes, about 23 KB when
 * notes are 300 characters, read consistently. The page keeps a sign-in for 30 days (REFRESH_DAYS), so each person asks
 * for about one code a month, or two with a second browser.
 */
const TYPICAL = Object.freeze({
  people: 20, workdays: 21, notesPerPersonDay: 5, storedGb: 0.01, codesPerPersonMonth: 2,
  requestsPerPersonDay: 100, readUnitsPerRequest: 6, secondsPerRequest: 0.03, bytesPerRequest: 24_000,
  checksPerPersonDay: checksPerDay(IN_VIEW), readUnitsPerCheck: 0.5, secondsPerCheck: 0.01, bytesPerCheck: CHECK_BYTES,
});

/** The sign-in line of a month: Cognito's active users. Its own email sends the codes, at no charge. */
function signInLines(p, t) {
  return [{ part: 'cognito', usd: t.people * p.cognitoPerActiveUser, people: t.people }];
}

/**
 * The typical month, line by line: sign-in first, then the app. Each request also passes through API Gateway, once
 * each: its line comes after Lambda's.
 */
export function typicalMonth(p = PRICES, t = TYPICAL) {
  const others = t.people * t.requestsPerPersonDay * t.workdays;
  const checks = t.people * t.checksPerPersonDay * t.workdays;
  const requests = others + checks;
  // Each change also moves the notes' version, and each code writes its counts in the table.
  const writes = 2 * t.people * t.notesPerPersonDay * t.workdays + t.people * t.codesPerPersonMonth * WRITES_PER_CODE;
  const seconds = others * t.secondsPerRequest + checks * t.secondsPerCheck;
  return [
    ...signInLines(p, t),
    { part: 'lambda', usd: requests / 1e6 * p.lambdaPerMillionRequests + seconds * (MEMORY_MB / 1024) * p.lambdaPerGbSecond, requests },
    { part: 'api', usd: requests / 1e6 * p.apiPerMillionRequests, requests },
    { part: 'dynamodb', usd: (others * t.readUnitsPerRequest + checks * t.readUnitsPerCheck) / 1e6 * p.dynamoPerMillionReads + writes / 1e6 * p.dynamoPerMillionWrites + t.storedGb * (p.dynamoPerGbMonth + p.backupPerGbMonth) },
    { part: 'logs', usd: requests * LOG_BYTES / GB * p.logsPerGbWritten },
    { part: 'data out', usd: dataOutUsd((others * t.bytesPerRequest + checks * t.bytesPerCheck) * PACKET_OVERHEAD / GB, p.dataOutTiers) },
  ].map((line) => ({ ...line, usd: Math.max(0.01, cents(line.usd)) }));
}

/**
 * The module's API throttle at `rate` a second. Each request may run the function's whole timeout, so as many as
 * rate x timeout may run at once: an account that allows fewer runs fewer, so this is the most.
 */
export const throttled = (rate) => ({ perSecond: rate, atOnce: rate * TIMEOUT_SECONDS, apiPerSecond: rate });
/**
 * The module with no throttle (max_concurrent_requests = 0), in an account that runs at most `atOnce` Lambda functions
 * at once. The function answers what Lambda then allows (10 a second for each); API Gateway still takes, and bills,
 * every request up to its own limit for the account, answering itself those the function cannot take.
 */
export const unthrottled = (atOnce) => ({ perSecond: Math.min(10 * atOnce, API_ACCOUNT_PER_SECOND), atOnce, apiPerSecond: API_ACCOUNT_PER_SECOND });

/**
 * The most one month can cost when the function answers at most `perSecond` requests a second, at most `atOnce` at a
 * time, each for one instance's whole time and each sending the most an answer can; when API Gateway takes and bills
 * `apiPerSecond` a second, each as the largest request it takes (API_STEPS_PER_REQUEST); and the table at its read and
 * write limits all month, holding as many notes as the app keeps (MAX_NOTES), each as long as it can be.
 * Sign-in: every one of `people` already in the pool active, and as many new people as the page's emails can sign up:
 * it sends at most EMAILS_PER_DAY a day, whoever asks, and the pool's triggers refuse a sign-up the app did not count.
 * The emails themselves cost nothing.
 * Not counted: requests over the cap or the throttle, which AWS turns away, and the answers AWS sends itself (to
 * those, and to requests the function cannot take), with their TLS handshakes.
 */
export function mostPerMonth({ perSecond, atOnce, apiPerSecond = 0 }, p = PRICES, { people = TYPICAL.people } = {}) {
  const requests = perSecond * SECONDS;
  const emails = limits.EMAILS_PER_DAY * DAYS_TOUCHED;
  const active = people + emails;
  const filledGb = (limits.MAX_NOTES * ITEM_BYTES + active * CODE_ITEM_BYTES) / GB;
  const answersGb = requests * (ANSWER_BYTES + TLS_BYTES) * PACKET_OVERHEAD / GB;
  const notesGb = (MAX_READS * READ_UNIT_BYTES + MAX_WRITES * WRITE_UNIT_BYTES) * JSON_GROWTH * PACKET_OVERHEAD * SECONDS / GB;
  const parts = {
    ...(apiPerSecond ? { apiRequests: apiPerSecond * SECONDS * API_STEPS_PER_REQUEST / 1e6 * p.apiPerMillionRequests } : {}),
    lambdaRequests: requests / 1e6 * p.lambdaPerMillionRequests,
    lambdaTime: atOnce * SECONDS * (MEMORY_MB / 1024) * p.lambdaPerGbSecond,
    logs: requests * LOG_BYTES / GB * p.logsPerGbWritten,
    dynamoRequests: MAX_READS * SECONDS / 1e6 * p.dynamoPerMillionReads + MAX_WRITES * SECONDS / 1e6 * p.dynamoPerMillionWrites,
    storage: filledGb * (p.dynamoPerGbMonth + p.backupPerGbMonth),
    cognito: active * p.cognitoPerActiveUser,
    dataOut: dataOutUsd(answersGb + notesGb, p.dataOutTiers),
  };
  // Each part to the cent, as the typical month's lines are, so a line and its part of the ceiling read the same.
  const rounded = Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, cents(v)]));
  return { parts: rounded, filledGb, dataOutGb: answersGb + notesGb, emails, people, active, total: cents(Object.values(parts).reduce((a, b) => a + b, 0)) };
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
  console.log('Nuon adds, always on:', nuonFixed());
  const people = TYPICAL.people;
  const share = (r, rate) => `${Math.round(100 * r / rate)}%`;
  const mix = { active: people * IN_VIEW.active / 4, quiet: people * IN_VIEW.quiet / 4, away: people * IN_VIEW.away / 4 };
  console.log(`Checks for changes: ${checksPerDay(IN_VIEW).toLocaleString('en-US')} a person a workday (${IN_VIEW.active} h active, ${IN_VIEW.quiet} h quiet, ${IN_VIEW.away} h away)`);
  for (const rate of [DEFAULT_RATE, MAX_RATE]) {
    console.log(`  throttle ${rate} a second: half of it fits ${tabsThatFit(rate, 'active')} active tabs, ${tabsThatFit(rate, 'quiet')} quiet, ${tabsThatFit(rate, 'away')} away;`
      + ` ${people} in view as a typical day mixes them (${mix.active}/${mix.quiet}/${mix.away}) use ${checkRate(mix).toFixed(2)} a second, ${share(checkRate(mix), rate)};`
      + ` ${people} all active use ${checkRate({ active: people }).toFixed(2)}, ${share(checkRate({ active: people }), rate)}`);
  }
  for (const [what, bound] of [
    [`the throttle at ${DEFAULT_RATE} requests a second`, throttled(DEFAULT_RATE)],
    [`the throttle at ${MAX_RATE} requests a second`, throttled(MAX_RATE)],
    ['no throttle, 10 at once (a new account)', unthrottled(10)],
    ['no throttle, 1,000 at once', unthrottled(1000)],
  ]) {
    const most = mostPerMonth(bound);
    console.log(`The most a month can cost, ${what}, ${most.people} people and ${most.emails} more signed up: $${most.total.toFixed(2)}`);
    for (const [k, v] of Object.entries(most.parts)) console.log(`  ${k.padEnd(15)} $${v.toFixed(2)}`);
  }
}
