'use strict';
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, boot, rid } = require('./helpers');
const { toCsv } = require('../src/csv');
const { parseQty, fmtQty, localDayStartUtc } = require('../src/util');

describe('units', () => {
  test('quantity parsing is exact and strict', () => {
    assert.equal(parseQty('12.5'), 12500); assert.equal(fmtQty(12500), '12.5'); assert.equal(fmtQty(30000000), '30000');
    assert.equal(parseQty('0.001'), 1);
    for (const bad of ['0', '-1', 'abc', '1.2345', '', '1e3', null]) assert.throws(() => parseQty(bad));
  });
  test('local day boundaries use configured timezone (Kuwait = UTC+3)', () => {
    assert.equal(localDayStartUtc('2026-03-10', 'Asia/Kuwait'), '2026-03-09T21:00:00.000Z');
  });
  test('CSV escapes and blocks formula injection', () => {
    const c = toCsv(['a', 'b'], [['=1+1', 'x,"y"'], ['+cmd', '@z'], ['-5', 'ok'], [5, null]]);
    assert.ok(c.startsWith('\uFEFF'));
    assert.ok(c.includes("'=1+1")); assert.ok(c.includes("'+cmd")); assert.ok(c.includes("'@z")); assert.ok(c.includes('"x,""y"""'));
  });
});

describe('auth & authorization', async () => {
  const f = await fixture(); after(() => f.close());
  test('bad login rejected; no session -> 401', async () => {
    const c = f.client();
    assert.equal((await c.login('site1', 'wrong-password')).status, 401);
    assert.equal((await c.req('GET', '/api/me')).status, 401);
    assert.equal((await c.req('GET', '/api/admin/trucks')).status, 401);
  });
  test('site user cannot reach any admin API', async () => {
    for (const [m, p] of [['GET', '/api/admin/trucks'], ['GET', '/api/admin/deliveries'], ['GET', '/api/admin/export/deliveries.csv'], ['GET', '/api/admin/audit'], ['GET', '/api/admin/users'], ['GET', '/api/admin/dashboard']])
      assert.equal((await f.s.req(m, p)).status, 403, p);
    assert.equal((await f.s.req('POST', '/api/admin/trucks', { truck_code: 'X', material_type_id: f.mat.id, capacity: '5' })).status, 403);
    assert.equal((await f.s.req('PUT', `/api/admin/trucks/${f.truck.id}`, { capacity: '1' })).status, 403);
    assert.equal((await f.s.req('PUT', '/api/admin/deliveries/1', { quantity: '1' })).status, 403);
    assert.equal((await f.s.req('DELETE', '/api/admin/deliveries/1')).status, 403);
  });
  test('admin cannot use site-user endpoints', async () => {
    assert.equal((await f.a.req('POST', '/api/scan', { token: 'x'.repeat(20) })).status, 403);
  });
  test('CSRF token required on state-changing requests', async () => {
    const r = await f.a.req('POST', '/api/admin/locations', { name: 'Z', code: 'Z' }, { noCsrf: true });
    assert.equal(r.status, 403);
  });
  test('deactivating a user kills their live session', async () => {
    const id = f.addUser('temp', 'site_user', f.locA.id); const c = f.client(); await c.login('temp');
    assert.equal((await c.req('GET', '/api/me')).status, 200);
    assert.equal((await f.a.req('PUT', `/api/admin/users/${id}`, { is_active: false })).status, 200);
    assert.equal((await c.req('GET', '/api/me')).status, 401);
    assert.equal((await f.client().login('temp')).status, 401);
  });
  test('passwords are never stored in plaintext; policy enforced', async () => {
    const row = f.db.prepare("SELECT password_hash FROM users WHERE username='site1'").get();
    assert.ok(row.password_hash.startsWith('scrypt$') && !row.password_hash.includes('password-1234'));
    assert.equal((await f.a.req('POST', '/api/admin/users', { name: 'N', username: 'n1', password: 'short', assigned_location_id: f.locA.id })).status, 400);
  });
  test('site user creation requires a valid location; role cannot be escalated', async () => {
    assert.equal((await f.a.req('POST', '/api/admin/users', { name: 'N', username: 'n2', password: 'longenough123' })).status, 400);
    const r = await f.a.req('POST', '/api/admin/users', { name: 'N', username: 'n3', password: 'longenough123', assigned_location_id: f.locA.id, role: 'admin' });
    assert.equal(r.data.role, 'site_user');
    assert.equal((await f.a.req('PUT', `/api/admin/users/${f.adminId}`, { is_active: false })).status, 409);   // last admin
  });
  test('security headers present', async () => {
    const r = await f.a.req('GET', '/health'); assert.ok(r.headers.get('content-security-policy')); assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  });
});

