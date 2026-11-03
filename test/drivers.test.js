'use strict';
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { fixture, rid } = require('./helpers');
const { shiftFor } = require('../src/util');
const { openDb, SCHEMA } = require('../src/db');

const TZ = 'Asia/Kuwait';
const nowShift = () => shiftFor(new Date(), TZ);
const last = (f) => f.db.prepare('SELECT * FROM deliveries ORDER BY id DESC').get();

describe('shift calculation', () => {
  test('06:00-17:59 is morning, 18:00-05:59 is night (Asia/Kuwait, UTC+3)', () => {
    const at = (iso) => shiftFor(iso, TZ);
    assert.equal(at('2026-03-10T02:59:59Z'), 'night');     // 05:59:59
    assert.equal(at('2026-03-10T03:00:00Z'), 'morning');   // 06:00:00
    assert.equal(at('2026-03-10T14:59:59Z'), 'morning');   // 17:59:59
    assert.equal(at('2026-03-10T15:00:00Z'), 'night');     // 18:00:00
    assert.equal(at('2026-03-10T21:00:00Z'), 'night');     // 00:00 next day
    assert.equal(at('2026-03-10T09:00:00Z'), 'morning');   // noon
  });
  test('uses the configured time zone, not the server clock zone', () => {
    assert.equal(shiftFor('2026-03-10T03:00:00Z', 'UTC'), 'night');        // 03:00 UTC
    assert.equal(shiftFor('2026-03-10T03:00:00Z', 'Asia/Kuwait'), 'morning');
  });
});

describe('driver administration', async () => {
  const f = await fixture(); after(() => f.close());
  test('only administrators can manage drivers', async () => {
    assert.equal((await f.s.req('GET', '/api/admin/drivers')).status, 403);
    assert.equal((await f.s.req('POST', '/api/admin/drivers', { name: 'X', shift: 'night' })).status, 403);
    assert.equal((await f.s.req('PUT', `/api/admin/trucks/${f.truck.id}`, { morning_driver_id: null })).status, 403);
  });
  test('validation: name and shift required, employee number unique', async () => {
    assert.equal((await f.a.req('POST', '/api/admin/drivers', { name: '', shift: 'night' })).status, 400);
    assert.equal((await f.a.req('POST', '/api/admin/drivers', { name: 'X', shift: 'evening' })).status, 400);
    assert.equal((await f.a.req('POST', '/api/admin/drivers', { name: 'Dup', employee_no: 'E1', shift: 'night' })).status, 409);
    const ok = await f.a.req('POST', '/api/admin/drivers', { name: 'No Number', shift: 'night' }); assert.equal(ok.status, 200); assert.equal(ok.data.employee_no, null);
    assert.equal((await f.a.req('POST', '/api/admin/drivers', { name: 'Also None', shift: 'night' })).status, 200);   // blank numbers do not collide
  });
  test('driver list shows the trucks each driver is assigned to', async () => {
    const list = (await f.a.req('GET', '/api/admin/drivers')).data.items;
    assert.equal(list.find((d) => d.id === f.drvM.id).trucks, 'T-100');
  });
  test('slot rules: right shift only, active drivers only, unknown rejected, can be cleared and reassigned', async () => {
    assert.equal((await f.a.req('PUT', `/api/admin/trucks/${f.truck2.id}`, { morning_driver_id: f.drvN.id })).status, 400);   // night driver in morning slot
    assert.equal((await f.a.req('PUT', `/api/admin/trucks/${f.truck2.id}`, { night_driver_id: 99999 })).status, 400);
    assert.equal((await f.a.req('PUT', `/api/admin/trucks/${f.truck2.id}`, { night_driver_id: { x: 1 } })).status, 400);
    const spare = (await f.a.req('POST', '/api/admin/drivers', { name: 'Spare Night', shift: 'night' })).data;
    await f.a.req('PUT', `/api/admin/drivers/${spare.id}`, { is_active: false });
    assert.equal((await f.a.req('PUT', `/api/admin/trucks/${f.truck2.id}`, { night_driver_id: spare.id })).status, 400);   // inactive
    const r = await f.a.req('PUT', `/api/admin/trucks/${f.truck2.id}`, { night_driver_id: f.drvN.id });
    assert.equal(r.status, 200); assert.equal(r.data.night_driver.name, 'Omar Night'); assert.equal(r.data.morning_driver, null);
    const c = await f.a.req('PUT', `/api/admin/trucks/${f.truck2.id}`, { night_driver_id: null }); assert.equal(c.data.night_driver, null);
    assert.ok(f.db.prepare("SELECT 1 FROM audit_log WHERE action='truck.driver_change'").get());
  });
  test('a driver cannot change shift while assigned to a truck; database enforces both rules too', async () => {
    assert.equal((await f.a.req('PUT', `/api/admin/drivers/${f.drvM.id}`, { shift: 'night' })).status, 409);
    assert.throws(() => f.db.prepare('INSERT INTO truck_drivers(truck_id,shift,driver_id) VALUES(?,?,?)').run(f.truck2.id, 'morning', f.drvN.id), /does not match/);
    assert.throws(() => f.db.prepare("UPDATE drivers SET shift='night' WHERE id=?").run(f.drvM.id), /unassign/);
    assert.throws(() => f.db.prepare('INSERT INTO truck_drivers(truck_id,shift,driver_id) VALUES(?,?,?)').run(f.truck.id, 'morning', f.drvM.id));   // one driver per slot (primary key)
  });
  test('creating a truck can assign drivers at the same time', async () => {
    const r = await f.a.req('POST', '/api/admin/trucks', { truck_code: 'T-NEW', material_type_id: f.mat.id, capacity: '10', morning_driver_id: f.drvM.id });
    assert.equal(r.status, 200); assert.equal(r.data.morning_driver.id, f.drvM.id);
    assert.equal((await f.a.req('POST', '/api/admin/trucks', { truck_code: 'T-BAD', material_type_id: f.mat.id, capacity: '10', night_driver_id: f.drvM.id })).status, 400);
    assert.equal(f.db.prepare("SELECT COUNT(*) c FROM trucks WHERE truck_code='T-BAD'").get().c, 0);   // failed assignment rolls the truck back
  });
});

