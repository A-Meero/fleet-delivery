'use strict';
// A site user can be assigned to several locations and picks the one they are at when confirming a delivery.
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, rid } = require('./helpers');

describe('multiple locations per user', async () => {
  const f = await fixture(); after(() => f.close());
  const locC = (await f.a.req('POST', '/api/admin/locations', { name: 'Site C', code: 'C' })).data;
  let user;

  test('admin creates a site user with several locations; the main one is among them', async () => {
    const r = await f.a.req('POST', '/api/admin/users', { name: 'Multi', username: 'multi', password: 'password-1234', location_ids: [f.locB.id, f.locA.id, f.locA.id] });
    assert.equal(r.status, 200); user = r.data;
    assert.deepEqual(user.location_ids.slice().sort(), [f.locA.id, f.locB.id].sort());
    assert.equal(user.assigned_location_id, f.locB.id);
    assert.deepEqual(user.locations.map((l) => l.name), ['Site A', 'Site B']);
  });
  test('creating or editing a user needs at least one valid location', async () => {
    assert.equal((await f.a.req('POST', '/api/admin/users', { name: 'X', username: 'x1', password: 'password-1234', location_ids: [] })).status, 400);
    assert.equal((await f.a.req('POST', '/api/admin/users', { name: 'X', username: 'x2', password: 'password-1234' })).status, 400);
    assert.equal((await f.a.req('POST', '/api/admin/users', { name: 'X', username: 'x3', password: 'password-1234', location_ids: [99999] })).status, 400);
    assert.equal((await f.a.req('PUT', `/api/admin/users/${user.id}`, { location_ids: [] })).status, 400);
    assert.equal((await f.a.req('PUT', `/api/admin/users/${user.id}`, { location_ids: 'abc' })).status, 400);
  });
  test('the site user sees all their locations; location counts include extra assignments', async () => {
    const s = f.client(); await s.login('multi');
    const me = (await s.req('GET', '/api/me')).data.user;
    assert.deepEqual(me.locations.map((l) => l.name), ['Site A', 'Site B']);
    const locs = (await f.a.req('GET', '/api/admin/locations')).data.items;
    assert.equal(locs.find((l) => l.id === f.locB.id).active_users, 1);
    assert.equal(locs.find((l) => l.id === f.locA.id).active_users, 2);
  });
  test('scan and confirmation record the location the user picked', async () => {
    const s = f.client(); await s.login('multi');
    const sc = await s.req('POST', '/api/scan', { token: f.token(f.truck.id), location_id: f.locA.id });
    assert.equal(sc.status, 200); assert.equal(sc.data.location.name, 'Site A');
    const r = await s.req('POST', '/api/deliveries', { token: f.token(f.truck.id), client_record_id: rid(), location_id: String(f.locA.id) });
    assert.equal(r.status, 200);
    assert.equal(f.db.prepare('SELECT location_id FROM deliveries WHERE id=?').get(r.data.delivery.id).location_id, f.locA.id);
    // the duplicate warning is per location: the same truck at Site B is not a duplicate
    assert.equal((await s.req('POST', '/api/scan', { token: f.token(f.truck.id), location_id: f.locB.id })).data.duplicate_warning, null);
    assert.ok((await s.req('POST', '/api/scan', { token: f.token(f.truck.id), location_id: f.locA.id })).data.duplicate_warning);
    // without a pick, the main location is used
    const r2 = await s.req('POST', '/api/deliveries', { token: f.token(f.truck2.id), client_record_id: rid() });
    assert.equal(f.db.prepare('SELECT location_id FROM deliveries WHERE id=?').get(r2.data.delivery.id).location_id, f.locB.id);
  });
  test('a location the user is not assigned to is refused', async () => {
    const s = f.client(); await s.login('multi');
    for (const loc of [locC.id, 'x', { a: 1 }]) {
      const r = await s.req('POST', '/api/deliveries', { token: f.token(f.truck.id), client_record_id: rid(), location_id: loc });
      assert.equal(r.status, 403); assert.equal(r.data.code, 'location_not_assigned');
    }
    assert.equal((await s.req('POST', '/api/scan', { token: f.token(f.truck.id), location_id: locC.id })).status, 403);
  });
  test('offline: reference has a signed snapshot per truck and location; records sync at the chosen location', async () => {
    const s = f.client(); await s.login('multi');
    const ref = (await s.req('GET', '/api/reference')).data;
    assert.deepEqual(ref.locations.map((l) => l.name), ['Site A', 'Site B']);
    assert.equal(ref.trucks.length, 4);
    const atB = ref.trucks.find((t) => t.snapshot.truck_id === f.truck.id && t.snapshot.location_id === f.locB.id);
    const rec = { client_record_id: rid(), snapshot: atB.snapshot, sig: atB.sig, client_recorded_at: new Date(Date.now() - 1000).toISOString() };
    const r = await s.req('POST', '/api/sync', { records: [rec] });
    assert.equal(r.data.results[0].status, 'accepted'); assert.equal(r.data.results[0].sync_status, 'synced');
    assert.equal(f.db.prepare('SELECT location_id FROM deliveries WHERE client_record_id=?').get(rec.client_record_id).location_id, f.locB.id);
  });
  test('admin edits the locations; a record captured at a removed location is flagged for review', async () => {
    const s = f.client(); await s.login('multi');
    const ref = (await s.req('GET', '/api/reference')).data;
    const atA = ref.trucks.find((t) => t.snapshot.truck_id === f.truck2.id && t.snapshot.location_id === f.locA.id);
    const r = await f.a.req('PUT', `/api/admin/users/${user.id}`, { location_ids: [locC.id, f.locB.id] });
    assert.equal(r.status, 200); assert.deepEqual(r.data.location_ids.slice().sort(), [f.locB.id, locC.id].sort());
    assert.equal(r.data.assigned_location_id, f.locB.id);   // main location kept while still assigned
    const audit = f.db.prepare("SELECT * FROM audit_log WHERE action='user.location_change' AND entity_id=? ORDER BY id DESC").get(String(user.id));
    assert.ok(audit && JSON.parse(audit.after_json).location_ids.includes(locC.id));
    const rec = { client_record_id: rid(), snapshot: atA.snapshot, sig: atA.sig, client_recorded_at: new Date(Date.now() - 1000).toISOString() };
    const sy = await s.req('POST', '/api/sync', { records: [rec] });
    assert.equal(sy.data.results[0].sync_status, 'needs_review');
    // an older client that sends only assigned_location_id moves the user to that single location
    const r2 = await f.a.req('PUT', `/api/admin/users/${user.id}`, { assigned_location_id: f.locA.id });
    assert.deepEqual(r2.data.location_ids, [f.locA.id]); assert.equal(r2.data.assigned_location_id, f.locA.id);
  });
});

describe('upgrade from single-location users', () => {
  test('on start-up, existing users keep their location as their only assignment', () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const { openDb } = require('../src/db');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-')), file = path.join(dir, 'db.sqlite'), now = new Date().toISOString();
    try {
      let db = openDb(file);
      const loc = db.prepare("INSERT INTO locations(name,code,is_active,created_at,updated_at) VALUES('Old','OLD',1,?,?)").run(now, now).lastInsertRowid;
      const u = db.prepare("INSERT INTO users(name,username,password_hash,role,assigned_location_id,is_active,created_at,updated_at) VALUES('L','legacy','h','site_user',?,1,?,?)").run(loc, now, now).lastInsertRowid;
      db.exec('DROP TABLE user_locations');   // as before this version
      db.close();
      db = openDb(file);
      assert.deepEqual(db.prepare('SELECT location_id FROM user_locations WHERE user_id=?').all(u).map((r) => r.location_id), [Number(loc)]);
      db.close();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
