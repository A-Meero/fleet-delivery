'use strict';
// Shared helpers: DOM builder (XSS-safe: text only), API client, IndexedDB store, formatting.
const FD = { csrf: null, me: null, settings: { timezone: 'Asia/Kuwait', duplicate_window_minutes: 5 } };

// Native append() renders null/false as text; make it skip empty children and flatten arrays.
const _append = Element.prototype.append;
Element.prototype.append = function (...nodes) { return _append.apply(this, nodes.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false)); };

FD.h = function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  const add = (x) => { if (Array.isArray(x)) x.forEach(add); else if (x !== null && x !== undefined && x !== false) el.append(x instanceof Node ? x : document.createTextNode(String(x))); };
  kids.forEach(add);
  return el;
};
const h = FD.h;

FD.api = async function api(method, path, body, { timeoutMs = 8000 } = {}) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
  let r;
  try {
    r = await fetch(path, { method, signal: ctl.signal, headers: { 'Content-Type': 'application/json', ...(FD.csrf ? { 'X-CSRF-Token': FD.csrf } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
  } catch (e) { throw Object.assign(new Error('Cannot reach the server'), { network: true }); } finally { clearTimeout(t); }
  let data = null; try { data = await r.json(); } catch { /* non-JSON */ }
  if (r.status === 401 && path !== '/api/login') { FD.csrf = null; if (FD.onAuthLost) FD.onAuthLost(); }
  if (!r.ok) throw Object.assign(new Error((data && data.error) || `Request failed (${r.status})`), { status: r.status, code: data && data.code });
  return data;
};

// ---- IndexedDB: kv (cached me/reference) + queue (offline deliveries) ----
FD.idb = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const rq = indexedDB.open('fleet-delivery', 1);
    rq.onupgradeneeded = () => { const d = rq.result; d.createObjectStore('kv'); d.createObjectStore('queue', { keyPath: 'client_record_id' }).createIndex('user_id', 'user_id'); };
    rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error);
  }));
  const run = async (store, mode, fn) => { const d = await open(); return new Promise((res, rej) => { const tx = d.transaction(store, mode); const out = fn(tx.objectStore(store)); tx.oncomplete = () => res(out && out.result !== undefined ? out.result : undefined); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); }); };
  return {
    get: (k) => run('kv', 'readonly', (s) => s.get(k)), set: (k, v) => run('kv', 'readwrite', (s) => s.put(v, k)), del: (k) => run('kv', 'readwrite', (s) => s.delete(k)),
    put: (rec) => run('queue', 'readwrite', (s) => s.put(rec)), remove: (id) => run('queue', 'readwrite', (s) => s.delete(id)),
    forUser: (uid) => run('queue', 'readonly', (s) => s.index('user_id').getAll(uid)),
  };
})();

FD.fmtTime = (iso) => (iso ? new Intl.DateTimeFormat('en-GB', { timeZone: FD.settings.timezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso)) : '');
FD.fmtDate = (iso) => (iso ? new Intl.DateTimeFormat('en-CA', { timeZone: FD.settings.timezone }).format(new Date(iso)) : '');   // YYYY-MM-DD
FD.fmtClock = (iso) => (iso ? new Intl.DateTimeFormat('en-GB', { timeZone: FD.settings.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso)) : '');
// Shift preview from the time of day (the server makes the authoritative decision): 06:00-17:59 morning, 18:00-05:59 night.
FD.shiftOf = (iso) => { const hr = Number(new Intl.DateTimeFormat('en-GB', { timeZone: FD.settings.timezone, hour: '2-digit', hourCycle: 'h23' }).format(new Date(iso))); return hr >= 6 && hr < 18 ? 'morning' : 'night'; };
FD.shiftLabel = (s) => (s === 'morning' ? 'Morning' : s === 'night' ? 'Night' : '—');
FD.fmtDuration = (s) => { if (s === null || s === undefined) return '—'; s = Math.round(s); if (s < 60) return `${s} s`; const hr = Math.floor(s / 3600), mi = Math.floor((s % 3600) / 60), se = s % 60; return hr ? `${hr} h ${String(mi).padStart(2, '0')} min` : `${mi} min ${String(se).padStart(2, '0')} s`; };
FD.uuid = () => (crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''));
FD.sha256 = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
FD.chip = (text, kind) => h('span', { class: 'chip ' + (kind || '') }, text);
FD.alert = (msg, kind = 'error') => h('div', { class: 'alert ' + kind, role: kind === 'error' ? 'alert' : 'status' }, msg);
FD.clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };

