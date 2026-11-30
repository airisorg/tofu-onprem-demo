// What Shared notes costs in the customer's AWS bill, worked out from AWS's public prices and the template's own
// limits, so the figures in tofu/onboarding.*.json are calculated, not guessed. tofu/onboarding.test.mjs checks those files
// against this one. Prices: US East (Ohio), read on the date below; AWS bills by use, so a month is an estimate.
//
//   node deploy/cost.mjs     prints a typical month and the most a month can cost, line by line
//
// The two ways of shipping make the same app: an API Gateway HTTP API in front of the function, whose stage throttle
// caps requests a second; the function; and a DynamoDB table. They sign staff in differently for now. The
// CloudFormation stack has a Cognito user pool, which emails each sign-in code through SES (signIn 'cognito'). The
// Nuon module still runs the release before it, which reads a team code from Secrets Manager (signIn 'team code'),
// until it gets a user pool of its own. Nuon adds an installer machine and its network, always on, and a second
// secret in the setup stack, so it has its own ceiling (tofu/onboarding.nuon.json).
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RATE, LATEST, MAX_READS, MAX_WRITES, MEMORY_MB, SENDER_WAIT_MINUTES, template, TIMEOUT_SECONDS } from './cloudformation/template.mjs';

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
  secretPerMonth: 0.4, // the Nuon path's team code
  secretPerTenThousandCalls: 0.05,
  // Cognito user pools on the Essentials plan, for each monthly active user: anyone made, signed in, signed out or
  // renewing a sign-in that month. $0.015 past a free 10,000 a month, which belong to the account (or its AWS
  // organization) across all its user pools and do not expire. The free ones are not taken off here, since other
  // pools in the account may use them. Read 2026-11-29 from aws.amazon.com/cognito/pricing.
  cognitoPerActiveUser: 0.015,
  cognitoFreeActiveUsers: 10_000,
  // SES, for each email: an account new to SES since 2026-07-21 starts on its Essentials plan, $0.16 per 1,000 for the
  // first 10 million a month (its plan without extras, "a la carte", is $0.10). The same in every Region. Read
  // 2026-11-29 from aws.amazon.com/ses/pricing.
  sesPerThousandEmails: 0.16,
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
const REREAD_SECONDS = 30; // the Nuon path's app: a function instance reads the team code again at most this often
const DAYS_TOUCHED = Math.ceil(HOURS / 24) + 1; // a month of 730 hours touches at most 32 UTC days, each with its own codes
const CODE_ITEM_BYTES = 200; // one address's count of today's codes in the table, with DynamoDB's own 100 bytes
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
 * The page keeps a sign-in for 30 days (REFRESH_DAYS in the template), so each person asks for about one code a month,
 * or two with a second browser.
 */
export const TYPICAL = Object.freeze({ people: 20, requestsPerPersonDay: 100, workdays: 21, readUnitsPerRequest: 3, secondsPerRequest: 0.03, notesPerPersonDay: 5, storedGb: 0.01, bytesPerRequest: 24_000, codesPerPersonMonth: 2 });

/**
 * The setup's wait for the link AWS emails the AWS admin (SenderWaitFunction in the template). It runs only while the
 * stack is set up or AdminEmail changes, so a typical month has none of it. It checks every 10 seconds and gives up
 * after SENDER_WAIT_MINUTES, so a minute more bounds its time; each run hands on with a minute of its timeout left,
 * and each run is a request. deploy/sender-wait.test.mjs holds the code to both bounds.
 */
const WAIT_FUNCTION = template({ version: LATEST, appCode: '' }).Resources.SenderWaitFunction.Properties;
export function setupWait(p = PRICES) {
  const seconds = (SENDER_WAIT_MINUTES + 1) * 60;
  const runs = Math.ceil(seconds / (WAIT_FUNCTION.Timeout - 60));
  return { seconds, runs, usd: runs / 1e6 * p.lambdaPerMillionRequests + seconds * (WAIT_FUNCTION.MemorySize / 1024) * p.lambdaPerGbSecond };
}

/** The sign-in lines of a month: Cognito and the emailed codes, or the Nuon path's team code. */
function signInLines(signIn, p, t) {
  if (signIn === 'team code') {
    const warmHours = 8 * t.workdays; // one instance, re-reading the code every 5 minutes while the team works
    return [{ part: 'secret', usd: p.secretPerMonth + (warmHours * 12 / 10_000) * p.secretPerTenThousandCalls }];
  }
  if (signIn !== 'cognito') throw new Error(`unknown sign-in ${JSON.stringify(signIn)}`);
  return [
    { part: 'cognito', usd: t.people * p.cognitoPerActiveUser, people: t.people },
    { part: 'email', usd: t.people * t.codesPerPersonMonth / 1000 * p.sesPerThousandEmails, emails: t.people * t.codesPerPersonMonth },
  ];
}

/**
 * The typical month, line by line: sign-in first, then the app. Each request also passes through API Gateway, once
 * each: its line comes after Lambda's. Both ways of shipping front the function with an API, so both count it.
 */
