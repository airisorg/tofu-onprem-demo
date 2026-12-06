# Shared notes

A notes page for a team, which each customer runs in their own AWS account. The notes never leave that account.

This repo is a sample vendor app, shipped to customers with [Nuon](https://nuon.co). Everything the vendor writes is
here: the app, its Terraform module, and its Nuon app config. Nothing in it is specific to any one installer or
dashboard; any tool that reads Nuon's app config can show and install it.

![The notes page: a box to write a note, a pinned note and the team's other notes](docs/notes.png)

## Try it on your computer

```sh
npm start
```

You need Node.js 22 or newer. You don't need an AWS account or `npm install`, because the app has no dependencies.
Open the address it prints and sign in with any email: the sign-in code is printed in the terminal, where Cognito
would email it. Your notes are kept in memory until you stop it.

The page can write, edit, pin, search and delete notes. Other people's notes and edits show with no reload: within 3
seconds while you use the page, within 30 when you have been away. **Export** saves every note as one Markdown file. The
**Running in your AWS account** panel shows the account, Region and table the notes live in, and how long each
request took.

## What's here

| Folder | What it holds |
|---|---|
| `app/` | The app: one Lambda handler (`server.js`) and its page (`page/`), which `bundle.mjs` inlines into the one file Lambda runs; a local server with an in-memory store (`local.mjs`); and tests |
| `tofu-onprem.json` | Tofu's manifest: the one file Tofu's on-prem delivery reads first, naming the Nuon config folder ([below](#tofus-manifest)) |
| `deploy/nuon/` | Nuon's app config: the TOML files Nuon reads from git, the roles' policies (`permissions/`), the installer settings (`installer.json`, `installer.theme.json`, `installer.tofu.json`), and the Terraform module (`terraform/`) |
| `deploy/build.mjs` | Builds the zip the module deploys, which runs as the app and as the user pool's triggers |
| `deploy/cost.mjs` | Works out what a month costs, using AWS's public prices |
| `scripts/` | `break-it`: breaks each safety rule on purpose and checks that a test fails |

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
`nuon` that changes `deploy/nuon/` ships. A release changes `app_version` in
`deploy/nuon/components/0-shared-notes.toml`. Create each customer's install on the `nuon` app branch. If a push starts
no run, connect Nuon's GitHub App for the repo's owner ([Nuon's guide](https://docs.nuon.co/guides/vcs.md)), or start
one with `nuon branches trigger --branch-id nuon`.

The one-time sync through Nuon's API is the two calls `nuon branches sync` makes, each with the headers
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

### The installer settings

`deploy/nuon/installer.json` holds this app's settings for
[Nuon's installer](https://docs.nuon.co/config-ref/installer.md), using only Nuon's installer fields: its name,
description, links to this repo, and the text a customer sees once the install is running. A vendor's installer reads
it as it is.

Beside them are the optional fields Tofu's installer draws its front page from: who makes the app (`vendor_name`), its
licence (`licence`, `licence_url`), a screenshot, three highlights, the parts it creates (`resources`) and what a month
costs (`cost`: about $66, the installer's $64 of it plus a typical team's $2, the sums under [Cost](#cost)). The icon,
`logo_url`, is `deploy/nuon/icon.svg` as GitHub serves it. The cost note names no Region, because each customer picks
their own. An installer without these fields ignores them.

The installer's brand colour is not one of Nuon's fields, so it sits apart, in `deploy/nuon/installer.theme.json`
(`{ "accent": "#0f766e" }`). An installer that has no use for it can leave it out.

Which of the install's outputs holds the notes page's address is not one of Nuon's installer fields either. Tofu's own
`deploy/nuon/installer.tofu.json` names it, in Nuon's template words:
`{ "app_url_output": "{{.nuon.components.shared_notes.outputs.app_url}}" }`. The installer shows **Open app** from it.

### Tofu's manifest

`tofu-onprem.json`, at the top of the repository, is the one file Tofu's on-prem delivery reads to deliver this app.
It names the Nuon config folder (`deploy/nuon`), the output behind **Open app** (the one `installer.tofu.json` names),
the Regions customers may install in, and how often a customer approves: `first` asks for the setup plan and the
app's first plan of each run, and applies the rest of that run on its own. Tofu checks the file and the folder it
names, then lists what it will do, before anything is made. Nuon never reads it, so a push that changes only this file
starts no Nuon run (`branch.toml` runs on `deploy/nuon/**`).

## What a customer's install makes

The customer's AWS admin creates Nuon's setup stack in their account; the whole install, to a running app, takes
about 20 minutes. The stack starts Nuon's installer machine there, which builds the module in `deploy/nuon/terraform`:

- the notes table (DynamoDB);
- the app (Lambda), its role and its log group;
- its web address, an API Gateway HTTP API: the API, its link to the function, one route for every request, the stage
  that holds the throttle on requests, and the one permission that lets that API, and nothing else, call the function;
- sign-in: a Cognito user pool, the notes page's client of it, and the pool's triggers (a second function from the
  same zip, its role and its log group);
- the permissions boundary of the module's two roles.

The customer chooses one setting in Nuon's installer: the team name. Requests a second (`max_concurrent_requests`)
stays at the module's default, 3.

**Sign-in.** Anyone with the notes page's address signs in with their email: the code Cognito emails them is their
sign-up too, and everyone signed in sees and edits the same notes. Cognito sends the codes with its own email, from
no-reply@verificationemail.com, so the install needs no SES setup and nobody confirms an address first. That email
sends at most 50 a day for the AWS account, starting again at 09:00 UTC. The page sends at most 45 a day and one a
minute to each address, and says when sign-in emails come back once they run out. People already signed in keep
working.

Cognito's own email cannot send Cognito's sign-in codes (`EMAIL_OTP` needs SES), but it can send a password reset's.
So that is the code: the app sets a password with it that nobody keeps and signs in with it at once, and the pool's
message trigger words the email as a sign-in code. The emailed code stays the only way in. The pool's triggers go
ahead only for an address the app counted a moment ago, so calling Cognito directly cannot sign anyone up or send a
code past the app's caps.

## Cost

Prices for US East (Ohio), read 2026-11-27; API Gateway's, $1.00 per million requests, from a later reading. Run
`npm run cost` to see the sums.

| | A month |
|---|---|
| A team of 20, each with the page in view 4 hours a workday (1,800 checks for changes) and about 100 other requests | about $1.71 (half of it API Gateway) |
| The most it can cost with the throttle at 3 requests a second: every part used non-stop at its limit, every request as large as API Gateway takes and every answer as large as the app sends, the table full at 5,000 notes, 20 people active and 45 more signed up every day | $586.06 |
| The same with no throttle (`max_concurrent_requests = 0`), in a new AWS account (10 Lambda functions at once) | $526,563.12 |
| The same with no throttle, once AWS lets the account run 1,000 at once | $583,681.08 |
| Nuon adds, always on: installer machine, network exit, its public address | $63.95 |

The API in front of the function lets 3 requests a second through and answers the rest itself with 429 Too Many
Requests, which the page waits out and tries again. The throttle needs no Lambda quota, so it works in every account, a
new one included. It bounds how many requests reach the function, not how long each runs: each may run the function's
whole 10 seconds, so up to 30 may run at once, and the ceiling counts that. API Gateway bills a request in 512 KB steps
and takes one of up to 10 MB, so the ceiling counts every request as 20; a typical request is a few KB and counts once.
With 0 there is no throttle: API Gateway takes, and bills, up to its own limit for the account (10,000 requests a
second), which is why the two ceilings without it are so much higher. The table is also capped, at 25 reads and 5
writes a second, and a team keeps at most 5,000 notes. Sign-in emails cost nothing.

**Checks for changes.** While its tab is in view, the page asks whether any note changed: every 3 seconds while the
person is active (typing, a click, scrolling, or the window coming into focus in the last minute), every 10 seconds
after a quiet minute, and every 30 seconds after 5 quiet minutes. Any of those, or the tab coming back into view, asks
at once and goes back to every 3 seconds. A hidden tab asks nothing. While nothing changed, the answer is 304 with no
body, after one read of one small item: about $1.60 a million checks, $1 of it API Gateway's. The notes are read again
only after someone changes one. The typical month above counts a tab in view 4 hours a workday, 1 of them active, 1
quiet and 2 away: 1,800 checks, where a fixed 3 seconds would send 4,800. These checks are most of a typical month's
bill. Adds, edits, pins and deletes never wait for a check: they are sent at once.

They also count against the throttle. An active tab asks a third of a request a second, a quiet one a tenth, and one
whose person is away a thirtieth. With half of the default 3 a second kept for everything else, that fits 4 active
tabs, 15 quiet ones or 45 away ones. A team of 20 with the page in view, mixed as in the typical day (5 active, 5
quiet, 10 away), uses 2.5 requests a second, 83% of the throttle; 20 people active at once, in a meeting say, would
need 6.7 a second, more than twice it. Each change also makes every tab in view read the notes again at its next
check, one request for each 50 notes it holds, up to 10. When AWS answers busy, the page waits longer before its next
check, up to 30 seconds, and other requests try again after a moment, so changes show later rather than fail.

So the default of 3 is too tight for a team of about 20. The proposal is to raise the default `max_concurrent_requests`
to 10, the most the module accepts: half of it fits 15 active tabs, the typical 20 use a quarter of it, and 20 all
active use two thirds. That raises the most a month can cost with the throttle from $586.06 to $1,618.41; the typical
month stays the same, since the throttle bounds the checks but does not set their pace. Until then, a team with more
than about 4 people active at once should raise it.

Not counted: requests over the throttle, which AWS turns away, and the answers AWS itself sends, with their
connections' TLS handshakes; AWS does not say whether it bills those bytes.

The throttle bounds who gets answered too. The page's address is open to the internet, so anyone who has it can use up
the 3 requests a second; the team's page then says the notes are busy until they stop. That is the price of a bill
that cannot run away.

## Safety

- **Sign-in:** anyone with the page's address signs in with a code Cognito emails them. Nobody knows a password: each
  code sets a new one that nobody keeps. The page sends at most 45 codes a day, one a minute and 10 a day to each
  address, and the pool's triggers refuse a sign-up or a code the app did not count. Access tokens last an hour, and
  the page may renew one for 30 days, until the person signs out, which revokes it.
- **The page:** a strict content policy allows only the page's own script and styles. Requests that change notes
  must come from the page itself. Every input has a size limit, teams hold at most 5,000 notes, and unknown fields are
  refused.
- **The app's permissions:** the app may read and write its own table, write its own logs, and list IAM Identity Center
  instances (`sso:ListInstances`) to find the AWS access portal its console links go through, nothing more.
  ListInstances has no resource type, so its statement names `*`. The pool's triggers may only read the table and
  write their own logs.
- **A release cannot widen them.** Both roles carry one permissions boundary that names the same parts. Nuon's
  provision role, which runs the install's first deploy, may create that boundary; no role may write a new version of
  it, and the roles that ship releases may make or change the app's roles only with it attached. A release that
  changed the boundary, or dropped it, fails instead of shipping.
- **Nuon's roles:** Nuon's installer works through three roles that its setup stack makes
  (`deploy/nuon/permissions/`), none with admin rights. One permissions boundary holds all three to the app's parts and
  those of Nuon's sandbox (a private DNS zone and an image registry), each named or tagged for the install, and the
  removal role may only read and delete them. Some reach stays wider than the install, because AWS cannot name the part
  ahead: a hosted zone's id, and an HTTP API's routes and integrations (which carry no tags).
  Nuon's sandbox comes from the `main` branch of its repo; a vendor shipping to real customers would pin it.
- **Data:** logs record each request's route, status and time, never a note or a name. The table keeps 35 days of
  point-in-time backups. Removing the install deletes the table, and AWS keeps one backup in the account for 35 days.

`npm test` runs the tests. `npm run prove` breaks each rule above on purpose, one at a time, in a copy of this repo,
and checks that a test fails each time. It takes a few minutes.

## Samples only

The AWS account numbers here (`123456789012`, `111122223333`) are samples from AWS's documentation, and the addresses
use `example.com`. The repo holds no real account, address or key.

## License

[Apache-2.0](LICENSE)
