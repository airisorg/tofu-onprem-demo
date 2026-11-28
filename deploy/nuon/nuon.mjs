// The vendor's steps in Nuon, through Nuon's API, with the vendor's own Nuon token. Only the vendor runs these. Tofu's
// status job reads install status with a separate read-only token and never runs them.
//
//   NUON_ORG_ID=<org id> NUON_TOKEN_FILE=~/.nuon-vendor-token node deploy/nuon/nuon.mjs <command> ...
//
//   app <name>                               create the Nuon app; prints its id
//   config <app id> <version> [owner/repo]   upload app.json for that version (Terraform from deploy/nuon/terraform in
//                                            the GitHub repo, airisorg/tofu-onprem-demo unless named), wait for its build
//   install <app id> <name> [region]         create a customer's install; prints its id for the customer's page in Tofu
//   approvals [approval id]                  list the plans waiting for the vendor; with an id, approve that one
//   release <app id> <version> <install id>... ship a version to those installs (each plan then waits for approval)
//   teardown <install id>                    start removing the app from a customer's account
//   forget <install id>                      drop the install from Nuon once the customer has deleted the setup stack
//
// It prints ids, statuses and counts, never the token or a plan's contents. Every call is in Nuon's published API
// (v0.19). The ones marked "trial" ran in a live trial on 2026-11-26 with an earlier version of this module.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const NUON = 'https://api.nuon.co';
const COMPONENT = 'shared_notes'; // the component's name in app.json
const REPO = 'airisorg/tofu-onprem-demo';
const ID = /^[a-z0-9]{1,40}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client({ org = process.env.NUON_ORG_ID, tokenFile = process.env.NUON_TOKEN_FILE ?? '~/.nuon-vendor-token' } = {}) {
  const path = tokenFile.replace(/^~/, homedir());
  return async function call(method, url, body) {
    const headers = { Authorization: `Bearer ${readFileSync(path, 'utf8').trim()}`, 'X-Nuon-Org-ID': org, 'Content-Type': 'application/json' };
    const r = await fetch(`${NUON}${url}`, { method, headers, redirect: 'error', body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = Buffer.from(await r.arrayBuffer());
    const text = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw).toString('utf8') : raw.toString('utf8'); // some answers come gzipped without saying so
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    if (r.status >= 300) throw new Error(`${method} ${url.replace(/\?.*/, '')}: ${r.status} ${parsed?.error ?? parsed?.description ?? ''}`.trim());
    return parsed;
  };
}

async function waitFor(what, read, done, { every = 3000, tries = 100 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    const value = await read();
    if (done(value)) return value;
    await sleep(every);
  }
  throw new Error(`gave up waiting for ${what}`);
}

/** app.json with the component's code taken from `repo` and the app version set to `version`. */
export function appConfig(version, repo = REPO) {
  if (!/^v[0-9]+$/.test(version ?? '')) throw new Error('give the version, such as v2');
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) throw new Error('give the GitHub repository as owner/repo');
  const cfg = JSON.parse(readFileSync(new URL('./app.json', import.meta.url), 'utf8'));
  const component = cfg.Components.find((c) => c.Name === COMPONENT);
  component.TerraformModule.PublicRepo.Repo = repo;
  component.TerraformModule.VarsMap.app_version = version;
  return cfg;
}

/** Upload the app config for a version, sync it, and wait for the component's build. */
async function uploadConfig(call, appId, version, repo) {
  const cfg = appConfig(version, repo);
  const comp = (await call('GET', `/v1/apps/${appId}/components`))?.find?.((c) => c.name === COMPONENT);
  const before = comp ? (await call('GET', `/v1/apps/${appId}/components/${comp.id}/builds/latest`).catch(() => null))?.id : null;

  const created = await call('POST', `/v1/apps/${appId}/configs`, { readme: cfg.Readme, cli_version: 'tofu-onprem-demo', intermediate_config_json: JSON.stringify(cfg) }); // trial
  await call('POST', `/v1/apps/${appId}/configs/${created.id}/sync`, {}); // trial
  const synced = await waitFor('the config to sync', () => call('GET', `/v1/apps/${appId}/configs/${created.id}`), (c) => ['active', 'error', 'outdated'].includes(c?.status)); // trial
  console.log('config', { id: created.id, status: synced.status, version });
  if (synced.status !== 'active') throw new Error(`the config did not sync: ${synced.status_description ?? synced.status}`);

  const compId = comp?.id ?? (await call('GET', `/v1/apps/${appId}/components`)).find((c) => c.name === COMPONENT).id;
  const build = await waitFor('the component build', () => call('GET', `/v1/apps/${appId}/components/${compId}/builds/latest`).catch(() => null),
    (b) => b?.id && b.id !== before && ['active', 'error', 'failed', 'cancelled'].includes(b.status)); // trial
  console.log('build', { id: build.id, status: build.status });
  if (build.status !== 'active') throw new Error(`the build did not finish: ${build.status_description ?? build.status}`);
  return { configId: created.id, componentId: compId, buildId: build.id };
}

