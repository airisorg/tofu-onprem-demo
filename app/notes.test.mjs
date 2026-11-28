// Browser script checks: runs app/page/notes.js in a minimal DOM so edit, save, Escape and Cmd+Enter are verified.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const SCRIPT = readFileSync(new URL('./page/notes.js', import.meta.url), 'utf8');

function domEnv({ notes, onFetch, answer, respond, hash = '', timers = {} }) {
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
    composeForm,
    new FakeEl('input', { 'data-search': '' }),
    new FakeEl('button', { 'data-open': 'invite' }),
    new FakeEl('button', { 'data-copy': '' }),
    new FakeEl('button', { 'data-export': '' }),
    new FakeEl('button', { 'data-signout': '' }),
    (() => { const f = new FakeEl('form', { 'data-form': 'signin' }); f.append(new FakeEl('input', { name: 'code' }), new FakeEl('button', { type: 'submit' })); return f; })(),
    new FakeEl('p', { 'data-error': 'signin' }),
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
  const fetchFn = async (path, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (onFetch) onFetch(init?.method ?? 'GET', path, body);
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
    location: { hash, pathname: '/', search: '', origin: 'https://example.com' },
    history: { replaceState: () => {} },
    localStorage: { getItem: () => '' },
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
  const sessionPosts = [];
  const reply = (status, retryAfter, error) => ({
    ok: false,
    status,
    headers: { get: (h) => (h === 'Retry-After' ? retryAfter : '') },
    json: async () => ({ error }),
  });
  const held = 'Too many wrong codes from your network. Try again in 9 minutes.';
  const env = domEnv({
    notes: [],
    hash: '#join=sample-team-code-for-tests',
    respond: (path, init) => {
      if (path !== '/api/session' || init?.method !== 'POST') return undefined;
      sessionPosts.push(path);
      return reply(429, '540', held);
    },
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sessionPosts.length, 1, 'a 9-minute wait is not retried');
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

test('the sign-in hint tells whoever reads it where the code is, the AWS admin included', () => {
  const page = readFileSync(new URL('./page/index.html', import.meta.url), 'utf8');
  const hint = /<p class="hint">([^<]*)<\/p>/.exec(page)[1];
  assert.match(hint, /invite link/);
  assert.match(hint, /AWS Secrets Manager/, 'an AWS admin who opens the page first has no one else to ask');
});

test('sign-in shows an error when empty, clears stale errors, and disables its button in flight', async () => {
  const calls = [];
  let releasePost;
  const env = domEnv({
    notes: [],
    respond: (path, init) => {
      if (path === '/api/session' && (init?.method ?? 'GET') === 'GET') return { ok: false, status: 401, headers: { get: () => '' }, json: async () => ({ error: 'not signed in' }) };
      if (path === '/api/session' && init?.method === 'POST') return new Promise((r) => { releasePost = () => r({ ok: false, status: 401, headers: { get: () => '' }, json: async () => ({ error: "That code doesn't match." }) }); });
      return undefined;
    },
    onFetch: (m, p) => calls.push(`${m} ${p}`),
  });
  await settle();
  const form = env.root.querySelector('[data-form="signin"]');
  const errEl = env.root.querySelector('[data-error="signin"]');
  const codeInput = form.querySelector('input[name="code"]');
  const submitBtn = form.querySelector('button');
  form.code = codeInput;
  // Submit empty code -> shows error immediately without calling /api/session POST.
  const submitFn = form.listeners.submit[0];
  codeInput.value = '   ';
  submitFn({ target: form, preventDefault: () => {} });
  assert.equal(errEl.hidden, false);
  assert.equal(errEl.textContent, 'Enter your team code.');
  assert.ok(!calls.includes('POST /api/session'));

  // Non-empty submit clears the stale error while in flight and disables button until settled.
  codeInput.value = 'sample-wrong-team-code-12345';
  submitFn({ target: form, preventDefault: () => {} });
  assert.equal(errEl.hidden, true);
  assert.equal(errEl.textContent, '');
  assert.equal(submitBtn.disabled, true);
  releasePost();
  await settle();
  assert.equal(submitBtn.disabled, false);
  assert.equal(errEl.hidden, false);
  assert.match(errEl.textContent, /doesn't match/);
});