describe('truck administration', async () => {
  const f = await fixture(); after(() => f.close());
  test('validation: positive capacity, unique code, valid material', async () => {
    assert.equal((await f.a.req('POST', '/api/admin/trucks', { truck_code: 'Q1', material_type_id: f.mat.id, capacity: '0' })).status, 400);
    assert.equal((await f.a.req('POST', '/api/admin/trucks', { truck_code: 'Q1', material_type_id: f.mat.id, capacity: '-3' })).status, 400);
    assert.equal((await f.a.req('POST', '/api/admin/trucks', { truck_code: 't-100', material_type_id: f.mat.id, capacity: '3' })).status, 409);
    assert.equal((await f.a.req('POST', '/api/admin/trucks', { truck_code: 'Q2', material_type_id: 999, capacity: '3' })).status, 400);
  });
  test('QR tokens are unique, unpredictable and downloadable as PNG', async () => {
    const t1 = f.token(f.truck.id), t2 = f.token(f.truck2.id);
    assert.notEqual(t1, t2); assert.ok(t1.length >= 30);
    const r = await fetch(f.base + `/api/admin/trucks/${f.truck.id}/qr.png`, { headers: { Cookie: f.a.cookie } });
    assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/png');
    assert.equal((await fetch(f.base + `/api/admin/trucks/${f.truck.id}/qr.png`, { headers: { Cookie: f.s.cookie } })).status, 403);
  });
  test('QR rotation invalidates old token and is audited', async () => {
    const old = f.token(f.truck2.id);
    await f.a.req('POST', `/api/admin/trucks/${f.truck2.id}/rotate-qr`, {});
    assert.equal((await f.s.req('POST', '/api/scan', { token: old })).status, 404);
    assert.equal((await f.s.req('POST', '/api/scan', { token: f.token(f.truck2.id) })).status, 200);
    assert.ok(f.db.prepare("SELECT 1 FROM audit_log WHERE action='truck.qr_rotate'").get());
  });
  test('capacity/material/active changes are audited with before/after', async () => {
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { capacity: '31000' });
    const a = f.db.prepare("SELECT * FROM audit_log WHERE action='truck.capacity_change'").get();
    assert.equal(JSON.parse(a.before_json).capacity_milli, 30000000); assert.equal(JSON.parse(a.after_json).capacity_milli, 31000000);
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { capacity: '30000' });
  });
  test('audit log is immutable at the database level', () => {
    assert.throws(() => f.db.prepare("UPDATE audit_log SET action='x'").run(), /immutable/);
    assert.throws(() => f.db.prepare('DELETE FROM audit_log').run(), /immutable/);
  });
  test('DB constraints: capacity > 0, site user needs location', () => {
    assert.throws(() => f.db.prepare('UPDATE trucks SET capacity_milli=0').run());
    assert.throws(() => f.db.prepare("INSERT INTO users(name,username,password_hash,role,is_active,created_at,updated_at) VALUES('a','zz','h','site_user',1,'x','x')").run());
  });
});

