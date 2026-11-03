'use strict';
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, rid } = require('./helpers');

const mkRec = (ref, truckIdx = 0, atOffsetMs = 1000) => {
  const t = ref.trucks[truckIdx];
  return { client_record_id: rid(), snapshot: t.snapshot, sig: t.sig, client_recorded_at: new Date(Date.now() + atOffsetMs - 2000).toISOString() };
};
const countD = (f) => f.db.prepare('SELECT COUNT(*) c FROM deliveries').get().c;

describe('offline reference data & sync', async () => {
  const f = await fixture(); after(() => f.close());
  const getRef = async (c = f.s) => (await c.req('GET', '/api/reference')).data;

  test('reference data has location, signed truck snapshots, and no raw QR tokens or other-user data', async () => {
    const ref = await getRef();
    assert.equal(ref.location.name, 'Site A'); assert.equal(ref.trucks.length, 2);
    const raw = JSON.stringify(ref);
    assert.ok(!raw.includes(f.token(f.truck.id)) && !raw.includes(f.token(f.truck2.id)));
    assert.equal(ref.trucks[0].snapshot.user_id, f.uid);
  });
  test('valid offline record is accepted with historical values and offline origin; server receipt time is separate', async () => {
    const ref = await getRef(); const rec = mkRec(ref, 0);
    const r = await f.s.req('POST', '/api/sync', { records: [rec] });
    assert.equal(r.data.results[0].status, 'accepted');
    const row = f.db.prepare('SELECT * FROM deliveries WHERE client_record_id=?').get(rec.client_record_id);
    assert.equal(row.origin, 'offline'); assert.equal(row.quantity_milli, 30000000); assert.equal(row.unit, 'litres');
    assert.equal(row.client_recorded_at_utc, new Date(rec.client_recorded_at).toISOString()); assert.ok(row.server_received_at_utc);
    assert.equal(row.confirmed_at_utc, row.client_recorded_at_utc); assert.equal(row.sync_status, 'synced');
  });
  test('re-sync of the same record (many times, concurrently) never creates another delivery', async () => {
    const ref = await getRef(); const rec = mkRec(ref, 1); const before = countD(f);
    const rs = await Promise.all(Array.from({ length: 6 }, () => f.s.req('POST', '/api/sync', { records: [rec, rec] })));
    const all = rs.flatMap((r) => r.data.results.map((x) => x.status));
    assert.equal(all.filter((s) => s === 'accepted').length, 1); assert.ok(all.every((s) => s === 'accepted' || s === 'duplicate'));
    assert.equal(countD(f), before + 1);
  });
  test('tampered quantity / material / truck / location in snapshot is rejected and kept for admin review', async () => {
    const ref = await getRef(); const before = countD(f);
    for (const [k, v] of [['capacity_milli', 999000000], ['material_name', 'Water'], ['truck_id', f.truck2.id], ['location_id', f.locB.id], ['unit', 'tonnes']]) {
      const rec = mkRec(ref, 0); rec.snapshot = { ...rec.snapshot, [k]: v };
      const r = await f.s.req('POST', '/api/sync', { records: [rec] });
      assert.equal(r.data.results[0].status, 'rejected', k); assert.match(r.data.results[0].reason, /integrity/);
    }
    assert.equal(countD(f), before);
    assert.equal(f.db.prepare('SELECT COUNT(*) c FROM rejected_syncs').get().c, 5);
    const list = await f.a.req('GET', '/api/admin/rejected-syncs'); assert.equal(list.data.items.length, 5);
  });
  test('forged signature and unsigned records are rejected', async () => {
    const ref = await getRef(); const rec = mkRec(ref, 0); rec.sig = 'AAAA';
    assert.equal((await f.s.req('POST', '/api/sync', { records: [rec] })).data.results[0].status, 'rejected');
    const r2 = { client_record_id: rid(), snapshot: { ...ref.trucks[0].snapshot }, client_recorded_at: new Date().toISOString() };
    assert.equal((await f.s.req('POST', '/api/sync', { records: [r2] })).data.results[0].status, 'rejected');
  });
  test('another user cannot submit records captured by someone else', async () => {
    const ref = await getRef(); const rec = mkRec(ref, 0);
    f.addUser('site3', 'site_user', f.locA.id); const c = f.client(); await c.login('site3');
    assert.equal((await c.req('POST', '/api/sync', { records: [rec] })).data.results[0].status, 'rejected');
    // and after the real owner syncs it, the other user also cannot claim the same id
    await f.s.req('POST', '/api/sync', { records: [rec] });
    assert.equal((await c.req('POST', '/api/sync', { records: [rec] })).data.results[0].status, 'rejected');
  });
  test('future and implausibly early timestamps are rejected', async () => {
    const ref = await getRef();
    assert.equal((await f.s.req('POST', '/api/sync', { records: [mkRec(ref, 0, 3600000)] })).data.results[0].status, 'rejected');
    assert.equal((await f.s.req('POST', '/api/sync', { records: [mkRec(ref, 0, -86400000)] })).data.results[0].status, 'rejected');
    assert.equal((await f.s.req('POST', '/api/sync', { records: [{ client_record_id: rid(), snapshot: ref.trucks[0].snapshot, sig: ref.trucks[0].sig, client_recorded_at: 'garbage' }] })).data.results[0].status, 'rejected');
  });
  test('unauthenticated sync is refused', async () => {
    assert.equal((await f.client().req('POST', '/api/sync', { records: [] })).status, 401);
  });
  test('record stays valid after truck is deactivated AND capacity/material change (historical values preserved)', async () => {
    const ref = await getRef(); const rec = mkRec(ref, 0);
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { capacity: '5', material_type_id: f.mat2.id, is_active: false });
    const r = await f.s.req('POST', '/api/sync', { records: [rec] });
    assert.equal(r.data.results[0].status, 'accepted');
    const row = f.db.prepare('SELECT * FROM deliveries WHERE client_record_id=?').get(rec.client_record_id);
    assert.deepEqual([row.quantity_milli, row.unit, row.material_name_snapshot, row.truck_id], [30000000, 'litres', 'Fuel', f.truck.id]);
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { capacity: '30000', material_type_id: f.mat.id, is_active: true });
  });
  test('user reassigned before sync: record keeps ORIGINAL location and is flagged needs_review', async () => {
    const ref = await getRef(); const rec = mkRec(ref, 0);
    await f.a.req('PUT', `/api/admin/users/${f.uid}`, { assigned_location_id: f.locB.id });
    const c = f.client(); await c.login('site1');
    const r = await c.req('POST', '/api/sync', { records: [rec] });
    assert.deepEqual([r.data.results[0].status, r.data.results[0].sync_status], ['accepted', 'needs_review']);
    const row = f.db.prepare('SELECT * FROM deliveries WHERE client_record_id=?').get(rec.client_record_id);
    assert.equal(row.location_id, f.locA.id); assert.ok(row.review_note);
    const dash = await f.a.req('GET', '/api/admin/dashboard'); assert.ok(dash.data.needs_review >= 1);
    await f.a.req('PUT', `/api/admin/users/${f.uid}`, { assigned_location_id: f.locA.id });
    assert.ok(f.db.prepare("SELECT 1 FROM audit_log WHERE action='user.location_change'").get());
  });
  test('deactivated user cannot sync until reactivated; then their record is accepted', async () => {
    const ref = await getRef(); const rec = mkRec(ref, 0);
    await f.a.req('PUT', `/api/admin/users/${f.uid}`, { is_active: false });
    assert.equal((await f.s.req('POST', '/api/sync', { records: [rec] })).status, 401);
    assert.equal((await f.client().login('site1')).status, 401);
    await f.a.req('PUT', `/api/admin/users/${f.uid}`, { is_active: true });
    f.s = f.client(); await f.s.login('site1');
    assert.equal((await f.s.req('POST', '/api/sync', { records: [rec] })).data.results[0].status, 'accepted');
  });
  test('batch handling: mixed results are reported per record', async () => {
    const ref = await getRef(); const good = mkRec(ref, 0); const badr = { ...mkRec(ref, 0), sig: 'x' };
    const r = await f.s.req('POST', '/api/sync', { records: [good, badr, { nonsense: true }] });
    assert.deepEqual(r.data.results.map((x) => x.status), ['accepted', 'rejected', 'rejected']);
    assert.equal((await f.s.req('POST', '/api/sync', { records: 'x' })).status, 400);
  });
});

