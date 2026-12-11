/* The studio's page: one file, no dependencies. Data is only ever set as text, never as HTML. */
export const STUDIO_PAGE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>drizzle-firebird studio</title>
<style>
  :root {
    --bg: #f7f7f5; --panel: #ffffff; --line: #e3e2de; --text: #1f1f1d; --muted: #77756f;
    --accent: #b8452c; --accent-soft: #f6e5df; --hover: #f0efeb; --null: #a8a69f; --danger: #b3261e;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #161615; --panel: #1f1f1d; --line: #33322f; --text: #ecebe7; --muted: #9a988f;
      --accent: #e0775c; --accent-soft: #3a2620; --hover: #2a2926; --null: #6b6962; --danger: #f2827a;
    }
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; font: 14px/1.4 system-ui, -apple-system, Segoe UI, sans-serif; background: var(--bg); color: var(--text); display: grid; grid-template-columns: 260px 1fr; height: 100vh; }
  aside { border-right: 1px solid var(--line); background: var(--panel); display: flex; flex-direction: column; min-height: 0; }
  aside header { padding: 14px 14px 10px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
  aside header .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--accent); }
  aside input { margin: 0 12px 8px; }
  nav { overflow: auto; padding: 0 6px 12px; flex: 1; }
  nav h3 { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 14px 8px 4px; font-weight: 600; }
  nav button { display: flex; width: 100%; text-align: left; background: none; border: 0; padding: 5px 8px; border-radius: 6px; color: inherit; font: inherit; cursor: pointer; gap: 6px; }
  nav button:hover { background: var(--hover); }
  nav button.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  nav button .schema { color: var(--muted); font-weight: 400; }
  main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  .bar { display: flex; align-items: center; gap: 10px; padding: 10px 16px; border-bottom: 1px solid var(--line); background: var(--panel); flex-wrap: wrap; }
  .bar h1 { font-size: 16px; margin: 0 8px 0 0; }
  .bar .info { color: var(--muted); }
  .spacer { flex: 1; }
  input, select, textarea { font: inherit; color: inherit; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 5px 8px; }
  textarea { font-family: var(--mono); font-size: 13px; width: 100%; resize: vertical; }
  button.btn { font: inherit; border: 1px solid var(--line); background: var(--panel); color: inherit; border-radius: 6px; padding: 5px 11px; cursor: pointer; }
  button.btn:hover:not(:disabled) { background: var(--hover); }
  button.btn:disabled { opacity: .45; cursor: default; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.primary:hover:not(:disabled) { background: var(--accent); filter: brightness(1.08); }
  button.danger { color: var(--danger); }
  .content { flex: 1; overflow: auto; min-height: 0; }
  table.grid { border-collapse: separate; border-spacing: 0; font-size: 13px; min-width: 100%; }
  .grid th, .grid td { padding: 6px 10px; border-bottom: 1px solid var(--line); border-right: 1px solid var(--line); text-align: left; white-space: nowrap; max-width: 360px; overflow: hidden; text-overflow: ellipsis; }
  .grid th { position: sticky; top: 0; background: var(--panel); font-weight: 600; cursor: pointer; user-select: none; z-index: 1; }
  .grid th .type { display: block; font-weight: 400; color: var(--muted); font-size: 11px; font-family: var(--mono); }
  .grid th.key::after { content: " key"; color: var(--accent); font-size: 10px; font-weight: 600; }
  .grid td { font-family: var(--mono); font-size: 12.5px; }
  .grid td.num { text-align: right; }
  .grid tbody tr:hover td { background: var(--hover); }
  .grid tbody tr.editable { cursor: pointer; }
  .null { color: var(--null); font-style: italic; }
  .empty { padding: 40px; color: var(--muted); text-align: center; }
  .sql { padding: 16px; display: flex; flex-direction: column; gap: 10px; border-bottom: 1px solid var(--line); background: var(--panel); }
  .sql .row { display: flex; gap: 10px; align-items: center; }
  .toast { position: fixed; bottom: 16px; right: 16px; max-width: 520px; background: var(--danger); color: #fff; padding: 10px 14px; border-radius: 8px; white-space: pre-wrap; font-size: 13px; box-shadow: 0 6px 24px rgba(0,0,0,.2); }
  .toast.ok { background: #2f6f3e; }
  dialog { border: 1px solid var(--line); border-radius: 10px; padding: 0; background: var(--panel); color: var(--text); width: min(560px, 92vw); }
  dialog::backdrop { background: rgba(0,0,0,.35); }
  dialog form { display: flex; flex-direction: column; max-height: 80vh; }
  dialog h2 { margin: 0; padding: 14px 18px; font-size: 15px; border-bottom: 1px solid var(--line); }
  dialog .fields { overflow: auto; padding: 12px 18px; display: grid; grid-template-columns: max-content 1fr max-content; gap: 8px 12px; align-items: center; }
  dialog .fields label { font-weight: 600; font-size: 13px; }
  dialog .fields .type { display: block; font-weight: 400; color: var(--muted); font-family: var(--mono); font-size: 11px; }
  dialog .fields .nullbox { font-size: 12px; color: var(--muted); display: flex; gap: 4px; align-items: center; }
  dialog .actions { display: flex; gap: 8px; padding: 12px 18px; border-top: 1px solid var(--line); }
</style>
</head>
<body>
<aside>
  <header><span class="dot"></span>drizzle-firebird studio</header>
  <input id="filter" type="search" placeholder="Filter tables" aria-label="Filter tables">
  <nav id="nav"></nav>
</aside>
<main>
  <div class="bar" id="bar"></div>
  <div id="sqlpane" class="sql" hidden>
    <textarea id="sqltext" rows="7" spellcheck="false" placeholder="select * from rdb$database"></textarea>
    <div class="row"><button class="btn primary" id="runsql">Run</button><span class="info" id="sqlinfo">Ctrl+Enter runs the statement</span></div>
  </div>
  <div class="content" id="content"></div>
</main>
<dialog id="editor"><form method="dialog" id="editform">
  <h2 id="edittitle"></h2>
  <div class="fields" id="fields"></div>
  <div class="actions">
    <button class="btn danger" id="deleterow" type="button">Delete row</button>
    <span class="spacer"></span>
    <button class="btn" value="cancel" formnovalidate>Cancel</button>
    <button class="btn primary" id="saverow" type="button">Save</button>
  </div>
</form></dialog>
<script>
(function () {
  var params = new URLSearchParams(location.search);
  var token = params.get('token') || sessionStorage.getItem('studio-token') || '';
  sessionStorage.setItem('studio-token', token);
  history.replaceState(null, '', '/');

  var state = { relations: [], current: null, offset: 0, limit: 50, orderBy: undefined, desc: false, rows: [], total: 0, filter: '' };
  var $ = function (id) { return document.getElementById(id); };

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'text') node.textContent = attrs[k];
      else if (k === 'class') node.className = attrs[k];
      else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== undefined && attrs[k] !== false) node.setAttribute(k, attrs[k] === true ? '' : attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return node;
  }

  function toast(message, ok) {
    var t = el('div', { class: 'toast' + (ok ? ' ok' : ''), text: message, role: 'status' });
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, ok ? 2000 : 7000);
  }

  function api(path, body) {
    return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-studio-token': token }, body: JSON.stringify(body || {}) })
      .then(function (res) { return res.json().then(function (data) { if (!res.ok) throw new Error(data.error || res.statusText); return data; }); });
  }

  var NUMERIC = /^(SMALLINT|INTEGER|BIGINT|INT128|FLOAT|DOUBLE PRECISION|NUMERIC|DECIMAL|DECFLOAT)/;

  function cell(value, column) {
    if (value === null || value === undefined) return el('td', { class: 'null', text: 'NULL' });
    var text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    if (column && column.binary) text = text + ' bytes';
    return el('td', { class: column && NUMERIC.test(column.type) ? 'num' : '', text: text, title: text.length > 40 ? text : undefined });
  }

  function renderNav() {
    var nav = $('nav');
    nav.textContent = '';
    nav.appendChild(el('button', { class: state.current === 'sql' ? 'active' : '', text: 'SQL console', onclick: openSql }));
    ['table', 'view'].forEach(function (kind) {
      var items = state.relations.filter(function (r) { return r.kind === kind && r.key.toLowerCase().indexOf(state.filter) >= 0; });
      if (!items.length) return;
      nav.appendChild(el('h3', { text: kind === 'table' ? 'Tables' : 'Views' }));
      items.forEach(function (r) {
        nav.appendChild(el('button', { class: state.current && state.current.key === r.key ? 'active' : '', onclick: function () { openRelation(r); } },
          [r.schema ? el('span', { class: 'schema', text: r.schema + '.' }) : null, r.name]));
      });
    });
  }

  function renderBar() {
    var bar = $('bar');
    bar.textContent = '';
    if (state.current === 'sql') { bar.appendChild(el('h1', { text: 'SQL console' })); return; }
    var r = state.current;
    if (!r) { bar.appendChild(el('h1', { text: 'Pick a table' })); return; }
    var editable = r.kind === 'table' && r.primaryKey.length > 0;
    var last = Math.min(state.offset + state.rows.length, state.total);
    bar.appendChild(el('h1', { text: r.key }));
    bar.appendChild(el('span', { class: 'info', text: state.total ? (state.offset + 1) + '–' + last + ' of ' + state.total + ' rows' : 'no rows' }));
    if (r.kind === 'view') bar.appendChild(el('span', { class: 'info', text: '· view, read only' }));
    else if (!editable) bar.appendChild(el('span', { class: 'info', text: '· no primary key, read only' }));
    bar.appendChild(el('span', { class: 'spacer' }));
    var size = el('select', { 'aria-label': 'Rows per page', onchange: function (e) { state.limit = Number(e.target.value); state.offset = 0; load(); } },
      [25, 50, 100, 500].map(function (n) { return el('option', { value: n, selected: n === state.limit, text: n + ' / page' }); }));
    bar.appendChild(size);
    bar.appendChild(el('button', { class: 'btn', text: 'Previous', disabled: state.offset === 0, onclick: function () { state.offset = Math.max(0, state.offset - state.limit); load(); } }));
    bar.appendChild(el('button', { class: 'btn', text: 'Next', disabled: last >= state.total, onclick: function () { state.offset += state.limit; load(); } }));
    bar.appendChild(el('button', { class: 'btn', text: 'Refresh', onclick: load }));
    if (editable) bar.appendChild(el('button', { class: 'btn primary', text: 'Add row', onclick: function () { edit(null); } }));
  }

  function renderGrid(container, columns, rows, onRow) {
    container.textContent = '';
    if (!columns.length) { container.appendChild(el('div', { class: 'empty', text: 'No rows' })); return; }
    var head = el('tr', null, columns.map(function (c) {
      var arrow = state.current && state.current !== 'sql' && state.orderBy === c.name ? (state.desc ? ' ↓' : ' ↑') : '';
      return el('th', { class: c.key ? 'key' : '', title: 'Sort by ' + c.name, onclick: c.sortable ? function () {
        if (state.orderBy === c.name) state.desc = !state.desc; else { state.orderBy = c.name; state.desc = false; }
        state.offset = 0; load();
      } : undefined }, [c.name + arrow, c.type ? el('span', { class: 'type', text: c.type }) : null]);
    }));
    var body = el('tbody', null, rows.map(function (row) {
      return el('tr', { class: onRow ? 'editable' : '', onclick: onRow ? function () { onRow(row); } : undefined },
        columns.map(function (c) { return cell(row[c.name], c.column); }));
    }));
    container.appendChild(el('table', { class: 'grid' }, [el('thead', null, [head]), body]));
    if (!rows.length) container.appendChild(el('div', { class: 'empty', text: 'No rows' }));
  }

  var loads = 0;
  function load() {
    var r = state.current;
    if (!r || r === 'sql') return;
    var mine = ++loads;
    api('/api/rows', { relation: r.key, offset: state.offset, limit: state.limit, orderBy: state.orderBy, desc: state.desc })
      .then(function (data) {
        if (mine !== loads) return; // a later click asked for something else
        state.rows = data.rows; state.total = data.total;
        renderBar();
        var editable = r.kind === 'table' && r.primaryKey.length > 0;
        renderGrid($('content'), r.columns.map(function (c) {
          return { name: c.name, type: c.type, key: r.primaryKey.indexOf(c.name) >= 0, sortable: !c.binary, column: c };
        }), data.rows, editable ? edit : null);
      })
      .catch(function (e) { if (mine === loads) toast(e.message); });
  }

  function openRelation(r) {
    state.current = r; state.offset = 0; state.orderBy = undefined; state.desc = false; state.rows = []; state.total = 0;
    $('sqlpane').hidden = true;
    $('content').textContent = '';
    $('content').appendChild(el('div', { class: 'empty', text: 'Loading…' }));
    renderNav(); renderBar(); load();
  }

  function openSql() {
    state.current = 'sql';
    loads++;
    $('sqlpane').hidden = false;
    $('content').textContent = '';
    renderNav(); renderBar();
    $('sqltext').focus();
  }

  function runSql() {
    var text = $('sqltext').value;
    $('sqlinfo').textContent = 'Running…';
    api('/api/sql', { sql: text }).then(function (data) {
      var names = [];
      data.rows.forEach(function (row) { Object.keys(row).forEach(function (k) { if (names.indexOf(k) < 0) names.push(k); }); });
      $('sqlinfo').textContent = data.rows.length + (data.truncated ? '+ rows (first 1000 shown)' : ' rows') + ' · ' + data.ms + ' ms';
      renderGrid($('content'), names.map(function (n) { return { name: n }; }), data.rows, null);
      if (/^\s*(create|alter|drop|recreate)\b/i.test(text)) refreshStructure();
    }).catch(function (e) { $('sqlinfo').textContent = 'Failed'; toast(e.message); });
  }

  var editing = null;
  function edit(row) {
    var r = state.current;
    editing = { row: row, inputs: {} };
    $('edittitle').textContent = row ? 'Edit row in ' + r.key : 'Add row to ' + r.key;
    $('deleterow').hidden = !row;
    var fields = $('fields');
    fields.textContent = '';
    r.columns.forEach(function (c) {
      var fixed = c.generated || c.identity || c.binary;
      var value = row ? row[c.name] : null;
      var input;
      if (c.type === 'BOOLEAN') {
        input = el('select', { disabled: fixed }, [el('option', { value: 'true', text: 'true' }), el('option', { value: 'false', text: 'false' })]);
        input.value = value === false ? 'false' : 'true';
      } else if (/^BLOB SUB_TYPE TEXT/.test(c.type)) {
        input = el('textarea', { rows: 3, disabled: fixed });
        input.value = value === null || value === undefined ? '' : String(value);
      } else {
        input = el('input', { type: 'text', disabled: fixed, placeholder: fixed ? (c.generated ? 'computed' : c.identity ? 'identity' : 'binary') : row ? '' : 'default' });
        input.value = value === null || value === undefined || fixed ? '' : String(value);
      }
      var isNull = el('input', { type: 'checkbox', disabled: fixed, checked: row ? value === null : false });
      var touched = false;
      input.addEventListener('input', function () { touched = true; isNull.checked = false; });
      input.addEventListener('change', function () { touched = true; isNull.checked = false; });
      isNull.addEventListener('change', function () { touched = true; });
      fields.appendChild(el('label', null, [c.name, el('span', { class: 'type', text: c.type + (c.notNull ? ' not null' : '') })]));
      fields.appendChild(input);
      fields.appendChild(el('label', { class: 'nullbox' }, [isNull, 'NULL']));
      if (!fixed) editing.inputs[c.name] = function () {
        if (!touched) return undefined;
        if (isNull.checked) return null;
        return c.type === 'BOOLEAN' ? input.value === 'true' : input.value;
      };
    });
    $('editor').showModal();
  }

  function changes() {
    var values = {};
    Object.keys(editing.inputs).forEach(function (k) { var v = editing.inputs[k](); if (v !== undefined) values[k] = v; });
    return values;
  }

  function keyOf(row) {
    var key = {};
    state.current.primaryKey.forEach(function (c) { key[c] = row[c]; });
    return key;
  }

  $('saverow').addEventListener('click', function () {
    var r = state.current;
    var request = editing.row
      ? api('/api/update', { relation: r.key, key: keyOf(editing.row), values: changes() })
      : api('/api/insert', { relation: r.key, values: changes() });
    request.then(function () { $('editor').close(); toast('Saved', true); load(); }).catch(function (e) { toast(e.message); });
  });
  $('deleterow').addEventListener('click', function () {
    if (!confirm('Delete this row?')) return;
    api('/api/delete', { relation: state.current.key, key: keyOf(editing.row) })
      .then(function () { $('editor').close(); toast('Deleted', true); load(); })
      .catch(function (e) { toast(e.message); });
  });

  $('runsql').addEventListener('click', runSql);
  $('sqltext').addEventListener('keydown', function (e) { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runSql(); } });
  $('filter').addEventListener('input', function (e) { state.filter = e.target.value.toLowerCase(); renderNav(); });

  function refreshStructure() {
    return api('/api/structure', { refresh: true }).then(function (data) { state.relations = data.relations; renderNav(); });
  }
  api('/api/structure').then(function (data) {
    state.relations = data.relations;
    renderNav(); renderBar();
    var first = data.relations[0];
    if (first) openRelation(first); else openSql();
  }).catch(function (e) { toast(e.message); });
})();
</script>
</body>
</html>
`;