describe('online deliveries record driver and shift', async () => {
  const f = await fixture(); after(() => f.close());
  test('scan previews the driver and shift for the current time', async () => {
    const r = await f.s.req('POST', '/api/scan', { token: f.token(f.truck.id) });
    assert.equal(r.data.shift, nowShift()); assert.equal(r.data.driver.name, nowShift() === 'morning' ? 'Ali Morning' : 'Omar Night');
    assert.equal((await f.s.req('POST', '/api/scan', { token: f.token(f.truck2.id) })).data.driver, null);
  });
  test('confirmation stores the matching driver and the shift', async () => {
    const r = await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck.id), client_record_id: rid() });
    assert.equal(r.data.delivery.shift, nowShift());
    const row = last(f); assert.equal(row.shift, shiftFor(row.confirmed_at_utc, TZ));
    assert.equal(row.driver_name_snapshot, row.shift === 'morning' ? 'Ali Morning' : 'Omar Night');
    assert.equal(row.driver_id, row.shift === 'morning' ? f.drvM.id : f.drvN.id);
  });
  test('no driver for the shift: delivery still recorded, driver blank', async () => {
    const r = await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck2.id), client_record_id: rid() });
    assert.equal(r.status, 200); const row = last(f); assert.equal(row.driver_id, null); assert.equal(row.driver_name_snapshot, null); assert.equal(row.shift, nowShift());
  });
  test('an inactive driver is treated as no driver', async () => {
    const dr = nowShift() === 'morning' ? f.drvM : f.drvN;
    await f.a.req('PUT', `/api/admin/drivers/${dr.id}`, { is_active: false });
    await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck.id), client_record_id: rid() });
    assert.equal(last(f).driver_id, null);
    await f.a.req('PUT', `/api/admin/drivers/${dr.id}`, { is_active: true });
  });
  test('history keeps the original driver after the driver is renamed or the truck reassigned', async () => {
    await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck.id), client_record_id: rid() });
    const id = last(f).id, was = last(f).driver_name_snapshot;
    const dr = was === 'Ali Morning' ? f.drvM : f.drvN;
    await f.a.req('PUT', `/api/admin/drivers/${dr.id}`, { name: 'Renamed Person' });
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { [dr.shift + '_driver_id']: null });
    assert.equal(f.db.prepare('SELECT driver_name_snapshot n FROM deliveries WHERE id=?').get(id).n, was);
    await f.a.req('PUT', `/api/admin/drivers/${dr.id}`, { name: was }); await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { [dr.shift + '_driver_id']: dr.id });
  });
});

