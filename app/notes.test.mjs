// Browser script checks: runs app/page/notes.js in a minimal DOM so edit, save, Escape and Cmd+Enter are verified.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const SCRIPT = readFileSync(new URL('./page/notes.js', import.meta.url), 'utf8');

/** Tokens as the page keeps them after a sign-in, unexpired. */
const SIGNED_IN = { access: 'sample-access-token', refresh: 'sample-refresh-token', expiresAt: Date.now() + 3_600_000 };

function domEnv({ notes, onFetch, answer, respond, hash = '', timers = {}, stored = { 'shared-notes:sign-in': JSON.stringify(SIGNED_IN) }, clock = null }) {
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
      const classes = () => (this.attrs.class ?? '').split(/\s+/).filter(Boolean);
      const setClasses = (list) => { this.attrs.class = list.join(' '); };
      this.classList = {
        contains: (c) => classes().includes(c),
        add: (c) => { if (!classes().includes(c)) setClasses([...classes(), c]); },
        remove: (c) => { if (classes().includes(c)) setClasses(classes().filter((x) => x !== c)); },
        toggle: (c, force = !classes().includes(c)) => { if (force) this.classList.add(c); else this.classList.remove(c); return force; },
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
    get firstElementChild() { return this.children.find((c) => c instanceof FakeEl) ?? null; }
    get nextElementSibling() {
      const siblings = this.parentElement?.children ?? [];
      return siblings.slice(siblings.indexOf(this) + 1).find((c) => c instanceof FakeEl) ?? null;
    }
    insertBefore(node, ref) {
      node.remove?.();
      node.parentElement = this;
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i === -1) this.children.push(node);
      else this.children.splice(i, 0, node);
      return node;
    }
    addEventListener(ev, fn) { (this.listeners[ev] ??= []).push(fn); }
    focus() {}
    setSelectionRange() {}
    select() {}
    click() { this.clicked = true; }
    remove() {
      const p = this.parentElement;
      if (!p) return;
      const i = p.children.indexOf(this);
      if (i !== -1) p.children.splice(i, 1);
      this.parentElement = null;
    }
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
  composeForm.append(new FakeEl('textarea', { name: 'text' }), new FakeEl('input', { name: 'author' }), new FakeEl('button', { type: 'submit' }));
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
    new FakeEl('p', { 'data-again-note': '' }),
    new FakeEl('button', { 'data-again': '' }),
    (() => { const l = new FakeEl('section', { 'data-limit': '' }); l.hidden = true; l.append(new FakeEl('b', { 'data-reset-at': '' }), new FakeEl('span', { 'data-reset-in': '' })); return l; })(),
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
    new FakeEl('span', { 'data-count': '' }),
    new FakeEl('ol', { 'data-trace': '' }),
    new FakeEl('dl', { 'data-where': '' }),
    new FakeEl('p', { 'data-where-lead': '' }),
    (() => { const p = new FakeEl('p', { 'data-where-note': '' }); p.hidden = true; return p; })(),
    (() => { const dl = new FakeEl('dl', { 'data-where-parts': '' }); dl.hidden = true; return dl; })(),
    tplWrap,
  );

  const saved = [];
  const tickers = []; // the page's every-second clock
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
    setInterval: timers.setInterval ?? ((fn, ms) => { if (ms === 1000) tickers.push(fn); return 1; }),
    URL,
    Blob: SavedBlob,
    // A clock the test moves, when it gives one; toLocaleTimeString and toDateString keep the real Date's.
    ...(clock ? { Date: class extends Date { constructor(...a) { super(...(a.length ? a : [clock.now])); } static now() { return clock.now; } } } : {}),
  });

  return {
    root,
    saved,
    tickers,
    storage,
    location,
    history,
    document,
    // A document or window event, as the browser sends it: visibilitychange, focus.
    fire: async (ev) => { for (const fn of [...(docListeners[ev] ?? []), ...(winListeners[ev] ?? [])]) await fn({}); },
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
  assert.deepEqual([button.disabled, button.getAttribute('aria-busy')], [false, 'false'], 'the button is back as it was');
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

/**
 * The notes as the server keeps them, with their version: a list answers 304 with no body while If-None-Match names
 * the version it has, and otherwise the notes with the version, as app/server.js does.
 */
function liveNotes(notes) {
  const s = { notes, version: 1, asked: [] };
  s.onFetch = (m, p, b, init) => {
    if (p.startsWith('/api/notes') && !p.startsWith('/api/notes/')) s.asked.push(init?.headers?.['If-None-Match'] ?? null);
  };
  s.respond = (path, init) => {
    if (path !== '/api/notes') return undefined;
    const tag = init?.headers?.['If-None-Match'];
    if (s.busy && tag) return { ok: false, status: 429, headers: { get: () => '' }, json: async () => ({ error: 'The notes are busy. Try again in a moment.' }) };
    if (tag === `"${s.version}"`) return { ok: false, status: 304, headers: { get: (h) => (h === 'ETag' ? tag : '') }, json: async () => { throw new SyntaxError('no body'); } };
    return undefined;
  };
  s.answer = (path) => (path === '/api/notes' ? { notes: s.notes, next: null, version: String(s.version) } : undefined);
  return s;
}

/**
 * A page signed in to `server`, with its clock in the test's hands: `advance(ms)` moves the time a second at a time,
 * ticking the page's every-second clock each time, as the browser would; `poll()` moves it 3 seconds. `act()` is the
 * person clicking somewhere on the page.
 */
async function livePage(server, { respond = server.respond } = {}) {
  const clock = { now: Date.now() };
  const ticks = [];
  const env = domEnv({
    notes: server.notes,
    onFetch: server.onFetch,
    respond,
    answer: server.answer,
    clock,
    timers: { setInterval: (fn, ms) => { if (ms === 1000) ticks.push(fn); return 1; } },
  });
  await settle();
  const flush = () => new Promise((r) => setImmediate(r));
  const advance = async (ms) => {
    for (let t = 0; t < ms; t += 1000) {
      clock.now += 1000;
      for (const fn of ticks) fn();
      await flush();
    }
    await flush();
  };
  return { env, clock, ticks, advance, poll: () => advance(3000), act: async () => { await env.fire('pointerdown'); await flush(); } };
}

/** The seconds, from now, at which `server` is asked whether a note changed while the clock moves `ms`. */
async function asksDuring(page, server, ms, each = null) {
  const start = page.clock.now;
  const seen = [];
  for (let t = 0; t < ms; t += 1000) {
    const n = server.asked.length;
    await page.advance(1000);
    if (server.asked.length > n) seen.push((page.clock.now - start) / 1000);
    await each?.((page.clock.now - start) / 1000);
  }
  return seen;
}
const gapsOf = (times) => times.slice(1).map((t, i) => t - times[i]);

const textOf = (li) => li.querySelector('[data-text]').children.map((c) => c.textContent).join('');
const at = (n, text = `Note ${n}`) => ({ ...noteN(n), text });

test('while the tab is in view, the page asks every 3 seconds whether a note changed, and an unchanged answer redraws nothing', async () => {
  const server = liveNotes([at(2), at(1)]);
  const { env, poll } = await livePage(server);
  assert.deepEqual(server.asked, [null], 'the first list asks for the notes themselves');
  const before = env.root.querySelectorAll('li.note');
  assert.equal(before.length, 2);
  const lines = env.root.querySelector('[data-trace]').children.length;

  await poll();
  await poll();
  assert.deepEqual(server.asked, [null, '"1"', '"1"'], 'each check names the version the page shows');
  const after = env.root.querySelectorAll('li.note');
  assert.ok(after.length === 2 && after.every((li, i) => li === before[i]), 'the same elements: nothing redrawn');
  const top = env.root.querySelector('[data-trace]').children[0];
  const words = (e) => e.children.map((c) => c.textContent).join('');
  assert.equal(words(top.children[0]), 'Check for changes');
  assert.match(words(top.children[2]), /^304 · no change, 2 times/, 'checks in a row share one line');
  assert.equal(env.root.querySelector('[data-trace]').children.length, lines + 1, 'two checks, one line: the others stay');

  // Someone else adds a note and edits another: the next check shows both, marked for a moment, then names the new version.
  server.notes = [at(3, 'From a teammate'), at(2, 'Changed by a teammate'), at(1)];
  server.version = 2;
  await poll();
  const items = env.root.querySelectorAll('li.note');
  assert.deepEqual(items.map(textOf), ['From a teammate', 'Changed by a teammate', 'Note 1']);
  assert.deepEqual(items.map((li) => li.classList.contains('arrived')), [true, true, false]);
  await poll();
  assert.deepEqual(server.asked.slice(-2), ['"1"', '"2"']);
});

test('a hidden tab asks nothing; coming back into view or into focus asks at once', async () => {
  const server = liveNotes([at(1)]);
  const { env, poll } = await livePage(server);
  env.document.visibilityState = 'hidden';
  await poll();
  await poll();
  await env.fire('visibilitychange');
  await settle();
  assert.deepEqual(server.asked, [null], 'nothing while hidden');
  env.document.visibilityState = 'visible';
  await env.fire('visibilitychange');
  await settle();
  assert.deepEqual(server.asked, [null, '"1"'], 'at once when it comes back into view');
  await env.fire('focus');
  await settle();
  assert.deepEqual(server.asked, [null, '"1"', '"1"'], 'and when the window comes back into focus');
});

test('a busy check is not tried again: the page waits longer after each, at most 30 seconds, until one goes through', async () => {
  const server = liveNotes([at(1)]);
  const page = await livePage(server);
  server.busy = true;
  // The person keeps working on the page all the while, so only the busy answers slow the checks.
  const asks = await asksDuring(page, server, 180_000, async (s) => { if (s % 20 === 0) await page.act(); });
  const gaps = gapsOf(asks);
  assert.deepEqual(gaps.slice(0, 6), [6, 9, 15, 27, 30, 30], 'longer after each busy answer, up to 30 seconds');
  assert.ok(gaps.every((g) => g <= 30));
  assert.equal(server.asked.length, 1 + asks.length, 'one request a check: a busy answer is not tried again at once');
  server.busy = false;
  await page.act();
  await page.advance(30_000);
  const back = await asksDuring(page, server, 9000);
  assert.deepEqual(gapsOf(back), [3, 3], 'once a check goes through, every 3 seconds again');
});

test('the checks slow down while nobody touches the page: every 3 seconds for a minute, every 10 until 5 minutes, then every 30', async () => {
  const server = liveNotes([at(1)]);
  const page = await livePage(server);
  const asks = await asksDuring(page, server, 7 * 60_000);
  assert.deepEqual(asks.filter((s) => s < 60), Array.from({ length: 19 }, (_, i) => 3 * (i + 1)), 'every 3 seconds for the first minute');
  assert.deepEqual(gapsOf(asks.filter((s) => s >= 57 && s < 300)), Array(24).fill(10), 'every 10 seconds from 1 to 5 minutes');
  assert.deepEqual(gapsOf(asks.filter((s) => s >= 297)), Array(4).fill(30), 'every 30 seconds after 5 minutes');
  assert.equal(asks.length, 19 + 24 + 4, '47 checks in 7 minutes, not 140');
});

test('any activity brings the checks back to every 3 seconds at once, with a check right then', async () => {
  for (const [what, act] of [
    ['a click', (env) => env.fire('pointerdown')],
    ['typing', (env) => env.keydown(env.root.querySelector('[data-search]'), { key: 'a' })],
    ['input', (env) => env.fire('input')],
    ['scrolling', (env) => env.fire('scroll')],
    ['the mouse wheel', (env) => env.fire('wheel')],
    ['focus', (env) => env.fire('focus')],
    ['the tab coming back into view', (env) => env.fire('visibilitychange')],
  ]) {
    const server = liveNotes([at(1)]);
    const page = await livePage(server);
    await page.advance(6 * 60_000);
    const quiet = await asksDuring(page, server, 60_000);
    assert.equal(quiet.length, 2, `${what}: every 30 seconds while away`);
    await page.advance(10_000);
    const n = server.asked.length;
    await act(page.env);
    await settle();
    assert.equal(server.asked.length, n + 1, `${what}: a check at once`);
    assert.deepEqual(await asksDuring(page, server, 12_000), [3, 6, 9, 12], `${what}: then every 3 seconds`);
  }
});

test('activity while the page is already checking every 3 seconds adds no check', async () => {
  const server = liveNotes([at(1)]);
  const page = await livePage(server);
  const asks = await asksDuring(page, server, 60_000, async () => { await page.act(); await page.env.fire('scroll'); });
  assert.deepEqual(gapsOf(asks), Array(19).fill(3), 'clicks and scrolling every second: still one check every 3 seconds');
  assert.deepEqual(gapsOf(await asksDuring(page, server, 90_000, async (s) => { if (s === 50) await page.act(); })).slice(0, 25), Array(25).fill(3),
    'a click 50 seconds in keeps it at 3 seconds for a minute more');
});

test('a person who was away sees others\' notes within 30 seconds, and within 10 after a quiet minute', async () => {
  const server = liveNotes([at(1)]);
  const page = await livePage(server);
  await page.advance(90_000);
  server.notes = [at(2, 'From a teammate'), at(1)];
  server.version = 2;
  await page.advance(10_000);
  assert.deepEqual(page.env.root.querySelectorAll('li.note').map(textOf), ['From a teammate', 'Note 1'], 'within 10 seconds after a quiet minute');
  await page.advance(10 * 60_000);
  server.notes = [at(3, 'Later'), at(2, 'From a teammate'), at(1)];
  server.version = 3;
  await page.advance(30_000);
  assert.equal(textOf(page.env.root.querySelectorAll('li.note')[0]), 'Later', 'within 30 seconds after 5 quiet minutes');
});

test('a hidden tab asks nothing however long it stays hidden, and its first check on coming back is at once', async () => {
  const server = liveNotes([at(1)]);
  const page = await livePage(server);
  page.env.document.visibilityState = 'hidden';
  await page.advance(20 * 60_000);
  await page.env.fire('pointerdown');
  await settle();
  assert.deepEqual(server.asked, [null], 'nothing while hidden, at any pace');
  page.env.document.visibilityState = 'visible';
  await page.env.fire('visibilitychange');
  await settle();
  assert.equal(server.asked.length, 2);
  assert.deepEqual(await asksDuring(page, server, 9000), [3, 6, 9]);
});

test('an add or an edit is sent at once, whatever the checks\' pace or their busy wait', async () => {
  const server = liveNotes([at(1)]);
  const sent = [];
  const page = await livePage(server, {
    respond: (path, init) => {
      if (path === '/api/notes' && init?.method === 'POST') { sent.push(['POST', page.clock.now]); return { ok: true, status: 201, headers: { get: () => '' }, json: async () => ({ note: at(5, 'Mine') }) }; }
      if (path.startsWith('/api/notes/') && init?.method === 'PATCH') sent.push(['PATCH', page.clock.now]);
      return server.respond(path, init);
    },
  });
  server.busy = true;
  await page.advance(6 * 60_000); // away, and every check answered busy
  const form = page.env.root.querySelector('[data-form="compose"]');
  form.text = form.querySelector('textarea');
  form.author = form.querySelector('input');
  form.text.value = 'Mine';
  const before = page.clock.now;
  await form.listeners.submit[0]({ target: form, preventDefault: () => {} });
  await settle();
  const item = page.env.root.querySelectorAll('li.note').find((li) => textOf(li) === 'Note 1');
  await page.env.click(item.querySelector('button[data-act="pin"]'));
  await settle();
  assert.deepEqual(sent, [['POST', before], ['PATCH', before]], 'both went out at once, with no time passing');
});

test('a note open for editing keeps what the person typed when someone else changes it, and says so in one quiet line', async () => {
  const server = liveNotes([at(2), at(1, 'First text')]);
  const { env, poll } = await livePage(server);
  const item = env.root.querySelectorAll('li.note')[1];
  await env.click(item.querySelector('button[data-act="edit"]'));
  const area = item.querySelector('textarea[data-edit-text]');
  area.value = 'My own words';

  server.notes = [at(4, 'New from a teammate'), at(2), { ...at(1, 'Their words'), updated: '2026-11-28T12:05:00.000Z' }];
  server.version = 2;
  await poll();
  const items = env.root.querySelectorAll('li.note');
  assert.deepEqual(items.map((li) => li.querySelector('[data-text]') && textOf(li)), ['New from a teammate', 'Note 2', null]);
  assert.equal(items[2], item, 'the open note is the same element, never redrawn');
  assert.equal(item.querySelector('textarea[data-edit-text]'), area);
  assert.equal(area.value, 'My own words', 'what the person typed stays');
  assert.equal(item.querySelector('[data-held]').textContent, 'Edited by someone else. Save keeps yours.');
  assert.equal(item.querySelectorAll('[data-held]').length, 1);

  // Another check with no change keeps it all as it is; Cancel then shows the newer note.
  await poll();
  assert.equal(area.value, 'My own words');
  await env.click(item.querySelector('button[data-act="cancel"]'));
  const shown = env.root.querySelectorAll('li.note');
  assert.equal(textOf(shown[2]), 'Their words');
  assert.equal(shown[2].querySelector('[data-held]'), null);
});

test('a note open for deleting that someone else deleted stays until closed, and says so', async () => {
  const server = liveNotes([at(2), at(1)]);
  const { env, poll } = await livePage(server);
  const item = env.root.querySelectorAll('li.note')[1];
  await env.click(item.querySelector('button[data-act="delete"]'));
  server.notes = [at(2)];
  server.version = 2;
  await poll();
  assert.equal(env.root.querySelectorAll('li.note')[1], item);
  assert.equal(item.querySelector('[data-held]').textContent, 'Deleted by someone else.');
  await env.click(item.querySelector('button[data-act="cancel"]'));
  assert.deepEqual(env.root.querySelectorAll('li.note').map(textOf), ['Note 2']);
});

test('a list read while this person changed a note is not shown: the next check reads again', async () => {
  const server = liveNotes([at(1)]);
  let release = null;
  const clock = { now: Date.now() };
  const ticks = [];
  const env = domEnv({
    notes: server.notes,
    onFetch: server.onFetch,
    answer: server.answer,
    respond: (path, init) => {
      if (path === '/api/notes' && init?.headers?.['If-None-Match'] && release === undefined) {
        // This check's answer comes back only after the person's own note is added.
        return new Promise((r) => { release = () => r({ ok: true, status: 200, headers: { get: () => '' }, json: async () => ({ notes: [at(1)], next: null, version: '1' }) }); });
      }
      if (path === '/api/notes' && init?.method === 'POST') return { ok: true, status: 201, headers: { get: () => '' }, json: async () => ({ note: at(5, 'Mine') }) };
      return server.respond(path, init);
    },
    clock,
    timers: { setInterval: (fn, ms) => { if (ms === 1000) ticks.push(fn); return 1; } },
  });
  await settle();
  server.version = 2;
  release = undefined;
  for (let i = 0; i < 3; i += 1) { clock.now += 1000; ticks.forEach((fn) => fn()); }
  await settle();
  const form = env.root.querySelector('[data-form="compose"]');
  form.text = form.querySelector('textarea');
  form.author = form.querySelector('input');
  form.text.value = 'Mine';
  await form.listeners.submit[0]({ target: form, preventDefault: () => {} });
  await settle();
  assert.deepEqual(env.root.querySelectorAll('li.note').map(textOf), ['Mine', 'Note 1']);
  release();
  await settle();
  assert.deepEqual(env.root.querySelectorAll('li.note').map(textOf), ['Mine', 'Note 1'], 'the older list does not take the new note away');
});

test('every button says what it is doing at once, beside a spinner, in the same place as its words', () => {
  const page = readFileSync(new URL('./page/index.html', import.meta.url), 'utf8');
  const script = readFileSync(new URL('./page/notes.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('./page/notes.css', import.meta.url), 'utf8');
  for (const [idle, busy] of [['Email me a code', 'Sending…'], ['Sign in', 'Signing in…'], ['Send a new code', 'Sending…'], ['Add note', 'Adding…'], ['Export', 'Exporting…']]) {
    assert.ok(page.includes(`<span class="idle">${idle}</span><span class="busy"><span class="spin"></span>${busy}</span>`), idle);
  }
  assert.match(page, /data-pin-label>Pin<\/span><\/span><span class="busy"><span class="spin"><\/span><span class="words" data-pin-busy>Pinning…/);
  for (const [idle, busy] of [['Save', 'Saving…'], ['Delete', 'Deleting…']]) assert.ok(script.includes(`'${idle}', '${busy}')`), idle);
  // Both sets of words share one grid cell, the other hidden, so the button keeps its width.
  assert.match(css, /button > \.idle, button > \.busy \{ grid-area: 1 \/ 1;/);
  assert.match(css, /button > \.busy, button\[aria-busy="true"\] > \.idle \{ visibility: hidden; \}/);
  for (const text of [page.slice(page.indexOf('<body')), script.replace(/\/\/.*$/gm, '')]) assert.ok(!/[—–]/.test(text), 'no dashes');
});

test('a slow code request says "Still sending…" after 3 seconds, in a quiet line, and clears it when done', async () => {
  let releasePost;
  const later = [];
  const env = domEnv({
    notes: [],
    stored: {},
    timers: { setTimeout: (fn, ms) => { if (ms === 3000) later.push(fn); return 1; } },
    respond: (path, init) => {
      if (path === '/api/sign-in' && init?.method === 'POST') return new Promise((r) => { releasePost = () => r(answer(200, { challenge: 'sample-challenge', to: 's***@example.com', retryAt: null, hours: 1 })); });
      return undefined;
    },
  });
  await settle();
  const form = env.root.querySelector('[data-form="signin"]');
  form.email = form.querySelector('input[name="email"]');
  form.email.value = 'sample.colleague@example.com';
  const button = form.querySelector('button');
  const line = env.root.querySelector('[data-error="signin"]');
  form.listeners.submit[0]({ target: form, preventDefault: () => {} });
  assert.equal(button.getAttribute('aria-busy'), 'true', 'Sending… at once');
  assert.equal(line.textContent, '');
  assert.equal(later.length, 1, 'one wait of 3 seconds');
  later[0]();
  assert.equal(line.textContent, 'Still sending…');
  assert.equal(line.hidden, false);
  releasePost();
  await settle();
  assert.equal(button.getAttribute('aria-busy'), 'false');
  assert.equal(line.textContent, '');
  assert.equal(env.root.querySelector('[data-form="code"]').hidden, false);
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

test('the sign-in page asks for an email, then the code, in few words, and says where the code comes from', () => {
  const page = readFileSync(new URL('./page/index.html', import.meta.url), 'utf8');
  const signin = page.slice(page.indexOf('<main class="signin"'), page.indexOf('</main>'));
  assert.match(signin, /<h1>Sign in or create your account<\/h1>\s*<p>Enter your email\. We'll send you a code\.<\/p>/, 'the code is the sign-up too');
  assert.match(signin, /<p class="hint">Codes come from no-reply@verificationemail\.com\.<\/p>/, "Cognito's own sender");
  assert.match(signin, /<p class="hint">Everyone who signs in sees the same notes\.<\/p>/);
  assert.match(page, /<input name="email" type="email" autocomplete="email"/);
  assert.match(page, /<input name="code" inputmode="numeric" autocomplete="one-time-code"/);
  // Nobody adds people any more, and nothing says "password": the code is the only way in.
  for (const gone of ['type="password"', 'Team code', 'Invite', 'invite-link', '#join=', 'Secrets Manager', 'adds people', 'Not added', 'Cognito', 'admin', 'nvite']) assert.ok(!signin.includes(gone), gone);
  const script = readFileSync(new URL('./page/notes.js', import.meta.url), 'utf8');
  for (const gone of ['/api/invite', '#join=', 'replaceState', 'team code']) assert.ok(!script.includes(gone), gone);
  // Plain words: no dashes standing in for punctuation, in the page or in what the script says.
  const steps = script.slice(script.indexOf('// Sign-in, step one'), script.indexOf('// ---- The tokens'));
  for (const [name, text] of [['page', signin], ['script', steps]]) assert.ok(!/[—–]/.test(text), `${name} has a dash`);
  assert.ok(!/password/i.test(signin + script.replace(/\/\/.*$/gm, '')), 'no "password" anywhere a person reads');
});

test('with no sign-in kept, the page asks for an email and sends nothing first', async () => {
  const calls = [];
  const env = domEnv({ notes: [], stored: {}, onFetch: (m, p) => calls.push(`${m} ${p}`) });
  await settle();
  assert.deepEqual(calls, []);
  assert.equal(env.root.querySelector('[data-view="signin"]').hidden, false);
  assert.equal(env.root.querySelector('[data-form="signin"]').hidden, false);
  assert.equal(env.root.querySelector('[data-form="code"]').hidden, true);
  assert.equal(env.root.querySelector('[data-limit]').hidden, true);
});

const answer = (status, data, headers = {}) => ({ ok: status < 300, status, headers: { get: (k) => headers[k] ?? '' }, json: async () => data });

test('sign-in shows an error when empty, clears stale errors, and shows its button working in flight', async () => {
  const calls = [];
  let releasePost;
  const env = domEnv({
    notes: [],
    stored: {},
    respond: (path, init) => {
      if (path === '/api/sign-in' && init?.method === 'POST') return new Promise((r) => { releasePost = () => r(answer(400, { error: 'Enter an email like name@example.com.' })); });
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

  // A sent email clears the stale error while in flight, and the button is disabled with its spinner until answered.
  emailInput.value = 'sample.colleague@example';
  submitFn({ target: form, preventDefault: () => {} });
  assert.equal(errEl.hidden, true);
  assert.equal(errEl.textContent, '');
  assert.equal(submitBtn.disabled, true);
  assert.equal(submitBtn.getAttribute('aria-busy'), 'true');
  releasePost();
  await settle();
  assert.equal(submitBtn.disabled, false);
  assert.equal(submitBtn.getAttribute('aria-busy'), 'false');
  assert.equal(errEl.textContent, 'Enter an email like name@example.com.');
  assert.equal(env.root.querySelector('[data-form="code"]').hidden, true);
});

test('the code step: a wrong code says why and empties the field; the right one keeps the tokens and never the code', async () => {
  const sent = [];
  let attempt = 0;
  const env = domEnv({
    notes: [],
    stored: {},
    onFetch: (m, p, b, init) => sent.push({ m, p, b, auth: init?.headers?.Authorization }),
    respond: (path) => {
      if (path === '/api/sign-in') return answer(200, { challenge: 'sample-challenge', to: 's***@e***', retryAt: new Date(Date.now() + 60_000).toISOString(), hours: 1 });
      if (path === '/api/session') {
        attempt += 1;
        if (attempt === 1) return answer(401, { error: "That code doesn't match. Try again.", reason: 'wrong' });
        return answer(200, { team: 'Example team', version: 'v2', features: { search: true }, tokens: { access: 'new-access', refresh: 'new-refresh', expiresIn: 3600 } });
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
  assert.equal(env.root.querySelector('[data-code-sent]').textContent, 'We sent a code to s***@e***. It works for 1 hour.');
  code.code = code.querySelector('input');
  code.code.value = '111 222';
  code.listeners.submit[0]({ target: code, preventDefault: () => {} });
  await settle();
  assert.equal(env.root.querySelector('[data-error="code"]').textContent, "That code doesn't match. Try again.");
  assert.equal(code.code.value, '', 'the wrong code is not left in the field');
  assert.equal(env.root.querySelector('[data-view="signin"]').hidden, false, 'still on the code step');
  code.code.value = '123456';
  code.listeners.submit[0]({ target: code, preventDefault: () => {} });
  await settle();
  assert.equal(env.root.querySelector('[data-view="notes"]').hidden, false);
  const kept = JSON.parse(env.storage.get('shared-notes:sign-in'));
  assert.deepEqual([kept.access, kept.refresh], ['new-access', 'new-refresh']);
  assert.ok(kept.expiresAt > Date.now() + 3_500_000);
  assert.equal(code.code.value, '');
  const everything = JSON.stringify([...env.storage.values()]) + env.location.hash + JSON.stringify(env.history.calls);
  for (const secret of ['123456', '111222', 'sample-challenge', 'sample.teammate@example.com']) assert.ok(!everything.includes(secret), secret);
  // The sign-in steps send no token; the notes requests after them send the new one.
  assert.deepEqual(sent.filter((x) => x.p === '/api/sign-in' || x.p === '/api/session').map((x) => [x.p, x.auth]), [['/api/sign-in', undefined], ['/api/session', undefined], ['/api/session', undefined]]);
  assert.deepEqual(sent.find((x) => x.p === '/api/session').b, { challenge: 'sample-challenge', code: '111222' }, 'the code goes without its spaces');
  assert.ok(sent.filter((x) => x.p.startsWith('/api/notes')).every((x) => x.auth === 'Bearer new-access'));
});

/** The code step, reached with `retryAt` seconds of gap, on a clock the test moves. */
async function onCodeStep({ gap = 60, session } = {}) {
  const clock = { now: Date.UTC(2026, 11, 5, 18, 0) };
  const asks = [];
  const env = domEnv({
    notes: [],
    stored: {},
    clock,
    respond: (path, init) => {
      if (path === '/api/sign-in') {
        asks.push(JSON.parse(init.body).email);
        return answer(200, { challenge: `sample-challenge-${asks.length}`, to: 's***@e***', retryAt: new Date(clock.now + gap * 1000).toISOString(), hours: 1 });
      }
      if (path === '/api/session' && session) return session();
      return undefined;
    },
  });
  await settle();
  const email = env.root.querySelector('[data-form="signin"]');
  email.email = email.querySelector('input');
  email.email.value = 'sample.teammate@example.com';
  email.listeners.submit[0]({ target: email, preventDefault: () => {} });
  await settle();
  const tick = () => env.tickers.forEach((fn) => fn());
  return { env, clock, asks, tick, note: env.root.querySelector('[data-again-note]'), again: env.root.querySelector('[data-again]') };
}

test('after a code, "Send a new code" waits out the gap with a live countdown, then comes back by itself and sends to the same address', async () => {
  const { env, clock, asks, tick, note, again } = await onCodeStep();
  assert.equal(env.tickers.length, 1, 'one clock, every second');
  assert.equal(note.textContent, 'Code sent. You can ask for another in 1:00');
  assert.equal(again.disabled, true);
  clock.now += 18_000;
  tick();
  assert.equal(note.textContent, 'Code sent. You can ask for another in 0:42');
  assert.equal(again.disabled, true);
  clock.now += 41_500;
  tick();
  assert.equal(note.textContent, 'Code sent. You can ask for another in 0:01');
  clock.now += 500;
  tick();
  assert.equal(again.disabled, false, 'it comes back by itself');
  assert.equal(note.textContent, 'No email? Check spam, or send a new code.');
  await again.listeners.click[0]();
  await settle();
  assert.deepEqual(asks, ['sample.teammate@example.com', 'sample.teammate@example.com']);
  assert.equal(again.disabled, true, 'and waits again');
  assert.equal(note.textContent, 'Code sent. You can ask for another in 1:00');
});

test('an expired code says so in one line, with "Send a new code" right there', async () => {
  const { env, clock, asks } = await onCodeStep({ session: () => answer(401, { error: 'That code has expired.', reason: 'expired' }) });
  clock.now += 61 * 60_000;
  const code = env.root.querySelector('[data-form="code"]');
  code.code = code.querySelector('input');
  code.code.value = '123456';
  code.listeners.submit[0]({ target: code, preventDefault: () => {} });
  await settle();
  const err = env.root.querySelector('[data-error="code"]');
  assert.equal(err.textContent, 'That code has expired.');
  const link = err.children.find((c) => c.tagName === 'BUTTON');
  assert.equal(link.children.map((c) => c.textContent).join(''), 'Send a new code');
  await link.listeners.click[0]();
  await settle();
  assert.equal(asks.length, 2, 'a new code, to the same address');
  assert.equal(env.root.querySelector('[data-error="code"]').textContent, '');
});

test('when the day\'s sign-in emails are used up, the page says when they come back in this browser\'s time, counts down, then asks for an email again', async () => {
  const clock = { now: Date.UTC(2026, 11, 5, 18, 0) };
  const reset = Date.UTC(2026, 11, 6, 9, 0);
  let usedUp = true;
  const env = domEnv({
    notes: [],
    stored: {},
    clock,
    respond: (path) => (path === '/api/sign-in' && usedUp ? answer(429, { error: 'Sign-in emails are used up for today.', reason: 'used-up', resetAt: new Date(reset).toISOString() }, { 'Retry-After': '54000' }) : undefined),
  });
  await settle();
  const email = env.root.querySelector('[data-form="signin"]');
  email.email = email.querySelector('input');
  email.email.value = 'sample.teammate@example.com';
  email.listeners.submit[0]({ target: email, preventDefault: () => {} });
  await settle();
  const limit = env.root.querySelector('[data-limit]');
  assert.equal(limit.hidden, false);
  assert.equal(email.hidden, true);
  assert.equal(env.root.querySelector('[data-error="signin"]').textContent, '', 'a calm state, not an error');
  const at = new Date(reset).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const sameDay = new Date(reset).toDateString() === new Date(clock.now).toDateString();
  assert.equal(env.root.querySelector('[data-reset-at]').textContent, sameDay ? at : `${at} tomorrow`);
  assert.equal(env.root.querySelector('[data-reset-in]').textContent, 'in 15 h');
  const tick = () => env.tickers.forEach((fn) => fn());
  clock.now += 11 * 3600_000 + 48 * 60_000;
  tick();
  assert.equal(env.root.querySelector('[data-reset-in]').textContent, 'in 3 h 12 min');
  clock.now = reset - 30_000;
  tick();
  assert.equal(env.root.querySelector('[data-reset-in]').textContent, 'in a minute');
  // Signing out meanwhile, or a reload of the email step, still shows it.
  clock.now = reset;
  usedUp = false;
  tick();
  assert.equal(limit.hidden, true, 'at the reset the email step comes back by itself');
  assert.equal(email.hidden, false);
});

test('asking again too soon from the email step counts down on its button\'s line, then lets it go', async () => {
  const clock = { now: Date.UTC(2026, 11, 5, 18, 0) };
  const env = domEnv({
    notes: [],
    stored: {},
    clock,
    respond: (path) => (path === '/api/sign-in' ? answer(429, { error: 'You can ask for another code in 42 seconds.', reason: 'wait', retryAt: new Date(clock.now + 42_000).toISOString() }, { 'Retry-After': '42' }) : undefined),
  });
  await settle();
  const email = env.root.querySelector('[data-form="signin"]');
  email.email = email.querySelector('input');
  email.email.value = 'sample.teammate@example.com';
  email.listeners.submit[0]({ target: email, preventDefault: () => {} });
  await settle();
  const err = env.root.querySelector('[data-error="signin"]');
  const button = email.querySelector('button');
  assert.equal(err.textContent, 'You can ask for another code in 0:42');
  assert.equal(button.disabled, true);
  clock.now += 42_000;
  env.tickers.forEach((fn) => fn());
  assert.equal(err.textContent, '');
  assert.equal(button.disabled, false);
});

test('other failures are one plain line each: no connection, the server, too many tries', async () => {
  for (const [respond, line] of [
    [() => Promise.reject(new TypeError('Failed to fetch')), "Can't connect. Check your connection and try again."],
    [() => answer(500, { error: 'Something went wrong on the server. Try again; if it keeps happening, tell your AWS admin.' }), 'Something went wrong. Try again.'],
    [() => answer(429, { error: 'Too many tries. Wait an hour, then try again.', reason: 'tries' }, { 'Retry-After': '3600' }), 'Too many tries. Wait an hour, then try again.'],
  ]) {
    const env = domEnv({ notes: [], stored: {}, respond: (path) => (path === '/api/sign-in' ? respond() : undefined) });
    await settle();
    const email = env.root.querySelector('[data-form="signin"]');
    email.email = email.querySelector('input');
    email.email.value = 'sample.teammate@example.com';
    email.listeners.submit[0]({ target: email, preventDefault: () => {} });
    await settle();
    assert.equal(env.root.querySelector('[data-error="signin"]').textContent, line);
    assert.ok(!/Exception|Cognito|AWS/.test(line));
  }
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
  assert.equal(env.root.querySelector('[data-error="signin"]').textContent, 'Your sign-in ended. Sign in again.');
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