describe('admin corrections, deletion, reports, export', async () => {
  const f = await fixture(); after(() => f.close());
  let d1, d2, d3;
  test('setup deliveries', async () => {
    const mk = async (tr) => (await f.s.req('POST', '/api/deliveries', { token: f.token(tr.id), client_record_id: rid() })).data.delivery;
    d1 = await mk(f.truck); d2 = await mk(f.truck); d3 = await mk(f.truck2);
    assert.ok(d1 && d2 && d3);
  });
  test('totals are grouped per unit and never mix units', async () => {
    const r = await f.a.req('GET', '/api/admin/reports/totals?group_by=location');
    const rows = r.data.rows.filter((x) => x.group === 'Site A');
    assert.deepEqual(rows.map((x) => [x.unit, x.deliveries, x.quantity]).sort(), [['litres', 2, '60000'], ['tonnes', 1, '12.5']]);
    const byDate = (await f.a.req('GET', '/api/admin/reports/totals?group_by=date')).data.rows;
    assert.equal(byDate.length, 2);
  });
  test('admin can edit every business field; original preserved in audit; flagged corrected', async () => {
    const r = await f.a.req('PUT', `/api/admin/deliveries/${d1.id}`, { truck_id: f.truck2.id, location_id: f.locB.id, material_type_id: f.mat2.id, quantity: '7.25', unit: 'tonnes', confirmed_at_utc: '2026-01-05T08:00:00Z', reason: '' });
    assert.equal(r.status, 200); assert.equal(r.data.quantity, '7.25'); assert.equal(r.data.is_corrected, 1);
    const a = f.db.prepare("SELECT * FROM audit_log WHERE action='delivery.correct' AND entity_id=?").get(String(d1.id));
    assert.equal(JSON.parse(a.before_json).quantity, '30000'); assert.equal(JSON.parse(a.after_json).quantity, '7.25');
    assert.equal(a.actor_user_id, f.adminId); assert.equal(a.reason, null);   // reason optional
    const det = await f.a.req('GET', `/api/admin/deliveries/${d1.id}`); assert.equal(det.data.history.length, 1); assert.equal(det.data.delivery.is_corrected, true);
    assert.equal((await f.a.req('PUT', `/api/admin/deliveries/${d1.id}`, { quantity: '-1' })).status, 400);
    assert.equal((await f.a.req('PUT', `/api/admin/deliveries/${d1.id}`, { truck_id: 9999 })).status, 400);
  });
  test('reports reflect corrected values', async () => {
    const r = await f.a.req('GET', '/api/admin/reports/totals?group_by=location');
    const b = r.data.rows.find((x) => x.group === 'Site B'); assert.equal(b.quantity, '7.25'); assert.equal(b.unit, 'tonnes');
  });
  test('deletion is soft, audited, optional reason, excluded from totals, still retrievable by admins', async () => {
    assert.equal((await f.a.req('DELETE', `/api/admin/deliveries/${d2.id}`, {})).status, 200);
    assert.equal(f.db.prepare('SELECT is_deleted FROM deliveries WHERE id=?').get(d2.id).is_deleted, 1);
    const a = f.db.prepare("SELECT * FROM audit_log WHERE action='delivery.delete'").get(); assert.equal(JSON.parse(a.before_json).quantity, '30000');
    const rows = (await f.a.req('GET', '/api/admin/reports/totals?group_by=material')).data.rows;
    assert.ok(!rows.some((x) => x.group === 'Fuel'));
    assert.equal((await f.a.req('GET', '/api/admin/deliveries')).data.items.some((x) => x.id === d2.id), false);
    assert.equal((await f.a.req('GET', '/api/admin/deliveries?include_deleted=1')).data.items.some((x) => x.id === d2.id), true);
    assert.equal((await f.a.req('PUT', `/api/admin/deliveries/${d2.id}`, { quantity: '1' })).status, 409);
    assert.equal((await f.a.req('DELETE', `/api/admin/deliveries/${d2.id}`, {})).status, 409);
  });
  test('deleted record does not trigger duplicate warning', async () => {
    const w = await f.s.req('POST', '/api/scan', { token: f.token(f.truck.id) }); assert.equal(w.data.duplicate_warning, null);
  });
  test('filters: date range uses configured timezone, location, truck, user, material', async () => {
    const q = async (s) => (await f.a.req('GET', '/api/admin/deliveries?' + s)).data;
    assert.equal((await q(`location_id=${f.locB.id}`)).total, 1);
    assert.equal((await q(`truck_id=${f.truck2.id}`)).total, 2);
    assert.equal((await q(`material_type_id=${f.mat2.id}`)).total, 2);
    assert.equal((await q(`user_id=${f.uid}`)).total, 2);
    assert.equal((await q('from=2026-01-05&to=2026-01-05')).total, 1);       // d1 at 08:00Z = 11:00 Kuwait on Jan 5
    assert.equal((await q('from=2026-01-06&to=2026-01-06')).total, 0);
    f.db.prepare('UPDATE deliveries SET confirmed_at_utc=? WHERE id=?').run('2026-02-01T21:30:00.000Z', d3.id);   // = Feb 2, 00:30 Kuwait
    assert.equal((await q('from=2026-02-02&to=2026-02-02')).total, 1); assert.equal((await q('from=2026-02-01&to=2026-02-01')).total, 0);
    assert.equal((await f.a.req('GET', '/api/admin/deliveries?from=bad')).status, 400);
  });
  test('CSV export respects filters, has headers/BOM, protects against formula injection, admin-only', async () => {
    f.db.prepare("UPDATE users SET name='=HYPERLINK(\"x\")' WHERE id=?").run(f.uid);
    const all = await f.a.req('GET', '/api/admin/export/deliveries.csv');
    assert.equal(all.status, 200); assert.ok(all.data.startsWith('ID,'));
    const raw = new Uint8Array(await (await fetch(f.base + '/api/admin/export/deliveries.csv', { headers: { Cookie: f.a.cookie } })).arrayBuffer());
    assert.deepEqual([...raw.slice(0, 3)], [0xEF, 0xBB, 0xBF]);   // UTF-8 BOM so Excel reads it correctly
    assert.ok(all.data.includes("'=HYPERLINK")); assert.ok(!all.data.includes(f.token(f.truck.id)));
    assert.equal(all.data.trim().split('\r\n').length, 1 + 2);                       // header + 2 non-deleted
    const filt = await f.a.req('GET', `/api/admin/export/deliveries.csv?location_id=${f.locB.id}`);
    assert.equal(filt.data.trim().split('\r\n').length, 2);
    assert.equal((await f.s.req('GET', '/api/admin/export/deliveries.csv')).status, 403);
    const t = await f.a.req('GET', '/api/admin/export/totals.csv?group_by=truck'); assert.ok(t.data.includes('Unit'));
  });
  test('dashboard returns consistent figures; audit/settings endpoints work', async () => {
    const d = (await f.a.req('GET', '/api/admin/dashboard')).data; assert.ok(d.timezone === 'Asia/Kuwait'); assert.ok(Array.isArray(d.by_unit));
    assert.ok((await f.a.req('GET', '/api/admin/audit')).data.items.length > 0);
  });
});
