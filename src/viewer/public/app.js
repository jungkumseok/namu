// Tree of Knowledge viewer. No framework: DOM is built with h() so stored
// strings (summaries, content, sources) are only ever inserted as text.
import { GraphView, setTypes, typeColor } from './graph.js';

const app = document.getElementById('app');
const PAGE = 50;
const CONTENT_COLUMNS = 5;
const CELL_LENGTH = 120;

// ---------- helpers ----------

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function api(method, path, body) {
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body ?? {});
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw new ApiError('Cannot reach the viewer', 0);
  }
  const data = await res.json().catch(() => null);
  if (res.status === 401 && !path.startsWith('/api/login') && !path.startsWith('/api/setup')) {
    showLogin();
    throw new ApiError('Session expired', 401, data);
  }
  if (!res.ok) throw new ApiError(data?.error || `${res.status} ${res.statusText}`, res.status, data);
  return data;
}

const get = (path, params = {}) => {
  const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== ''));
  return api('GET', `${path}${query.size ? `?${query}` : ''}`);
};

function toast(message, kind = 'error') {
  const el = h('div', { class: `toast toast-${kind}` }, message);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.classList.add('toast-out'), 4000);
  setTimeout(() => el.remove(), 4400);
}

function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const hr = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${hr}h`;
  if (hr) return `${hr}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

const ago = (iso) => `${duration(Date.now() - new Date(iso).getTime())} ago`;
const when = (iso) => (iso ? new Date(iso).toLocaleString() : '—');
const actor = (by) => (by ? `${by.client}:${by.id}` : 'system');
const truncate = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

function cellText(value) {
  if (value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return truncate(text, CELL_LENGTH);
}

// replaceChildren, but leaving out the false and null of optional parts.
function fill(el, ...children) {
  el.replaceChildren(...children.flat().filter((c) => c != null && c !== false));
}

function typeDot(type) {
  const dot = h('span', { class: 'type-dot', 'aria-hidden': 'true' });
  dot.style.background = typeColor(type);
  return dot;
}

let screenCleanup = null;
function setScreen(...nodes) {
  screenCleanup?.();
  screenCleanup = null;
  main = null;
  app.replaceChildren(...nodes);
}

// ---------- boot ----------

async function boot() {
  let status;
  try {
    status = await api('GET', '/api/auth/status');
  } catch (err) {
    setScreen(h('div', { class: 'center' }, h('div', { class: 'card' }, h('h1', {}, 'Namu'), h('p', { class: 'muted' }, err.message))));
    return;
  }
  if (!status.configured) showSetup();
  else if (!status.authenticated) showLogin();
  else showMain();
}

// ---------- setup ----------

function setupToken() {
  return new URLSearchParams(location.hash.slice(1)).get('setup');
}

async function showSetup() {
  const token = setupToken();
  if (!token) {
    setScreen(h('div', { class: 'center' }, h('div', { class: 'card' },
      brand(),
      h('h1', {}, 'Setup link required'),
      h('p', {}, 'Before an authenticator is enrolled, first-time setup needs the one-time link the viewer printed to its console at startup.'),
      h('pre', { class: 'hint' }, 'https://<host>:<port>/#setup=<token>'),
      h('p', { class: 'muted' }, 'Restart the viewer to see the link again.'),
    )));
    return;
  }

  let setup;
  try {
    setup = await api('POST', '/api/setup/begin', { token });
  } catch (err) {
    if (err.status === 409) return boot();
    setScreen(h('div', { class: 'center' }, h('div', { class: 'card' }, brand(), h('h1', {}, 'Setup unavailable'), h('p', { class: 'error-text' }, err.message))));
    return;
  }

  const qr = h('div', { class: 'qr', 'aria-label': 'QR code for your authenticator app', role: 'img' });
  qr.innerHTML = setup.qrSvg; // generated server-side from our own otpauth URI
  const grouped = setup.secret.match(/.{1,4}/g).join(' ');
  const copyBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: async () => {
    await navigator.clipboard.writeText(setup.secret).catch(() => {});
    copyBtn.textContent = 'Copied';
    setTimeout(() => (copyBtn.textContent = 'Copy'), 1500);
  } }, 'Copy');

  const { field, input, error, submit } = codeForm(async (code) => {
    await api('POST', '/api/setup/confirm', { token, code });
    history.replaceState(null, '', location.pathname);
    showMain();
  });

  setScreen(h('div', { class: 'center' }, h('div', { class: 'card card-wide' },
    brand(),
    h('h1', {}, 'Set up your authenticator'),
    h('ol', { class: 'steps' },
      h('li', {},
        h('p', {}, 'Scan this QR code with your authenticator app (Google Authenticator, 1Password, Authy, …).'),
        qr,
        h('details', { class: 'manual' },
          h('summary', {}, 'Can’t scan? Enter the key manually'),
          h('div', { class: 'secret-row' }, h('code', { class: 'secret' }, grouped), copyBtn),
          h('p', { class: 'muted small' }, 'Time-based, SHA-1, 6 digits, 30 seconds.'),
        ),
      ),
      h('li', {},
        h('p', {}, 'Enter the 6-digit code it shows to confirm.'),
        h('form', { class: 'code-form', onsubmit: submit }, field, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Verify and finish')),
        error,
      ),
    ),
  )));
  input.focus();
}