export function typicalMonth(p = PRICES, t = TYPICAL, { signIn = 'cognito' } = {}) {
  const requests = t.people * t.requestsPerPersonDay * t.workdays;
  // Each code also counts once in the table.
  const writes = t.people * t.notesPerPersonDay * t.workdays + (signIn === 'cognito' ? t.people * t.codesPerPersonMonth : 0);
  return [
    ...signInLines(signIn, p, t),
    { part: 'lambda', usd: requests / 1e6 * p.lambdaPerMillionRequests + requests * t.secondsPerRequest * (MEMORY_MB / 1024) * p.lambdaPerGbSecond, requests },
    { part: 'api', usd: requests / 1e6 * p.apiPerMillionRequests, requests },
    { part: 'dynamodb', usd: requests * t.readUnitsPerRequest / 1e6 * p.dynamoPerMillionReads + writes / 1e6 * p.dynamoPerMillionWrites + t.storedGb * (p.dynamoPerGbMonth + p.backupPerGbMonth) },
    { part: 'logs', usd: requests * LOG_BYTES / GB * p.logsPerGbWritten },
    { part: 'data out', usd: dataOutUsd(requests * t.bytesPerRequest * PACKET_OVERHEAD / GB, p.dataOutTiers) },
  ].map((line) => ({ ...line, usd: Math.max(0.01, cents(line.usd)) }));
}

/**
 * The CloudFormation stack's and the Nuon module's API throttle at `rate` a second. Each request may run the
 * function's whole timeout, so as many as rate x timeout may run at once: an account that allows fewer runs fewer, so
 * this is the most.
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
 * Sign-in: with Cognito, every one of `people` active, each sent every code an address may have each day
 * (CODES_PER_DAY): nobody else can be sent one, since only an admin adds people; and one setup's wait for the AWS
 * admin's link (setupWait), since the month may be the one the stack is set up in. With the Nuon path's team code,
 * every instance re-reading it as often as it does.
 * Not counted: requests over the cap or the throttle, which AWS turns away, and the answers AWS sends itself (to
 * those, and to requests the function cannot take), with their TLS handshakes.
 */
export function mostPerMonth({ perSecond, atOnce, apiPerSecond = 0 }, p = PRICES, { signIn = 'cognito', people = TYPICAL.people } = {}) {
  const requests = perSecond * SECONDS;
  const filledGb = (limits.MAX_NOTES * ITEM_BYTES + (signIn === 'cognito' ? people * CODE_ITEM_BYTES : 0)) / GB;
  const emails = people * limits.CODES_PER_DAY * DAYS_TOUCHED;
  const answersGb = requests * (ANSWER_BYTES + TLS_BYTES) * PACKET_OVERHEAD / GB;
  const notesGb = (MAX_READS * READ_UNIT_BYTES + MAX_WRITES * WRITE_UNIT_BYTES) * JSON_GROWTH * PACKET_OVERHEAD * SECONDS / GB;
  const parts = {
    ...(apiPerSecond ? { apiRequests: apiPerSecond * SECONDS * API_STEPS_PER_REQUEST / 1e6 * p.apiPerMillionRequests } : {}),
    lambdaRequests: requests / 1e6 * p.lambdaPerMillionRequests,
    lambdaTime: atOnce * SECONDS * (MEMORY_MB / 1024) * p.lambdaPerGbSecond,
    logs: requests * LOG_BYTES / GB * p.logsPerGbWritten,
    dynamoRequests: MAX_READS * SECONDS / 1e6 * p.dynamoPerMillionReads + MAX_WRITES * SECONDS / 1e6 * p.dynamoPerMillionWrites,
    storage: filledGb * (p.dynamoPerGbMonth + p.backupPerGbMonth),
    ...(signIn === 'team code'
      ? { secret: p.secretPerMonth + atOnce * (SECONDS / REREAD_SECONDS) / 10_000 * p.secretPerTenThousandCalls }
      : { cognito: people * p.cognitoPerActiveUser, email: emails / 1000 * p.sesPerThousandEmails, setupWait: setupWait(p).usd }),
    dataOut: dataOutUsd(answersGb + notesGb, p.dataOutTiers),
  };
  // Each part to the cent, as the typical month's lines are, so a line and its part of the ceiling read the same.
  const rounded = Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, cents(v)]));
  return { parts: rounded, filledGb, dataOutGb: answersGb + notesGb, ...(signIn === 'cognito' ? { emails, people } : {}), total: cents(Object.values(parts).reduce((a, b) => a + b, 0)) };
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
  for (const [name, signIn] of [['CloudFormation, Cognito sign-in', 'cognito'], ['Nuon, team code', 'team code']]) {
    const typical = typicalMonth(PRICES, TYPICAL, { signIn });
    console.log(`A typical month with ${name} (team of ${TYPICAL.people}), prices for ${PRICES.region} read ${PRICES.read}:`);
    for (const l of typical) console.log(`  ${l.part.padEnd(10)} $${l.usd.toFixed(2)}`);
    console.log(`  total      $${cents(typical.reduce((a, l) => a + l.usd, 0)).toFixed(2)}`);
  }
  const wait = setupWait();
  console.log(`CloudFormation's setup adds, once, its wait for the AWS admin's link: at most $${wait.usd.toFixed(4)} (${wait.seconds / 60} minutes in ${wait.runs} runs)`);
  console.log('Nuon adds, always on:', nuonFixed(), `and its own secret $${PRICES.secretPerMonth.toFixed(2)}`);
  const ceilings = [
    [`the throttle at ${DEFAULT_RATE} requests a second`, throttled(DEFAULT_RATE)],
    ['no throttle, 10 at once (a new account)', unthrottled(10)],
    ['no throttle, 1,000 at once', unthrottled(1000)],
  ];
  for (const [name, signIn] of [['CloudFormation', 'cognito'], ['Nuon', 'team code']]) {
    for (const [what, bound] of ceilings) {
      const most = mostPerMonth(bound, PRICES, { signIn });
      console.log(`The most a month can cost with ${name}, ${what}${signIn === 'cognito' ? `, ${most.people} people` : ''}: $${most.total.toFixed(2)}`);
      for (const [k, v] of Object.entries(most.parts)) console.log(`  ${k.padEnd(15)} $${v.toFixed(2)}`);
    }
  }
}