describe('online confirmation', async () => {
  const f = await fixture(); after(() => f.close());
  test('scan shows truck, material, capacity, unit and the user\'s assigned location', async () => {
    const r = await f.s.req('POST', '/api/scan', { token: f.token(f.truck.id) });
    assert.equal(r.status, 200);
    assert.deepEqual([r.data.truck_code, r.data.material, r.data.capacity, r.data.unit, r.data.location.name], ['T-100', 'Fuel', '30000', 'litres', 'Site A']);
    assert.equal(r.data.duplicate_warning, null);
  });
  test('unknown / malformed tokens rejected', async () => {
    assert.equal((await f.s.req('POST', '/api/scan', { token: 'nope-nope-nope-nope-nope' })).status, 404);
    assert.equal((await f.s.req('POST', '/api/scan', { token: 5 })).status, 404);
    assert.equal((await f.s.req('POST', '/api/scan', {})).status, 404);
  });
  test('confirmation records full capacity; client-supplied quantity is ignored and an unassigned location is refused', async () => {
    const before = f.db.prepare('SELECT COUNT(*) c FROM deliveries').get().c;
    const bad = await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck.id), client_record_id: rid(), location_id: f.locB.id });
    assert.equal(bad.status, 403); assert.equal(bad.data.code, 'location_not_assigned');
    assert.equal(f.db.prepare('SELECT COUNT(*) c FROM deliveries').get().c, before);
    const r = await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck.id), client_record_id: rid(), quantity: '1' });
    assert.equal(r.status, 200);
    assert.equal(r.data.delivery.quantity, '30000'); assert.equal(r.data.delivery.unit, 'litres');
    const row = f.db.prepare('SELECT * FROM deliveries ORDER BY id DESC').get();
    assert.equal(row.location_id, f.locA.id); assert.equal(row.confirmed_by_user_id, f.uid); assert.equal(row.origin, 'online');
  });
  test('retry of the same confirmation does not create another record', async () => {
    const id = rid(); const before = f.db.prepare('SELECT COUNT(*) c FROM deliveries').get().c;
    const r1 = await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck2.id), client_record_id: id });
    const r2 = await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck2.id), client_record_id: id });
    assert.equal(r1.data.already_recorded, false); assert.equal(r2.data.already_recorded, true);
    assert.equal(r1.data.delivery.id, r2.data.delivery.id);
    assert.equal(f.db.prepare('SELECT COUNT(*) c FROM deliveries').get().c, before + 1);
  });
  test('simultaneous identical submissions create exactly one record', async () => {
    const id = rid(); const before = f.db.prepare('SELECT COUNT(*) c FROM deliveries').get().c;
    const rs = await Promise.all(Array.from({ length: 8 }, () => f.s.req('POST', '/api/deliveries', { token: f.token(f.truck.id), client_record_id: id })));
    assert.ok(rs.every((r) => r.status === 200));
    assert.equal(new Set(rs.map((r) => r.data.delivery.id)).size, 1);
    assert.equal(f.db.prepare('SELECT COUNT(*) c FROM deliveries').get().c, before + 1);
  });
  test('duplicate warning appears (5 min default) but a second legitimate trip is allowed', async () => {
    const w = await f.s.req('POST', '/api/scan', { token: f.token(f.truck.id) });
    assert.ok(w.data.duplicate_warning); assert.equal(w.data.duplicate_warning.window_minutes, 5);
    const r = await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck.id), client_record_id: rid() });
    assert.equal(r.status, 200); assert.equal(r.data.already_recorded, false);
  });
  test('warning window is admin-configurable; outside the window no warning', async () => {
    assert.equal((await f.s.req('PUT', '/api/admin/settings', { duplicate_window_minutes: 5 })).status, 403);
    assert.equal((await f.a.req('PUT', '/api/admin/settings', { duplicate_window_minutes: -1 })).status, 400);
    f.db.prepare("UPDATE deliveries SET confirmed_at_utc=?").run(new Date(Date.now() - 6 * 60000).toISOString());
    assert.equal((await f.s.req('POST', '/api/scan', { token: f.token(f.truck.id) })).data.duplicate_warning, null);
    await f.a.req('PUT', '/api/admin/settings', { duplicate_window_minutes: 10 });
    assert.ok((await f.s.req('POST', '/api/scan', { token: f.token(f.truck.id) })).data.duplicate_warning);
    await f.a.req('PUT', '/api/admin/settings', { duplicate_window_minutes: 5 });
  });
  test('inactive truck / inactive location / inactive material are refused and nothing is recorded', async () => {
    const before = f.db.prepare('SELECT COUNT(*) c FROM deliveries').get().c;
    await f.a.req('PUT', `/api/admin/trucks/${f.truck2.id}`, { is_active: false });
    let r = await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck2.id), client_record_id: rid() });
    assert.equal(r.status, 409); assert.equal(r.data.code, 'truck_inactive');
    await f.a.req('PUT', `/api/admin/trucks/${f.truck2.id}`, { is_active: true });
    await f.a.req('PUT', `/api/admin/materials/${f.mat2.id}`, { name: 'Gypsum', code: 'GYP', unit: 'tonnes', is_active: false });
    r = await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck2.id), client_record_id: rid() }); assert.equal(r.data.code, 'material_inactive');
    await f.a.req('PUT', `/api/admin/materials/${f.mat2.id}`, { name: 'Gypsum', code: 'GYP', unit: 'tonnes', is_active: true });
    await f.a.req('PUT', `/api/admin/locations/${f.locA.id}`, { name: 'Site A', code: 'A', is_active: false });
    r = await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck.id), client_record_id: rid() }); assert.equal(r.data.code, 'location_inactive');
    await f.a.req('PUT', `/api/admin/locations/${f.locA.id}`, { name: 'Site A', code: 'A', is_active: true });
    assert.equal(f.db.prepare('SELECT COUNT(*) c FROM deliveries').get().c, before);
  });
  test('capacity change does not alter historical quantities', async () => {
    const before = f.db.prepare('SELECT id, quantity_milli FROM deliveries').all();
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { capacity: '99999' });
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { truck_code: 'T-100-RENAMED' });
    assert.deepEqual(f.db.prepare('SELECT id, quantity_milli FROM deliveries').all(), before);
    assert.equal(f.db.prepare("SELECT COUNT(*) c FROM deliveries WHERE truck_code_snapshot='T-100'").get().c > 0, true);
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { truck_code: 'T-100', capacity: '30000' });
  });
  test('users see only their own recent deliveries', async () => {
    const other = f.addUser('site2', 'site_user', f.locB.id); const c = f.client(); await c.login('site2');
    assert.equal((await c.req('GET', '/api/my/deliveries')).data.deliveries.length, 0);
    assert.ok((await f.s.req('GET', '/api/my/deliveries')).data.deliveries.length > 0);
  });
});