describe('admin corrections and exports with drivers/shifts', async () => {
  const f = await fixture(); after(() => f.close());
  let id;
  test('setup', async () => { await f.s.req('POST', '/api/deliveries', { token: f.token(f.truck.id), client_record_id: rid() }); id = last(f).id; });
  test('correcting the time recalculates the shift at the 06:00 and 18:00 boundaries', async () => {
    for (const [iso, shift] of [['2026-03-10T02:59:00Z', 'night'], ['2026-03-10T03:00:00Z', 'morning'], ['2026-03-10T14:59:00Z', 'morning'], ['2026-03-10T15:00:00Z', 'night']]) {
      const r = await f.a.req('PUT', `/api/admin/deliveries/${id}`, { confirmed_at_utc: iso }); assert.equal(r.status, 200); assert.equal(r.data.shift, shift, iso);
    }
  });
  test('admin can change or clear the driver; unknown driver rejected; before/after audited', async () => {
    let r = await f.a.req('PUT', `/api/admin/deliveries/${id}`, { driver_id: f.drvM.id }); assert.equal(r.data.driver, 'Ali Morning');
    r = await f.a.req('PUT', `/api/admin/deliveries/${id}`, { driver_id: null }); assert.equal(r.data.driver, null);
    assert.equal((await f.a.req('PUT', `/api/admin/deliveries/${id}`, { driver_id: 424242 })).status, 400);
    assert.equal((await f.a.req('PUT', `/api/admin/deliveries/${id}`, { driver_id: { a: 1 } })).status, 400);
    const a = f.db.prepare("SELECT * FROM audit_log WHERE action='delivery.correct' AND entity_id=? ORDER BY id DESC").get(String(id));
    assert.equal(JSON.parse(a.before_json).driver, 'Ali Morning'); assert.equal(JSON.parse(a.after_json).driver, null);
    assert.ok('shift' in JSON.parse(a.after_json));
  });
  test('delivery API and CSV expose date, time, driver and shift as separate columns', async () => {
    await f.a.req('PUT', `/api/admin/deliveries/${id}`, { driver_id: f.drvN.id, confirmed_at_utc: '2026-03-10T21:30:00Z' });   // 00:30 Kuwait -> night
    const list = (await f.a.req('GET', '/api/admin/deliveries')).data.items.find((x) => x.id === id);
    assert.deepEqual([list.driver, list.shift], ['Omar Night', 'night']);
    const csv = (await f.a.req('GET', '/api/admin/export/deliveries.csv')).data.trim().split('\r\n');
    const head = csv[0].split(','); const row = csv.find((l) => l.startsWith(id + ',')).split(',');
    const col = (n) => row[head.indexOf(n)];
    assert.ok(head.includes('Date') && head.includes('Time') && head.includes('Driver') && head.includes('Shift'));
    assert.equal(col('Date'), '2026-03-11'); assert.equal(col('Time'), '00:30:00'); assert.equal(col('Driver'), 'Omar Night'); assert.equal(col('Shift'), 'night');
    assert.equal(col('Confirmed (UTC)'), '2026-03-10T21:30:00.000Z');
  });
});

