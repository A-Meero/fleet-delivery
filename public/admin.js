'use strict';
// Administrator interface.
const Admin = { views: {} };
const A = (m, p, b) => FD.api(m, p, b);
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v != null)).toString();
const opts = (items, label, blank) => [...(blank ? [['', blank]] : []), ...items.map((i) => [i.id, label(i)])];
const tzFmt = (iso) => new Intl.DateTimeFormat('sv-SE', { timeZone: FD.settings.timezone, dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));
Admin.localToUtc = (s) => {   // 'YYYY-MM-DD HH:mm' in the configured time zone -> ISO UTC
  const m = s.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/); if (!m) throw new Error('Use the format YYYY-MM-DD HH:mm');
  const guess = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]);
  const p = new Intl.DateTimeFormat('en-US', { timeZone: FD.settings.timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(guess)).reduce((a, x) => (a[x.type] = x.value, a), {});
  const off = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(guess / 1000) * 1000;
  return new Date(guess - off).toISOString();
};
const yn = (b) => (b ? 'Yes' : 'No');
const activeChip = (a) => FD.chip(a ? 'Active' : 'Inactive', a ? 'ok' : '');

Admin.views.dashboard = async (box) => {
  const d = await A('GET', '/api/admin/dashboard');
  const grp = (title, rows) => h('div', { class: 'card' }, h('h3', {}, title), FD.table([{ label: 'Name', key: 'group' }, { label: 'Deliveries', key: 'deliveries' }, { label: 'Quantity', render: (r) => `${r.quantity} ${r.unit}` }], rows, 'No deliveries today.'));
  box.append(h('div', { class: 'grid' }, h('div', { class: 'card stat' }, h('p', { class: 'muted' }, `Deliveries today (${d.today})`), h('p', { class: 'big' }, String(d.count_today))),
    h('div', { class: 'card stat' }, h('p', { class: 'muted' }, 'Total quantity today (per unit)'), d.by_unit.length ? d.by_unit.map((u) => h('p', { class: 'big' }, `${u.quantity} ${u.unit}`)) : h('p', { class: 'big' }, '0')),
    h('div', { class: 'card stat' }, h('p', { class: 'muted' }, 'Offline records needing review'), h('p', { class: 'big' }, String(d.needs_review)), h('a', { href: '#deliveries' }, 'View deliveries')),
    h('div', { class: 'card stat' }, h('p', { class: 'muted' }, 'Rejected sync records'), h('p', { class: 'big' }, String(d.rejected_syncs)), h('a', { href: '#settings' }, 'Review'))),
    h('div', { class: 'grid' }, grp('By location', d.by_location), grp('By material', d.by_material), grp('By truck', d.by_truck)),
    h('div', { class: 'card' }, h('h3', {}, 'Recent confirmations'), Admin.deliveryTable(d.recent, false)));
};

Admin.deliveryTable = (rows, actions, reload) => FD.table([
  { label: 'Date', render: (r) => FD.fmtDate(r.confirmed_at_utc) }, { label: 'Time', render: (r) => FD.fmtClock(r.confirmed_at_utc) }, { label: 'Truck', key: 'truck_code' }, { label: 'Material', key: 'material' }, { label: 'Quantity', render: (r) => `${r.quantity} ${r.unit}` },
  { label: 'Location', key: 'location' }, { label: 'Driver', render: (r) => r.driver || '—' }, { label: 'Shift', render: (r) => FD.shiftLabel(r.shift) }, { label: 'By', key: 'user' },
  { label: 'Status', render: (r) => h('span', {}, r.is_deleted ? FD.chip('Deleted', 'err') : null, r.origin === 'offline' ? FD.chip(r.sync_status === 'needs_review' ? 'Offline – review' : 'Offline', r.sync_status === 'needs_review' ? 'warn' : '') : null, r.is_corrected ? FD.chip('Corrected') : null, r.trip_run_id ? FD.chip('Trip #' + r.trip_run_id) : null) },
  ...(actions ? [{ label: '', render: (r) => h('span', { class: 'row' }, h('button', { class: 'btn small', onclick: () => Admin.deliveryDetail(r.id) }, 'Details'),
    r.is_deleted ? null : [h('button', { class: 'btn small', onclick: () => Admin.editDelivery(r, reload) }, 'Edit'), h('button', { class: 'btn small danger', onclick: () => FD.modal('Delete delivery', [{ name: 'reason', label: 'Reason (optional)' }], async (v) => { await A('DELETE', `/api/admin/deliveries/${r.id}`, { reason: v.reason }); reload(); }, { submitText: 'Delete', extra: h('p', {}, `Delete the ${r.truck_code} delivery of ${r.quantity} ${r.unit}? It is removed from reports but remains in the audit history.`) }) }, 'Delete')]) }] : [])], rows, 'No deliveries match.');

