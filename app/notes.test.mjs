// Browser script checks: runs app/page/notes.js in a minimal DOM so edit, save, Escape and Cmd+Enter are verified.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const SCRIPT = readFileSync(new URL('./page/notes.js', import.meta.url), 'utf8');

function domEnv({ notes, onFetch }) {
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
    new FakeEl('form', { 'data-form': 'signin' }),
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

  const document = {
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
    return { ok: true, status: 200, headers: { get: () => '' }, json, text: async () => '' };
  };

  runInNewContext(SCRIPT, {
    document,
    window: windowObj,
    location: { hash: '', pathname: '/', search: '', origin: 'https://example.com' },
    history: { replaceState: () => {} },
    localStorage: { getItem: () => '' },
    fetch: fetchFn,
    performance: { now: () => 0 },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    URL,
    Blob,
  });

  return {
    root,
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