// Generic modal form. fields: [{name,label,type,options:[[value,label]],value,required,hint}]
// type 'checkboxes': several choices from options; value is an array, and the submitted value is an array of the checked option values (strings).
FD.modal = function modal(title, fields, onSubmit, { submitText = 'Save', extra } = {}) {
  const dlg = h('dialog', { class: 'modal' });
  const err = h('div'); const inputs = {};
  const form = h('form', { method: 'dialog', class: 'form', onsubmit: async (e) => {
    e.preventDefault(); FD.clear(err); btn.disabled = true;
    const vals = {};
    for (const f of fields) { const i = inputs[f.name]; vals[f.name] = f.type === 'checkbox' ? i.checked : f.type === 'checkboxes' ? [...i.querySelectorAll('input:checked')].map((x) => x.value) : i.value; }
    const missing = fields.find((f) => f.type === 'checkboxes' && f.required && !vals[f.name].length);
    if (missing) { err.append(FD.alert(`${missing.label}: choose at least one.`)); btn.disabled = false; return; }
    try { await onSubmit(vals); dlg.close(); dlg.remove(); } catch (ex) { err.append(FD.alert(ex.message)); btn.disabled = false; }
  } });
  const btn = h('button', { class: 'btn primary', type: 'submit' }, submitText);
  form.append(h('h2', {}, title));
  for (const f of fields) {
    let i;
    if (f.type === 'checkboxes') {
      const on = new Set((f.value || []).map(String));
      i = h('div', { class: 'checks', role: 'group', 'aria-label': f.label }, (f.options || []).map(([v, l]) => h('label', { class: 'check' }, h('input', { type: 'checkbox', value: v, checked: on.has(String(v)) }), h('span', {}, l))));
      inputs[f.name] = i;
      form.append(h('div', { class: 'field' }, h('span', { class: 'fieldlabel' }, f.label), i, f.hint ? h('small', { class: 'muted' }, f.hint) : null));
      continue;
    }
    if (f.type === 'select') i = h('select', { name: f.name }, (f.options || []).map(([v, l]) => h('option', { value: v }, l)));
    else if (f.type === 'checkbox') i = h('input', { type: 'checkbox', name: f.name });
    else i = h('input', { type: f.type || 'text', name: f.name, autocomplete: f.type === 'password' ? 'new-password' : 'off', step: f.step, inputmode: f.inputmode });
    if (f.required) i.required = true;
    if (f.type === 'checkbox') i.checked = !!f.value; else if (f.value !== undefined && f.value !== null) i.value = f.value;
    inputs[f.name] = i;
    form.append(h('label', { class: f.type === 'checkbox' ? 'check' : '' }, h('span', {}, f.label), i, f.hint ? h('small', {}, f.hint) : null));
  }
  form.append(err, extra || null, h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', onclick: () => { dlg.close(); dlg.remove(); } }, 'Cancel'), btn));
  dlg.append(form); document.body.append(dlg); dlg.showModal();
  return dlg;
};
FD.confirmBox = (title, text, okText, onOk) => FD.modal(title, [], onOk, { submitText: okText, extra: h('p', {}, text) });

FD.table = (cols, rows, empty = 'Nothing to show yet.') => rows.length
  ? h('div', { class: 'tablewrap' }, h('table', {}, h('thead', {}, h('tr', {}, cols.map((c) => h('th', {}, c.label)))), h('tbody', {}, rows.map((r) => h('tr', { class: r._cls }, cols.map((c) => h('td', { 'data-label': c.label }, c.render ? c.render(r) : r[c.key] ?? '')))))))
  : h('p', { class: 'empty' }, empty);
