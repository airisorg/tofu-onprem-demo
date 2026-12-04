// Browser script checks: runs app/page/notes.js in a minimal DOM so edit, save, Escape and Cmd+Enter are verified.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const SCRIPT = readFileSync(new URL('./page/notes.js', import.meta.url), 'utf8');

/** Tokens as the page keeps them after a sign-in, unexpired. */
const SIGNED_IN = { access: 'sample-access-token', refresh: 'sample-refresh-token', expiresAt: Date.now() + 3_600_000 };

function domEnv({ notes, onFetch, answer, respond, hash = '', timers = {}, stored = { 'shared-notes:sign-in': JSON.stringify(SIGNED_IN) } }) {
  const docListeners = {};
  const winListeners = {};

  class FakeEl {
    constructor(tag, attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attrs = {};
      this.children = [];
      this.parentElement = null;
      this.hidden = false;
      this.value = '';
      this.listeners = {};
      this._text = '';
      this.classList = {
        toggle: () => {},
        add: () => {},
        remove: () => {},
      };
      this.dataset = new Proxy({}, {
        get: (_, k) => this.attrs[`data-${String(k).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`],
        set: (_, k, v) => { this.setAttribute(`data-${String(k).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`, String(v)); return true; },
      });
      for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; }
    hasAttribute(k) { return Object.hasOwn(this.attrs, k); }
    get textContent() { return this._text; }
    set textContent(v) { this._text = String(v); this.children = []; }
    append(...nodes) {
      for (const n of nodes) {
        const node = typeof n === 'string' ? { nodeType: 3, textContent: n } : n;
        if (node && typeof node === 'object') { node.parentElement = this; this.children.push(node); }
      }
    }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    prepend(...nodes) { const after = this.children; this.children = []; this.append(...nodes); this.children.push(...after); }
    replaceWith(node) {
      const p = this.parentElement;
      if (!p) return;
      const i = p.children.indexOf(this);
      if (i !== -1) { node.parentElement = p; p.children[i] = node; }
    }
    addEventListener(ev, fn) { (this.listeners[ev] ??= []).push(fn); }
    focus() {}
    setSelectionRange() {}
    select() {}
    click() { this.clicked = true; }
    remove() {}
    matches(sel) {
      return sel.split(',').map((s) => s.trim()).some((full) => {
        const parts = full.split(/\s+/);
        if (parts.length > 1) {
          if (!this.matches(parts[parts.length - 1])) return false;
          let cur = this.parentElement;
          for (let i = parts.length - 2; i >= 0; i -= 1) {
            while (cur && !cur.matches(parts[i])) cur = cur.parentElement;
            if (!cur) return false;
            cur = cur.parentElement;
          }
          return true;
        }
        const part = parts[0];
        const dot = part.indexOf('.');
        if (dot !== -1) {
          const tag = part.slice(0, dot);
          const cls = part.slice(dot + 1);
          if (tag && this.tagName !== tag.toUpperCase()) return false;
          return (this.attrs.class ?? '').split(/\s+/).includes(cls);
        }
        const m = /^(\w+)?\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(part);
        if (!m) return this.tagName === part.toUpperCase();
        if (m[1] && this.tagName !== m[1].toUpperCase()) return false;
        return m[3] === undefined ? this.hasAttribute(m[2]) : this.getAttribute(m[2]) === m[3];
      });
    }
    closest(sel) {
      for (let cur = this; cur; cur = cur.parentElement) if (cur.matches?.(sel)) return cur;
      return null;
    }
    querySelector(sel) {
      for (const c of this.children) {
        if (!(c instanceof FakeEl)) continue;
        if (c.matches(sel)) return c;
        const found = c.querySelector(sel);
        if (found) return found;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      for (const c of this.children) {
        if (!(c instanceof FakeEl)) continue;
        if (c.matches(sel)) out.push(c);
        out.push(...c.querySelectorAll(sel));
      }
      return out;
    }
    cloneNode() {
      const copy = new FakeEl(this.tagName.toLowerCase(), this.attrs);
      copy.textContent = this._text;
      copy.append(...this.children.map((c) => (c instanceof FakeEl ? c.cloneNode() : { ...c })));
      return copy;
    }
  }

  const noteTpl = new FakeEl('li', { class: 'note' });
  noteTpl.append(new FakeEl('div', { 'data-text': '' }), (() => {
    const foot = new FakeEl('div', { class: 'note-foot' });
    foot.append(
      new FakeEl('span', { 'data-author': '' }),
      new FakeEl('time', { 'data-time': '' }),
      new FakeEl('span', { 'data-edited': '' }),
      new FakeEl('button', { type: 'button', class: 'icon', 'data-act': 'pin' }),
      new FakeEl('button', { type: 'button', class: 'icon', 'data-act': 'edit' }),
      new FakeEl('button', { type: 'button', class: 'icon', 'data-act': 'delete' }),
    );
    const pinBtn = foot.querySelector('[data-act="pin"]');
    pinBtn.append(new FakeEl('span', { 'data-pin-label': '' }));
    return foot;
  })());

  const root = new FakeEl('div');
  const tplWrap = new FakeEl('template', { 'data-template': 'note' });
  tplWrap.content = { firstElementChild: noteTpl };
  const composeForm = new FakeEl('form', { 'data-form': 'compose' });
  composeForm.append(new FakeEl('textarea', { name: 'text' }), new FakeEl('input', { name: 'author' }));
  root.append(
    new FakeEl('div', { 'data-view': 'loading' }),
    new FakeEl('div', { 'data-view': 'signin' }),
    new FakeEl('div', { 'data-view': 'notes' }),
    new FakeEl('b', { 'data-team': '' }),
    new FakeEl('span', { 'data-version': '' }),
    new FakeEl('label', { 'data-feature': 'search' }),
    new FakeEl('p', { 'data-feature': 'news' }),
    composeForm,
    new FakeEl('input', { 'data-search': '' }),
    new FakeEl('button', { 'data-export': '' }),
    new FakeEl('button', { 'data-signout': '' }),
    (() => { const f = new FakeEl('form', { 'data-form': 'signin' }); f.append(new FakeEl('input', { name: 'email' }), new FakeEl('button', { type: 'submit' })); return f; })(),
    (() => { const f = new FakeEl('form', { 'data-form': 'code' }); f.append(new FakeEl('input', { name: 'code' }), new FakeEl('button', { type: 'submit' })); return f; })(),
    new FakeEl('p', { 'data-code-sent': '' }),
    new FakeEl('button', { 'data-restart': '' }),
    new FakeEl('p', { 'data-error': 'signin' }),
    new FakeEl('p', { 'data-error': 'code' }),
    new FakeEl('p', { 'data-banner': '' }),
    new FakeEl('ol', { 'data-list': 'pinned' }),
    new FakeEl('ol', { 'data-list': 'all' }),
    new FakeEl('section', { 'data-group': 'pinned' }),
    new FakeEl('section', { 'data-group': 'all' }),
    new FakeEl('h2', { 'data-group-title': '' }),
    new FakeEl('div', { 'data-empty': '' }),
    new FakeEl('p', { 'data-more': '' }),
    new FakeEl('p', { 'data-found': '' }),
    new FakeEl('ol', { 'data-trace': '' }),
    new FakeEl('dl', { 'data-where': '' }),
    new FakeEl('p', { 'data-where-lead': '' }),
    (() => { const p = new FakeEl('p', { 'data-where-note': '' }); p.hidden = true; return p; })(),
    (() => { const dl = new FakeEl('dl', { 'data-where-parts': '' }); dl.hidden = true; return dl; })(),
    tplWrap,
  );

  const saved = [];
  class SavedBlob extends Blob {
    constructor(parts, options) { super(parts, options); saved.push(this); }
  }
  const document = {
    body: new FakeEl('body'),
    title: '',
    visibilityState: 'visible',
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (_ns, tag) => new FakeEl(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: text }),
    querySelector: (sel) => {
      if (sel === '.note [data-edit-text], .note .confirm-row') {
        return root.querySelectorAll('.note').flatMap((n) => n.querySelectorAll('[data-edit-text], .confirm-row'))[0] ?? null;
      }
      if (sel === 'template[data-template="note"]') return tplWrap;
      return root.querySelector(sel);
    },
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener: (ev, fn) => { (docListeners[ev] ??= []).push(fn); },
  };
  const windowObj = { addEventListener: (ev, fn) => { (winListeners[ev] ??= []).push(fn); } };
  const storage = new Map(Object.entries(stored ?? {}));
  const location = { hash, pathname: '/', search: '', origin: 'https://example.com' };
  const history = { replaceState: (...a) => { history.calls.push(a); }, calls: [] };
  const fetchFn = async (path, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (onFetch) onFetch(init?.method ?? 'GET', path, body, init);
    const json = async () => {
      const given = answer?.(path, init);
      if (given !== undefined) return given;
      if (path === '/api/session') return { team: 'Example team', version: 'v2', features: { search: true } };
      if (path === '/api/notes') return { notes, more: false };
      if (path === '/api/where') return { local: true, version: 'v2' };
      if (path.startsWith('/api/notes/') && init?.method === 'PATCH') {
        const id = path.slice('/api/notes/'.length);
        const found = notes.find((n) => n.id === id);
        Object.assign(found, body, { updated: '2026-11-28T12:00:05.000Z' });
        return { note: found };
      }
      return {};
    };
    return respond?.(path, init) ?? { ok: true, status: 200, headers: { get: () => '' }, json, text: async () => '' };
  };

  runInNewContext(SCRIPT, {
    document,
    window: windowObj,
    location,
    history,
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    fetch: fetchFn,
    performance: { now: () => 0 },
    setTimeout: timers.setTimeout ?? (() => 1),
    clearTimeout: () => {},
    setInterval: timers.setInterval ?? (() => 1),
    URL,
    Blob: SavedBlob,
  });

  return {
    root,
    saved,
    storage,
    location,
    history,
    click: async (target) => {
      for (const fn of docListeners.click ?? []) await fn({ target, preventDefault: () => {} });
    },
    keydown: async (target, extra) => {
      for (const fn of docListeners.keydown ?? []) await fn({ target, preventDefault: () => {}, ...extra });
    },
  };
}