// ---------- login ----------

function brand() {
  return h('div', { class: 'brand' }, h('img', { src: '/favicon.svg', alt: '', width: 28, height: 28 }), h('span', {}, 'Namu'));
}

/** A 6-digit code input that submits itself once complete. */
function codeForm(onCode) {
  const input = h('input', {
    class: 'code-input', name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code',
    pattern: '[0-9]{6}', maxlength: 6, placeholder: '000000', required: true, 'aria-label': '6-digit code',
  });
  const error = h('p', { class: 'error-text', role: 'alert' });
  let busy = false;
  let lockTimer = null;

  const lockFor = (ms) => {
    clearInterval(lockTimer);
    const until = Date.now() + ms;
    input.disabled = true;
    const tick = () => {
      const left = until - Date.now();
      if (left <= 0) {
        clearInterval(lockTimer);
        input.disabled = false;
        error.textContent = '';
        input.focus();
        return;
      }
      error.textContent = `Too many attempts. Try again in ${duration(left + 999)}.`;
    };
    tick();
    lockTimer = setInterval(tick, 500);
  };

  const submit = async (e) => {
    e?.preventDefault();
    const code = input.value.replace(/\D/g, '');
    if (busy || code.length !== 6) return;
    busy = true;
    input.classList.add('busy');
    try {
      await onCode(code);
    } catch (err) {
      input.value = '';
      if (err.status === 429) lockFor(err.data?.retryAfterMs ?? 5000);
      else {
        error.textContent = err.message;
        if (err.data?.retryAfterMs) lockFor(err.data.retryAfterMs);
        input.classList.remove('shake');
        void input.offsetWidth;
        input.classList.add('shake');
        input.focus();
      }
    } finally {
      busy = false;
      input.classList.remove('busy');
    }
  };

  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(0, 6);
    if (input.value.length === 6) submit();
  });
  return { field: input, input, error, submit };
}