Admin.deliveryDetail = async (id) => {
  const { delivery: d, history } = await A('GET', `/api/admin/deliveries/${id}`);
  const dlg = h('dialog', { class: 'modal wide' }, h('h2', {}, `Delivery #${d.id}`),
    h('dl', { class: 'facts' }, h('dt', {}, 'Truck'), h('dd', {}, d.truck_code), h('dt', {}, 'Material'), h('dd', {}, d.material), h('dt', {}, 'Quantity'), h('dd', {}, `${d.quantity} ${d.unit}`), h('dt', {}, 'Location'), h('dd', {}, d.location),
      h('dt', {}, 'Date'), h('dd', {}, FD.fmtDate(d.confirmed_at_utc)), h('dt', {}, 'Time'), h('dd', {}, `${FD.fmtClock(d.confirmed_at_utc)} (${FD.settings.timezone})`), h('dt', {}, 'Driver'), h('dd', {}, d.driver || 'None recorded'), h('dt', {}, 'Shift'), h('dd', {}, FD.shiftLabel(d.shift)), h('dt', {}, 'Trip'), h('dd', {}, d.trip_run_id ? `#${d.trip_run_id} (counted once for the whole trip)` : '—'), h('dt', {}, 'Server received'), h('dd', {}, tzFmt(d.server_received_at_utc)), h('dt', {}, 'Confirmed by'), h('dd', {}, d.user),
      h('dt', {}, 'Origin'), h('dd', {}, d.origin), h('dt', {}, 'Sync status'), h('dd', {}, d.sync_status + (d.review_note ? ` – ${d.review_note}` : ''))),
    h('h3', {}, 'Correction history'), history.length ? FD.table([{ label: 'When', render: (r) => tzFmt(r.at_utc) }, { label: 'Admin', key: 'actor' }, { label: 'Action', key: 'action' }, { label: 'Before', render: (r) => h('code', {}, r.before_json || '') }, { label: 'After', render: (r) => h('code', {}, r.after_json || '') }, { label: 'Reason', key: 'reason' }], history) : h('p', { class: 'empty' }, 'No corrections.'),
    h('div', { class: 'row end' }, h('button', { class: 'btn', onclick: () => { dlg.close(); dlg.remove(); } }, 'Close')));
  document.body.append(dlg); dlg.showModal();
};
Admin.editDelivery = async (r, reload) => {
  const [trucks, locs, mats, drivers] = await Promise.all([A('GET', '/api/admin/trucks'), A('GET', '/api/admin/locations'), A('GET', '/api/admin/materials'), A('GET', '/api/admin/drivers')]);
  FD.modal(`Edit delivery #${r.id}`, [
    { name: 'truck_id', label: 'Truck', type: 'select', options: opts(trucks.items, (t) => t.truck_code), value: r.truck_id }, { name: 'material_type_id', label: 'Material', type: 'select', options: opts(mats.items, (m) => `${m.name} (${m.unit})`), value: r.material_type_id },
    { name: 'location_id', label: 'Location', type: 'select', options: opts(locs.items, (l) => l.name), value: r.location_id }, { name: 'quantity', label: 'Quantity', required: true, value: r.quantity, inputmode: 'decimal' },
    { name: 'unit', label: 'Unit', required: true, value: r.unit }, { name: 'when', label: `Delivery time (${FD.settings.timezone}, YYYY-MM-DD HH:mm)`, required: true, value: tzFmt(r.confirmed_at_utc) },
    { name: 'driver_id', label: 'Driver', type: 'select', options: [['', '— none —'], ...drivers.items.map((d) => [d.id, `${d.name} (${FD.shiftLabel(d.shift)}${d.is_active ? '' : ', inactive'})`])], value: r.driver_id ?? '', hint: 'The shift is worked out from the delivery time and updates automatically when you change the time.' },
    { name: 'reason', label: 'Reason (optional)' }],
    async (v) => { await A('PUT', `/api/admin/deliveries/${r.id}`, { driver_id: v.driver_id === '' ? null : +v.driver_id, truck_id: +v.truck_id, material_type_id: +v.material_type_id, location_id: +v.location_id, quantity: v.quantity, unit: v.unit, confirmed_at_utc: Admin.localToUtc(v.when), reason: v.reason }); reload(); },
    { submitText: 'Save correction', extra: h('p', { class: 'muted small' }, 'The original values are kept in the audit history.') });
};

Admin.filterBar = async (onApply, { withGroup } = {}) => {
  const [locs, trucks, mats, users] = await Promise.all([A('GET', '/api/admin/locations'), A('GET', '/api/admin/trucks'), A('GET', '/api/admin/materials'), A('GET', '/api/admin/users')]);
  const f = {}; const mk = (n, label, el) => { f[n] = el; el.name = n; return h('label', {}, h('span', {}, label), el); };
  const sel = (items, lab, blank) => h('select', {}, opts(items, lab, blank).map(([v, l]) => h('option', { value: v }, l)));
  const form = h('form', { class: 'filters', onsubmit: (e) => { e.preventDefault(); onApply(Admin.filterValues(f)); } },
    withGroup ? mk('group_by', 'Group by', h('select', {}, [['date', 'Date'], ['location', 'Location'], ['material', 'Material'], ['truck', 'Truck']].map(([v, l]) => h('option', { value: v }, l)))) : null,
    mk('from', 'From', h('input', { type: 'date' })), mk('to', 'To', h('input', { type: 'date' })), mk('location_id', 'Location', sel(locs.items, (l) => l.name, 'All')), mk('truck_id', 'Truck', sel(trucks.items, (t) => t.truck_code, 'All')),
    mk('material_type_id', 'Material', sel(mats.items, (m) => m.name, 'All')), mk('user_id', 'Confirmed by', sel(users.items, (u) => u.name, 'All')),
    h('button', { class: 'btn primary', type: 'submit' }, 'Apply'));
  return { form, values: () => Admin.filterValues(f) };
};
Admin.filterValues = (f) => Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]));

