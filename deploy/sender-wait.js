// The first deploy's wait for the link AWS emails the AWS admin. SES sends nothing from an address until its owner
// opens that link, and Cognito refuses to make a user pool that would send from an unconfirmed one, so the Terraform
// module runs this function before it makes the pool (deploy/nuon/terraform/main.tf, sender_wait_1 to _3). Terraform
// invokes it and waits for its answer, so each run checks the sender every 10 seconds until it is confirmed or the run
// is nearly out of time. A run that is not the last answers { confirmed: false } and the next run carries on; the last
// fails with a plain reason, which Nuon shows as the deploy's error.
//
// CommonJS, with only Node and the AWS SDK that Lambda's Node.js runtime carries. `npm run build` zips it into
// deploy/nuon/terraform/sender-wait.zip as index.js.
'use strict';

const EVERY_MS = 10 * 1000;
const MARGIN_MS = 30 * 1000;

/** Waits for `identity` to be confirmed. `confirmed`, `sleep` and `remainingMs` are the run's hands on SES and time. */
async function waitFor({ identity, last }, { confirmed, sleep, remainingMs }) {
  if (typeof identity !== 'string' || !identity) throw new Error('No sign-in sender was named.');
  for (;;) {
    if (await confirmed(identity)) return { confirmed: true };
    if (remainingMs() < EVERY_MS + MARGIN_MS) break;
    await sleep(EVERY_MS);
  }
  if (!last) return { confirmed: false };
  throw new Error(`Nobody opened the link AWS emailed to ${identity}, so the sign-in pool was not made. Open the email from AWS, then deploy again.`);
}

let ses;
function sesConfirmed() {
  const { SESv2Client, GetEmailIdentityCommand } = require('@aws-sdk/client-sesv2');
  const client = new SESv2Client({});
  return async (identity) => (await client.send(new GetEmailIdentityCommand({ EmailIdentity: identity }))).VerifiedForSendingStatus === true;
}

exports.handler = (event, context) => waitFor(event ?? {}, {
  confirmed: (identity) => (ses ??= sesConfirmed())(identity),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  remainingMs: () => context.getRemainingTimeInMillis(),
});
exports.waitFor = waitFor;
exports.EVERY_MS = EVERY_MS;
exports.MARGIN_MS = MARGIN_MS;