describe('offline records: driver from the signed snapshot, shift from the recorded time', async () => {
  const f = await fixture(); after(() => f.close());
  const rec = (t, over = {}) => ({ client_record_id: rid(), snapshot: t.snapshot, sig: t.sig, client_recorded_at: new Date(Date.now() - 1000).toISOString(), ...over });
  const ref = async () => (await f.s.req('GET', '/api/reference')).data;
  test('reference snapshots (v3) carry both drivers (none for a truck without drivers)', async () => {
    const r = await ref(); const t1 = r.trucks.find((t) => t.snapshot.truck_code === 'T-100').snapshot, t2 = r.trucks.find((t) => t.snapshot.truck_code === 'T-200').snapshot;
    assert.equal(t1.v, 3); assert.equal(t1.morning_driver_name, 'Ali Morning'); assert.equal(t1.night_driver_name, 'Omar Night'); assert.equal(t2.morning_driver_id, null);
  });
  test('accepted record gets the driver for its shift; later reassignment does not change it', async () => {
    const t = (await ref()).trucks.find((x) => x.snapshot.truck_code === 'T-100'); const r = rec(t);
    assert.equal((await f.s.req('POST', '/api/sync', { records: [r] })).data.results[0].status, 'accepted');
    const row = f.db.prepare('SELECT * FROM deliveries WHERE client_record_id=?').get(r.client_record_id);
    assert.equal(row.shift, nowShift()); assert.equal(row.driver_name_snapshot, row.shift === 'morning' ? 'Ali Morning' : 'Omar Night'); assert.equal(row.origin, 'offline');
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { morning_driver_id: null, night_driver_id: null });
    const t2 = (await ref()).trucks.find((x) => x.snapshot.truck_code === 'T-100');
    assert.equal(t2.snapshot.morning_driver_id, null);                                          // new reference data has no drivers...
    const r2 = rec(t);                                                                           // ...but the old signed snapshot still records the driver it captured
    await f.s.req('POST', '/api/sync', { records: [r2] });
    assert.equal(f.db.prepare('SELECT driver_name_snapshot n FROM deliveries WHERE client_record_id=?').get(r2.client_record_id).n, row.driver_name_snapshot);
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { morning_driver_id: f.drvM.id, night_driver_id: f.drvN.id });
  });
  test('tampering with the driver in a snapshot is rejected', async () => {
    const t = (await ref()).trucks.find((x) => x.snapshot.truck_code === 'T-100');
    for (const k of ['morning_driver_name', 'night_driver_id']) {
      const bad = rec({ snapshot: { ...t.snapshot, [k]: k.endsWith('name') ? 'Someone Else' : 999 }, sig: t.sig });
      assert.equal((await f.s.req('POST', '/api/sync', { records: [bad] })).data.results[0].status, 'rejected', k);
    }
  });
  test('snapshots saved by phones before this upgrade (v1) still sync: shift computed, driver blank', async () => {
    const t = (await ref()).trucks.find((x) => x.snapshot.truck_code === 'T-100');
    const v1 = { ...t.snapshot, v: 1 }; for (const k of ['morning_driver_id', 'morning_driver_name', 'night_driver_id', 'night_driver_name']) delete v1[k];
    const r = rec({ snapshot: v1, sig: f.svc.sign(v1) });
    assert.equal((await f.s.req('POST', '/api/sync', { records: [r] })).data.results[0].status, 'accepted');
    const row = f.db.prepare('SELECT * FROM deliveries WHERE client_record_id=?').get(r.client_record_id);
    assert.equal(row.driver_id, null); assert.equal(row.shift, nowShift());
    const v2 = { ...t.snapshot, v: 2 }; delete v2.route_id; delete v2.route_name;                      // snapshots from the previous release (v2) also still sync, with their driver
    const r2 = rec({ snapshot: v2, sig: f.svc.sign(v2) }); assert.equal((await f.s.req('POST', '/api/sync', { records: [r2] })).data.results[0].status, 'accepted');
    assert.ok(f.db.prepare('SELECT driver_id FROM deliveries WHERE client_record_id=?').get(r2.client_record_id).driver_id);
    const v9 = { ...t.snapshot, v: 9 }; assert.equal((await f.s.req('POST', '/api/sync', { records: [rec({ snapshot: v9, sig: f.svc.sign(v9) })] })).data.results[0].status, 'rejected');
  });
});

describe('upgrading an existing database', () => {
  test('adds the new columns in place, keeps data, backfills shift from the recorded time, and is repeatable', () => {
    const file = path.join(os.tmpdir(), `old-db-${process.pid}.db`); for (const x of ['', '-wal', '-shm']) fs.rmSync(file + x, { force: true });
    const old = new DatabaseSync(file); old.exec(SCHEMA);                       // base tables only: no driver/shift columns on deliveries yet
    assert.ok(!old.prepare('PRAGMA table_info(deliveries)').all().some((c) => c.name === 'shift'));
    const now = new Date().toISOString();
    old.exec(`INSERT INTO locations VALUES(1,'L','L',NULL,1,'${now}','${now}'); INSERT INTO material_types VALUES(1,'Fuel','F','litres',1,'${now}','${now}');
      INSERT INTO users VALUES(1,'u','u','h','site_user',1,1,'${now}','${now}'); INSERT INTO trucks VALUES(1,'T1',NULL,1,5000,'tok',1,'${now}','${now}');`);
    for (const [i, at] of [[1, '2026-03-10T21:30:00.000Z'], [2, '2026-03-10T07:00:00.000Z']])
      old.prepare(`INSERT INTO deliveries(id,client_record_id,truck_id,location_id,material_type_id,quantity_milli,unit,truck_code_snapshot,material_name_snapshot,capacity_snapshot_milli,confirmed_by_user_id,confirmed_at_utc,server_received_at_utc,origin,created_at,updated_at)
        VALUES(?,?,1,1,1,5000,'litres','T1','Fuel',5000,1,?,?, 'online',?,?)`).run(i, 'old-record-' + i + '-abcdefghij', at, at, now, now);
    old.close();
    for (let pass = 0; pass < 2; pass++) {                                      // second pass proves it is repeatable
      const db = openDb(file, TZ);
      const rows = db.prepare('SELECT id, shift, driver_id, driver_name_snapshot, quantity_milli FROM deliveries ORDER BY id').all();
      assert.deepEqual(rows.map((r) => [r.id, r.shift, r.driver_id, r.driver_name_snapshot, r.quantity_milli]), [[1, 'night', null, null, 5000], [2, 'morning', null, null, 5000]]);
      db.close();
    }
    for (const x of ['', '-wal', '-shm']) fs.rmSync(file + x, { force: true });
  });
});