function showLogin() {
  if (app.querySelector('.login-card')) return;
  const { field, input, error, submit } = codeForm(async (code) => {
    await api('POST', '/api/login', { code });
    showMain();
  });
  setScreen(h('div', { class: 'center' }, h('div', { class: 'card login-card' },
    brand(),
    h('h1', {}, 'Sign in'),
    h('p', { class: 'muted' }, 'Enter the code from your authenticator app.'),
    h('form', { class: 'code-form', onsubmit: submit }, field, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Sign in')),
    error,
  )));
  input.focus();
}

// ---------- routing ----------
// Everything the viewer shows lives in the URL hash, so the back button and
// copied links work: view (graph, table or search), kind, type, parent, q,
// skip, order, and the selected record in sel and selKind.

let main = null;

const route = () => new URLSearchParams(location.hash.slice(1));

function go(changes) {
  const params = route();
  params.delete('setup');
  for (const [k, v] of Object.entries(changes)) {
    if (v == null || v === '') params.delete(k);
    else params.set(k, String(v));
  }
  location.hash = `#${params}`;
}

const select = (key, kind = 'entity') => go({ sel: key, selKind: kind === 'entity' ? null : kind });

// A request that only counts if no newer one has started since.
function latest() {
  let current = 0;
  return () => {
    const mine = ++current;
    return () => mine === current;
  };
}

// ---------- main ----------

function showMain() {
  let types = [];
  const views = new Map();
  const loadView = async (key) => {
    const view = await get(`/api/entities/${encodeURIComponent(key)}`);
    views.set(key, view);
    return view;
  };

  // Top bar
  const tab = (view, label) => h('button', { class: 'tab', type: 'button', dataset: { view }, onclick: () => go({ view: view === 'graph' ? null : view, skip: null }) }, label);
  const tabs = h('nav', { class: 'tabs', 'aria-label': 'View' }, tab('graph', 'Graph'), tab('table', 'Collections'));
  const searchInput = h('input', { type: 'search', class: 'search-input', placeholder: 'Search summaries and content', 'aria-label': 'Search' });
  const searchKind = h('select', { class: 'search-kind', 'aria-label': 'Search in' }, h('option', { value: 'entity' }, 'Entities'), h('option', { value: 'relation' }, 'Relations'));
  const searchForm = h('form', { class: 'search', role: 'search', onsubmit: (e) => {
    e.preventDefault();
    const q = searchInput.value.trim();
    if (q) go({ view: 'search', q, kind: searchKind.value === 'entity' ? null : searchKind.value, type: null, parent: null, skip: null });
  } }, searchInput, searchKind, h('button', { class: 'btn btn-sm', type: 'submit' }, 'Search'));
  const header = h('header', { class: 'topbar' },
    brand(), tabs, searchForm,
    h('div', { class: 'topbar-actions' },
      h('button', { class: 'btn btn-ghost', onclick: async () => {
        await api('POST', '/api/logout').catch(() => {});
        showLogin();
      } }, 'Sign out'),
    ),
  );

  const sidebar = h('aside', { class: 'sidebar', 'aria-label': 'Types' });
  const graphPane = h('section', { class: 'graph-pane' });
  const tablePane = h('section', { class: 'table-pane' });
  const panel = h('aside', { class: 'panel', 'aria-label': 'Details' });
  const layout = h('div', { class: 'layout' }, sidebar, h('div', { class: 'stage' }, graphPane, tablePane), panel);
  setScreen(header, layout);

  // ---------- sidebar ----------

  function renderSidebar(p) {
    const view = p.get('view') || 'graph';
    const kind = p.get('kind') || 'entity';
    const type = p.get('type') || '';
    const isCurrent = (k, t) => view === 'table' && !p.get('parent') && kind === k && type === t;
    const item = (k, t, label, count) => h('button', {
      class: `type-item${isCurrent(k, t) ? ' current' : ''}`, type: 'button',
      onclick: () => go({ view: 'table', kind: k === 'entity' ? null : k, type: t || null, parent: null, q: null, skip: null }),
    }, t ? typeDot(t) : h('span', { class: 'type-dot all' }), h('span', { class: 'type-name' }, label), h('span', { class: 'count' }, count ?? ''));
    const group = (k, title) => {
      const ofKind = types.filter((t) => t.kind === k);
      const total = ofKind.reduce((sum, t) => sum + t.count, 0);
      return h('div', { class: 'type-group' },
        h('h3', {}, title),
        item(k, '', k === 'entity' ? 'All entities' : 'All relations', total),
        ofKind.map((t) => item(k, t.name, t.name, t.count)));
    };
    sidebar.replaceChildren(
      group('entity', 'Entity types'),
      group('relation', 'Relation types'),
      h('button', { class: 'btn btn-ghost btn-sm refresh', type: 'button', onclick: async () => {
        await loadTypes();
        update();
      } }, 'Refresh'),
    );
  }

  async function loadTypes() {
    try {
      types = await get('/api/types');
      setTypes(types.map((t) => t.name));
    } catch (err) {
      if (err.status !== 401) toast(err.message);
    }
  }

  // ---------- graph ----------

  const graphCount = h('span', { class: 'muted small' });
  const legend = h('div', { class: 'legend' });
  const canvas = h('div', { class: 'graph-canvas' });
  let started = false;

  const graph = new GraphView(canvas, {
    onSelect: (key) => select(key),
    onExpand: (key) => expand(key),
  });

  function refreshGraphInfo() {
    graphCount.textContent = `${graph.size} ${graph.size === 1 ? 'entity' : 'entities'}`;
    const shown = [...new Set([...graph.nodes.values()].map((n) => n.type))].sort();
    legend.replaceChildren(...shown.map((t) => h('span', { class: 'legend-item' }, typeDot(t), t)));
  }

  async function expand(key) {
    try {
      graph.add(await loadView(key), { withNeighbors: true });
      refreshGraphInfo();
      select(key);
    } catch (err) {
      if (err.status !== 401) toast(err.message);
    }
  }

  async function startGraph(key) {
    graph.clear();
    started = true;
    await expand(key);
    graph.fitWhenSettled();
  }

  async function addRoots() {
    try {
      const { results } = await get('/api/entities', { roots: 1, limit: 100 });
      for (const entity of results) graph.add({ entity, ancestors: [], children: [], related: [], mentions: [] });
      refreshGraphInfo();
      graph.fitWhenSettled();
      if (results.length === 100) toast('Showing the first 100 entities. Expand nodes to see more.', 'info');
    } catch (err) {
      if (err.status !== 401) toast(err.message);
    }
  }

  graphPane.append(
    h('div', { class: 'toolbar' },
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => startGraph('root_memory') }, 'Start from root memory'),
      h('button', { class: 'btn btn-sm', type: 'button', onclick: addRoots }, 'Add top-level entities'),
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => graph.fit() }, 'Fit'),
      graphCount,
      h('span', { class: 'muted small hint-text' }, 'Click for details · double-click to expand · drag to move'),
    ),
    canvas,
    legend,
  );

  // ---------- tables ----------

  const tableRequest = latest();

  function pager(skip, nextSkip, count) {
    if (skip === 0 && nextSkip === null) return null;
    return h('div', { class: 'pager' },
      h('button', { class: 'btn btn-sm', type: 'button', disabled: skip === 0, onclick: () => go({ skip: Math.max(0, skip - PAGE) || null }) }, 'Previous'),
      h('span', { class: 'muted small' }, `${skip + 1}–${skip + count}`),
      h('button', { class: 'btn btn-sm', type: 'button', disabled: nextSkip === null, onclick: () => go({ skip: nextSkip }) }, 'Next'),
    );
  }

  // The first few content fields that appear on this page, as columns.
  function contentColumns(records) {
    const keys = [];
    for (const r of records) {
      if (!r.content || typeof r.content !== 'object' || Array.isArray(r.content)) continue;
      for (const k of Object.keys(r.content)) if (!keys.includes(k)) keys.push(k);
    }
    return keys.slice(0, CONTENT_COLUMNS);
  }

  function recordTable(records, { kind, showType, ends = {}, selected }) {
    const columns = contentColumns(records);
    const endCell = (key) => {
      const end = ends[key];
      return h('td', {}, end
        ? h('button', { class: 'link', type: 'button', onclick: (e) => {
          e.stopPropagation();
          select(key);
        } }, typeDot(end.type), truncate(end.summary, 50))
        : h('span', { class: 'muted mono' }, key));
    };
    return h('div', { class: 'table-wrap' }, h('table', { class: 'records' },
      h('thead', {}, h('tr', {},
        h('th', {}, 'Summary'),
        showType && h('th', {}, 'Type'),
        kind === 'relation' && [h('th', {}, 'From'), h('th', {}, 'To')],
        columns.map((c) => h('th', { class: 'content-col' }, c)),
        h('th', {}, 'Updated'),
        h('th', { class: 'num' }, 'Ver'),
      )),
      h('tbody', {}, records.map((r) => h('tr', {
        class: r.key === selected ? 'selected' : null, tabindex: 0, dataset: { key: r.key },
        onclick: () => select(r.key, kind),
        onkeydown: (e) => e.key === 'Enter' && select(r.key, kind),
      },
        h('td', { class: 'summary-cell' }, h('div', {}, r.summary || h('span', { class: 'muted' }, '(no summary)')), h('div', { class: 'mono muted tiny' }, r.key)),
        showType && h('td', {}, h('span', { class: 'type-tag' }, typeDot(r.type), r.type)),
        kind === 'relation' && [endCell(r.from), endCell(r.to)],
        columns.map((c) => h('td', { class: 'content-col' }, h('div', { class: 'cell' }, cellText(r.content?.[c])))),
        h('td', { class: 'nowrap', title: when(r.updatedAt) }, ago(r.updatedAt)),
        h('td', { class: 'num' }, r.version),
      ))),
    ));
  }

  async function renderTable(p) {
    const view = p.get('view');
    const kind = p.get('kind') === 'relation' ? 'relation' : 'entity';
    const type = p.get('type') || null;
    const parent = p.get('parent') || null;
    const q = p.get('q') || '';
    const order = p.get('order') || 'oldest';
    const skip = Number(p.get('skip')) || 0;
    const isCurrent = tableRequest();

    let title;
    let description = null;
    if (view === 'search') {
      title = `Search: “${q}”`;
      description = kind === 'relation' ? 'Matching relations, best first' : 'Matching entities, best first';
    } else if (parent) {
      const parentView = views.get(parent);
      title = parentView ? `Children of “${truncate(parentView.entity.summary, 60)}”` : 'Children';
    } else {
      const typeInfo = types.find((t) => t.name === type);
      title = type ?? (kind === 'relation' ? 'All relations' : 'All entities');
      description = typeInfo?.description ?? null;
    }
    searchInput.value = view === 'search' ? q : '';
    searchKind.value = view === 'search' ? kind : 'entity';

    const orderToggle = view !== 'search' && kind === 'entity'
      ? h('select', { class: 'order', 'aria-label': 'Order', onchange: (e) => go({ order: e.target.value === 'oldest' ? null : e.target.value, skip: null }) },
        h('option', { value: 'oldest', selected: order === 'oldest' }, 'Oldest first'),
        h('option', { value: 'newest', selected: order === 'newest' }, 'Newest first'))
      : null;
    const head = h('div', { class: 'table-head' },
      h('div', {}, h('h2', {}, type && view !== 'search' ? typeDot(type) : null, title), description && h('p', { class: 'muted small' }, description)),
      h('div', { class: 'spacer' }),
      orderToggle,
    );
    tablePane.replaceChildren(head, h('p', { class: 'muted loading' }, 'Loading…'));

    try {
      const params = { type, skip: skip || null, limit: PAGE };
      const data = view === 'search'
        ? await get('/api/search', { ...params, q, kind })
        : kind === 'relation'
          ? await get('/api/relations', params)
          : await get('/api/entities', { ...params, parent, order: order === 'newest' ? 'newest' : null });
      if (!isCurrent()) return;
      const { results, nextSkip, ends } = data;
      const body = results.length
        ? recordTable(results, { kind, showType: !type || view === 'search', ends, selected: p.get('sel') })
        : h('div', { class: 'empty' }, h('h2', {}, 'Nothing here'), h('p', { class: 'muted' }, view === 'search' ? 'No records match that search.' : 'There are no records of this type yet.'));
      fill(tablePane, head, body, pager(skip, nextSkip, results.length));
    } catch (err) {
      if (!isCurrent() || err.status === 401) return;
      tablePane.replaceChildren(head, h('p', { class: 'error-text' }, err.message));
    }
  }

  // ---------- details ----------

  const panelRequest = latest();

  const entityLink = (e) => h('button', { class: 'link', type: 'button', title: `${e.type} · ${e.key}`, onclick: () => select(e.key) },
    typeDot(e.type), truncate(e.summary || e.key, 70));

  function section(title, ...children) {
    return h('section', { class: 'panel-section' }, h('h3', {}, title), ...children);
  }

  function contentBlock(content) {
    if (content == null || (typeof content === 'object' && Object.keys(content).length === 0)) {
      return h('p', { class: 'muted small' }, 'No content');
    }
    return h('pre', { class: 'json' }, JSON.stringify(content, null, 2));
  }

  function metaList(record) {
    const copy = h('button', { class: 'btn btn-ghost btn-xs', type: 'button', onclick: async () => {
      await navigator.clipboard.writeText(record.key).catch(() => {});
      copy.textContent = 'Copied';
      setTimeout(() => (copy.textContent = 'Copy'), 1500);
    } }, 'Copy');
    return h('dl', { class: 'meta' },
      h('dt', {}, 'Key'), h('dd', {}, h('code', {}, record.key), copy),
      h('dt', {}, 'Version'), h('dd', {}, record.version),
      h('dt', {}, 'Created'), h('dd', {}, `${when(record.createdAt)} by ${actor(record.createdBy)}`),
      h('dt', {}, 'Updated'), h('dd', {}, `${when(record.updatedAt)} by ${actor(record.updatedBy)}`),
      h('dt', {}, 'Source'), h('dd', {}, record.source ?? h('span', { class: 'muted' }, 'none')),
    );
  }

  function historySection(kind, record) {
    const list = h('div', { class: 'history' });
    const button = h('button', { class: 'btn btn-sm', type: 'button', onclick: async () => {
      button.disabled = true;
      try {
        const { results } = await get(`/api/${kind}/${encodeURIComponent(record.key)}/history`, { limit: 100 });
        list.replaceChildren(...(results.length
          ? results.map((v) => h('details', { class: 'version' },
            h('summary', {}, h('strong', {}, `v${v.version}`), ` · ${when(v.updatedAt)} · ${actor(v.updatedBy)}`),
            h('p', {}, v.summary ?? ''),
            v.source && h('p', { class: 'muted small' }, `Source: ${v.source}`),
            contentBlock(v.content)))
          : [h('p', { class: 'muted small' }, 'No earlier versions.')]));
        button.remove();
      } catch (err) {
        button.disabled = false;
        if (err.status !== 401) toast(err.message);
      }
    } }, record.version > 1 ? `Show ${record.version - 1} earlier ${record.version === 2 ? 'version' : 'versions'}` : 'Show history');
    return section('History', button, list);
  }

  function panelHead(type, summary) {
    return h('div', { class: 'panel-head' },
      h('span', { class: 'type-tag' }, typeDot(type), type),
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': 'Close details', onclick: () => go({ sel: null, selKind: null }) }, 'Close'),
    );
  }

  function renderEntityPanel(view, inGraph) {
    const { entity, ancestors, children, related, mentions } = view;
    const crumbs = [...ancestors].reverse();
    const actions = h('div', { class: 'panel-actions' },
      inGraph
        ? h('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: () => expand(entity.key) }, 'Expand in graph')
        : h('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: async () => {
          go({ view: null });
          // The first time, update() starts the graph from the selected entity.
          if (!started) return;
          await expand(entity.key);
          graph.centerOn(entity.key);
        } }, 'Show in graph'),
      children.length > 0 && h('button', { class: 'btn btn-sm', type: 'button', onclick: () => go({ view: 'table', parent: entity.key, kind: null, type: null, q: null, skip: null }) }, 'List children'),
    );
    fill(panel,
      panelHead(entity.type),
      crumbs.length > 0 && h('nav', { class: 'crumbs', 'aria-label': 'Ancestors' }, crumbs.map((a) => [entityLink(a), h('span', { class: 'muted' }, ' / ')])),
      h('h2', { class: 'panel-title' }, entity.summary),
      actions,
      metaList(entity),
      section('Content', contentBlock(entity.content)),
      children.length > 0 && section(`Children (${children.length}${view.moreChildren ? '+' : ''})`, h('ul', { class: 'links' }, children.map((c) => h('li', {}, entityLink(c))))),
      related.length > 0 && section(`Relations (${related.length}${view.moreRelated ? '+' : ''})`, h('ul', { class: 'links' }, related.map(({ relation, entity: other }) => {
        const out = relation.from === entity.key;
        return h('li', { class: 'relation-row' },
          h('button', { class: 'link rel-type', type: 'button', title: relation.summary ?? '', onclick: () => select(relation.key, 'relation') }, out ? `${relation.type} →` : `← ${relation.type}`),
          other ? entityLink(other) : h('span', { class: 'muted' }, 'missing entity'));
      }))),
      mentions.length > 0 && section(`Mentions (${mentions.length})`, h('p', { class: 'muted small' }, 'Entities whose keys appear in this content.'), h('ul', { class: 'links' }, mentions.map((m) => h('li', {}, entityLink(m))))),
      historySection('entity', entity),
    );
  }

  function renderRelationPanel({ relation, ends }) {
    const end = (key) => (ends[key] ? entityLink(ends[key]) : h('code', { class: 'muted' }, key));
    fill(panel,
      panelHead(relation.type),
      h('h2', { class: 'panel-title' }, relation.summary || `${relation.type} relation`),
      h('div', { class: 'relation-ends' }, end(relation.from), h('span', { class: 'rel-arrow' }, `${relation.type} →`), end(relation.to)),
      metaList(relation),
      section('Content', contentBlock(relation.content)),
      historySection('relation', relation),
    );
  }

  async function renderPanel(p, inGraph) {
    const sel = p.get('sel');
    const kind = p.get('selKind') === 'relation' ? 'relation' : 'entity';
    layout.classList.toggle('with-panel', Boolean(sel));
    const isCurrent = panelRequest();
    if (!sel) {
      panel.replaceChildren();
      graph.select(null);
      return;
    }
    if (!panel.dataset.sel || panel.dataset.sel !== `${kind}:${sel}`) panel.replaceChildren(h('p', { class: 'muted loading' }, 'Loading…'));
    panel.dataset.sel = `${kind}:${sel}`;
    try {
      if (kind === 'relation') {
        const data = await get(`/api/relations/${encodeURIComponent(sel)}`);
        if (isCurrent()) renderRelationPanel(data);
        return;
      }
      const view = await loadView(sel);
      if (!isCurrent()) return;
      if (inGraph) {
        // Following a link adds that entity, joined to whatever it's connected to.
        if (!graph.has(sel)) {
          graph.add(view);
          refreshGraphInfo();
        }
        graph.select(sel);
      }
      renderEntityPanel(view, inGraph);
    } catch (err) {
      if (!isCurrent() || err.status === 401) return;
      panel.replaceChildren(panelHead(kind), h('p', { class: 'error-text' }, err.message));
    }
  }

  // ---------- putting it together ----------

  let shownTable = null;

  function update() {
    const p = route();
    const view = ['table', 'search'].includes(p.get('view')) ? p.get('view') : 'graph';
    layout.dataset.view = view;
    for (const t of tabs.children) t.classList.toggle('current', t.dataset.view === (view === 'graph' ? 'graph' : 'table'));
    renderSidebar(p);
    if (view === 'graph') {
      shownTable = null;
      if (!started) startGraph(p.get('sel') && p.get('selKind') !== 'relation' ? p.get('sel') : 'root_memory');
    } else {
      // Selecting a row only moves the highlight, without reloading the table.
      const table = ['view', 'kind', 'type', 'parent', 'q', 'skip', 'order'].map((k) => p.get(k)).join('|');
      if (table === shownTable) {
        for (const row of tablePane.querySelectorAll('tr[data-key]')) row.classList.toggle('selected', row.dataset.key === p.get('sel'));
      } else {
        shownTable = table;
        renderTable(p);
      }
    }
    renderPanel(p, view === 'graph');
  }

  main = { update };
  loadTypes().then(update);
}

window.addEventListener('hashchange', () => {
  if (setupToken()) boot();
  else main?.update();
});
boot();