Admin.views.deliveries = async (box) => {
  const list = h('div'); let filters = {}, offset = 0; const LIM = 50;
  const load = async () => {
    const r = await A('GET', '/api/admin/deliveries?' + qs({ ...filters, limit: LIM, offset }));
    FD.clear(list).append(h('div', { class: 'row between' }, h('span', { class: 'muted' }, `${r.total} record${r.total === 1 ? '' : 's'}`), h('a', { class: 'btn', href: '/api/admin/export/deliveries.csv?' + qs(filters) }, 'Export CSV (Excel-compatible)')),
      Admin.deliveryTable(r.items, true, load), h('div', { class: 'row' }, h('button', { class: 'btn', disabled: offset === 0, onclick: () => { offset = Math.max(0, offset - LIM); load(); } }, 'Previous'), h('button', { class: 'btn', disabled: offset + LIM >= r.total, onclick: () => { offset += LIM; load(); } }, 'Next')));
  };
  const fb = await Admin.filterBar((v) => { filters = v; offset = 0; load(); });
  box.append(h('div', { class: 'card' }, h('h2', {}, 'Deliveries'), fb.form, h('label', { class: 'check' }, h('input', { type: 'checkbox', onchange: (e) => { filters.include_deleted = e.target.checked ? '1' : ''; load(); } }), h('span', {}, 'Include deleted')), list)); load();
};

Admin.qrDialog = (t) => {
  const dlg = h('dialog', { class: 'modal' }, h('div', { class: 'label printable' }, h('h2', {}, t.truck_code), h('p', {}, `${t.material} – ${t.capacity} ${t.unit}`), h('img', { src: `/api/admin/trucks/${t.id}/qr.png?ts=${Date.now()}`, alt: `QR code for truck ${t.truck_code}`, class: 'qr' })),
    h('div', { class: 'row end noprint' }, h('a', { class: 'btn', href: `/api/admin/trucks/${t.id}/qr.png` }, 'Download PNG'), h('button', { class: 'btn', onclick: () => window.print() }, 'Print label'), h('button', { class: 'btn', onclick: () => { dlg.close(); dlg.remove(); } }, 'Close')));
  document.body.append(dlg); dlg.showModal();
};
Admin.views.trucks = async (box) => {
  const list = h('div'); let q = '';
  const mats = (await A('GET', '/api/admin/materials')).items, drivers = (await A('GET', '/api/admin/drivers')).items, routes = (await A('GET', '/api/admin/routes')).items;
  const drvOpts = (shift, cur) => [['', '— none —'], ...drivers.filter((d) => d.shift === shift && (d.is_active || d.id === cur)).map((d) => [d.id, d.name + (d.is_active ? '' : ' (inactive)')])];
  const form = (t, reload) => {
    const active = mats.filter((m) => m.is_active || (t && m.id === t.material_type_id));
    FD.modal(t ? `Edit ${t.truck_code}` : 'Add truck', [{ name: 'truck_code', label: 'Truck code / registration', required: true, value: t?.truck_code }, { name: 'display_name', label: 'Name (optional)', value: t?.display_name || '' },
      { name: 'material_type_id', label: 'Material', type: 'select', options: opts(active, (m) => `${m.name} (${m.unit})`), value: t?.material_type_id, required: true }, { name: 'capacity', label: 'Maximum load capacity (in the material’s unit)', required: true, value: t?.capacity, inputmode: 'decimal' },
      { name: 'morning_driver_id', label: 'Morning driver (06:00–18:00)', type: 'select', options: drvOpts('morning', t?.morning_driver?.id), value: t?.morning_driver?.id ?? '' },
      { name: 'night_driver_id', label: 'Night driver (18:00–06:00)', type: 'select', options: drvOpts('night', t?.night_driver?.id), value: t?.night_driver?.id ?? '' },
      { name: 'route_id', label: 'Trip route (optional)', type: 'select', options: [['', '— none: one scan = one delivery —'], ...routes.filter((r) => r.is_active || r.id === t?.route_id).map((r) => [r.id, r.name + (r.is_active ? '' : ' (inactive)')])], value: t?.route_id ?? '', hint: 'With a route, the truck is scanned at each stop in order and its load is counted once per trip.' },
      ...(t ? [{ name: 'is_active', label: 'Active', type: 'checkbox', value: t.is_active }] : [])],
      async (v) => { const body = { truck_code: v.truck_code, display_name: v.display_name, material_type_id: +v.material_type_id, capacity: v.capacity, morning_driver_id: v.morning_driver_id === '' ? null : +v.morning_driver_id, night_driver_id: v.night_driver_id === '' ? null : +v.night_driver_id, route_id: v.route_id === '' ? null : +v.route_id }; if (t) { body.is_active = v.is_active; await A('PUT', `/api/admin/trucks/${t.id}`, body); } else { await A('POST', '/api/admin/trucks', body); } reload(); },
      { extra: t ? h('p', { class: 'muted small' }, 'Changing capacity or material affects only future deliveries. Past deliveries keep their recorded values.') : null });
  };
  const load = async () => {
    const r = await A('GET', '/api/admin/trucks?' + qs({ q }));
    FD.clear(list).append(FD.table([{ label: 'Truck', key: 'truck_code' }, { label: 'Name', key: 'display_name' }, { label: 'Material', key: 'material' }, { label: 'Capacity', render: (t) => `${t.capacity} ${t.unit}` }, { label: 'Morning driver', render: (t) => (t.morning_driver ? t.morning_driver.name + (t.morning_driver.is_active ? '' : ' (inactive)') : '—') }, { label: 'Night driver', render: (t) => (t.night_driver ? t.night_driver.name + (t.night_driver.is_active ? '' : ' (inactive)') : '—') }, { label: 'Route', render: (t) => t.route || '—' }, { label: 'Status', render: (t) => activeChip(t.is_active) },
      { label: '', render: (t) => h('span', { class: 'row' }, h('button', { class: 'btn small', onclick: () => form(t, load) }, 'Edit'), h('button', { class: 'btn small', onclick: () => Admin.qrDialog(t) }, 'QR'), h('button', { class: 'btn small', onclick: () => { location.hash = '#deliveries'; } }, 'History'),
        h('button', { class: 'btn small danger', onclick: () => FD.confirmBox('Replace QR code', `Issue a new QR code for ${t.truck_code}? The printed label stops working immediately and a new one must be printed.`, 'Replace QR', async () => { await A('POST', `/api/admin/trucks/${t.id}/rotate-qr`, {}); load(); }) }, 'New QR')) }], r.items, 'No trucks yet. Add a material type first, then add trucks.'));
  };
  box.append(h('div', { class: 'card' }, h('div', { class: 'row between' }, h('h2', {}, 'Trucks'), h('button', { class: 'btn primary', onclick: () => (mats.some((m) => m.is_active) ? form(null, load) : alert('Create a material type first (Materials page).')) }, 'Add truck')),
    h('input', { type: 'search', placeholder: 'Search trucks', 'aria-label': 'Search trucks', oninput: (e) => { q = e.target.value; load(); } }), list)); load();
};