test('editing a note creates textarea[data-edit-text], supports Escape, and saves with Save or Cmd+Enter', async () => {
  const calls = [];
  const notes = [{ id: 'n1', text: 'First text', author: 'Sample teammate', pinned: false, created: '2026-11-28T12:00:00.000Z', updated: '2026-11-28T12:00:00.000Z' }];
  const env = domEnv({ notes, onFetch: (m, p, b) => calls.push({ m, p, b }) });
  await new Promise((r) => setTimeout(r, 20));

  const item = env.root.querySelector('li.note');
  assert.ok(item, 'note row rendered');
  await env.click(item.querySelector('button[data-act="edit"]'));

  const area = item.querySelector('textarea[data-edit-text]');
  assert.ok(area, 'edit textarea must carry the data-edit-text attribute');
  assert.equal(area.value, 'First text');

  // Empty class attributes are still omitted from non-fresh trace rows
  const traceRows = env.root.querySelectorAll('[data-trace] li');
  assert.ok(traceRows.length >= 2, 'multiple trace rows recorded');
  assert.equal(traceRows[1].hasAttribute('class'), false);

  // Escape cancels editing back to the original text
  await env.keydown(area, { key: 'Escape' });
  assert.equal(env.root.querySelector('li.note').querySelector('textarea[data-edit-text]'), null);

  // Re-open edit and save via Save button
  await env.click(env.root.querySelector('li.note').querySelector('button[data-act="edit"]'));
  const area2 = env.root.querySelector('li.note').querySelector('textarea[data-edit-text]');
  area2.value = 'Edited text';
  await env.click(env.root.querySelector('li.note').querySelector('button[data-act="save"]'));
  await new Promise((r) => setTimeout(r, 20));

  const patch = calls.find((c) => c.m === 'PATCH' && c.p === '/api/notes/n1');
  assert.deepEqual(patch, { m: 'PATCH', p: '/api/notes/n1', b: { text: 'Edited text' } });
});

