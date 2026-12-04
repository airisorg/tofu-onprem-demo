# Shared notes

A notes page for a team, which each customer runs in their own AWS account. The notes never leave that account.

This repo is a sample vendor app, shipped to customers with [Nuon](https://nuon.co). Everything the vendor writes is
here: the app, its Terraform module, and its Nuon app config. Nothing in it is specific to any one installer or
dashboard; any tool that reads Nuon's app config can show and install it.

![Shared notes, running on this computer](docs/notes.png)

## Try it on your computer

```sh
npm start
```

You need Node.js 22 or newer. You don't need an AWS account or `npm install`, because the app has no dependencies.
Open the address it prints and sign in as `you@example.com`: the sign-in code is printed in the terminal, where
Cognito would email it. Your notes are kept in memory until you stop it.

The page can write, edit, pin, search and delete notes. **Export** saves every note as one Markdown file. The
**Running in your AWS account** panel shows the account, Region and table the notes live in, and how long each
request took.

## What's here

| Folder | What it holds |
|---|---|
| `app/` | The app: one Lambda handler (`server.js`) and its page (`page/`), which `bundle.mjs` inlines into the one file Lambda runs; a local server with an in-memory store (`local.mjs`); and tests |
| `deploy/nuon/` | Nuon's app config: the TOML files Nuon reads from git, the roles' policies (`permissions/`), the setup stack's own part (`cloudformation/`: the sign-in sender), the installer settings (`installer.json`, `installer.theme.json`, `installer.tofu.json`), and the Terraform module (`terraform/`) |
| `deploy/build.mjs` | Builds the two zips the module deploys: the app, and the first deploy's wait for the sign-in sender (`sender-wait.js`) |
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

**Version 2** lives on the git branch `nuon-v2`, so `nuon` stays version 1: `app_version = "v2"` and note search, with
one line on the notes page saying what is new. Its `branch.toml` and component read `nuon-v2`. To release it, point the
`nuon` app branch's config at `nuon-v2` (the same `POST .../configs` call, `"branch": "nuon-v2"`) and start a run;
each install's customer then sees the update and approves its plan, which changes the one Lambda function.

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

The installer's brand colour is not one of Nuon's fields, so it sits apart, in `deploy/nuon/installer.theme.json`
(`{ "accent": "#0f766e" }`). An installer that has no use for it can leave it out.

Which of the install's outputs holds the notes page's address is not one of Nuon's installer fields either. Tofu's own
`deploy/nuon/installer.tofu.json` names it, in Nuon's template words:
`{ "app_url_output": "{{.nuon.components.shared_notes.outputs.app_url}}" }`. The installer shows **Open app** from it.

## What a customer's install makes

The customer's AWS admin creates Nuon's setup stack in their account (about 25 minutes). It starts Nuon's installer
machine there, which builds the module in `deploy/nuon/terraform`:

- the notes table (DynamoDB);
- the app (Lambda), its role and its log group;
- its web address, an API Gateway HTTP API: the API, its link to the function, one route for every request, the stage
  that holds the throttle on requests, and the one permission that lets that API, and nothing else, call the function;
- who may sign in: a Cognito user pool, the notes page's client of it, and the AWS admin as its first person;
- a setup-only function, its role and its log group, which waits for the AWS admin to confirm the address the sign-in
  codes come from;
- the permissions boundary of the module's two roles.

The customer chooses two settings in Nuon's installer: their work email, and the team name. Requests a second
(`max_concurrent_requests`) stays at the module's default, 3.

**The sign-in email.** Cognito sends each sign-in code through SES in the customer's account, from the AWS admin's
address. SES sends from an address only once its owner opens the link AWS emails it, so the setup stack makes that
address an SES sender (`deploy/nuon/cloudformation/sign-in-sender.json`, a nested stack in `stack.toml`): AWS emails the
link while the AWS admin is still in the AWS console, minutes before the module runs. Deleting the setup stack deletes
the sender. Cognito will not make a pool that sends from an unconfirmed address, so the first deploy still checks for
that link: a setup-only function checks every 10 seconds, three runs of up to 15 minutes in a row, and then stops the
deploy with a plain reason. Open the email from AWS, then deploy again. While the account is in SES's sandbox, codes reach only confirmed addresses, until AWS gives the
account production access. In production, send from a domain identity with Easy DKIM records in the customer's DNS: a
live install's codes were quarantined, because the address's domain published DMARC `p=quarantine` and SES signed as
amazonses.com.

## Cost

Prices for US East (Ohio), read 2026-11-27; API Gateway's, $1.00 per million requests, from a later reading. Run
`npm run cost` to see the sums.

| | A month |
|---|---|
| A team of 20, about 100 requests a person each workday | about $0.49 (mostly Cognito and data out) |
| The most it can cost with the throttle at 3 requests a second: every part used non-stop at its limit, every request as large as API Gateway takes and every answer as large as the app sends, the table full at 5,000 notes, and 20 people sent every code they may have | $562.48 |
| The same with no throttle (`max_concurrent_requests = 0`), in a new AWS account (10 Lambda functions at once) | $526,442.26 |
| The same with no throttle, once AWS lets the account run 1,000 at once | $578,089.15 |
| Nuon adds, always on: installer machine, network exit, its public address | $63.95 |

The API in front of the function lets 3 requests a second through and answers the rest itself with 429 Too Many
Requests, which the page waits out and tries again. The throttle needs no Lambda quota, so it works in every account, a
new one included. It bounds how many requests reach the function, not how long each runs: each may run the function's
whole 10 seconds, so up to 30 may run at once, and the ceiling counts that. API Gateway bills a request in 512 KB steps
and takes one of up to 10 MB, so the ceiling counts every request as 20; a typical request is a few KB and counts once.
With 0 there is no throttle: API Gateway takes, and bills, up to its own limit for the account (10,000 requests a
second), which is why the two ceilings without it are so much higher. The table is also capped, at 25 reads and 5
writes a second, and a team keeps at most 5,000 notes. The first deploy's wait for the AWS admin's link adds less than a
cent, once.

Not counted: requests over the throttle, which AWS turns away, and the answers AWS itself sends, with their
connections' TLS handshakes; AWS does not say whether it bills those bytes.

The throttle bounds who gets answered too. The page's address is open to the internet, so anyone who has it can use up
the 3 requests a second; the team's page then says the notes are busy until they stop. That is the price of a bill
that cannot run away.

## Safety

- **Sign-in:** staff sign in with a code Cognito emails them. Only an admin adds people to the user pool; nobody signs
  themselves up, nobody has a password, and only an admin can reset one. The page answers an address with no sign-in
  as it answers a wrong one. Access tokens last an hour, and the page may renew one for 30 days, until the person signs
  out, which revokes it.
- **The page:** a strict content policy allows only the page's own script and styles. Requests that change notes
  must come from the page itself. Every input has a size limit, teams hold at most 5,000 notes, and unknown fields are
  refused.
- **The app's permissions:** the app may read and write its own table, write its own logs, and list IAM Identity Center
  instances (`sso:ListInstances`) to find the AWS access portal its console links go through, nothing more.
  ListInstances has no resource type, so its statement names `*`. The setup-only function may read only its own
  sender's status and write its own logs.
- **A release cannot widen them.** Both roles carry one permissions boundary that names the same parts. Nuon's
  provision role, which runs the install's first deploy, may create that boundary; no role may write a new version of
  it, and the roles that ship releases may make or change the app's roles only with it attached. A release that
  changed the boundary, or dropped it, fails instead of shipping.
- **Nuon's roles:** Nuon's installer works through three roles that its setup stack makes
  (`deploy/nuon/permissions/`), none with admin rights. One permissions boundary holds all three to the app's parts and
  those of Nuon's sandbox (a private DNS zone and an image registry), each named or tagged for the install, and the
  removal role may only read and delete them. Some reach stays wider than the install, because AWS cannot name the part
  ahead: a hosted zone's id, an HTTP API's routes and integrations (which carry no tags), and Cognito's own email role.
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