Admin.views.drivers = async (box) => {
  const list = h('div');
  const form = (d) => FD.modal(d ? `Edit ${d.name}` : 'Add driver', [{ name: 'name', label: 'Full name', required: true, value: d?.name }, { name: 'employee_no', label: 'Employee number (optional)', value: d?.employee_no || '' },
    { name: 'shift', label: 'Shift', type: 'select', options: [['morning', 'Morning (06:00–18:00)'], ['night', 'Night (18:00–06:00)']], value: d?.shift || 'morning' }, ...(d ? [{ name: 'is_active', label: 'Active', type: 'checkbox', value: d.is_active }] : [])],
    async (v) => { if (d) await A('PUT', `/api/admin/drivers/${d.id}`, v); else await A('POST', '/api/admin/drivers', v); load(); },
    { extra: h('p', { class: 'muted small' }, d ? 'Assign drivers to trucks on the Trucks page. A driver must be removed from their trucks before the shift can be changed. Inactive drivers are not recorded on new deliveries; past deliveries keep their driver.' : 'After adding the driver, assign them to a truck on the Trucks page.') });
  const load = async () => { const r = await A('GET', '/api/admin/drivers'); FD.clear(list).append(FD.table([{ label: 'Name', key: 'name' }, { label: 'Employee no.', render: (d) => d.employee_no || '—' }, { label: 'Shift', render: (d) => FD.shiftLabel(d.shift) }, { label: 'Truck(s)', render: (d) => d.trucks || '—' }, { label: 'Status', render: (d) => activeChip(d.is_active) },
    { label: '', render: (d) => h('button', { class: 'btn small', onclick: () => form(d) }, 'Edit') }], r.items, 'No drivers yet.')); };
  box.append(h('div', { class: 'card' }, h('div', { class: 'row between' }, h('h2', {}, 'Drivers'), h('button', { class: 'btn primary', onclick: () => form(null) }, 'Add driver')),
    h('p', { class: 'muted small' }, 'Each truck can have one morning driver and one night driver. The shift of a delivery comes from the time it is confirmed.'), list)); load();
};
Admin.views.locations = async (box) => {
  const list = h('div');
  const form = (l) => FD.modal(l ? 'Edit location' : 'Add location', [{ name: 'name', label: 'Name', required: true, value: l?.name }, { name: 'code', label: 'Code', required: true, value: l?.code }, { name: 'description', label: 'Description (optional)', value: l?.description || '' }, ...(l ? [{ name: 'is_active', label: 'Active', type: 'checkbox', value: l.is_active }] : [])],
    async (v) => { if (l) await A('PUT', `/api/admin/locations/${l.id}`, v); else await A('POST', '/api/admin/locations', v); load(); },
    { extra: l ? h('p', { class: 'muted small' }, 'Deactivating a location stops new confirmations there. Users assigned to it will see a message until reassigned. History is kept.') : null });
  const load = async () => { const r = await A('GET', '/api/admin/locations'); FD.clear(list).append(FD.table([{ label: 'Name', key: 'name' }, { label: 'Code', key: 'code' }, { label: 'Active users', key: 'active_users' }, { label: 'Status', render: (l) => activeChip(l.is_active) }, { label: '', render: (l) => h('button', { class: 'btn small', onclick: () => form(l) }, 'Edit') }], r.items, 'No locations yet.')); };
  box.append(h('div', { class: 'card' }, h('div', { class: 'row between' }, h('h2', {}, 'Locations'), h('button', { class: 'btn primary', onclick: () => form(null) }, 'Add location')), list)); load();
};
Admin.views.materials = async (box) => {
  const list = h('div');
  const form = (m) => FD.modal(m ? 'Edit material' : 'Add material', [{ name: 'name', label: 'Name', required: true, value: m?.name }, { name: 'code', label: 'Code', required: true, value: m?.code }, { name: 'unit', label: 'Unit of measure (e.g. litres, tonnes)', required: true, value: m?.unit }, ...(m ? [{ name: 'is_active', label: 'Active', type: 'checkbox', value: m.is_active }] : [])],
    async (v) => { if (m) await A('PUT', `/api/admin/materials/${m.id}`, v); else await A('POST', '/api/admin/materials', v); load(); },
    { extra: m ? h('p', { class: 'muted small' }, 'Changing a unit does not convert existing quantities. Past deliveries keep the unit they were recorded with.') : null });
  const load = async () => { const r = await A('GET', '/api/admin/materials'); FD.clear(list).append(FD.table([{ label: 'Name', key: 'name' }, { label: 'Code', key: 'code' }, { label: 'Unit', key: 'unit' }, { label: 'Status', render: (m) => activeChip(m.is_active) }, { label: '', render: (m) => h('button', { class: 'btn small', onclick: () => form(m) }, 'Edit') }], r.items, 'No material types yet. Add the first one to begin.')); };
  box.append(h('div', { class: 'card' }, h('div', { class: 'row between' }, h('h2', {}, 'Materials'), h('button', { class: 'btn primary', onclick: () => form(null) }, 'Add material')), list)); load();
};
Admin.views.users = async (box) => {
  const list = h('div'); const locs = (await A('GET', '/api/admin/locations')).items;
  const form = (u) => FD.modal(u ? `Edit ${u.username}` : 'Add site user', [{ name: 'name', label: 'Full name', required: true, value: u?.name }, ...(u ? [] : [{ name: 'username', label: 'Username', required: true }]),
    { name: 'location_ids', label: 'Assigned locations', type: 'checkboxes', options: opts(locs, (l) => l.name + (l.is_active ? '' : ' (inactive)')), value: u ? u.location_ids : [], required: true,
      hint: 'Tick every location this user works at. With more than one, the user picks where they are each time they scan a truck.' },
    { name: 'password', label: u ? 'New password (leave blank to keep)' : 'Initial password (min 10 characters)', type: 'password', required: !u }, ...(u ? [{ name: 'is_active', label: 'Active', type: 'checkbox', value: u.is_active }] : [])],
    async (v) => { const location_ids = v.location_ids.map(Number);
      if (u) await A('PUT', `/api/admin/users/${u.id}`, { name: v.name, location_ids, is_active: v.is_active, ...(v.password ? { new_password: v.password } : {}) }); else await A('POST', '/api/admin/users', { name: v.name, username: v.username, password: v.password, location_ids }); load(); });
  const load = async () => { const r = await A('GET', '/api/admin/users'); FD.clear(list).append(FD.table([{ label: 'Name', key: 'name' }, { label: 'Username', key: 'username' }, { label: 'Role', render: (u) => (u.role === 'admin' ? 'Administrator' : 'Site user') }, { label: 'Locations', render: (u) => (u.locations && u.locations.length ? u.locations.map((l) => l.name).join(', ') : u.location_name || '—') }, { label: 'Status', render: (u) => activeChip(u.is_active) },
    { label: '', render: (u) => h('button', { class: 'btn small', onclick: () => (u.role === 'admin' ? FD.modal(`Administrator ${u.username}`, [{ name: 'name', label: 'Full name', value: u.name, required: true }, { name: 'password', label: 'New password (leave blank to keep)', type: 'password' }, { name: 'is_active', label: 'Active', type: 'checkbox', value: u.is_active }], async (v) => { await A('PUT', `/api/admin/users/${u.id}`, { name: v.name, is_active: v.is_active, ...(v.password ? { new_password: v.password } : {}) }); load(); }) : form(u)) }, 'Edit') }], r.items)); };
  box.append(h('div', { class: 'card' }, h('div', { class: 'row between' }, h('h2', {}, 'Users'), h('button', { class: 'btn primary', onclick: () => (locs.length ? form(null) : alert('Create a location first.')) }, 'Add site user')),
    h('p', { class: 'muted small' }, 'Administrator accounts are created only with the server command-line tool.'), list)); load();
};
Admin.views.reports = async (box) => {
  const out = h('div'); let cur = { group_by: 'date' };
  const load = async (v) => { cur = { ...v }; const r = await A('GET', '/api/admin/reports/totals?' + qs(cur));
    FD.clear(out).append(h('div', { class: 'row between' }, h('span', { class: 'muted' }, `Dates are in ${FD.settings.timezone}. Quantities with different units are never added together.`), h('a', { class: 'btn', href: '/api/admin/export/totals.csv?' + qs(cur) }, 'Export totals CSV')),
      FD.table([{ label: r.label, key: 'group' }, { label: 'Unit', key: 'unit' }, { label: 'Deliveries', key: 'deliveries' }, { label: 'Total quantity', key: 'quantity' }], r.rows, 'No deliveries match.'), h('a', { class: 'btn', href: '/api/admin/export/deliveries.csv?' + qs(cur) }, 'Export matching deliveries CSV')); };
  const fb = await Admin.filterBar(load, { withGroup: true });
  box.append(h('div', { class: 'card' }, h('h2', {}, 'Delivery totals'), fb.form, out)); load({ group_by: 'date' });
};
Admin.views.settings = async (box) => {
  const s = await A('GET', '/api/admin/settings');
  const input = h('input', { type: 'number', min: 0, max: 1440, step: 1, value: s.duplicate_window_minutes, id: 'dupwin' }), msg = h('div');
  const rej = (await A('GET', '/api/admin/rejected-syncs')).items, audit = (await A('GET', '/api/admin/audit?limit=100')).items;
  box.append(h('div', { class: 'card' }, h('h2', {}, 'Settings'), h('form', { class: 'form', onsubmit: async (e) => { e.preventDefault(); FD.clear(msg); try { await A('PUT', '/api/admin/settings', { duplicate_window_minutes: Number(input.value) }); msg.append(FD.alert('Saved.', 'ok')); } catch (x) { msg.append(FD.alert(x.message)); } } },
    h('label', {}, h('span', {}, 'Duplicate-delivery warning window (minutes)'), input, h('small', {}, `A warning is shown when the same truck was confirmed at the same location within this time. It never blocks a delivery. Time zone: ${s.timezone} (set on the server).`)), msg, h('button', { class: 'btn primary', type: 'submit' }, 'Save'))),
    h('div', { class: 'card' }, h('h3', {}, 'Rejected synchronization records'), FD.table([{ label: 'Received', render: (r) => tzFmt(r.received_at_utc) }, { label: 'User', key: 'user' }, { label: 'Reason', key: 'reason' }, { label: 'Status', render: (r) => (r.reviewed ? FD.chip('Reviewed') : FD.chip('Open', 'warn')) },
      { label: '', render: (r) => (r.reviewed ? null : h('button', { class: 'btn small', onclick: async () => { await A('POST', `/api/admin/rejected-syncs/${r.id}/review`, {}); FD.route(); } }, 'Mark reviewed')) }], rej, 'None.')),
    h('div', { class: 'card' }, h('h3', {}, 'Audit trail (latest 100)'), FD.table([{ label: 'When', render: (r) => tzFmt(r.at_utc) }, { label: 'Admin', render: (r) => r.actor || 'system' }, { label: 'Action', key: 'action' }, { label: 'Record', render: (r) => `${r.entity} ${r.entity_id ?? ''}` }, { label: 'Before', render: (r) => h('code', {}, r.before_json || '') }, { label: 'After', render: (r) => h('code', {}, r.after_json || '') }, { label: 'Reason', key: 'reason' }], audit, 'No entries.')));
};

