# Shared notes

A notes page for a team, which each customer runs in their own AWS account. The notes never leave that account.

This repo is the sample vendor in Tofu's on-prem demo. A software vendor keeps the way it
already ships (here, a CloudFormation template or a Nuon setup). Tofu gives the vendor's customers one page to review
it, create it in their own AWS account with one click, take updates and remove it. Everything the vendor writes is in
this repo. Tofu's own code is not.

![Shared notes, running on this computer](docs/notes.png)

## Try it on your computer

```sh
npm start
```

You need Node.js 22 or newer. You don't need an AWS account or `npm install`, because the app has no dependencies.
It prints an invite link: open it, and you are signed in. Your notes are kept in memory until you stop it.

The page can write, edit, pin, search and delete notes. **Export** saves every note as one Markdown file, and
**Invite** copies a link that lets a colleague in without typing the team code. The **Running in your AWS account**
panel shows the account, Region and table the notes live in, and how long each request took.

## What's here

| Folder | What it holds |
|---|---|
| `app/` | The app: one Lambda handler (`server.js`) and its page (`page/`), a local server with an in-memory store (`local.mjs`), and tests |
| `deploy/cloudformation/` | The template's source (`template.mjs`), the built `template.json`, and `release.mjs`, which uploads a release |
| `deploy/nuon/` | Nuon's app config, a folder of TOML files Nuon reads from git, and the same app as a Terraform module (`terraform/`) |
| `deploy/cost.mjs` | Works out what a month costs, using AWS's public prices |
| `tofu/` | The onboarding files: what the customer's page in Tofu shows, for each way of shipping |
| `scripts/` | `break-it`: breaks each safety rule on purpose and checks that a test fails |

## How a customer gets it

**With CloudFormation** (about 1 to 2 minutes). The customer's AWS admin creates one stack, which makes eleven parts:

- the notes table (DynamoDB);
- the team code, a random 32-character secret in Secrets Manager;
- the app (Lambda), its role and its log group;
- its web address, an API Gateway HTTP API: the API, its link to the function, one route for every request, and the
  stage that holds the throttle on requests; and the one permission that lets that API, and nothing else, call the
  function;
- a role that lets the vendor read **this stack's setup status, settings, outputs and list of parts**, and nothing else
  (never the notes or the team code).

The vendor's role can use the read-only role only with an external id that is unique to that customer. The stack
makes that role first and deletes it last, so the vendor can show the whole setup and the whole removal, and loses
access when nothing is left.

The customer chooses two settings: the team name, and how many requests a second the API lets through to the app
(3, or 0 for no throttle; see *Cost*). The setting keeps its first name, `MaxConcurrentRequests`, from when it capped
requests at once. `TofuStatusExternalId` is filled in by the setup link.

**The sign-in email.** Cognito sends each sign-in code through SES in the customer's account, from the AWS admin's
address. SES sends from an address only once its owner opens the link AWS emails it, and Cognito will not make a pool
that sends from an unconfirmed address, so setup waits for that link: a setup-only function checks every 10 seconds
and, after 50 minutes, stops setup with a plain reason. While the account is in SES's sandbox, codes reach only
confirmed addresses, until AWS gives the account production access. A live install's codes were quarantined: the
address's domain publishes DMARC `p=quarantine`, and SES signs as amazonses.com, which does not match it. In
production, send from a domain identity with Easy DKIM records in the customer's DNS; Cognito made a pool with one
before it was confirmed, so setup need not wait.

**With Nuon** (about 25 minutes). The customer's admin creates Nuon's setup stack. It starts an installer machine
in their account, which builds the same app from `deploy/nuon/terraform` and later applies the vendor's updates. The
installer machine and its network run all the time, so this path costs more (see *Cost*). The module caps requests
with the same API throttle as the template, and Nuon's app config leaves it at its default, 3 a second. The customer
chooses the team name; the team code goes on the setup stack's page in AWS.

**Releases.** `template.mjs` builds three releases for the demo:

- v1, the first release;
- v2, which adds search with the same parts and permissions;
- v3, broken on purpose: it refers to a part that doesn't exist, so AWS stops the update and puts v2 back.

## Ship with Nuon