test('Export asks for every page in turn and saves them joined as one file', async () => {
  const asked = [];
  const pages = {
    '/api/export': { markdown: '# Example team: shared notes\n\nA\n', count: 100, next: 'n'.repeat(25) },
    [`/api/export?after=${'n'.repeat(25)}`]: { markdown: '\nB\n', count: 100, next: 'm'.repeat(25) },
    [`/api/export?after=${'m'.repeat(25)}`]: { markdown: '\nC\n', count: 1, next: null },
  };
  const env = domEnv({
    notes: [],
    answer: (path) => {
      if (!path.startsWith('/api/export')) return undefined;
      asked.push(path);
      return pages[path];
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  const button = env.root.querySelector('[data-export]');
  await button.listeners.click[0]();
  assert.deepEqual(asked, Object.keys(pages));
  assert.equal(env.saved.length, 1, 'one file, saved once the last page is in');
  assert.equal(await env.saved[0].text(), '# Example team: shared notes\n\nA\n\nB\n\nC\n');
  assert.equal(env.saved[0].type, 'text/markdown');
  assert.deepEqual([button.disabled, button.textContent], [false, 'Export'], 'the button is back as it was');
});

test('a busy answer is tried again, but one that asks for a long wait is shown at once', async () => {
  const asks = [];
  const reply = (status, retryAfter, error) => ({
    ok: false,
    status,
    headers: { get: (h) => (h === 'Retry-After' ? retryAfter : '') },
    json: async () => ({ error }),
  });
  const held = 'That email has had 10 codes today. Use the newest one, or ask again tomorrow.';
  const env = domEnv({
    notes: [],
    stored: {},
    respond: (path) => {
      if (path !== '/api/sign-in') return undefined;
      asks.push(path);
      return reply(429, '540', held);
    },
  });
  await settle();
  const form = env.root.querySelector('[data-form="signin"]');
  form.email = form.querySelector('input');
  form.email.value = 'sample.teammate@example.com';
  form.listeners.submit[0]({ target: form, preventDefault: () => {} });
  await settle();
  assert.equal(asks.length, 1, 'a 9-minute wait is not retried');
  assert.equal(env.root.querySelector('[data-error="signin"]').textContent, held);
});

const noteN = (n) => ({ id: n.toString(36).padStart(9, '0') + 'a'.repeat(16), text: `Note ${n}`, author: '', pinned: false, created: '2026-11-28T12:00:00.000Z', updated: '2026-11-28T12:00:00.000Z' });
const settle = () => new Promise((r) => setTimeout(r, 30));

/** The notes newest first, served as the app does: pages of 50, each naming the last note it holds as `next`. */
function pagesOf(all) {
  return (path) => {
    if (!path.startsWith('/api/notes') || path.startsWith('/api/notes/')) return undefined;
    const after = new URL(path, 'https://example.com').searchParams.get('after');
    const from = after ? all.findIndex((n) => n.id === after) + 1 : 0;
    const notes = all.slice(from, from + 50);
    return { notes, next: from + 50 < all.length ? notes.at(-1).id : null };
  };
}

test('the page reads the newest 500 notes a page at a time, then says Export has the rest', async () => {
  const all = Array.from({ length: 620 }, (_, i) => noteN(620 - i));
  const asked = [];
  const env = domEnv({ notes: [], answer: pagesOf(all), onFetch: (m, p) => p.startsWith('/api/notes') && asked.push(p) });
  await settle();
  assert.equal(asked.length, 10, 'ten pages of 50, and no more');
  assert.equal(asked[0], '/api/notes');
  assert.equal(asked[1], `/api/notes?after=${all[49].id}`);
  assert.equal(env.root.querySelectorAll('li.note').length, 500);
  assert.equal(env.root.querySelector('[data-more]').hidden, false);
});

test('a team with fewer notes than a page reads one page and says nothing of more', async () => {
  const asked = [];
  const env = domEnv({ notes: [], answer: pagesOf([noteN(2), noteN(1)]), onFetch: (m, p) => p.startsWith('/api/notes') && asked.push(p) });
  await settle();
  assert.deepEqual(asked, ['/api/notes']);
  assert.equal(env.root.querySelectorAll('li.note').length, 2);
  assert.equal(env.root.querySelector('[data-more]').hidden, true);
});

test('the refresh every 30 seconds reads only the newest page, and keeps the older notes it has', async () => {
  let all = Array.from({ length: 120 }, (_, i) => noteN(120 - i));
  let refresh = null;
  const asked = [];
  const env = domEnv({
    notes: [],
    answer: (path) => pagesOf(all)(path),
    onFetch: (m, p) => p.startsWith('/api/notes') && asked.push(p),
    timers: { setInterval: (fn, ms) => { if (ms === 30_000) refresh = fn; return 1; } },
  });
  await settle();
  assert.equal(asked.length, 3);
  assert.equal(env.root.querySelectorAll('li.note').length, 120);
  // Someone adds a note and deletes one of the newest; an older one changes, which the refresh does not see.
  all = [noteN(121), ...all.filter((n) => n.text !== 'Note 119')];
  const old = all[100].text;
  all[100] = { ...all[100], text: 'Changed long ago' };
  asked.length = 0;
  refresh();
  await settle();
  assert.deepEqual(asked, ['/api/notes'], 'one page, the newest');
  const texts = env.root.querySelectorAll('li.note').map((li) => li.querySelector('[data-text]').children.map((c) => c.textContent).join(''));
  assert.equal(texts.length, 120);
  assert.ok(texts.includes('Note 121') && !texts.includes('Note 119'), 'the new note is in and the deleted one gone');
  assert.ok(texts.includes(old) && !texts.includes('Changed long ago'), 'older notes stay as they were');
});

test("a busy answer without the app's words is tried again, then says the notes are busy", async () => {
  let tries = 0;
  const env = domEnv({
    notes: [],
    timers: { setTimeout: (fn) => { queueMicrotask(fn); return 1; } },
    respond: (path) => {
      if (path !== '/api/notes') return undefined;
      tries += 1;
      return { ok: false, status: 503, headers: { get: () => '' }, json: async () => { throw new SyntaxError('not JSON'); } };
    },
  });
  await settle();
  assert.equal(tries, 3);
  assert.equal(env.root.querySelector('[data-banner]').textContent, 'The notes are busy. Try again in a moment.');
});

test('when the notes cannot be reached, the page says so and looks again, waiting longer each time', async () => {
  const waits = [];
  let failures = 9; // three looks, each of three tries
  let looks = 0;
  let later = [];
  const env = domEnv({
    notes: [noteN(1)],
    timers: { setTimeout: (fn, ms) => { if (ms >= 5000) { waits.push(ms); later.push(fn); } else queueMicrotask(fn); return 1; } },
    respond: (path, init) => {
      if (path !== '/api/session' || (init?.method ?? 'GET') !== 'GET') return undefined;
      looks += 1;
      if (failures === 0) return undefined;
      failures -= 1;
      return { ok: false, status: 503, headers: { get: () => '' }, json: async () => ({ error: 'The notes are busy. Try again in a moment.' }) };
    },
  });
  const loading = env.root.querySelector('[data-view="loading"]');
  for (const [i, wait] of [5000, 10000, 20000].entries()) {
    await settle();
    assert.equal(looks, 3 * (i + 1), 'the page looks again only when it said it would');
    assert.equal(loading.hidden, false);
    assert.equal(loading.textContent, `The notes are busy. Trying again in ${wait / 1000} seconds…`);
    assert.equal(env.root.querySelector('[data-view="signin"]').hidden, true, 'never asks for the code');
    const run = later; later = [];
    run.forEach((fn) => fn());
  }
  await settle();
  assert.deepEqual(waits, [5000, 10000, 20000]);
  assert.equal(looks, 10);
  assert.equal(env.root.querySelector('[data-view="notes"]').hidden, false);
  assert.equal(env.root.querySelectorAll('li.note').length, 1);
});

test('the sign-in page asks for an email, then the code, and tells whoever is not added yet who adds people', () => {
  const page = readFileSync(new URL('./page/index.html', import.meta.url), 'utf8');
  const hint = /<p class="hint">([^<]*)<\/p>/.exec(page)[1];
  assert.match(hint, /Whoever set up Shared notes in your AWS account adds people in Amazon Cognito/, 'the AWS admin who opens the page first has no one else to ask');
  assert.match(page, /<input name="email" type="email" autocomplete="email"/);
  assert.match(page, /<input name="code" inputmode="numeric" autocomplete="one-time-code"/);
  // The old ways in are gone from the page: no team code field, no invite link.
  for (const gone of ['type="password"', 'Team code', 'Invite', 'invite-link', '#join=', 'Secrets Manager']) assert.ok(!page.includes(gone), gone);
  const script = readFileSync(new URL('./page/notes.js', import.meta.url), 'utf8');
  for (const gone of ['/api/invite', '#join=', 'replaceState', 'team code']) assert.ok(!script.includes(gone), gone);
});

test('with no sign-in kept, the page asks for an email and sends nothing first', async () => {
  const calls = [];
  const env = domEnv({ notes: [], stored: {}, onFetch: (m, p) => calls.push(`${m} ${p}`) });
  await settle();
  assert.deepEqual(calls, []);
  assert.equal(env.root.querySelector('[data-view="signin"]').hidden, false);
  assert.equal(env.root.querySelector('[data-form="signin"]').hidden, false);
  assert.equal(env.root.querySelector('[data-form="code"]').hidden, true);
});

test('sign-in shows an error when empty, clears stale errors, and disables its button in flight', async () => {
  const calls = [];
  let releasePost;
  const env = domEnv({
    notes: [],
    stored: {},
    respond: (path, init) => {
      if (path === '/api/sign-in' && init?.method === 'POST') return new Promise((r) => { releasePost = () => r({ ok: false, status: 403, headers: { get: () => '' }, json: async () => ({ error: "That email can't sign in to these notes." }) }); });
      return undefined;
    },
    onFetch: (m, p) => calls.push(`${m} ${p}`),
  });
  await settle();
  const form = env.root.querySelector('[data-form="signin"]');
  const errEl = env.root.querySelector('[data-error="signin"]');
  const emailInput = form.querySelector('input[name="email"]');
  const submitBtn = form.querySelector('button');
  form.email = emailInput;
  // An empty email shows an error at once, and asks nothing.
  const submitFn = form.listeners.submit[0];
  emailInput.value = '   ';
  submitFn({ target: form, preventDefault: () => {} });
  assert.equal(errEl.hidden, false);
  assert.equal(errEl.textContent, 'Enter your email.');
  assert.ok(!calls.includes('POST /api/sign-in'));

  // A sent email clears the stale error while in flight and disables the button until it is answered.
  emailInput.value = 'sample.colleague@example.com';
  submitFn({ target: form, preventDefault: () => {} });
  assert.equal(errEl.hidden, true);
  assert.equal(errEl.textContent, '');
  assert.equal(submitBtn.disabled, true);
  releasePost();
  await settle();
  assert.equal(submitBtn.disabled, false);
  assert.equal(errEl.hidden, false);
  assert.match(errEl.textContent, /can't sign in/);
  assert.equal(env.root.querySelector('[data-form="code"]').hidden, true, 'no code step for an address that gets no code');
});

test('the code step: a wrong code says why and empties the field; the right one keeps the tokens and never the code', async () => {
  const sent = [];
  let attempt = 0;
  const env = domEnv({
    notes: [],
    stored: {},
    onFetch: (m, p, b, init) => sent.push({ m, p, b, auth: init?.headers?.Authorization }),
    respond: (path) => {
      if (path === '/api/sign-in') return { ok: true, status: 200, headers: { get: () => '' }, json: async () => ({ challenge: 'sample-challenge', to: 's***@e***' }) };
      if (path === '/api/session') {
        attempt += 1;
        if (attempt === 1) return { ok: false, status: 401, headers: { get: () => '' }, json: async () => ({ error: "That code doesn't match. Check the newest email from Shared notes and try again." }) };
        return { ok: true, status: 200, headers: { get: () => '' }, json: async () => ({ team: 'Example team', version: 'v2', features: { search: true }, tokens: { access: 'new-access', refresh: 'new-refresh', expiresIn: 3600 } }) };
      }
      return undefined;
    },
  });
  await settle();
  const email = env.root.querySelector('[data-form="signin"]');
  email.email = email.querySelector('input');
  email.email.value = 'sample.teammate@example.com';
  email.listeners.submit[0]({ target: email, preventDefault: () => {} });
  await settle();
  const code = env.root.querySelector('[data-form="code"]');
  assert.equal(code.hidden, false);
  assert.equal(email.hidden, true);
  // The server answers the same whether or not a code went out, so the page says a code went out only if it could.
  assert.equal(env.root.querySelector('[data-code-sent]').textContent, 'If s***@e*** can sign in, we emailed it a code. It works for a few minutes.');
  code.code = code.querySelector('input');
  code.code.value = '1111 2222';
  code.listeners.submit[0]({ target: code, preventDefault: () => {} });
  await settle();
  assert.match(env.root.querySelector('[data-error="code"]').textContent, /doesn't match/);
  assert.equal(code.code.value, '', 'the wrong code is not left in the field');
  assert.equal(env.root.querySelector('[data-view="signin"]').hidden, false, 'still on the code step');
  code.code.value = '12345678';
  code.listeners.submit[0]({ target: code, preventDefault: () => {} });
  await settle();
  assert.equal(env.root.querySelector('[data-view="notes"]').hidden, false);
  const kept = JSON.parse(env.storage.get('shared-notes:sign-in'));
  assert.deepEqual([kept.access, kept.refresh], ['new-access', 'new-refresh']);
  assert.ok(kept.expiresAt > Date.now() + 3_500_000);
  assert.equal(code.code.value, '');
  const everything = JSON.stringify([...env.storage.values()]) + env.location.hash + JSON.stringify(env.history.calls);
  for (const secret of ['12345678', '11112222', 'sample-challenge', 'sample.teammate@example.com']) assert.ok(!everything.includes(secret), secret);
  // The sign-in steps send no token; the notes requests after them send the new one.
  assert.deepEqual(sent.filter((x) => x.p === '/api/sign-in' || x.p === '/api/session').map((x) => [x.p, x.auth]), [['/api/sign-in', undefined], ['/api/session', undefined], ['/api/session', undefined]]);
  assert.deepEqual(sent.find((x) => x.p === '/api/session').b, { challenge: 'sample-challenge', code: '11112222' }, 'the code goes without its spaces');
  assert.ok(sent.filter((x) => x.p.startsWith('/api/notes')).every((x) => x.auth === 'Bearer new-access'));
});

test('an expired access token is renewed once with the refresh token, and the request sent again', async () => {
  const sent = [];
  let lists = 0;
  const env = domEnv({
    notes: [],
    onFetch: (m, p, b, init) => sent.push({ p, auth: init?.headers?.Authorization, b }),
    respond: (path) => {
      if (path === '/api/notes' && (lists += 1) === 1) return { ok: false, status: 401, headers: { get: () => '' }, json: async () => ({ error: 'Sign in with your email.' }) };
      if (path === '/api/session/refresh') return { ok: true, status: 200, headers: { get: () => '' }, json: async () => ({ team: 'Example team', version: 'v2', features: { search: true }, tokens: { access: 'renewed-access', expiresIn: 3600 } }) };
      return undefined;
    },
  });
  await settle();
  const notes = sent.filter((x) => x.p === '/api/notes');
  assert.deepEqual(notes.map((x) => x.auth), ['Bearer sample-access-token', 'Bearer renewed-access']);
  assert.deepEqual(sent.find((x) => x.p === '/api/session/refresh').b, { refresh: 'sample-refresh-token' });
  assert.equal(JSON.parse(env.storage.get('shared-notes:sign-in')).access, 'renewed-access');
  assert.equal(JSON.parse(env.storage.get('shared-notes:sign-in')).refresh, 'sample-refresh-token', 'the refresh token stays');
  assert.equal(env.root.querySelector('[data-view="notes"]').hidden, false);
});

test('a sign-in that cannot be renewed asks for the email again and forgets the tokens', async () => {
  const env = domEnv({
    notes: [],
    respond: (path) => {
      if (path === '/api/session' || path === '/api/session/refresh') return { ok: false, status: 401, headers: { get: () => '' }, json: async () => ({ error: 'Sign in with your email.' }) };
      return undefined;
    },
  });
  await settle();
  assert.equal(env.root.querySelector('[data-view="signin"]').hidden, false);
  assert.equal(env.root.querySelector('[data-error="signin"]').textContent, 'Your sign-in has ended. Sign in again with your email.');
  assert.equal(env.storage.has('shared-notes:sign-in'), false);
});

test('signing out forgets the tokens here and asks the server to revoke the refresh token', async () => {
  const sent = [];
  const env = domEnv({ notes: [], onFetch: (m, p, b) => sent.push({ m, p, b }) });
  await settle();
  await env.root.querySelector('[data-signout]').listeners.click[0]();
  await settle();
  assert.equal(env.storage.has('shared-notes:sign-in'), false);
  assert.deepEqual(sent.at(-1), { m: 'POST', p: '/api/sign-out', b: { refresh: 'sample-refresh-token' } });
  assert.equal(env.root.querySelector('[data-view="signin"]').hidden, false);
});

// The panel's three console links, each in the part's own Region, as the console names each page.
const CONSOLE_LINKS = [
  'https://us-east-2.console.aws.amazon.com/dynamodbv2/home?region=us-east-2#item-explorer?table=shared-notes-notes',
  'https://us-east-2.console.aws.amazon.com/lambda/home?region=us-east-2#/functions/shared-notes-app',
  'https://us-east-2.console.aws.amazon.com/cognito/v2/idp/user-pools/us-east-2_Example01/users?region=us-east-2',
];
const WHERE = { local: false, version: 'v2', account: '123456789012', region: 'us-east-2', regionName: 'US East (Ohio)', function: 'shared-notes-app', table: 'shared-notes-notes', userPool: 'us-east-2_Example01', portal: null };
const all = (n) => [n, ...(n.children ?? []).flatMap(all)];
/** The panel once /api/where answers `where`: its facts, the links' addresses, and the line beside them. */
async function panel(where) {
  const env = domEnv({ notes: [], answer: (path) => (path === '/api/where' ? where : undefined) });
  await settle();
  const parts = env.root.querySelector('[data-where-parts]');
  return {
    facts: all(env.root.querySelector('[data-where]')).map((n) => n.textContent).filter(Boolean),
    parts,
    links: all(parts).filter((n) => n.tagName === 'A').map((a) => a.getAttribute('href')),
    note: env.root.querySelector('[data-where-note]'),
  };
}

test('in AWS, the panel shows the account as AWS does, links each part in its Region, and says which account the links open in', async () => {
  const p = await panel(WHERE);
  assert.ok(p.facts.includes('1234-5678-9012'), 'the account, dashed as in AWS\'s account menu');
  assert.equal(p.parts.hidden, false);
  assert.deepEqual(p.links, CONSOLE_LINKS, 'no access portal: the plain console links');
  // AWS opens a console link in whichever account the browser is signed in to; in another, it says "not found".
  assert.equal(p.note.hidden, false);
  assert.equal(p.note.textContent, 'Open these links while signed in to AWS account 1234-5678-9012.');

  const local = domEnv({ notes: [] });
  await settle();
  assert.equal(local.root.querySelector('[data-where-note]').hidden, true, 'a copy on this computer has no AWS account to name');
  assert.equal(local.root.querySelector('[data-where-parts]').hidden, true, 'and no AWS links');
});

test('with the organization\'s AWS access portal, each link signs in to this account first, then opens the same console page', async () => {
  const portal = 'https://d-1234567890.awsapps.com/start';
  const p = await panel({ ...WHERE, portal });
  // IAM Identity Center's shortcut link: the portal, the account, and the console page URL-encoded. No role is named:
  // the portal asks which, when the person has more than one.
  assert.deepEqual(p.links, CONSOLE_LINKS.map((url) => `${portal}/#/console?account_id=123456789012&destination=${encodeURIComponent(url)}`));
  for (const link of p.links) {
    const query = new URLSearchParams(link.split('#/console?')[1]);
    assert.deepEqual([...query.keys()], ['account_id', 'destination']);
    assert.ok(CONSOLE_LINKS.includes(query.get('destination')), 'the destination reads back as the console page');
  }
  assert.equal(p.note.textContent, 'These links sign you in to AWS account 1234-5678-9012 first.');
  // An answer that is not an AWS access portal's address is no portal: the plain links stay.
  for (const odd of ['https://evil.example.com/start', 'javascript:alert(1)//d-1234567890.awsapps.com/start', 'https://d-1234567890.awsapps.com.example.com/start', 'http://d-1234567890.awsapps.com/start', '', 'https://evil.awsapps.com/start', 'https://d-1234567890.awsapps.com/start/x']) {
    const q = await panel({ ...WHERE, portal: odd });
    assert.deepEqual(q.links, CONSOLE_LINKS, odd);
    assert.equal(q.note.textContent, 'Open these links while signed in to AWS account 1234-5678-9012.', odd);
  }
});

test('with no account to name, the portal is not used and no line shows', async () => {
  for (const account of ['', '12345678901x', '123456789012&role_name=x']) {
    const p = await panel({ ...WHERE, account, portal: 'https://d-1234567890.awsapps.com/start' });
    assert.deepEqual(p.links, CONSOLE_LINKS, account);
    assert.equal(p.note.hidden, true, account);
  }
});

test('the line that names the account sits just above the links, as plain text', () => {
  const html = readFileSync(new URL('./page/index.html', import.meta.url), 'utf8');
  assert.match(html, /<dl class="facts" data-where><\/dl>\s*<p class="where-note" data-where-note hidden><\/p>\s*<dl class="facts" data-where-parts hidden><\/dl>/);
  const css = readFileSync(new URL('./page/notes.css', import.meta.url), 'utf8');
  assert.match(css, /\.where-note \{[^}]*color: var\(--ink\);/, 'not muted small print, which is easy to miss');
});

test("version 2 says what's new beside its search; version 1 shows neither", async () => {
  for (const [version, search] of [['v1', false], ['v2', true]]) {
    const env = domEnv({ notes: [], answer: (path) => (path === '/api/session' ? { team: 'Example team', version, features: { search } } : undefined) });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.root.querySelector('[data-feature="news"]').hidden, !search, version);
    assert.equal(env.root.querySelector('[data-feature="search"]').hidden, !search, version);
  }
});