// ---------- routes ----------
Admin.views.routes = async (box) => {
  const list = h('div'), locs = (await A('GET', '/api/admin/locations')).items;
  const modeLabel = { both: 'entry + exit', entry: 'entry only', exit: 'exit only' };
  const sel = (options, value, onchange) => { const el = h('select', { onchange: (e) => onchange(e.target.value) }, options.map(([v, l]) => h('option', { value: v }, l))); el.value = value; return el; };
  const edit = (route) => {
    const blank = () => ({ location_id: '', scan_mode: 'both', max_minutes: '', min_minutes: '' });
    const stops = route ? route.stops.map((s) => ({ location_id: s.location_id, scan_mode: s.scan_mode, max_minutes: s.max_minutes ?? '', min_minutes: s.min_minutes ?? '' })) : [blank(), blank()];
    const name = h('input', { value: route?.name || '', required: true, maxlength: 80 }), desc = h('input', { value: route?.description || '' }), err = h('div'), rows = h('div');
    const active = route ? h('input', { type: 'checkbox' }) : null; if (active) active.checked = route.is_active;
    const move = (i, j) => { [stops[i], stops[j]] = [stops[j], stops[i]]; stops[0].max_minutes = ''; draw(); };
    const draw = () => FD.clear(rows).append(stops.map((s, i) => h('div', { class: 'stop' }, h('strong', {}, `Stop ${i + 1}`),
      h('label', {}, h('span', {}, 'Location'), sel([['', 'Choose…'], ...locs.map((l) => [l.id, l.name + (l.is_active ? '' : ' (inactive)') + (l.active_users ? '' : ' – no site user')])], s.location_id, (v) => { s.location_id = v; })),
      h('label', {}, h('span', {}, 'Scans at this stop'), sel([['both', 'Entry + exit'], ['entry', 'Entry only'], ['exit', 'Exit only']], s.scan_mode, (v) => { s.scan_mode = v; if (v !== 'both') s.min_minutes = ''; draw(); })),
      h('label', {}, h('span', {}, 'Max minutes since previous scan (optional)'), h('input', i === 0 ? { type: 'number', disabled: true, placeholder: 'not applicable' } : { type: 'number', min: 1, max: 1440, value: s.max_minutes, inputmode: 'numeric', oninput: (e) => { s.max_minutes = e.target.value; } })),
      h('label', {}, h('span', {}, 'Min minutes between entry and exit (optional)'), h('input', s.scan_mode === 'both' ? { type: 'number', min: 1, max: 1440, value: s.min_minutes, inputmode: 'numeric', oninput: (e) => { s.min_minutes = e.target.value; } } : { type: 'number', disabled: true, placeholder: 'needs entry + exit' })),
      h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn small', 'aria-label': `Move stop ${i + 1} up`, disabled: i === 0, onclick: () => move(i, i - 1) }, '↑'), h('button', { type: 'button', class: 'btn small', 'aria-label': `Move stop ${i + 1} down`, disabled: i === stops.length - 1, onclick: () => move(i, i + 1) }, '↓'),
        h('button', { type: 'button', class: 'btn small danger', disabled: stops.length === 1, onclick: () => { stops.splice(i, 1); stops[0].max_minutes = ''; draw(); } }, 'Remove')))));
    const dlg = h('dialog', { class: 'modal wide' }, h('form', { class: 'form', onsubmit: async (e) => {
      e.preventDefault(); FD.clear(err);
      try { await A(route ? 'PUT' : 'POST', route ? `/api/admin/routes/${route.id}` : '/api/admin/routes', { name: name.value, description: desc.value, ...(active ? { is_active: active.checked } : {}), stops: stops.map((s) => ({ location_id: s.location_id === '' ? null : +s.location_id, scan_mode: s.scan_mode, max_minutes: s.max_minutes === '' ? null : +s.max_minutes, min_minutes: s.scan_mode === 'both' && s.min_minutes !== '' ? +s.min_minutes : null })) }); dlg.close(); dlg.remove(); load(); }
      catch (x) { err.append(FD.alert(x.message)); } } },
      h('h2', {}, route ? `Edit ${route.name}` : 'Add route'), h('label', {}, h('span', {}, 'Route name'), name), h('label', {}, h('span', {}, 'Description (optional)'), desc),
      active ? h('label', { class: 'check' }, active, h('span', {}, 'Active')) : null,
      h('p', { class: 'muted small' }, 'A truck on this route is scanned at each stop in this order. The site user assigned to that stop\'s location confirms. The full load is counted once, at the first scan of the last stop. If a limit is set and more minutes pass between the previous scan and this stop, the trip is flagged (scans are never blocked). For stops with both scans you can also set a minimum time between entry and exit: an exit scanned sooner is refused. Changes apply to new trips; trips already running keep their route.'),
      rows, h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', onclick: () => { if (stops.length < 30) { stops.push(blank()); draw(); } } }, 'Add stop')), err,
      h('div', { class: 'row end' }, h('button', { type: 'button', class: 'btn', onclick: () => { dlg.close(); dlg.remove(); } }, 'Cancel'), h('button', { class: 'btn primary', type: 'submit' }, 'Save route'))));
    draw(); document.body.append(dlg); dlg.showModal();
  };
  const load = async () => { const r = await A('GET', '/api/admin/routes'); FD.clear(list).append(FD.table([{ label: 'Route', key: 'name' },
    { label: 'Stops (in order)', render: (rt) => h('div', {}, rt.stops.map((s) => h('div', {}, `${s.position}. ${s.location_name} – ${modeLabel[s.scan_mode]}${s.max_minutes ? `, max ${s.max_minutes} min` : ''}${s.min_minutes ? `, min ${s.min_minutes} min between entry and exit` : ''}`, s.active_users ? null : FD.chip('no site user', 'warn')))) },
    { label: 'Trucks', render: (rt) => rt.trucks.join(', ') || '—' }, { label: 'Status', render: (rt) => activeChip(rt.is_active) }, { label: '', render: (rt) => h('button', { class: 'btn small', onclick: () => edit(rt) }, 'Edit') }], r.items, 'No routes yet. Add a route, then assign trucks to it on the Trucks page.')); };
  box.append(h('div', { class: 'card' }, h('div', { class: 'row between' }, h('h2', {}, 'Routes'), h('button', { class: 'btn primary', onclick: () => edit(null) }, 'Add route')),
    h('p', { class: 'muted small' }, 'A route is an ordered list of stops. Each stop is a location where a site user waits for the truck; choose entry, exit or both scans per stop.'), list)); load();
};