describe('local CA certificate download', async () => {
  const os = require('os'), fs = require('fs'), path = require('path');
  const file = path.join(os.tmpdir(), 'test-ca-' + process.pid + '.crt'); fs.writeFileSync(file, '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n');
  const f = await fixture({ caCertFile: file }); const g = await fixture(); after(() => { f.close(); g.close(); fs.unlinkSync(file); });
  test('served when configured (public), 404 otherwise', async () => {
    const r = await fetch(f.base + '/ca.crt'); assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'application/x-x509-ca-cert');
    assert.equal((await fetch(g.base + '/ca.crt')).status, 404);
  });
});

describe('malformed input never causes a server error', async () => {
  const f = await fixture(); after(() => f.close());
  test('wrong-typed fields return 400, not 500', async () => {
    const cases = [['POST', '/api/admin/users', { name: 'N', username: 'zz1', password: 'longenough123', assigned_location_id: { x: 1 } }],
      ['PUT', '/api/admin/deliveries/1', { location_id: { a: 1 } }], ['POST', '/api/admin/trucks', { truck_code: 'Z', material_type_id: [1], capacity: '1' }],
      ['POST', '/api/admin/trucks', { truck_code: ['a'], material_type_id: f.mat.id, capacity: '1' }]];
    for (const [m, p, b] of cases) { const r = await f.a.req(m, p, b); assert.ok(r.status >= 400 && r.status < 500, `${p} -> ${r.status}`); }
    const r = await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck.id), client_record_id: ['rec-000000-abcdefghij'] });
    assert.ok(r.status >= 400 && r.status < 500);
  });
});