const commands = {
  async app(call, name) {
    if (!name) throw new Error('give the app a name');
    const app = await call('POST', '/v1/apps', { name, display_name: 'Tofu test vendor' });
    console.log('app', { id: app.id, name: app.name });
  },

  async config(call, appId, version, repo) {
    await uploadConfig(call, appId, version, repo);
  },

  async install(call, appId, name, region = 'us-east-2') {
    if (!/^[a-z0-9-]{1,40}$/.test(name ?? '')) throw new Error('give the install a name: lowercase letters, digits and hyphens');
    const made = await call('POST', `/v1/apps/${appId}/installs`, { name, aws_account: { region } }); // trial
    console.log('install', { id: made.id, name, region });
    const stack = await waitFor('the setup stack', () => call('GET', `/v1/installs/${made.id}/stack`).catch(() => null), (s) => s?.versions?.at(-1)?.quick_link_url); // trial
    console.log('setup stack ready', { version: stack.versions.at(-1).id });
    console.log(`Add install ${made.id} to the customer in Tofu: their AWS admin then sees the setup link on their page.`);
  },

  async approvals(call, approvalId) {
    const pending = await call('GET', '/v1/workflows/pending-approvals'); // trial
    const shown = pending.filter((a) => !a.response);
    for (const a of shown) {
      console.log('waiting', {
        approval: a.id,
        step: a.workflow_step?.name,
        workflow: a.workflow_step?.workflow_id,
        create: a.changes_create, update: a.changes_update, replace: a.changes_replace, delete: a.changes_delete,
      });
    }
    if (!shown.length) console.log('nothing is waiting for the vendor');
    if (!approvalId) return;
    const a = shown.find((x) => x.id === approvalId);
    if (!a) throw new Error(`${approvalId} is not waiting`);
    await call('POST', `/v1/workflows/${a.workflow_step.workflow_id}/steps/${a.workflow_step_id}/approvals/${a.id}/response`, { response_type: 'approve', note: 'approved with deploy/nuon/nuon.mjs' }); // trial
    console.log('approved', { approval: a.id });
  },

  async release(call, appId, version, ...installIds) {
    if (!installIds.length || !installIds.every((id) => ID.test(id))) throw new Error('name the install ids to update');
    const { configId, componentId, buildId } = await uploadConfig(call, appId, version);
    // update-installs only points each install at the new config; it starts nothing (seen in the trial).
    await call('POST', `/v1/apps/${appId}/configs/${configId}/update-installs`, { installIDs: installIds, updateAll: false }); // trial
    for (const id of installIds) {
      const deploy = await call('POST', `/v1/installs/${id}/components/${componentId}/deploys`, { build_id: buildId, deploy_dependents: false, plan_only: false }); // trial
      console.log('deploy', { install: id, id: deploy.id, status: deploy.status });
    }
    console.log('Nuon now pauses each plan for the vendor: run `approvals` to see and approve them.');
  },

  async teardown(call, installId) {
    if (!ID.test(installId ?? '')) throw new Error('give the install id');
    await call('POST', `/v1/installs/${installId}/deprovision`, {}); // trial
    console.log('deprovision started: approve its plans with `approvals`, then the customer\'s AWS admin deletes the setup stack.');
    console.log(`Once the stack is gone: node deploy/nuon/nuon.mjs forget ${installId}`);
  },

  async forget(call, installId) {
    if (!ID.test(installId ?? '')) throw new Error('give the install id');
    await call('POST', `/v1/installs/${installId}/forget`, {}); // trial
    console.log('forgotten', { install: installId });
  },
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [name, ...args] = process.argv.slice(2);
  if (!Object.hasOwn(commands, name)) {
    console.error(`commands: ${Object.keys(commands).join(', ')} (see the top of this file)`);
    process.exit(2);
  }
  if (!process.env.NUON_ORG_ID) {
    console.error('set NUON_ORG_ID');
    process.exit(2);
  }
  try {
    await commands[name](client(), ...args);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