// ---------- trips ----------
Admin.views.trips = async (box) => {
  const trucks = (await A('GET', '/api/admin/trucks')).items, out = h('div'), heldBox = h('div');
  let filters = {}, offset = 0; const LIM = 50;
  const stat = { open: ['Open', 'warn'], completed: ['Completed', 'ok'], incomplete: ['Incomplete', 'err'] };
  const detail = async (id) => {
    const { run, steps } = await A('GET', `/api/admin/trips/${id}`);
    const dlg = h('dialog', { class: 'modal wide' }, h('h2', {}, `Trip #${run.id} – ${run.truck_code}`),
      h('p', {}, h('span', {}, `${run.route} · ${run.quantity} ${run.unit} of ${run.material} · `), FD.chip(stat[run.status][0], stat[run.status][1]), run.over_threshold ? FD.chip('Over limit', 'err') : null, run.delivery_id ? FD.chip('Delivery counted') : null),
      run.closed_reason ? h('p', { class: 'muted' }, `Closed: ${run.closed_reason}`) : null, h('p', { class: 'muted' }, `Total time first to last scan: ${FD.fmtDuration(run.total_seconds)}`),
      FD.table([{ label: '#', render: (s) => s.index + 1 }, { label: 'Stop', render: (s) => `${s.stop_number}. ${s.location}` }, { label: 'Scan', render: (s) => (s.kind === 'entry' ? 'Entry' : 'Exit') },
        { label: 'Date', render: (s) => (s.scan ? FD.fmtDate(s.scan.scanned_at_utc) : '') }, { label: 'Time', render: (s) => (s.scan ? FD.fmtClock(s.scan.scanned_at_utc) : 'Not yet') }, { label: 'By', render: (s) => s.scan?.user || '' },
        { label: 'Since previous scan', render: (s) => (s.scan ? FD.fmtDuration(s.scan.seconds_since_previous) : '') }, { label: 'Limit', render: (s) => [s.threshold_minutes ? `max ${s.threshold_minutes} min` : null, s.min_gap_minutes ? `min ${s.min_gap_minutes} min` : null].filter(Boolean).join('; ') || '—' },
        { label: 'Result', render: (s) => (!s.scan ? '' : s.scan.exceeded ? FD.chip('Over limit', 'err') : s.threshold_minutes ? FD.chip('Within limit', 'ok') : null) },
        { label: 'Source', render: (s) => (s.scan ? FD.chip(s.scan.origin === 'offline' ? 'Offline (device clock)' : 'Online', s.scan.origin === 'offline' ? 'warn' : '') : null) }], steps),
      h('div', { class: 'row end' }, h('button', { class: 'btn', onclick: () => { dlg.close(); dlg.remove(); } }, 'Close')));
    document.body.append(dlg); dlg.showModal();
  };
  const loadHeld = async () => { const r = (await A('GET', '/api/admin/trips/held')).items;
    FD.clear(heldBox).append(r.length ? h('div', { class: 'card' }, h('h3', {}, 'Scans received from phones but not yet placed in a trip'), h('p', { class: 'muted small' }, 'These arrived before the earlier steps of their trip. They are placed automatically when the earlier scans arrive; dismiss one only if it will never be placed.'),
      FD.table([{ label: 'Received', render: (x) => tzFmt(x.received_at_utc) }, { label: 'Truck', key: 'truck_code' }, { label: 'Location', key: 'location' }, { label: 'User', key: 'user' }, { label: 'Status', render: (x) => FD.chip(x.status, x.status === 'held' ? 'warn' : '') }, { label: 'Reason', key: 'reason' },
        { label: '', render: (x) => (x.status === 'held' ? h('button', { class: 'btn small', onclick: async () => { await A('POST', `/api/admin/trips/held/${x.id}/dismiss`, {}); loadHeld(); } }, 'Dismiss') : null) }], r)) : null); };
  const load = async () => {
    const r = await A('GET', '/api/admin/trips?' + qs({ ...filters, limit: LIM, offset }));
    FD.clear(out).append(h('div', { class: 'row between' }, h('span', { class: 'muted' }, `${r.total} trip${r.total === 1 ? '' : 's'}`), h('a', { class: 'btn', href: '/api/admin/export/trip-scans.csv?' + qs(filters) }, 'Export trip scans CSV')),
      FD.table([{ label: 'Trip', render: (t) => `#${t.id}` }, { label: 'Truck', key: 'truck_code' }, { label: 'Route', key: 'route' }, { label: 'Started date', render: (t) => FD.fmtDate(t.started_at_utc) }, { label: 'Started time', render: (t) => FD.fmtClock(t.started_at_utc) },
        { label: 'Progress', render: (t) => `${t.scans_done} / ${t.steps_total}` }, { label: 'Total time', render: (t) => FD.fmtDuration(t.total_seconds) }, { label: 'Status', render: (t) => h('span', {}, FD.chip(stat[t.status][0], stat[t.status][1]), t.over_threshold ? FD.chip('Over limit', 'err') : null) },
        { label: '', render: (t) => h('span', { class: 'row' }, h('button', { class: 'btn small', onclick: () => detail(t.id) }, 'Details'),
          t.status === 'open' ? h('button', { class: 'btn small danger', onclick: () => FD.modal(`Close trip #${t.id}`, [{ name: 'reason', label: 'Reason (optional)' }], async (v) => { await A('POST', `/api/admin/trips/${t.id}/close`, { reason: v.reason }); load(); }, { submitText: 'Close trip', extra: h('p', {}, 'The trip is marked incomplete (the truck can then start a new trip). Its scans are kept.') }) }, 'Close') : null) }], r.items, 'No trips yet.'),
      h('div', { class: 'row' }, h('button', { class: 'btn', disabled: offset === 0, onclick: () => { offset = Math.max(0, offset - LIM); load(); } }, 'Previous'), h('button', { class: 'btn', disabled: offset + LIM >= r.total, onclick: () => { offset += LIM; load(); } }, 'Next')));
  };
  const f = {}; const field = (n, label, el) => { f[n] = el; return h('label', {}, h('span', {}, label), el); };
  const form = h('form', { class: 'filters', onsubmit: (e) => { e.preventDefault(); filters = Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.type === 'checkbox' ? (el.checked ? '1' : '') : el.value])); offset = 0; load(); } },
    field('status', 'Status', h('select', {}, [['', 'All'], ['open', 'Open'], ['completed', 'Completed'], ['incomplete', 'Incomplete']].map(([v, l]) => h('option', { value: v }, l)))),
    field('truck_id', 'Truck', h('select', {}, [['', 'All'], ...trucks.filter((t) => t.route).map((t) => [t.id, t.truck_code])].map(([v, l]) => h('option', { value: v }, l)))), field('from', 'From', h('input', { type: 'date' })), field('to', 'To', h('input', { type: 'date' })),
    h('label', { class: 'check' }, (f.flagged = h('input', { type: 'checkbox' })), h('span', {}, 'Over limit only')), h('button', { class: 'btn primary', type: 'submit' }, 'Apply'));
  box.append(h('div', { class: 'card' }, h('h2', {}, 'Trips'), h('p', { class: 'muted small' }, `Times are shown in ${FD.settings.timezone}. Offline scans use the phone's clock.`), form, out), heldBox);
  load(); loadHeld();
};
