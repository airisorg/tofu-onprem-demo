// The notes page: sign in with an emailed code, then list, add, edit, pin, delete, search (v2) and export notes. It
// talks only to its own server (/api/...) and builds every element with textContent. After sign-in it keeps Cognito's
// access and refresh tokens in this browser's storage, which only this page's one script can read (the content policy
// lets nothing else run), and sends the access token with each request. The code itself is kept nowhere: not in
// storage, not in the address, and not in the field once it has been used.
//
// While the tab is in view, the page asks whether any note changed, naming the version it has; the answer is an empty
// 304 until one has, so other people's notes and edits show within seconds at almost no cost. It asks every 3 seconds
// while the person is active, and less often once they have been away a while (see pace()).
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const NAME_KEY = 'shared-notes:name';
  const SIGN_IN_KEY = 'shared-notes:sign-in'; // { access, refresh, expiresAt }: the tokens, never the code
  const RENEW_EARLY_MS = 60_000; // a token this close to expiring is renewed before it is sent
  const CHECK_MS = 3000; // how often a page in view asks whether any note changed, while the person is active
  const QUIET_MS = 60_000; // after this long with no input, click, scrolling or focus, it asks every QUIET_CHECK_MS
  const QUIET_CHECK_MS = 10_000;
  const AWAY_MS = 300_000; // and after this long, every AWAY_CHECK_MS
  const AWAY_CHECK_MS = 30_000;
  const CHECK_MOST_MS = 30_000; // the longest it waits between two asks, after busy answers
  const PULSE_MS = 1000; // how often the page's clock ticks (tick()), which looks whether an ask is due
  const SLOW_MS = 3000; // a button still working after this long says so in a quiet line
  const MAX_TEXT = 4000;
  const MAX_SHOWN = 500; // notes the page holds; export has them all
  const BUSY = 'The notes are busy. Try again in a moment.';

  const state = { notes: [], more: false, session: null, tokens: null, step: null, query: '', busy: new Set(), trace: [] };
  // The live check: the notes' version this page shows (null until the first list), whether an ask is out, how many
  // asks' worth of time to wait after a busy answer and until when, when it last asked, when the person last did
  // something here, this person's own changes so far (a list read while one was made may lack it, so it is not shown),
  // and the notes that just arrived from others, marked for a moment.
  const live = { version: null, checking: false, backoff: 0, waitUntil: 0, askedAt: 0, activeAt: Date.now(), writes: 0, arrived: new Set() };
  // A note open for editing, or asking "Delete this note for everyone?", stays as the person opened it while others
  // change it: the newer copy waits here (null once someone deleted it) until they close it.
  const held = new Map();
  // Sign-in's clocks, each a time in ms or 0: when this address may ask for another code (on the code step, and on the
  // email step after a refusal), and when the day's sign-in emails come back.
  const clocks = { again: 0, emailWait: 0, reset: 0 };

  // ---- Talking to the server ---------------------------------------------------------------------------------------

  class Problem extends Error {
    constructor(status, message, data = {}) { super(message); this.status = status; this.data = data ?? {}; }
  }

  // What each request does, in words, for the panel's list of recent requests.
  function describe(method, path, body, etag) {
    if (etag) return 'Check for changes';
    if (path === '/api/sign-in') return 'Email a sign-in code';
    if (path === '/api/session') return { POST: 'Sign in with the code', GET: 'Check sign-in' }[method];
    if (path === '/api/session/refresh') return 'Renew sign-in';
    if (path === '/api/sign-out') return 'Sign out';
    if (path === '/api/notes') return method === 'POST' ? 'Add a note' : 'Load notes';
    if (path.startsWith('/api/notes/')) {
      if (method === 'DELETE') return 'Delete a note';
      return body && 'pinned' in body ? (body.pinned ? 'Pin a note' : 'Unpin a note') : 'Edit a note';
    }
    return { '/api/where': 'Read where it runs', '/api/export': 'Export notes' }[path.split('?')[0]] ?? path;
  }

  // The sign-in steps themselves carry no token; every other request needs one.
  const OPEN = new Set(['POST /api/sign-in', 'POST /api/session', 'POST /api/session/refresh', 'POST /api/sign-out']);

  // `etag` asks only whether the notes changed since that version: the answer is { unchanged: true } while not.
  async function api(method, path, body, { tries = 3, renewed = false, etag = null } = {}) {
    const signed = !OPEN.has(`${method} ${path.split('?')[0]}`);
    if (signed && state.tokens && Date.now() > state.tokens.expiresAt - RENEW_EARLY_MS) await renew();
    for (let attempt = 0; ; attempt += 1) {
      const started = performance.now();
      let res;
      try {
        res = await fetch(path, {
          method,
          headers: {
            ...(body ? { 'Content-Type': 'application/json' } : {}),
            ...(signed && state.tokens ? { Authorization: `Bearer ${state.tokens.access}` } : {}),
            ...(etag ? { 'If-None-Match': etag } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          credentials: 'omit',
          cache: 'no-store',
        });
      } catch {
        throw new Problem(0, "Can't reach your notes. Check your connection, then try again.");
      }
      record(describe(method, path, body, etag), res, performance.now() - started);
      // An access token that has expired, or was refused, is renewed once with the refresh token, and the request
      // sent again.
      if (res.status === 401 && signed && !renewed && state.tokens?.refresh && await renew()) return api(method, path, body, { tries, renewed: true, etag });
      // Busy (AWS throttled a request): wait a moment and try again. An answer that asks for a long wait (too many wrong
      // codes) is shown instead.
      const wait = Number(res.headers.get('Retry-After')) || 0;
      if ((res.status === 429 || res.status === 503) && wait <= 2 && attempt < tries - 1) {
        await sleep(wait ? wait * 1000 : Math.min(400 * 3 ** attempt, 4000));
        continue;
      }
      if (res.status === 304) return { unchanged: true };
      if (res.status === 204) return null;
      if (res.ok) return res.json();
      const data = await res.json().catch(() => null);
      if (res.status === 401 && signed) {
        forget();
        showSignIn('Your sign-in ended. Sign in again.');
      }
      // AWS answers 429 itself, without the app's words, when requests come faster than the API's throttle lets through.
      const busy = res.status === 429 || res.status === 503;
      throw new Problem(res.status, data?.error ?? (busy ? BUSY : 'Something went wrong. Try again.'), data);
    }
  }

  // ---- Recent requests (the AWS panel) ------------------------------------------------------------------------------

  // Checks in a row that found no change share one line, which counts them, so they never push the others out.
  function record(what, res, roundTripMs) {
    const timing = {};
    for (const part of (res.headers.get('Server-Timing') ?? '').split(',')) {
      const m = /^\s*([a-z]+);dur=([0-9.]+)/.exec(part);
      if (m) timing[m[1]] = Number(m[2]);
    }
    const server = Object.values(timing).reduce((a, b) => a + b, 0);
    const top = state.trace[0];
    if (res.status === 304 && top?.status === 304 && top.what === what) {
      Object.assign(top, { timing, server, roundTripMs, at: new Date(), times: top.times + 1, fresh: false });
    } else {
      state.trace.unshift({ what, status: res.status, timing, server, roundTripMs, at: new Date(), times: 1, fresh: true });
      state.trace.length = Math.min(state.trace.length, 8);
    }
    renderTrace();
  }

  function renderTrace() {
    const list = $('[data-trace]');
    list.replaceChildren(...state.trace.map((t, i) => {
      const parts = [];
      if (t.timing.dynamodb !== undefined) parts.push(`DynamoDB ${ms(t.timing.dynamodb)}`);
      if (t.timing.cognito !== undefined) parts.push(`Cognito ${ms(t.timing.cognito)}`);
      if (t.timing.app !== undefined) parts.push(`server ${ms(t.server)}`);
      // The first check on a fresh browser answers 401: an expected "not signed in yet", not a failure.
      const signedOut = t.what === 'Check sign-in' && t.status === 401;
      if (signedOut) parts.unshift('not signed in yet');
      if (t.status === 304) parts.unshift(t.times > 1 ? `no change, ${t.times} times` : 'no change');
      const li = el('li', { class: `${t.status >= 400 && !signedOut ? 'bad' : ''} ${i === 0 && t.fresh ? 'fresh' : ''}`.trim() },
        el('b', {}, t.what),
        el('span', { class: 'ms', title: 'Round trip from this browser' }, ms(t.roundTripMs)),
        el('small', {}, `${t.status} · ${parts.join(' · ') || 'no server timing'}`));
      return li;
    }));
    setTimeout(() => $('.fresh', list)?.classList.remove('fresh'), 50);
  }

  const ms = (n) => `${n < 10 ? n.toFixed(1) : Math.round(n)} ms`;

  // ---- Building elements --------------------------------------------------------------------------------------------

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null && !(k === 'class' && v === '')) node.setAttribute(k, v);
    node.append(...children.filter((c) => c !== null && c !== undefined));
    return node;
  }

  /** Text with each match of the search wrapped in <mark>, as text nodes: nothing in a note is read as HTML. */
  function highlighted(text, query) {
    const lower = text.toLowerCase();
    // A few letters change length when lowercased; then the places would not line up, so nothing is marked.
    if (!query || lower.length !== text.length) return [document.createTextNode(text)];
    const out = [];
    let at = 0;
    for (let i = lower.indexOf(query); i !== -1; i = lower.indexOf(query, at)) {
      out.push(document.createTextNode(text.slice(at, i)), el('mark', {}, text.slice(i, i + query.length)));
      at = i + query.length;
    }
    out.push(document.createTextNode(text.slice(at)));
    return out;
  }

  function when(iso) {
    const d = new Date(iso);
    const s = (Date.now() - d.getTime()) / 1000;
    if (s < 45) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
  }

  // ---- Views --------------------------------------------------------------------------------------------------------

  function show(view) {
    for (const v of $$('[data-view]')) v.hidden = v.dataset.view !== view;
  }

  // Sign-in, step one: the email form. Step two (showCode) is the code form, and the day's emails used up (showLimit)
  // a third, all in the same card.
  function showStep(which) {
    for (const [name, sel] of [['signin', '[data-form="signin"]'], ['code', '[data-form="code"]'], ['limit', '[data-limit]']]) {
      const node = $(sel);
      if (node) node.hidden = name !== which;
    }
  }

  function showSignIn(message = '') {
    state.session = null;
    const email = state.step?.email ?? '';
    state.step = null;
    clocks.again = 0;
    show('signin');
    if (clocks.reset > Date.now()) return showLimit();
    showStep('signin');
    const input = $('[data-form="signin"] input');
    if (email && !input.value) input.value = email;
    showError('signin', message);
    showError('code', '');
    input.focus();
  }

  function showCode(to, hours) {
    showStep('code');
    const form = $('[data-form="code"]');
    $('[data-code-sent]').textContent = `We sent a code to ${to}. It works for ${hours === 1 || !hours ? '1 hour' : `${hours} hours`}.`;
    showError('code', '');
    $('input', form).value = '';
    $('input', form).focus();
    tick();
  }

  // The day's sign-in emails are used up: when they come back, in this browser's own time, counting down. At zero the
  // email step comes back by itself.
  function showLimit() {
    show('signin');
    showStep('limit');
    tick();
  }

  // One line under a field. It keeps its height empty, so nothing moves when a message appears. `action` adds a
  // button after the words: [label, what it does]. A `quiet` line (a wait, not a mistake) is not red.
  function showError(which, message, action = null, quiet = false) {
    const err = $(`[data-error="${which}"]`);
    if (!err) return;
    err.textContent = message;
    err.hidden = !message;
    err.classList.toggle('quiet', quiet);
    if (message && action) {
      const button = el('button', { type: 'button', class: 'link' }, action[0]);
      button.addEventListener('click', action[1]);
      err.append(' ', button);
    }
  }

  // ---- Sign-in's clocks ---------------------------------------------------------------------------------------------

  const pad = (n) => String(n).padStart(2, '0');
  /** Seconds left as m:ss, such as 0:42. */
  const minSec = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${pad(s % 60)}`; };
  /** Time left in words, such as "in 3 h 12 min". */
  function inWords(ms) {
    const min = Math.max(0, Math.ceil(ms / 60_000));
    if (min <= 1) return 'in a minute';
    if (min < 60) return `in ${min} min`;
    return `in ${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
  }
  /** A moment in this browser's own time zone: its time, and "tomorrow" when it is not today here. */
  function localTime(at) {
    const d = new Date(at);
    const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? time : `${time} tomorrow`;
  }

  // Every second (PULSE_MS), each clock that is running: the check for changes, the countdowns, and buttons that come
  // back when theirs ends.
  function tick() {
    pulse();
    const now = Date.now();
    const note = $('[data-again-note]');
    const again = $('[data-again]');
    if (note && again) {
      const waiting = clocks.again > now;
      note.textContent = waiting ? `Code sent. You can ask for another in ${minSec(clocks.again - now)}` : 'No email? Check spam, or send a new code.';
      again.disabled = waiting || state.busy.has('again');
    }
    const send = $('[data-form="signin"] button');
    if (clocks.emailWait) {
      if (clocks.emailWait > now) {
        showError('signin', `You can ask for another code in ${minSec(clocks.emailWait - now)}`, null, true);
        if (send) send.disabled = true;
      } else {
        clocks.emailWait = 0;
        showError('signin', '');
        if (send) send.disabled = false;
      }
    }
    const limit = $('[data-limit]');
    if (clocks.reset && limit && !limit.hidden) {
      if (clocks.reset > now) {
        $('[data-reset-at]').textContent = localTime(clocks.reset);
        $('[data-reset-in]').textContent = inWords(clocks.reset - now);
      } else {
        clocks.reset = 0;
        showSignIn();
      }
    } else if (clocks.reset && clocks.reset <= now) {
      clocks.reset = 0;
    }
  }

  // A refusal of a code request, said where the person is: the day's emails used up, a wait, or one plain line.
  function codeRefused(err, where) {
    const d = err.data ?? {};
    if (d.reason === 'used-up' && Date.parse(d.resetAt) > Date.now()) {
      clocks.reset = Date.parse(d.resetAt);
      showLimit();
      return;
    }
    if (d.reason === 'wait' && Date.parse(d.retryAt) > Date.now()) {
      if (where === 'code') clocks.again = Date.parse(d.retryAt);
      else clocks.emailWait = Date.parse(d.retryAt);
      tick();
      return;
    }
    if (d.reason === 'address-day' && d.resetAt) {
      showError(where, `This email has had its codes for today. Ask again at ${localTime(Date.parse(d.resetAt))}.`);
      return;
    }
    showError(where, plain(err));
  }

  // What the sign-in steps say for a failure that is not the person's to fix: one short line.
  function plain(err) {
    if (err.status === 0) return "Can't connect. Check your connection and try again.";
    if (err.status >= 500 && err.status !== 503) return 'Something went wrong. Try again.';
    return err.message;
  }

  // A button that is working, until `work` is done: disabled, and (aria-busy) its words change to its working words
  // (Sending…) beside a spinner. Each such button holds both sets of words in one place, one hidden, so its width
  // never changes. `slow`, [line, words], shows a quiet line once it has worked SLOW_MS, such as "Still sending…".
  async function pending(button, work, slow = null) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    const timer = slow ? setTimeout(() => showError(slow[0], slow[1], null, true), SLOW_MS) : 0;
    try {
      return await work();
    } finally {
      clearTimeout(timer);
      if (slow && $(`[data-error="${slow[0]}"]`)?.textContent === slow[1]) showError(slow[0], '');
      button.setAttribute('aria-busy', 'false');
      button.disabled = false;
    }
  }

  /** A button with its working words beside it, as pending() shows them: <span class="idle"> and <span class="busy">. */
  const busyButton = (attrs, words, busyWords) => el('button', { type: 'button', ...attrs },
    el('span', { class: 'idle' }, words), el('span', { class: 'busy' }, el('span', { class: 'spin' }), busyWords));

  // ---- The tokens ---------------------------------------------------------------------------------------------------

  function keep(tokens) {
    state.tokens = tokens;
    try { localStorage.setItem(SIGN_IN_KEY, JSON.stringify(tokens)); } catch { /* storage off: kept for this page only */ }
  }

  function kept() {
    try {
      const t = JSON.parse(localStorage.getItem(SIGN_IN_KEY) ?? 'null');
      return t && typeof t.access === 'string' && typeof t.refresh === 'string' && Number.isFinite(t.expiresAt) ? t : null;
    } catch {
      return null;
    }
  }

  function forget() {
    state.tokens = null;
    try { localStorage.removeItem(SIGN_IN_KEY); } catch { /* storage off */ }
  }

  // A new access token for the refresh token. Requests that find the token expired at the same moment share one renewal.
  let renewing = null;
  function renew() {
    const refresh = state.tokens?.refresh;
    if (!refresh) return Promise.resolve(false);
    renewing ??= api('POST', '/api/session/refresh', { refresh })
      .then(({ tokens }) => {
        if (state.tokens?.refresh !== refresh) return false; // signed out meanwhile
        keep({ ...state.tokens, access: tokens.access, expiresAt: Date.now() + tokens.expiresIn * 1000 });
        return true;
      }, () => false)
      .finally(() => { renewing = null; });
    return renewing;
  }

  async function showNotes() {
    show('notes');
    const s = state.session;
    $('[data-team]').textContent = s.team;
    document.title = `${s.team} · Shared notes`;
    $('[data-version]').textContent = s.version;
    $('[data-feature="search"]').hidden = !s.features.search;
    $('[data-feature="news"]').hidden = !s.features.search;
    try { $('[data-form="compose"] [name="author"]').value = localStorage.getItem(NAME_KEY) ?? ''; } catch { /* storage off */ }
    await Promise.all([loadNotes(), loadWhere()]);
  }

  function banner(message) {
    const b = $('[data-banner]');
    b.textContent = message;
    b.hidden = !message;
  }

  // ---- Notes --------------------------------------------------------------------------------------------------------

  // The newest MAX_SHOWN notes, asked for a page at a time.
  async function loadNotes({ quiet = false } = {}) {
    const writes = live.writes;
    live.askedAt = Date.now();
    try {
      await takeNotes(await api('GET', '/api/notes'), writes);
      banner('');
    } catch (err) {
      if (!quiet && err.status !== 401) banner(err.message);
    }
  }

  // A first page and the pages after it, up to MAX_SHOWN notes in all.
  async function withLaterPages(first) {
    const notes = [...first.notes];
    let next = first.next;
    while (next && notes.length < MAX_SHOWN) {
      const page = await api('GET', `/api/notes?after=${next}`);
      notes.push(...page.notes);
      next = page.next;
    }
    return { notes, next };
  }

  // A first page in, with the pages after it: shown, with the version it carries. A list read while this person
  // changed a note may lack that change, so it is dropped and the next check reads again. A note open for editing
  // keeps the copy the person opened (see `held`).
  async function takeNotes(first, writes) {
    const { notes, next } = await withLaterPages(first);
    if (writes !== live.writes) return;
    const before = new Map(state.notes.map((n) => [n.id, n]));
    const open = openIds();
    for (const id of open) {
      const mine = before.get(id);
      if (!mine) continue;
      const at = notes.findIndex((n) => n.id === id);
      if (at === -1) {
        held.set(id, null);
        notes.push(mine);
        notes.sort((a, b) => (a.id < b.id ? 1 : -1));
      } else if (notes[at].text !== mine.text || notes[at].updated !== mine.updated || notes[at].pinned !== mine.pinned) {
        held.set(id, notes[at]);
        notes[at] = mine;
      } else {
        held.delete(id);
      }
    }
    // Notes that are new or changed since the last list, from someone else, are marked for a moment. The first list
    // marks nothing.
    live.arrived = new Set(before.size || live.version !== null
      ? notes.filter((n) => !open.has(n.id) && (!before.has(n.id) || before.get(n.id).text !== n.text)).map((n) => n.id)
      : []);
    state.notes = notes.slice(0, MAX_SHOWN);
    state.more = Boolean(next) || notes.length > MAX_SHOWN;
    live.version = first.version ?? null;
    render();
    live.arrived = new Set();
  }

  // At pace() while the tab is in view, at once when it comes back into view: has any note changed? While none has,
  // the answer is an empty 304. Never while the tab is hidden. A busy answer (AWS's throttle) is not tried again: the
  // next ask waits, longer after each busy one, so a page waits at most CHECK_MOST_MS. The person's own adds and edits
  // never wait for this: they go at once, each with its own tries.
  async function check() {
    if (!state.session || live.checking || document.visibilityState !== 'visible') return;
    live.checking = true;
    live.askedAt = Date.now();
    const writes = live.writes;
    try {
      const page = await api('GET', '/api/notes', null, { tries: 1, etag: live.version === null ? null : `"${live.version}"` });
      if (!page.unchanged) await takeNotes(page, writes);
      live.backoff = 0;
      live.waitUntil = 0;
    } catch (err) {
      if ([0, 429, 503].includes(err.status)) {
        live.backoff = Math.min(live.backoff * 2 || 1, CHECK_MOST_MS / CHECK_MS - 1);
        live.waitUntil = live.askedAt + CHECK_MS * (1 + live.backoff);
      }
    } finally {
      live.checking = false;
    }
  }

  // How long a page in view waits between two asks: CHECK_MS while the person is active (an input, a click, scrolling
  // or focus in the last QUIET_MS), QUIET_CHECK_MS after a quiet minute, AWAY_CHECK_MS after AWAY_MS.
  function pace(now = Date.now()) {
    const quiet = now - live.activeAt;
    return quiet < QUIET_MS ? CHECK_MS : quiet < AWAY_MS ? QUIET_CHECK_MS : AWAY_CHECK_MS;
  }

  // Each tick: an ask, if one is due at this pace and no busy answer asked to wait longer. A timer can fire a
  // little early, so half a pulse early counts as due.
  function pulse() {
    const now = Date.now();
    const soon = now + PULSE_MS / 2;
    if (soon >= live.waitUntil && soon - live.askedAt >= pace(now)) check();
  }

  // The person did something here: back to CHECK_MS, with an ask at once if the page had slowed down.
  function active() {
    const now = Date.now();
    const slowed = pace(now) > CHECK_MS;
    live.activeAt = now;
    if (slowed) check();
  }

  // The tab back in view, or the window back in focus: active, and an ask at once.
  function wake() {
    live.activeAt = Date.now();
    check();
  }

  /** The notes open for editing or for "Delete this note for everyone?", by id. */
  const openIds = () => new Set($$('.note').filter((n) => $('[data-edit-text], .confirm-row', n)).map((n) => n.dataset.id));

  // The lists, redrawn. A note open for editing or deleting stays open and is never moved, so the person's words, the
  // caret and the focus stay put, unless `close` names it: then it closes, and a newer copy held for it is shown.
  function render({ close = null } = {}) {
    const open = openIds();
    open.delete(close);
    for (const [id, fresh] of held) {
      if (open.has(id)) continue;
      held.delete(id);
      state.notes = fresh ? state.notes.map((n) => (n.id === id ? fresh : n)) : state.notes.filter((n) => n.id !== id);
    }
    const q = state.query.trim().toLowerCase();
    const matches = (n) => open.has(n.id) || !q || n.text.toLowerCase().includes(q) || n.author.toLowerCase().includes(q);
    const shownNotes = state.notes.filter(matches);
    const pinned = shownNotes.filter((n) => n.pinned);
    const rest = shownNotes.filter((n) => !n.pinned);
    const kept = new Map($$('.note').filter((n) => open.has(n.dataset.id)).map((n) => [n.dataset.id, n]));

    place($('[data-list="pinned"]'), pinned.map((n) => kept.get(n.id) ?? noteItem(n, q)));
    place($('[data-list="all"]'), rest.map((n) => kept.get(n.id) ?? noteItem(n, q)));
    for (const [id, item] of kept) heldLine(item, id);
    $('[data-group="pinned"]').hidden = pinned.length === 0;
    $('[data-group="all"]').hidden = rest.length === 0;
    $('[data-group-title]').textContent = pinned.length ? 'Other notes' : 'Notes';
    $('[data-empty]').hidden = state.notes.length > 0;
    $('[data-more]').hidden = !state.more;
    const found = $('[data-found]');
    found.hidden = !q;
    found.textContent = q ? (shownNotes.length ? `${shownNotes.length} of ${state.notes.length} notes match.` : 'No notes match your search.') : '';
  }

  // A list's notes in this order. A note already in place is left there and the others go around it: moving an
  // element out of the page, even for a moment, takes the focus and the caret out of it.
  function place(list, items) {
    const want = new Set(items);
    for (const child of [...list.children]) if (!want.has(child)) child.remove();
    let at = list.firstElementChild;
    for (const item of items) {
      if (item === at) at = at.nextElementSibling;
      else list.insertBefore(item, at);
    }
  }

  // One quiet line in an open note that someone else changed or deleted meanwhile.
  function heldLine(item, id) {
    const fresh = held.get(id);
    const editing = $('[data-edit-text]', item) !== null;
    const words = !held.has(id) ? ''
      : fresh === null ? 'Deleted by someone else.'
        : fresh.text === noteOf(id)?.text ? ''
          : editing ? 'Edited by someone else. Save keeps yours.' : 'Edited by someone else.';
    let line = $('[data-held]', item);
    if (!words) return line?.remove();
    if (!line) {
      line = el('p', { class: 'held', 'data-held': '', role: 'status' });
      item.insertBefore(line, $('.edit-row, .confirm-row', item));
    }
    line.textContent = words;
  }

  function noteItem(note, q) {
    const item = $('template[data-template="note"]').content.firstElementChild.cloneNode(true);
    item.dataset.id = note.id;
    item.classList.toggle('pinned', note.pinned);
    item.classList.toggle('arrived', live.arrived.has(note.id));
    $('[data-text]', item).replaceChildren(...highlighted(note.text, q));
    $('[data-author]', item).replaceChildren(...highlighted(note.author || 'No name', q));
    const time = $('[data-time]', item);
    time.dateTime = note.created;
    time.textContent = when(note.created);
    time.title = new Date(note.created).toLocaleString();
    const edited = $('[data-edited]', item);
    edited.hidden = note.updated === note.created || note.updated.slice(0, 19) === note.created.slice(0, 19);
    edited.title = `Edited ${new Date(note.updated).toLocaleString()}`;
    $('[data-pin-label]', item).textContent = note.pinned ? 'Unpin' : 'Pin';
    const pinBusy = $('[data-pin-busy]', item);
    if (pinBusy) pinBusy.textContent = note.pinned ? 'Unpinning…' : 'Pinning…';
    for (const b of $$('button.icon', item)) b.setAttribute('aria-label', `${($('.idle', b) ?? b).textContent.trim()} note`);
    return item;
  }

  const noteOf = (id) => state.notes.find((n) => n.id === id);
  const replaceNote = (note) => { state.notes = state.notes.map((n) => (n.id === note.id ? note : n)); };

  async function addNote(form) {
    const text = form.text.value.trim();
    const author = form.author.value.trim();
    const button = $('button[type="submit"]', form);
    if (button.disabled) return;
    if (!text) return form.text.focus();
    if ([...text].length > MAX_TEXT) return banner(`A note can be at most ${MAX_TEXT} characters.`);
    try { localStorage.setItem(NAME_KEY, author); } catch { /* storage off */ }
    live.writes += 1;
    try {
      await pending(button, async () => {
        const { note } = await api('POST', '/api/notes', { text, author });
        state.notes = [note, ...state.notes];
        form.text.value = '';
        updateCount();
        banner('');
        render();
      });
    } catch (err) {
      banner(err.message);
    } finally {
      form.text.focus();
    }
  }

  async function togglePin(item) {
    const id = item.dataset.id;
    const note = noteOf(id);
    const button = $('[data-act="pin"]', item);
    if (!note || button.disabled) return;
    live.writes += 1;
    try {
      await pending(button, async () => {
        const { note: saved } = await api('PATCH', `/api/notes/${id}`, { pinned: !note.pinned });
        replaceNote(saved);
        render();
      });
    } catch (err) {
      gone(err, id);
    }
  }

  function startEdit(item) {
    const note = noteOf(item.dataset.id);
    if (!note) return;
    const area = el('textarea', { 'data-edit-text': '', 'aria-label': 'Note text', maxlength: String(MAX_TEXT) });
    area.value = note.text;
    const save = busyButton({ class: 'primary', 'data-act': 'save' }, 'Save', 'Saving…');
    const cancel = el('button', { type: 'button', class: 'ghost', 'data-act': 'cancel' }, 'Cancel');
    $('[data-text]', item).replaceWith(area);
    $('.note-foot', item).replaceWith(el('div', { class: 'edit-row' }, save, cancel));
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
  }

  async function saveEdit(item) {
    const id = item.dataset.id;
    const area = $('[data-edit-text]', item);
    const save = $('[data-act="save"]', item);
    if (save?.disabled) return;
    const text = area.value.trim();
    if (!text) return area.focus();
    const note = noteOf(id);
    if (note && text === note.text && !held.has(id)) return render({ close: id });
    live.writes += 1;
    try {
      await pending(save, async () => {
        const { note: saved } = await api('PATCH', `/api/notes/${id}`, { text });
        held.delete(id);
        replaceNote(saved);
        render({ close: id });
      });
    } catch (err) {
      gone(err, id) || banner(err.message);
    }
  }

  function confirmDelete(item) {
    const yes = busyButton({ class: 'danger', 'data-act': 'confirm-delete' }, 'Delete', 'Deleting…');
    const no = el('button', { type: 'button', class: 'ghost', 'data-act': 'cancel' }, 'Cancel');
    $('.note-foot', item).replaceWith(el('div', { class: 'confirm-row' }, el('p', {}, 'Delete this note for everyone?'), yes, no));
    no.focus();
  }

  async function deleteNote(item) {
    const id = item.dataset.id;
    const yes = $('[data-act="confirm-delete"]', item);
    if (yes?.disabled) return;
    item.classList.add('leaving');
    live.writes += 1;
    try {
      await pending(yes, async () => {
        await api('DELETE', `/api/notes/${id}`);
        held.delete(id);
        state.notes = state.notes.filter((n) => n.id !== id);
        render({ close: id });
      });
    } catch (err) {
      item.classList.remove('leaving');
      gone(err, id) || banner(err.message);
    }
  }

  /** A note someone else deleted: drop it here too, and say so. */
  function gone(err, id) {
    if (err.status !== 404) {
      banner(err.message);
      return false;
    }
    held.delete(id);
    state.notes = state.notes.filter((n) => n.id !== id);
    render({ close: id });
    banner('That note was deleted by someone else.');
    return true;
  }

  function updateCount() {
    const area = $('[data-form="compose"] textarea');
    const n = [...area.value].length;
    const count = $('[data-count]');
    count.hidden = n < MAX_TEXT - 400;
    count.textContent = `${n.toLocaleString()} / ${MAX_TEXT.toLocaleString()}`;
    count.classList.toggle('over', n > MAX_TEXT);
  }

  // ---- Where it runs ------------------------------------------------------------------------------------------------

  const consoleUrl = (region, path) => `https://${region}.console.aws.amazon.com/${path}`;

  async function loadWhere() {
    let w;
    try { w = await api('GET', '/api/where'); } catch { return; }
    const facts = $('[data-where]');
    const parts = $('[data-where-parts]');
    const row = (label, value, small, link) => [
      el('dt', {}, label),
      el('dd', {}, el('span', { class: 'mono' }, value || 'Unknown'), small ? el('small', {}, small) : null,
        link ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, 'Open in AWS', el('span', { class: 'visually-hidden' }, ` (${label})`)) : null),
    ];
    if (w.local) {
      $('[data-where-lead]').textContent = 'This copy runs on your own computer, with notes kept in memory. In AWS, this panel shows your account, Region, table and function.';
      facts.replaceChildren(...row('Where', 'This computer'), ...row('Version', w.version));
      return;
    }
    const ok = (re, v) => (re.test(v ?? '') ? v : '');
    const region = ok(/^[a-z]{2}(-[a-z]+)+-\d$/, w.region);
    const table = ok(/^[A-Za-z0-9_.-]{3,255}$/, w.table);
    const fn = ok(/^[A-Za-z0-9_-]{1,64}$/, w.function);
    const pool = ok(/^[a-z]{2}(-[a-z]+)+-\d_[A-Za-z0-9]{1,100}$/, w.userPool);
    const enc = encodeURIComponent;
    const account = ok(/^\d{12}$/, w.account);
    const shown = account.replace(/^(\d{4})(\d{4})(\d{4})$/, '$1-$2-$3'); // as AWS's own account menu shows it
    // AWS opens a console link in whichever account the browser is signed in to, and in another it says the part is
    // not found (seen live, 11-30). A link through the organization's AWS access portal (IAM Identity Center), when the
    // server found one, signs in to this account first; the portal asks which role when there is more than one.
    const portal = account ? ok(/^https:\/\/d-[0-9a-f]{10}\.awsapps\.com\/start$/, w.portal) : '';
    const open = (url) => (portal ? `${portal}/#/console?account_id=${account}&destination=${enc(url)}` : url);
    facts.replaceChildren(
      ...row('Account', shown, 'Your AWS account'),
      ...row('Region', region, w.regionName),
      ...row('Version', w.version),
    );
    parts.replaceChildren(
      ...row('Notes', table, 'DynamoDB table', region && table ? open(consoleUrl(region, `dynamodbv2/home?region=${region}#item-explorer?table=${enc(table)}`)) : null),
      ...row('App', fn, 'Lambda function', region && fn ? open(consoleUrl(region, `lambda/home?region=${region}#/functions/${enc(fn)}`)) : null),
      ...row('Sign-in', pool, 'Cognito user pool: who may sign in', region && pool ? open(consoleUrl(region, `cognito/v2/idp/user-pools/${enc(pool)}/users?region=${region}`)) : null),
    );
    parts.hidden = false;
    for (const a of $$('a', parts)) a.prepend(svgUse('i-out'));
    // Just above the links, the account they open in.
    const note = $('[data-where-note]');
    if (account) {
      note.textContent = portal ? `These links sign you in to AWS account ${shown} first.` : `Open these links while signed in to AWS account ${shown}.`;
      note.hidden = false;
    }
  }

  function svgUse(id) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#${id}`);
    svg.setAttribute('aria-hidden', 'true');
    svg.append(use);
    return svg;
  }

  // ---- Export, sign in and out ----------------------------------------------------------------------------------------

  // The server sends the notes in pages; the file is every page joined, saved once the last one is in.
  async function exportNotes() {
    const button = $('[data-export]');
    if (button.disabled) return;
    try {
      await pending(button, async () => {
        const parts = [];
        let after = '';
        do {
          const page = await api('GET', `/api/export${after ? `?after=${after}` : ''}`, null, { tries: 6 });
          parts.push(page.markdown);
          after = page.next ?? '';
        } while (after);
        const url = URL.createObjectURL(new Blob(parts, { type: 'text/markdown' }));
        const day = new Date().toISOString().slice(0, 10);
        const a = el('a', { href: url, download: `shared-notes-${day}.md` });
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
    } catch (err) {
      banner(err.message);
    }
  }

  // Step one: Cognito emails the address a code. Asking again from the code step sends a new one to the same address.
  async function sendCode(email, { from = 'signin' } = {}) {
    const button = from === 'code' ? $('[data-again]') : $('[data-form="signin"] button');
    showError(from, '');
    if (from === 'code') state.busy.add('again');
    try {
      await pending(button, async () => {
        const { challenge, to, retryAt, hours } = await api('POST', '/api/sign-in', { email });
        state.step = { challenge, email };
        clocks.again = Date.parse(retryAt) || 0;
        clocks.emailWait = 0;
        showCode(to || email, hours);
      }, [from, 'Still sending…']);
    } catch (err) {
      codeRefused(err, from);
    } finally {
      state.busy.delete('again');
      tick();
    }
  }

  // Step two: the code. The answer is the session this page shows, and the tokens it keeps.
  async function enterCode(code) {
    showError('code', '');
    const form = $('[data-form="code"]');
    try {
      await pending($('button[type="submit"]', form), async () => {
        const { tokens, ...session } = await api('POST', '/api/session', { challenge: state.step?.challenge ?? '', code });
        keep({ access: tokens.access, refresh: tokens.refresh, expiresAt: Date.now() + tokens.expiresIn * 1000 });
        state.step = null;
        clocks.again = 0;
        state.session = session;
        await showNotes();
      }, ['code', 'Still signing in…']);
    } catch (err) {
      if (err.data?.reason === 'expired') showError('code', err.message, ['Send a new code', () => sendCode(state.step?.email ?? '', { from: 'code' })]);
      else codeRefused(err, 'code');
    } finally {
      $('input', form).value = '';
    }
  }

  // ---- Wiring -------------------------------------------------------------------------------------------------------

  $('[data-form="signin"]').addEventListener('submit', (e) => {
    e.preventDefault();
    const email = e.target.email.value.trim();
    if (!email) {
      showError('signin', 'Enter your email.');
      e.target.email.focus?.();
      return;
    }
    sendCode(email);
  });
  $('[data-form="code"]').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = e.target.code.value.replace(/\s+/g, '');
    if (!code) {
      showError('code', 'Enter the 6-digit code from the email.');
      e.target.code.focus?.();
      return;
    }
    enterCode(code);
  });
  $('[data-restart]').addEventListener('click', () => showSignIn());
  $('[data-again]')?.addEventListener('click', () => { if (state.step?.email) sendCode(state.step.email, { from: 'code' }); });
  setInterval(tick, PULSE_MS);

  $('[data-form="compose"]').addEventListener('submit', (e) => {
    e.preventDefault();
    addNote(e.target);
  });
  $('[data-form="compose"] textarea').addEventListener('input', updateCount);

  document.addEventListener('keydown', (e) => {
    const area = e.target.closest?.('textarea');
    if (area && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (area.form?.dataset.form === 'compose') addNote(area.form);
      else if (area.matches('[data-edit-text]')) saveEdit(area.closest('.note'));
    } else if (area?.matches('[data-edit-text]') && e.key === 'Escape') {
      render({ close: area.closest('.note').dataset.id });
    } else if (e.key === '/' && !e.target.closest('input, textarea') && state.session?.features.search) {
      e.preventDefault();
      $('[data-search]').focus();
    }
  });

  $('[data-search]').addEventListener('input', (e) => {
    state.query = e.target.value.slice(0, 200);
    render();
  });

  document.addEventListener('click', (e) => {
    const button = e.target.closest('button[data-act]');
    if (!button) return;
    const item = button.closest('.note');
    const act = button.dataset.act;
    if (act === 'pin') togglePin(item);
    if (act === 'edit') startEdit(item);
    if (act === 'save') saveEdit(item);
    if (act === 'delete') confirmDelete(item);
    if (act === 'confirm-delete') deleteNote(item);
    if (act === 'cancel') render({ close: item.dataset.id });
  });

  $('[data-export]').addEventListener('click', exportNotes);
  // Signing out forgets the tokens here and asks Cognito to revoke the refresh token.
  $('[data-signout]').addEventListener('click', async () => {
    const refresh = state.tokens?.refresh;
    forget();
    state.notes = [];
    live.version = null;
    held.clear();
    showSignIn();
    if (refresh) try { await api('POST', '/api/sign-out', { refresh }); } catch { /* signed out here either way */ }
  });

  // Other people's notes arrive within CHECK_MS while the person is active and the tab in view, within AWAY_CHECK_MS
  // when they have been away, and at once when they come back or the tab comes back into view.
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('focus', wake);
  for (const ev of ['pointerdown', 'keydown', 'input', 'wheel', 'scroll']) document.addEventListener(ev, active, { capture: true, passive: true });

  // ---- Start --------------------------------------------------------------------------------------------------------

  // Signed in already, or not. Only "not signed in" asks for an email: when the notes are busy or out of reach, the
  // page says so and looks again, and keeps the tokens it has.
  async function start(waitMs = 5000) {
    state.tokens ??= kept();
    if (!state.tokens) return showSignIn();
    try {
      state.session = await api('GET', '/api/session');
      await showNotes();
    } catch (err) {
      if (err.status === 401) return; // api() has asked for the email already
      show('loading');
      const what = err.message.replace(/ (?:Check your connection, then try again|Try again[^.]*)\.$/, '');
      $('[data-view="loading"]').textContent = `${what} Trying again in ${Math.round(waitMs / 1000)} seconds…`;
      setTimeout(() => start(Math.min(waitMs * 2, 60_000)), waitMs);
    }
  }

  start();
})();