`deploy/nuon/` is a standard Nuon app config folder, laid out like Nuon's
[example app configs](https://github.com/nuonco/example-app-configs). Nuon reads it from git through an app branch:
`deploy/nuon/branch.toml` tracks this repo's `nuon` branch, so a push there that changes `deploy/nuon/` starts a run.
The run builds the module and rolls it out to the installs on that branch, with a plan and an approval at each step.

First push the config to the `nuon` branch. Then, once, with the [Nuon CLI](https://docs.nuon.co/cli) signed in
(`nuon auth login`):

```sh
git push origin HEAD:nuon
nuon apps create --name=shared-notes
nuon apps select
nuon branches sync --file deploy/nuon/branch.toml --confirm
```

The sync creates the `nuon` app branch and starts its first run, which builds the module. From then on, each push to
`nuon` that changes `deploy/nuon/` ships. A release changes `app_version` in `deploy/nuon/components/0-shared-notes.toml`. Create each customer's install on
the `nuon` app branch. If a push starts no run, connect Nuon's GitHub App for the repo's owner
([Nuon's guide](https://docs.nuon.co/guides/vcs.md)), or start one with `nuon branches trigger --branch-id nuon`.

The one-time sync through Nuon's API (v0.19) is the two calls `nuon branches sync` makes, each with the headers
`Authorization: Bearer <vendor token>` and `X-Nuon-Org-ID: <org id>`:

```http
POST https://api.nuon.co/v1/apps/{app_id}/branches
{"name": "nuon", "managed_by": "config"}

POST https://api.nuon.co/v1/apps/{app_id}/branches/{app_branch_id}/configs
{"public_git_vcs_config": {"repo": "airisorg/tofu-onprem-demo", "directory": "deploy/nuon", "branch": "nuon"},
 "run_config": {"mode": "push", "paths": ["deploy/nuon/**"]},
 "install_groups": [{"name": "customers", "order": 1, "default": true}],
 "clear_preview_config": true}
```

`POST https://api.nuon.co/v1/apps/{app_id}/branches/{app_branch_id}/runs` with `{}` starts a run by hand.

## How it's onboarded to Tofu

`tofu/onboarding.cloudformation.json` and `tofu/onboarding.nuon.json` describe the customer's page in Tofu:

- the steps, the settings and the permission check;
- what runs in the account;
- how to update and how to remove it;
- the costs.

The vendor's coding agent writes them by following Tofu's instructions, and Tofu checks them when the vendor
connects this repo. Tests here check what only this repo knows. Each setting must be a real template parameter. An
update must keep every setting the customer chose. Each price must be the one `deploy/cost.mjs` works out.

A release goes to the vendor's own S3 bucket, which must be private and keep versions:

```sh
npm run release -- v2 --bucket <your bucket> --connector-role <the status job's role ARN>
```

Tofu's status job finds the new release there and offers it on each customer's page. Nothing changes in a customer's
account until that customer's AWS admin applies it.

## Cost

Prices for US East (Ohio), read 2026-11-27; API Gateway's, $1.00 per million requests, from a later reading. Run
`npm run cost` to see the sums.

| | A month |
|---|---|
| A team of 20, about 100 requests a person each workday | about $0.59 with CloudFormation, $0.55 with Nuon (mostly the secret and data out) |
| With CloudFormation, the most it can cost with the throttle at 3 requests a second: every part used non-stop at its limit, every request as large as API Gateway takes and every answer as large as the app sends, and the table full at 5,000 notes | $574.69 |
| The same with no throttle, in a new AWS account (10 Lambda functions at once) | $526,445.71 |
| The same with no throttle, once AWS lets the account run 1,000 at once | $578,526.22 |
| With Nuon, the most the app can cost with 3 requests at once | $339.20 |
| Nuon adds, always on: installer machine, network exit, its public address | $63.95 |

With CloudFormation, the API in front of the function lets 3 requests a second through and answers the rest itself
with 429 Too Many Requests, which the page waits out and tries again. The throttle needs no Lambda quota, so it works
in every account, a new one included. It bounds how many requests reach the function, not how long each runs: each
may run the function's whole 10 seconds, so up to 30 may run at once, and the ceiling counts that. API Gateway bills
a request in 512 KB steps and takes one of up to 10 MB, so the ceiling counts every request as 20; a typical request
is a few KB and counts once. With 0 there is no throttle: API Gateway takes, and bills, up to its own limit for the
account (10,000 requests a second), which is why the two ceilings without it are so much higher. The function sets
nothing aside either way and shares the account's Lambda capacity in that Region, so without the throttle a flood of
requests to its address can slow the customer's other Lambda functions too.

With Nuon, the module caps requests at once instead: Lambda answers at most 10 requests a second for each request it
may run at once, so that cap bounds the bill. The table is also capped, at 25 reads and 5 writes a second, and a team
keeps at most 5,000 notes. A stack updated from an earlier release of this repo, which kept no count, counts only the
notes added after the update.

Not counted: requests over the throttle or the cap, which AWS turns away, and the answers AWS itself sends, with their
connections' TLS handshakes; AWS does not say whether it bills those bytes.

The throttle bounds who gets answered too. The page's address is open to the internet, so anyone who has it can use
up the 3 requests a second; the team's page then says the notes are busy until they stop. That is the price of a bill
that cannot run away.

## Safety

- **Sign-in:** with CloudFormation, the team code is generated in the customer's Secrets Manager; with Nuon, the
  customer's AWS admin types it into Nuon's setup stack, and the app refuses one shorter than 20 characters. Either
  way it stays in the customer's account. The app reads it there and sends it nowhere else; people who have already
  signed in can copy an invite link that carries it. With CloudFormation's default throttle, at most 3 requests a
  second reach the function, sign-ins included. Each running copy of the function counts wrong codes for each
  network, an IPv4 address or an IPv6 /64, and for each IPv6 /48: a network that
  sends 20 within 10 minutes, or a /48 that sends 100, waits out the rest of those 10 minutes there, and a right code
  doesn't reset the count. Nothing counts across all networks: that would let a stranger keep the whole team out with
  a trickle of wrong codes. CloudFormation's code is long and random; a code a person types (Nuon's) is only as hard to
  guess as they make it, so make it with a password manager. After the code, the browser gets a session cookie that
  scripts can't read (`HttpOnly`), that is sent only over HTTPS (`Secure`) and only by this page (`SameSite=Strict`).
  The cookie is signed with the code and the secret's version, which nobody outside the customer's AWS account and the
  app knows (in AWS, `secretsmanager:DescribeSecret` and `ListSecretVersionIds` can read the version id), so an outsider
  cannot test guessed codes by making cookies: every guess from outside goes through sign-in and is counted. Signing out ends that browser's
  session; changing the team code signs everyone out within 5 minutes.
- **The page:** a strict content policy allows only the page's own script and styles. Requests that change notes
  must come from the page itself. Every input has a size limit, teams hold at most 5,000 notes, and unknown fields are
  refused.
- **Permissions:** with CloudFormation, the app may read and write its own table, write its own logs, and list IAM
  Identity Center instances (`sso:ListInstances`) to find the AWS access portal its console links go through, nothing
  more. ListInstances has no resource type, so its statement names `*`. With Nuon, the app may read its own secret and write its
  own table and logs, nothing more. With CloudFormation, the vendor may read this stack's setup status, settings,
  outputs and list of parts, nothing more
  (never the notes or the team code). With Nuon, Nuon's installer works through three roles
  that its setup stack makes (`deploy/nuon/permissions/`), none with admin rights. One permissions boundary holds
  all three to the app's parts and those of Nuon's sandbox (a private DNS zone and an image registry), each named for
  the install, and the removal role may only read and delete them. No role may read the team code. Two gaps remain. A
  hosted zone's or an HTTP API's id exists only once it is made, so those rights reach every hosted zone and HTTP API in
  the account. And the roles write the app's own role, so a vendor release could widen what the app may do; the
  onboarding page says the vendor's releases could read the team code and the notes. Nuon's sandbox comes from the
  `main` branch of its repo; a vendor shipping to real customers would pin it.
- **Data:** logs record each request's route, status and time, never a note, a name or the team code. The table keeps 35 days of
  point-in-time backups. Deleting the stack deletes the table, and AWS keeps one backup in the account for 35 days.

`npm test` runs the tests. `npm run prove` breaks each of 204 rules above on purpose, one at a time, in a copy of
this repo, and checks that a test fails each time. It takes a few minutes.

## Samples only

The AWS account numbers here (`123456789012`, `111122223333`, `444455556666`) are samples from AWS's documentation
or made up for tests, and the addresses use `example.com`. The repo holds no real account, address or key.

## License

[Apache-2.0](LICENSE)
