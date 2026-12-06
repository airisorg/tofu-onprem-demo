// Nuon's app config in deploy/nuon/, checked for what Nuon's published schemas cannot see: the files sit in Nuon's
// documented layout, the component builds from the branch the app branch tracks and gets every variable its module
// needs, every role Nuon's setup stack makes is held to this install's own parts, and the installer settings use only
// Nuon's installer fields, plus the optional front-page fields Tofu's installer reads. This file is the same in every app of the demo; only what main.tf names differs.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
/** What differs between apps: the prefix that names the module's parts, as main.tf's locals set it. */
const PREFIX = /^locals \{\s*name\s*= "([a-z]+)-\$\{var\.install_id\}"/m.exec(read('./nuon/terraform/main.tf'))[1];
const INSTALL = '{{.nuon.install.id}}';
/** The fields of Nuon's installer config (https://docs.nuon.co/config-ref/installer.md). */
const INSTALLER_FIELDS = ['name', 'description', 'slug', 'apps', 'documentation_url', 'community_url', 'homepage_url', 'github_url', 'logo_url', 'favicon_url', 'og_image_url', 'demo_url', 'post_install_markdown', 'copyright_markdown', 'footer_markdown'];
/**
 * The optional fields Tofu's installer draws its front page from (tofu-nuon-installer docs/TOFU.md, "The front page's
 * fields"; its rule is common/installerConfig.ts). The installer drops a field it cannot read, and the page then loses
 * that section without a word, so each is held here to the installer's own shape.
 */
const FRONT_PAGE_FIELDS = ['tagline', 'vendor_name', 'licence', 'licence_url', 'support_url', 'screenshots', 'highlights', 'resources', 'cost'];
const LIST_MAX = { screenshots: 6, highlights: 6, resources: 24 };

/** The config files in deploy/nuon, but for the Terraform module beside them, which is code. */
function configFiles(dir = '') {
  return readdirSync(new URL(`./nuon/${dir}`, import.meta.url), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}${e.name}`;
    if (e.isDirectory()) return rel === 'terraform' ? [] : configFiles(`${rel}/`);
    return [rel];
  }).sort();
}

/** The TOML Nuon's config files use here: tables, arrays of tables, strings (one line or triple-quoted), booleans, numbers, arrays. */
function toml(text) {
  const root = {};
  const walk = (path) => path.reduce((cur, key) => (Array.isArray(cur[key]) ? cur[key].at(-1) : (cur[key] ??= {})), root);
  let table = root;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    let m = /^\[\[([a-z_.]+)\]\]$/.exec(line);
    if (m) {
      const path = m[1].split('.');
      const parent = walk(path.slice(0, -1));
      (parent[path.at(-1)] ??= []).push((table = {}));
      continue;
    }
    if ((m = /^\[([a-z_.]+)\]$/.exec(line))) {
      table = walk(m[1].split('.'));
      continue;
    }
    m = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line);
    assert.ok(m, `not TOML this reader knows: ${line}`);
    assert.ok(!(m[1] in table), `${m[1]} is set twice`);
    if (m[2] === '"""') {
      const body = [];
      while (!lines[++i].includes('"""')) body.push(lines[i]);
      table[m[1]] = `${body.join('\n')}\n`;
    } else {
      table[m[1]] = JSON.parse(m[2]);
    }
  }
  return root;
}
const nuon = (file) => toml(read(`./nuon/${file}`));
const policy = (file) => JSON.parse(read(`./nuon/permissions/${file}`));
const list = (x) => [x].flat();
const glob = (pattern, value) => new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('?', '.')).join('.*')}$`, 'i').test(value);
const components = () => configFiles().filter((f) => f.startsWith('components/'));
const APP_BOUNDARY = `arn:aws:iam::*:policy/${PREFIX}-${INSTALL}-app-boundary`;

test('the Nuon config is a standard app config folder, with the installer settings beside it', () => {
  const files = configFiles();
  for (const want of ['branch.toml', 'inputs.toml', 'installer.json', 'installer.theme.json', 'metadata.toml', 'permissions/deprovision.toml', 'permissions/maintenance.toml', 'permissions/provision.toml', 'runner.toml', 'sandbox.toml', 'stack.toml']) {
    assert.ok(files.includes(want), want);
  }
  assert.ok(components().length >= 1);
  for (const f of files) assert.match(f, /^(components\/\d+-[a-z0-9-]+\.toml|permissions\/[a-z-]+\.(toml|json)|cloudformation\/[a-z-]+\.json|[a-z]+\.toml|installer(\.theme|\.tofu)?\.json|icon\.svg)$/, f);
  const meta = nuon('metadata.toml');
  assert.ok(meta.version && meta.description && meta.display_name);
  assert.ok(meta.readme.startsWith(`# ${meta.display_name}\n`));
  assert.equal(nuon('stack.toml').type, 'aws-cloudformation');
  assert.equal(nuon('runner.toml').runner_type, 'aws');
  // Nuon's own parts come at a fixed release, never a branch that moves under the customer.
  assert.match(nuon('runner.toml').init_script_url, /\/refs\/tags\/aws-v[0-9.]+\//);
  for (const key of ['vpc_nested_template_url', 'runner_nested_template_url']) assert.match(nuon('stack.toml')[key], /\/v[0-9.]+\//, key);
});

test('each component builds from the git branch the app branch tracks, and gets every variable its module needs from the install', () => {
  const branch = nuon('branch.toml');
  assert.equal(branch.public_repo.directory, 'deploy/nuon');
  assert.ok(branch.run.paths.some((p) => glob(p, 'deploy/nuon/terraform/main.tf')), 'a change to the module starts a run');
  assert.ok(!branch.run.paths.some((p) => glob(p, 'README.md')), 'a change to the README does not');
  assert.equal(branch.install_groups.filter((g) => g.default).length, 1, 'exactly one install group is the default');
  const inputs = nuon('inputs.toml');
  for (const file of components()) {
    const component = nuon(file);
    assert.equal(component.type, 'terraform_module', file);
    // Nuon builds the module from the branch run's own commit only when the component names the tracked branch.
    assert.equal(component.public_repo.repo, branch.public_repo.repo, file);
    assert.equal(component.public_repo.branch, branch.public_repo.branch, file);
    const dir = component.public_repo.directory;
    assert.ok(existsSync(new URL(`../${dir}/main.tf`, import.meta.url)), dir);
    const vars = read(`../${dir}/variables.tf`);
    const declared = [...vars.matchAll(/^variable "([a-z_]+)" \{([\s\S]*?)^\}/gm)].map(([, name, body]) => ({ name, required: !/\bdefault\s*=/.test(body) }));
    const given = Object.keys(component.vars);
    for (const v of declared.filter((d) => d.required)) assert.ok(given.includes(v.name), `${file} passes ${v.name}`);
    for (const name of given) assert.ok(declared.some((d) => d.name === name), `variables.tf declares ${name}`);
    assert.equal(component.vars.install_id, INSTALL);
    // Each input the component reads is one the installer asks for.
    for (const [, name] of JSON.stringify(component).matchAll(/\{\{\s*\.nuon\.install\.inputs\.([a-z_]+)\s*\}\}/g)) {
      assert.ok(inputs.input.some((i) => i.name === name), `inputs.toml has ${name}`);
    }
  }
  for (const i of inputs.input) {
    assert.ok(inputs.group.some((g) => g.name === i.group && g.display_name && g.description), `${i.name}'s group is defined`);
    assert.ok(i.display_name && i.description, i.name);
    assert.ok(!/code|secret|password|token|key/.test(i.name), `${i.name}: no input holds a secret`);
  }
});

test('sign-in needs no setup: the setup stack makes nothing of its own, the installer asks for no email, and no role may touch SES or make Cognito\'s email role', () => {
  // Cognito's own email sends the codes, so nothing waits for a person to confirm an address.
  assert.equal(nuon('stack.toml').custom_nested_stacks, undefined);
  assert.ok(!existsSync(new URL('./nuon/cloudformation', import.meta.url)), 'no template of its own');
  assert.deepEqual(nuon('inputs.toml').input.map((i) => i.name), ['team_name']);
  for (const file of ['manage.json', 'teardown.json', 'boundary.json', 'create-app-boundary.json']) {
    for (const s of policy(file).Statement) {
      for (const action of list(s.Action)) assert.ok(!action.startsWith('ses:') && action !== 'iam:CreateServiceLinkedRole', `${file}: ${action}`);
      // Nobody is added by hand any more: the roles make, read, change and delete no person in the pool.
      for (const action of list(s.Action)) assert.ok(!/^cognito-idp:Admin/.test(action), `${file}: ${action}`);
    }
  }
  const installer = JSON.parse(read('./nuon/installer.json'));
  assert.equal(installer.post_install_markdown, "## Shared Notes is running\n\nOpen the notes page from this install's outputs (`app_url`).\n\nAnyone with the link can sign in with their email and gets a code.");
  assert.ok(!/SES|sandbox|user pool|add their email/i.test(installer.post_install_markdown));
  assert.match(nuon('metadata.toml').readme, /Anyone with the notes page's link signs in with their email/);
  assert.ok(!/add colleagues|AWS emails|confirm/i.test(nuon('metadata.toml').readme), 'nobody adds people, and nothing waits for a link');
});

test('the roles Nuon makes hold no AdministratorAccess, only this install\'s parts, and nothing beyond their boundary', () => {
  for (const name of configFiles()) assert.ok(!read(`./nuon/${name}`).includes('AdministratorAccess'), name);
  const roles = ['provision', 'maintenance', 'deprovision'].map((type) => ({ type, ...nuon(`permissions/${type}.toml`) }));
  const boundary = policy('boundary.json').Statement;
  for (const role of roles) {
    assert.equal(role.name, `${INSTALL}-${role.type}`);
    assert.equal(role.permissions_boundary, './boundary.json', `${role.type} has the boundary`);
    assert.ok(role.policies.length && role.policies.every((p) => !p.managed_policy_name && /^\.\/[a-z-]+\.json$/.test(p.contents)), role.type);
    for (const p of role.policies) {
      for (const s of policy(p.contents).Statement) {
        assert.equal(s.Effect, 'Allow');
        const scoped = JSON.stringify(s.Condition ?? {}).includes(INSTALL); // by this install's tag, or its boundary
        for (const action of list(s.Action)) {
          assert.ok(!/^\*$|:\*$/.test(action), `${role.type} grants every ${action}`);
          for (const resource of list(s.Resource)) {
            if (resource === '*') {
              // ecr:GetAuthorizationToken has no resource of its own: Nuon logs in to copy the app's build into the install's registry.
              assert.ok(scoped || /^(ec2:Describe|logs:DescribeLogGroups$|ecr:GetAuthorizationToken$|route53:(GetChange|CreateHostedZone)$)/.test(action) || (action.startsWith('kms:') && s.Condition?.StringLike?.['kms:ViaService']), `${role.type}: ${action} on *`);
            } else {
              // This install's own parts by name or tag; a hosted zone, whose id comes only when it is made; an HTTP
              // API's routes and integrations, which carry no tags; and Cognito's own email role.
              assert.ok(resource.includes(INSTALL) || scoped
                || /^arn:aws:route53:::hostedzone\/\*$|^arn:aws:apigateway:\*::\/apis\/\?{10}\/\*$/.test(resource)
                || (action === 'apigateway:GET' && resource === 'arn:aws:apigateway:*::/tags/*')
                || (action === 'iam:CreateServiceLinkedRole' && s.Condition?.StringEquals?.['iam:AWSServiceName'] && resource.includes(`/${s.Condition.StringEquals['iam:AWSServiceName']}/`)), `${role.type}: ${action} on ${resource}`);
            }
            const within = boundary.some((b) => list(b.Action).some((a) => glob(a, action)) && list(b.Resource).some((r) => glob(r, resource)) && JSON.stringify(b.Condition) === JSON.stringify(s.Condition));
            assert.ok(within, `${role.type}: ${action} on ${resource} is beyond the boundary`);
          }
        }
      }
    }
  }
  // A role may attach a policy to a Nuon role only for the sandbox's registry access, may hand the app's roles only to
  // the services that run them, and may never touch a boundary, a user or an access key.
  for (const file of ['manage.json', 'teardown.json', 'boundary.json', 'create-app-boundary.json']) {
    for (const s of policy(file).Statement) {
      if (list(s.Action).some((a) => /^iam:(Attach|Detach)RolePolicy$/.test(a))) assert.deepEqual(s.Condition, { ArnLike: { 'iam:PolicyARN': `arn:aws:iam::*:policy/ecr-access-${INSTALL}` } });
      if (list(s.Action).includes('iam:PassRole')) {
        assert.deepEqual(Object.keys(s.Condition), ['StringEquals'], s.Sid);
        assert.ok(list(s.Condition.StringEquals['iam:PassedToService']).every((x) => /^[a-z]+\.amazonaws\.com$/.test(x)), s.Sid);
      }
      assert.ok(!list(s.Action).some((a) => /PermissionsBoundary|^iam:\*|^iam:.*User|AccessKey|SetDefaultPolicyVersion/.test(a)), `${file}: ${s.Sid}`);
    }
  }
});

test('the app\'s roles are made and changed only under the app\'s boundary, which only the first deploy creates and no role can rewrite', () => {
  const all = ['manage.json', 'teardown.json', 'boundary.json', 'create-app-boundary.json'].flatMap((f) => policy(f).Statement.map((s) => ({ f, ...s })));
  const roles = `arn:aws:iam::*:role/${PREFIX}-${INSTALL}-*`;
  for (const s of all) {
    // Creating an app role or writing its policy takes the app's boundary, by name.
    if (list(s.Action).some((a) => /^iam:(CreateRole|PutRolePolicy|DeleteRolePolicy)$/.test(a))) {
      assert.deepEqual(s.Resource, roles, `${s.f}: ${s.Sid}`);
      assert.deepEqual(s.Condition, { StringLike: { 'iam:PermissionsBoundary': APP_BOUNDARY } }, `${s.f}: ${s.Sid}`);
    }
    // No role may write a new version of the app's boundary, attach a policy to an app role, or change its trust.
    if (list(s.Resource).some((r) => glob(r, APP_BOUNDARY.replaceAll('*', '111122223333')))) {
      assert.ok(!list(s.Action).some((a) => glob(a, 'iam:CreatePolicyVersion') || glob(a, 'iam:SetDefaultPolicyVersion')), `${s.f}: ${s.Sid}`);
    }
    if (list(s.Resource).includes(roles)) {
      assert.ok(!list(s.Action).some((a) => /^iam:(AttachRolePolicy|UpdateAssumeRolePolicy)$/.test(a)), `${s.f}: ${s.Sid}`);
    }
  }
  const grants = (file, action) => policy(file).Statement.some((s) => list(s.Action).includes(action) && list(s.Resource).includes(APP_BOUNDARY));
  const files = (type) => nuon(`permissions/${type}.toml`).policies.map((p) => p.contents.slice(2));
  assert.deepEqual(files('provision').filter((f) => grants(f, 'iam:CreatePolicy')), ['create-app-boundary.json'], 'only the provision role creates it');
  for (const type of ['maintenance', 'deprovision']) assert.ok(!files(type).some((f) => grants(f, 'iam:CreatePolicy')), type);
  for (const type of ['provision', 'maintenance']) assert.ok(!files(type).some((f) => grants(f, 'iam:DeletePolicy')), type);
  assert.ok(files('deprovision').some((f) => grants(f, 'iam:DeletePolicy')), 'the deprovision role deletes it');

  // In the module: the boundary is the app's own policy, and every role the module makes carries it.
  const tf = read('./nuon/terraform/main.tf');
  assert.match(tf, new RegExp(`locals \\{\\s*name\\s*= "${PREFIX}-\\$\\{var\\.install_id\\}"`));
  assert.match(tf, /resource "aws_iam_policy" "boundary" \{\s*name\s*= "\$\{local\.name\}-app-boundary"/);
  const roleBlocks = [...tf.matchAll(/resource "aws_iam_role" "([a-z_]+)" \{([\s\S]*?)\n\}/g)];
  assert.ok(roleBlocks.length >= 1);
  for (const [, name, body] of roleBlocks) {
    assert.match(body, /permissions_boundary = aws_iam_policy\.boundary\.arn\n/, name);
    assert.match(body, /name\s+= "\$\{local\.name\}-[a-z-]+"/, `${name} is named for the install`);
  }
  assert.ok(!/aws_iam_role_policy_attachment|managed_policy_arns|aws_iam_user|aws_iam_access_key/.test(tf), 'no attached policies, users or keys');
});

test('the deprovision role can only read and delete', () => {
  for (const s of policy('teardown.json').Statement) {
    for (const action of list(s.Action)) assert.match(action, /:(Get|List|Describe|Delete|Detach|Remove|Retire|BatchDelete|AdminDelete|AdminGet)|^apigateway:(GET|DELETE)$/, action);
  }
});

test('the front page\'s fields have the shape Tofu\'s installer reads, so none is dropped, and the cost names no Region', () => {
  const installer = JSON.parse(read('./nuon/installer.json'));
  const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const filled = (v) => typeof v === 'string' && v.trim() !== '';
  const only = (o, keys, where) => { for (const k of Object.keys(o)) assert.ok(keys.includes(k), `${where}: the installer reads no "${k}"`); };
  for (const key of ['tagline', 'vendor_name', 'licence']) if (key in installer) assert.ok(filled(installer[key]), `${key} is text`);
  if ('support_url' in installer) assert.match(installer.support_url, /^(https:\/\/|mailto:)/);
  const items = (key, check) => {
    if (!(key in installer)) return;
    assert.ok(Array.isArray(installer[key]) && installer[key].length >= 1 && installer[key].length <= LIST_MAX[key], `${key}: 1 to ${LIST_MAX[key]} items`);
    installer[key].forEach((item, i) => { assert.ok(object(item), `${key}[${i}] is an object`); check(item, `${key}[${i}]`); });
  };
  items('screenshots', (s, where) => {
    only(s, ['src', 'alt', 'width', 'height'], where);
    assert.match(s.src, /^(https:\/\/|\/[^/])/, `${where}: src is an https URL or a path the installer serves`);
    assert.ok(!s.src.includes('..'), where);
    assert.ok(filled(s.alt), `${where}: alt says what the picture shows`);
    for (const k of ['width', 'height']) assert.ok(Number.isInteger(s[k]) && s[k] >= 1 && s[k] <= 10000, `${where}: ${k} in whole pixels`);
  });
  // The picture is this repository's docs/notes.png (version 1, the notes page as a team sees it: live walk 12-05 bug 8),
  // by its raw address on the nuon branch, at half its pixels (it is taken at 2x).
  const [shot] = installer.screenshots;
  assert.equal(shot.src, 'https://raw.githubusercontent.com/airisorg/tofu-onprem-demo/nuon/docs/notes.png');
  const png = readFileSync(new URL('../docs/notes.png', import.meta.url));
  assert.deepEqual([shot.width * 2, shot.height * 2], [png.readUInt32BE(16), png.readUInt32BE(20)], 'width and height are the picture\'s, at 2x');
  items('highlights', (h, where) => {
    only(h, ['title', 'text'], where);
    assert.ok(filled(h.title), `${where}: title`);
    if ('text' in h) assert.ok(filled(h.text), `${where}: text`);
  });
  items('resources', (r, where) => {
    only(r, ['name', 'detail'], where);
    assert.ok(filled(r.name), `${where}: name`);
    if ('detail' in r) assert.ok(filled(r.detail), `${where}: detail`);
  });
  if ('cost' in installer) {
    const { cost } = installer;
    assert.ok(object(cost));
    only(cost, ['monthly', 'hourly', 'note'], 'cost');
    assert.ok('monthly' in cost || 'hourly' in cost, 'cost gives monthly or hourly');
    for (const k of ['monthly', 'hourly']) if (k in cost) assert.ok(Number.isFinite(cost[k]) && cost[k] >= 0, `cost.${k} in US dollars`);
    if ('note' in cost) {
      assert.ok(filled(cost.note));
      // A customer installs into the Region they choose, so the note holds for every one and names none.
      assert.ok(!/\b[a-z]{2}(-gov)?-[a-z]+-\d\b|\bregion\b|\b(US|EU|Asia Pacific|Canada|South America|Middle East|Africa|Europe) \(?(East|West|Central|North|South)|Ohio|Virginia|Oregon|California|Ireland|Frankfurt|London|Paris|Stockholm|Milan|Tokyo|Seoul|Osaka|Sydney|Mumbai|Singapore|Jakarta|Montreal|Sao Paulo|São Paulo|Bahrain|Cape Town/i.test(cost.note), `cost.note names a Region: ${cost.note}`);
    }
  }
  for (const key of FRONT_PAGE_FIELDS.filter((k) => k in installer)) assert.ok(!/\{\{|\}\}|\$\{/.test(JSON.stringify(installer[key])), `${key} holds a template value`);
});

test('the installer settings use only Nuon\'s installer fields, name this app and repo, and read well with no template values; the colour sits apart', () => {
  const installer = JSON.parse(read('./nuon/installer.json'));
  for (const key of Object.keys(installer)) assert.ok(INSTALLER_FIELDS.includes(key) || FRONT_PAGE_FIELDS.includes(key), `${key} is not one of Nuon's installer fields or the front page's`);
  const meta = nuon('metadata.toml');
  const repo = nuon('branch.toml').public_repo.repo;
  assert.equal(installer.name, meta.display_name);
  assert.ok(installer.description && installer.post_install_markdown);
  assert.equal(installer.github_url, `https://github.com/${repo}`);
  // The icon may be a file of this repo's that GitHub serves as it is: raw.githubusercontent.com/<repo>/<branch>/<path>.
  const raw = new RegExp(`^https://raw\\.githubusercontent\\.com/${repo.replaceAll('.', '\\.')}/[A-Za-z0-9._-]+/(deploy/nuon/[a-z0-9-]+\\.(svg|png))$`);
  for (const key of [...INSTALLER_FIELDS, ...FRONT_PAGE_FIELDS].filter((k) => k.endsWith('_url') && installer[k])) {
    if (key === 'logo_url' && raw.test(installer[key])) {
      assert.ok(existsSync(new URL(`../${raw.exec(installer[key])[1]}`, import.meta.url)), `${key} names a file this repo has`);
      continue;
    }
    assert.ok(installer[key].startsWith(`https://github.com/${repo}`), `${key} links to this repo`);
  }
  for (const [key, value] of Object.entries(installer)) {
    if (typeof value === 'string') assert.ok(!/\{\{|\}\}|\$\{/.test(value), `${key} holds a template value`);
  }
  const theme = JSON.parse(read('./nuon/installer.theme.json'));
  assert.deepEqual(Object.keys(theme), ['accent']);
  assert.match(theme.accent, /^#[0-9a-f]{6}$/);
  // Tofu's own installer settings, when the app has an address to open: the output that holds it, which the installer's
  // Open app reads (its NUON_APP_URL_OUTPUT), named in Nuon's words; the component and its module's output both exist.
  if (existsSync(new URL('./nuon/installer.tofu.json', import.meta.url))) {
    const tofu = JSON.parse(read('./nuon/installer.tofu.json'));
    assert.deepEqual(Object.keys(tofu), ['app_url_output']);
    const [, component, output] = /^\{\{\.nuon\.components\.([a-z0-9_-]+)\.outputs\.([a-z0-9_]+)\}\}$/.exec(tofu.app_url_output) ?? [];
    assert.ok(components().some((f) => nuon(f).name === component), `a component named ${component}`);
    assert.match(read('./nuon/terraform/outputs.tf'), new RegExp(`^output "${output}" \\{`, 'm'));
  }
});

test('every policy fits IAM\'s size limits once Nuon fills in the install id: each role\'s boundary is a managed policy, its policies are inline', () => {
  // IAM counts characters without whitespace; a Nuon install id is 26 characters. Nuon's stack makes the boundary a
  // managed policy for each role (6,144 at most) and every other policy an inline one (10,240 at most per role).
  const size = (file) => JSON.stringify(policy(file)).replaceAll(INSTALL, 'x'.repeat(26)).length;
  assert.ok(size('boundary.json') <= 6144, `boundary.json is ${size('boundary.json')} characters`);
  for (const type of ['provision', 'maintenance', 'deprovision']) {
    const total = nuon(`permissions/${type}.toml`).policies.reduce((sum, p) => sum + size(p.contents.slice(2)), 0);
    assert.ok(total <= 10240, `the ${type} role's policies are ${total} characters`);
  }
});

test('every policy name is unique across the roles: Nuon names each policy\'s stack resource after it, so a name two roles share leaves one role without it', () => {
  const names = readdirSync(new URL('./nuon/permissions/', import.meta.url)).filter((f) => f.endsWith('.toml'))
    .flatMap((f) => nuon(`permissions/${f}`).policies.map((p) => p.name));
  assert.ok(names.length >= 3, `found ${names.length} policies`);
  assert.equal(new Set(names).size, names.length, `a policy name is used by more than one role: ${names.join(', ')}`);
});

test('tofu-onprem.json, Tofu\'s manifest at the top of the repository, names this config folder, its Open app output, the Regions and how often customers approve, every key written out', () => {
  const manifest = JSON.parse(readFileSync(new URL('../tofu-onprem.json', import.meta.url), 'utf8'));
  // Tofu fills no default and refuses an unknown key, so every key is here, and a Nuon app writes only its nuon block.
  assert.deepEqual(Object.keys(manifest), ['manifestVersion', 'title', 'engine', 'nuon', 'regions', 'approvals']);
  assert.deepEqual(Object.keys(manifest.nuon), ['configDir', 'appUrl']);
  assert.equal(manifest.manifestVersion, 1);
  assert.equal(manifest.engine, 'nuon');
  assert.equal(manifest.title, nuon('metadata.toml').display_name);
  // The folder Nuon reads, from the top of the repository: the one branch.toml hands Nuon.
  assert.equal(manifest.nuon.configDir, 'deploy/nuon');
  assert.equal(nuon('branch.toml').public_repo.directory, manifest.nuon.configDir);
  // The output behind Open app: the one installer.tofu.json names, so the two never disagree.
  assert.equal(manifest.nuon.appUrl, JSON.parse(read('./nuon/installer.tofu.json')).app_url_output);
  // AWS Region codes as the manifest's schema takes them (no GovCloud or China), each once.
  assert.ok(manifest.regions.length >= 1 && manifest.regions.length <= 40, `${manifest.regions.length} Regions`);
  for (const region of manifest.regions) assert.match(region, /^(?!us-gov-|us-iso|cn-|eu-isoe-)[a-z]{2}(?:-[a-z]+)+-[0-9]{1,2}$/);
  assert.equal(new Set(manifest.regions).size, manifest.regions.length);
  // One of the installer's own three approvals settings (its TOFU_APPROVALS).
  assert.ok(['every', 'first', 'none-after-setup'].includes(manifest.approvals), manifest.approvals);
});
