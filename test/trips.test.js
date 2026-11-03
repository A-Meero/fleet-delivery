'use strict';
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, rid } = require('./helpers');

const MIN = 60000;
// Fixture with a controllable clock, three stop locations, one user per stop, and a route truck.
async function tripFixture(opts = {}) {
  let t = Date.now();
  const clock = { advance: (m) => { t += m * MIN; }, at: (m) => new Date(t + m * MIN).toISOString(), now: () => t };
  const f = await fixture({ clock: () => new Date(t) });
  const locC = (await f.a.req('POST', '/api/admin/locations', { name: 'Site C', code: 'C' })).data;
  f.addUser('siteB', 'site_user', f.locB.id); f.addUser('siteC', 'site_user', locC.id);
  const B = f.client(); await B.login('siteB'); const C = f.client(); await C.login('siteC');
  const route = (await f.a.req('POST', '/api/admin/routes', { name: 'Asphalt R1', stops: [
    { location_id: f.locA.id, scan_mode: 'both', ...(opts.minA ? { min_minutes: opts.minA } : {}) }, { location_id: f.locB.id, scan_mode: 'entry', max_minutes: 30 }, { location_id: locC.id, scan_mode: 'both', max_minutes: 20 }] })).data;
  const truck = (await f.a.req('POST', '/api/admin/trucks', { truck_code: 'T-TRIP', material_type_id: f.mat.id, capacity: '30000', route_id: route.id })).data;
  const A = f.s;
  const tok = f.token(truck.id);
  const scan = (c) => c.req('POST', '/api/scan', { token: tok });
  const go = (c, id = rid()) => c.req('POST', '/api/deliveries', { token: tok, client_record_id: id });
  const runs = () => f.db.prepare('SELECT * FROM trip_runs ORDER BY id').all();
  const scans = (runId) => f.db.prepare('SELECT * FROM trip_scans WHERE run_id=? ORDER BY step_index').all(runId);
  const deliveries = () => f.db.prepare('SELECT * FROM deliveries WHERE truck_id=? AND is_deleted=0').all(truck.id);
  return { ...f, clock, locC, A, B, C, route, truck, tok, scan, go, runs, scans, deliveries };
}

describe('route administration', async () => {
  const f = await tripFixture(); after(() => f.close());
  test('admin only; validation of stops, modes and limits', async () => {
    assert.equal((await f.s.req('GET', '/api/admin/routes')).status, 403);
    assert.equal((await f.s.req('POST', '/api/admin/routes', { name: 'X', stops: [] })).status, 403);
    const stop = (o = {}) => ({ location_id: f.locA.id, scan_mode: 'both', ...o });
    const bad = async (body) => assert.equal((await f.a.req('POST', '/api/admin/routes', { name: 'N' + Math.random(), ...body })).status, 400, JSON.stringify(body));
    await bad({ stops: [] }); await bad({}); await bad({ stops: [stop({ location_id: 9999 })] }); await bad({ stops: [stop({ scan_mode: 'middle' })] });
    await bad({ stops: [stop({ max_minutes: 10 })] });                                         // first stop cannot have a limit
    await bad({ stops: [stop(), stop({ max_minutes: 0 })] }); await bad({ stops: [stop(), stop({ max_minutes: 5000 })] }); await bad({ stops: [stop(), stop({ max_minutes: 'abc' })] });
    await bad({ stops: [stop({ location_id: { a: 1 } })] });
    assert.equal((await f.a.req('POST', '/api/admin/routes', { name: 'asphalt r1', stops: [stop()] })).status, 409);   // names are unique (case-insensitive)
  });
  test('route is stored with positions, active-user counts and the trucks using it; changes are audited', async () => {
    const r = (await f.a.req('GET', '/api/admin/routes')).data.items.find((x) => x.id === f.route.id);
    assert.deepEqual(r.stops.map((s) => [s.position, s.location_name, s.scan_mode, s.max_minutes]), [[1, 'Site A', 'both', null], [2, 'Site B', 'entry', 30], [3, 'Site C', 'both', 20]]);
    assert.ok(r.stops.every((s) => s.active_users >= 1)); assert.deepEqual(r.trucks, ['T-TRIP']);
    assert.ok(f.db.prepare("SELECT 1 FROM audit_log WHERE action='route.create'").get());
    assert.ok(f.db.prepare("SELECT 1 FROM audit_log WHERE action='truck.route_change' OR action='truck.create'").get());
  });
  test('assigning trucks: unknown/inactive routes refused, can be cleared', async () => {
    assert.equal((await f.a.req('PUT', `/api/admin/trucks/${f.truck2.id}`, { route_id: 9999 })).status, 400);
    assert.equal((await f.a.req('PUT', `/api/admin/trucks/${f.truck2.id}`, { route_id: { a: 1 } })).status, 400);
    const ok = await f.a.req('PUT', `/api/admin/trucks/${f.truck2.id}`, { route_id: f.route.id }); assert.equal(ok.data.route, 'Asphalt R1');
    assert.equal((await f.a.req('PUT', `/api/admin/trucks/${f.truck2.id}`, { route_id: null })).data.route, null);
    assert.ok(f.db.prepare("SELECT 1 FROM audit_log WHERE action='truck.route_change'").get());
  });
  test('trucks without a route still record a single delivery exactly as before', async () => {
    const r = await f.A.req('POST', '/api/deliveries', { token: f.token(f.truck2.id), client_record_id: rid() });
    assert.equal(r.status, 200); assert.equal(r.data.delivery.quantity, '12.5');
  });
});

describe('a complete trip: strict order, timing, load counted once', async () => {
  const f = await tripFixture(); after(() => f.close());
  test('the trip cannot start anywhere except the first stop; the user is told what is expected', async () => {
    let r = await f.scan(f.B); assert.equal(r.status, 409); assert.match(r.data.error, /begins with: Entry at stop 1 \(Site A\)/);
    r = await f.go(f.C); assert.equal(r.status, 409); assert.equal(f.runs().length, 0);
  });
  test('walk the whole route with the clock; each step is derived by the system', async () => {
    let p = (await f.scan(f.A)).data; assert.equal(p.trip.step.kind, 'entry'); assert.equal(p.trip.step.number, 1); assert.equal(p.trip.step.of, 5); assert.equal(p.trip.records_delivery, false); assert.equal(p.trip.starts_new_trip, true);
    assert.equal(p.duplicate_warning, null);
    assert.equal((await f.go(f.A)).status, 200);                                            // A entry
    f.clock.advance(10);
    p = (await f.scan(f.A)).data; assert.equal(p.trip.step.kind, 'exit'); assert.equal(p.trip.elapsed_seconds, 600);
    let r = await f.scan(f.B); assert.equal(r.status, 409); assert.match(r.data.error, /next scan expected is: Exit at stop 1 \(Site A\)/);
    assert.equal((await f.go(f.A)).status, 200);                                            // A exit
    r = await f.scan(f.C); assert.equal(r.status, 409); assert.match(r.data.error, /Entry at stop 2 \(Site B\)/);
    f.clock.advance(15);
    p = (await f.scan(f.B)).data; assert.equal(p.trip.threshold_minutes, 30); assert.equal(p.trip.over_threshold_now, false); assert.equal(p.trip.elapsed_seconds, 900);
    assert.equal((await f.go(f.B)).status, 200);                                            // B entry
    assert.equal(f.deliveries().length, 0);                                                 // nothing counted yet
    f.clock.advance(15);
    p = (await f.scan(f.C)).data; assert.equal(p.trip.records_delivery, true);
    r = await f.go(f.C); assert.equal(r.status, 200);                                       // C entry: arrival at the final stop
    assert.equal(r.data.delivery.quantity, '30000'); assert.equal(r.data.trip.finished, false);
    assert.equal(f.deliveries().length, 1); assert.equal(f.runs()[0].status, 'open');
    f.clock.advance(5);
    r = await f.go(f.C); assert.equal(r.data.trip.finished, true); assert.equal(r.data.delivery, null);   // C exit completes the trip
    assert.equal(f.runs()[0].status, 'completed'); assert.equal(f.deliveries().length, 1);   // load counted exactly once
  });
  test('stored evidence: times between scans, who scanned, limits, no flag', () => {
    const run = f.runs()[0], s = f.scans(run.id);
    assert.deepEqual(s.map((x) => [x.kind, x.location_name_snapshot, x.seconds_since_previous, x.threshold_minutes, x.exceeded]),
      [['entry', 'Site A', null, null, 0], ['exit', 'Site A', 600, null, 0], ['entry', 'Site B', 900, 30, 0], ['entry', 'Site C', 900, 20, 0], ['exit', 'Site C', 300, null, 0]]);
    assert.equal(run.over_threshold, 0); assert.ok(s.every((x) => x.origin === 'online' && x.server_received_at_utc));
    const d = f.deliveries()[0]; assert.deepEqual([d.location_id, d.quantity_milli, d.confirmed_by_user_id, d.trip_run_id], [f.locC.id, 30000000, f.db.prepare("SELECT id FROM users WHERE username='siteC'").get().id, run.id]);
  });
  test('after completion the next scan at the first stop starts a new trip', async () => {
    const p = (await f.scan(f.A)).data; assert.equal(p.trip.starts_new_trip, true); assert.equal(p.trip.closes_unfinished_trip, false);
  });
  test('trip scans are immutable evidence (database triggers)', () => {
    assert.throws(() => f.db.prepare('UPDATE trip_scans SET scanned_at_utc=?').run(new Date().toISOString()), /immutable/);
    assert.throws(() => f.db.prepare('DELETE FROM trip_scans').run(), /immutable/);
  });
});

describe('limits, flags and retries', async () => {
  const f = await tripFixture(); after(() => f.close());
  test('exceeding a stop limit flags the trip but never blocks the scan', async () => {
    await f.go(f.A); f.clock.advance(5); await f.go(f.A); f.clock.advance(45);          // 45 min between A exit and B entry; limit is 30
    const p = (await f.scan(f.B)).data; assert.equal(p.trip.over_threshold_now, true); assert.equal(p.trip.elapsed_seconds, 2700);
    const r = await f.go(f.B); assert.equal(r.status, 200); assert.equal(r.data.scan.exceeded, true); assert.equal(r.data.trip.flagged, true);
    const run = f.runs()[0]; assert.equal(run.over_threshold, 1);
    f.clock.advance(10); await f.go(f.C);                                                // C is within its 20 minute limit
    const s = f.scans(run.id); assert.deepEqual(s.map((x) => x.exceeded), [0, 0, 1, 0]); assert.equal(f.deliveries().length, 1);
  });
  test('retrying the same confirmation does not create another scan', async () => {
    const id = rid(); f.clock.advance(3);
    const r1 = await f.go(f.C, id), r2 = await f.go(f.C, id);
    assert.equal(r1.data.already_recorded, false); assert.equal(r2.data.already_recorded, true); assert.equal(f.scans(f.runs()[0].id).length, 5);
    const other = await f.go(f.A, id); assert.equal(other.status, 409);                  // an ID used by someone else is refused
  });
  test('trucks, locations and materials that are inactive are refused', async () => {
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { is_active: false });
    assert.equal((await f.scan(f.A)).status, 409);
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { is_active: true });
  });
});

describe('unfinished trips', async () => {
  const f = await tripFixture(); after(() => f.close());
  test('scanning the first stop again closes the unfinished trip as incomplete and starts a new one', async () => {
    await f.go(f.A); f.clock.advance(5); await f.go(f.A); f.clock.advance(10);          // run 1 now waits for B entry
    const p = (await f.scan(f.A)).data; assert.equal(p.trip.closes_unfinished_trip, true); assert.equal(p.trip.step.kind, 'entry');
    const r = await f.go(f.A); assert.equal(r.status, 200); assert.equal(r.data.trip.restarted, true);
    const [r1, r2] = f.runs(); assert.deepEqual([r1.status, r2.status], ['incomplete', 'open']); assert.match(r1.closed_reason, /new trip began/);
    assert.equal(f.deliveries().length, 0);                                              // an unfinished trip is never counted as delivered
    assert.ok(f.db.prepare("SELECT 1 FROM audit_log WHERE action='trip.auto_incomplete'").get());
  });
  test('an administrator can close an open trip; only admins; audited; then the truck can start again', async () => {
    const run = f.runs()[1];
    assert.equal((await f.s.req('POST', `/api/admin/trips/${run.id}/close`, {})).status, 403);
    assert.equal((await f.a.req('POST', `/api/admin/trips/${run.id}/close`, { reason: 'Truck broke down' })).status, 200);
    assert.equal(f.runs()[1].status, 'incomplete'); assert.equal(f.runs()[1].closed_reason, 'Truck broke down');
    assert.equal((await f.a.req('POST', `/api/admin/trips/${run.id}/close`, {})).status, 409);
    assert.ok(f.db.prepare("SELECT 1 FROM audit_log WHERE action='trip.close'").get());
    assert.equal((await f.scan(f.A)).data.trip.starts_new_trip, true);
  });
});

describe('snapshots: a trip keeps the route and the load it started with', async () => {
  const f = await tripFixture(); after(() => f.close());
  test('changing capacity or editing the route mid-trip does not change the running trip', async () => {
    await f.go(f.A); f.clock.advance(5); await f.go(f.A);
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { capacity: '99999' });
    await f.a.req('PUT', `/api/admin/routes/${f.route.id}`, { name: 'Asphalt R1', stops: [{ location_id: f.locA.id, scan_mode: 'entry' }, { location_id: f.locC.id, scan_mode: 'exit' }] });
    f.clock.advance(10); assert.equal((await f.go(f.B)).status, 200);                    // B entry still expected by the running trip
    f.clock.advance(10); await f.go(f.C);
    assert.equal(f.deliveries()[0].quantity_milli, 30000000);                            // load at trip start, not the new capacity
    assert.match(f.runs()[0].route_name_snapshot, /Asphalt R1/); assert.equal(JSON.parse(f.runs()[0].steps_json).length, 5);
    assert.ok(f.db.prepare("SELECT 1 FROM audit_log WHERE action='route.update'").get());
  });
  test('a deactivated route cannot start new trips', async () => {
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { capacity: '30000' });
    await f.a.req('PUT', `/api/admin/routes/${f.route.id}`, { name: 'Asphalt R1', is_active: false, stops: [{ location_id: f.locA.id, scan_mode: 'both' }] });
    const f2 = f.runs().filter((r) => r.status === 'open').length;
    if (f2) await f.a.req('POST', `/api/admin/trips/${f.runs().find((r) => r.status === 'open').id}/close`, {});
    const r = await f.scan(f.A); assert.equal(r.status, 409); assert.equal(r.data.code, 'route_inactive');
  });
});

describe('admin trips page data, exports and site-user history', async () => {
  const f = await tripFixture(); after(() => f.close());
  test('setup: one flagged completed trip and one open trip', async () => {
    await f.go(f.A); f.clock.advance(1); await f.go(f.A); f.clock.advance(40); await f.go(f.B); f.clock.advance(5); await f.go(f.C); f.clock.advance(5); await f.go(f.C);
    f.clock.advance(5); await f.go(f.A);
    assert.deepEqual(f.runs().map((r) => [r.status, r.over_threshold]), [['completed', 1], ['open', 0]]);
  });
  test('list filters (status, flagged, truck) and detail with per-step durations', async () => {
    const q = async (s) => (await f.a.req('GET', '/api/admin/trips?' + s)).data;
    assert.equal((await q('')).total, 2); assert.equal((await q('status=open')).total, 1); assert.equal((await q('flagged=1')).items[0].status, 'completed');
    assert.equal((await q(`truck_id=${f.truck.id}`)).total, 2); assert.equal((await q('truck_id=99999')).total, 0);
    assert.equal((await f.a.req('GET', '/api/admin/trips?status=bogus')).status, 400); assert.equal((await f.s.req('GET', '/api/admin/trips')).status, 403);
    const run = (await q('flagged=1')).items[0]; assert.deepEqual([run.scans_done, run.steps_total, run.quantity, run.over_threshold], [5, 5, '30000', true]);
    assert.equal(run.total_seconds, (1 + 40 + 5 + 5) * 60);
    const d = (await f.a.req('GET', `/api/admin/trips/${run.id}`)).data;
    assert.deepEqual(d.steps.map((s) => [s.kind, s.scan.seconds_since_previous, s.scan.exceeded]), [['entry', null, false], ['exit', 60, false], ['entry', 2400, true], ['entry', 300, false], ['exit', 300, false]]);
    const open = (await q('status=open')).items[0]; assert.equal((await f.a.req('GET', `/api/admin/trips/${open.id}`)).data.steps.filter((s) => s.scan).length, 1);
    assert.equal((await f.a.req('GET', '/api/admin/trips/99999')).status, 404);
  });
  test('trip scans CSV: one row per scan with date/time/duration/flag; admin only; filters apply', async () => {
    assert.equal((await f.s.req('GET', '/api/admin/export/trip-scans.csv')).status, 403);
    const csv = (await f.a.req('GET', '/api/admin/export/trip-scans.csv')).data.trim().split('\r\n'), head = csv[0].split(',');
    assert.equal(csv.length, 1 + 6); const row = csv.find((l) => l.includes(',entry,') && l.includes('Site B')).split(',');
    const col = (n) => row[head.indexOf(n)];
    assert.equal(col('Seconds since previous scan'), '2400'); assert.equal(col('Limit (minutes)'), '30'); assert.equal(col('Over limit'), 'yes'); assert.equal(col('Trip flagged'), 'yes'); assert.match(col('Date'), /^\d{4}-\d{2}-\d{2}$/); assert.match(col('Time'), /^\d{2}:\d{2}:\d{2}$/);
    assert.equal((await f.a.req('GET', '/api/admin/export/trip-scans.csv?status=open')).data.trim().split('\r\n').length, 2);
  });
  test('the single delivery of the trip is linked to it in the deliveries list and CSV; site user sees own trip scans', async () => {
    const d = (await f.a.req('GET', '/api/admin/deliveries')).data.items.find((x) => x.trip_run_id);
    assert.equal(d.location, 'Site C'); assert.equal(d.quantity, '30000');
    const csv = (await f.a.req('GET', '/api/admin/export/deliveries.csv')).data.trim().split('\r\n'), head = csv[0].split(',');
    assert.ok(head.includes('Trip #')); assert.equal(csv.slice(1).filter((l) => l.split(',')[head.indexOf('Trip #')]).length, 1);   // exactly one delivery row carries a trip number
    const mine = (await f.A.req('GET', '/api/my/deliveries')).data; assert.ok(mine.scans.length >= 3); assert.ok(mine.scans.every((s) => s.truck_code === 'T-TRIP'));
    assert.equal((await f.B.req('GET', '/api/my/deliveries')).data.scans.length, 1);
  });
  test('totals count the trip load once, at the final stop location', async () => {
    const rows = (await f.a.req('GET', '/api/admin/reports/totals?group_by=location')).data.rows;
    assert.deepEqual(rows.map((r) => [r.group, r.unit, r.deliveries, r.quantity]), [['Site C', 'litres', 1, '30000']]);
  });
});

describe('offline trip scans: signed, placed in order, held when early', async () => {
  const f = await tripFixture(); after(() => f.close());
  const ref = async (c) => (await c.req('GET', '/api/reference')).data.trucks.find((x) => x.snapshot.truck_code === 'T-TRIP');
  const recFor = (t, minutes, id = rid()) => ({ type: 'trip_scan', client_record_id: id, snapshot: t.snapshot, sig: t.sig, client_recorded_at: f.clock.at(minutes) });
  const sync = async (c, ...recs) => (await c.req('POST', '/api/sync', { records: recs })).data.results;
  test('reference data marks route trucks (v3) and carries no raw QR token', async () => {
    const t = await ref(f.A); assert.equal(t.snapshot.v, 3); assert.equal(t.snapshot.route_name, 'Asphalt R1'); assert.ok(t.snapshot.route_id);
    const plain = (await f.A.req('GET', '/api/reference')).data.trucks.find((x) => x.snapshot.truck_code === 'T-100'); assert.equal(plain.snapshot.route_id, null);
    assert.ok(!JSON.stringify(t).includes(f.tok));
  });
  test('scans arriving out of order are held, then placed automatically once earlier steps arrive', async () => {
    const tA = await ref(f.A), tB = await ref(f.B), tC = await ref(f.C);
    const a1 = recFor(tA, 1), a2 = recFor(tA, 10), b1 = recFor(tB, 25), c1 = recFor(tC, 40), c2 = recFor(tC, 50);
    f.clock.advance(60);
    let r = await sync(f.C, c1, c2); assert.deepEqual(r.map((x) => [x.status, x.placement]), [['accepted', 'held'], ['accepted', 'held']]); assert.match(r[0].reason, /has not started/);
    r = await sync(f.B, b1); assert.equal(r[0].placement, 'held');
    assert.equal(f.runs().length, 0); assert.equal(f.deliveries().length, 0);
    r = await sync(f.A, a1); assert.equal(r[0].placement, 'placed');                       // starts the trip; later steps still wait for A exit
    assert.equal(f.runs()[0].status, 'open'); assert.equal(f.scans(f.runs()[0].id).length, 1);
    r = await sync(f.A, a2); assert.equal(r[0].placement, 'placed');                       // now the held ones fall into place in order
    const run = f.runs()[0]; assert.equal(run.status, 'completed');
    assert.deepEqual(f.scans(run.id).map((s) => [s.kind, s.location_name_snapshot, s.origin, s.seconds_since_previous]), [['entry', 'Site A', 'offline', null], ['exit', 'Site A', 'offline', 540], ['entry', 'Site B', 'offline', 900], ['entry', 'Site C', 'offline', 900], ['exit', 'Site C', 'offline', 600]]);
    assert.equal(f.deliveries().length, 1); assert.equal(f.deliveries()[0].origin, 'offline'); assert.equal(f.deliveries()[0].location_id, f.locC.id);
    assert.equal(f.db.prepare("SELECT COUNT(*) c FROM trip_held WHERE status='placed'").get().c, 3);
    r = await sync(f.A, a1, a2); assert.deepEqual(r.map((x) => x.status), ['duplicate', 'duplicate']);   // replays change nothing
    r = await sync(f.C, c1); assert.equal(r[0].status, 'duplicate'); assert.equal(f.scans(run.id).length, 5);
  });
  test('tampered, unsigned, foreign, wrong-type and implausible records are rejected, never placed', async () => {
    const tA = await ref(f.A), before = f.db.prepare('SELECT COUNT(*) c FROM trip_scans').get().c;
    const cases = [
      ['capacity', { ...recFor(tA, 1), snapshot: { ...tA.snapshot, capacity_milli: 1 } }, /integrity/],
      ['route', { ...recFor(tA, 1), snapshot: { ...tA.snapshot, route_id: 99 } }, /integrity/],
      ['unsigned', { ...recFor(tA, 1), sig: 'x' }, /integrity/],
      ['future', recFor(tA, 600), /future/], ['garbage time', { ...recFor(tA, 1), client_recorded_at: 'nope' }, /Invalid/]];
    for (const [name, rec, re] of cases) { const r = (await sync(f.A, rec))[0]; assert.equal(r.status, 'rejected', name); assert.match(r.reason, re, name); }
    assert.equal((await sync(f.B, recFor(tA, 1)))[0].status, 'rejected');                                  // someone else's snapshot
    const v2 = { ...tA.snapshot, v: 2 }; delete v2.route_id; delete v2.route_name;
    assert.match((await sync(f.A, { ...recFor(tA, 1), snapshot: v2, sig: f.svc.sign(v2) }))[0].reason, /Not a trip-route/);
    const plain = (await f.A.req('GET', '/api/reference')).data.trucks.find((x) => x.snapshot.truck_code === 'T-100');
    assert.match((await sync(f.A, { ...recFor(plain, 1) }))[0].reason, /Not a trip-route/);              // non-route truck cannot be used for a trip scan
    const asDelivery = { client_record_id: rid(), snapshot: tA.snapshot, sig: tA.sig, client_recorded_at: f.clock.at(1) };
    assert.match((await sync(f.A, asDelivery))[0].reason, /trip route/);                                   // route trucks cannot be submitted as plain deliveries
    assert.equal(f.db.prepare('SELECT COUNT(*) c FROM trip_scans').get().c, before);
    assert.ok((await f.a.req('GET', '/api/admin/rejected-syncs')).data.items.length >= 5);
  });
  test('a scan timed before the previous scan of its trip is rejected as a clock problem (not held)', async () => {
    const tA = await ref(f.A), tB = await ref(f.B);
    f.clock.advance(120);
    await sync(f.A, recFor(tA, -20));                                                                        // new trip: A entry
    const early = recFor(tA, -30);                                                                           // A exit "before" A entry
    const r = (await sync(f.A, early))[0]; assert.equal(r.status, 'rejected'); assert.match(r.reason, /earlier than the previous scan/);
    assert.equal(f.db.prepare("SELECT COUNT(*) c FROM trip_held WHERE client_record_id=?").get(early.client_record_id).c, 0);
  });
  test('an offline-started trip uses the load from its signed snapshot, not today\'s truck capacity', async () => {
    const tA = await ref(f.A); const open = f.runs().find((r) => r.status === 'open'); await f.a.req('POST', `/api/admin/trips/${open.id}/close`, {});
    await f.a.req('PUT', `/api/admin/trucks/${f.truck.id}`, { capacity: '777' });
    f.clock.advance(10); await sync(f.A, recFor(tA, 5));
    const run = f.runs().at(-1); assert.equal(run.quantity_milli, 30000000); assert.equal(run.status, 'open');
  });
  test('held scans are visible to admins and can be dismissed', async () => {
    const tC = await ref(f.C); const rec = recFor(tC, 1); f.clock.advance(5);
    // the truck has an open run expecting A exit, so a C scan is out of order
    const r = (await sync(f.C, rec))[0]; assert.equal(r.placement, 'held');
    const held = (await f.a.req('GET', '/api/admin/trips/held')).data.items.find((h) => h.client_record_id === rec.client_record_id);
    assert.deepEqual([held.status, held.truck_code, held.location], ['held', 'T-TRIP', 'Site C']);
    assert.equal((await f.s.req('POST', `/api/admin/trips/held/${held.id}/dismiss`, {})).status, 403);
    assert.equal((await f.a.req('POST', `/api/admin/trips/held/${held.id}/dismiss`, {})).status, 200);
    assert.equal((await f.a.req('POST', `/api/admin/trips/held/${held.id}/dismiss`, {})).status, 404);
    assert.equal((await sync(f.C, rec))[0].status, 'duplicate');
  });
});

describe('upgrading a database that has no trips yet', () => {
  test('route and trip columns are added in place and old data is untouched', async () => {
    const f = await fixture(); after(() => f.close());
    const cols = (t) => f.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    assert.ok(cols('trucks').includes('route_id')); assert.ok(cols('deliveries').includes('trip_run_id'));
    assert.equal(f.db.prepare('SELECT route_id FROM trucks WHERE id=?').get(f.truck.id).route_id, null);
  });
});

describe('offline entry + exit of the same truck registers correctly whatever order the phone uploads', async () => {
  const f = await tripFixture(); after(() => f.close());
  const ref = async (c) => (await c.req('GET', '/api/reference')).data.trucks.find((x) => x.snapshot.truck_code === 'T-TRIP');
  const rec = (t, m) => ({ type: 'trip_scan', client_record_id: rid(), snapshot: t.snapshot, sig: t.sig, client_recorded_at: f.clock.at(m) });
  const sync = async (c, ...recs) => (await c.req('POST', '/api/sync', { records: recs })).data.results;
  test('a newest-first batch (what phones used to send) is still placed oldest-first as entry then exit', async () => {
    const tA = await ref(f.A), tB = await ref(f.B), tC = await ref(f.C);
    const entryA = rec(tA, 1), exitA = rec(tA, 10), entryB = rec(tB, 25), entryC = rec(tC, 40), exitC = rec(tC, 50);
    f.clock.advance(60);
    let r = await sync(f.A, exitA, entryA);                                                    // newest first
    assert.deepEqual(r.map((x) => x.client_record_id), [exitA.client_record_id, entryA.client_record_id]);   // answers keep the request order
    assert.deepEqual(r.map((x) => [x.status, x.placement]), [['accepted', 'placed'], ['accepted', 'placed']]);
    const run = f.runs()[0];
    assert.deepEqual(f.scans(run.id).map((s) => [s.kind, s.client_record_id, s.seconds_since_previous]), [['entry', entryA.client_record_id, null], ['exit', exitA.client_record_id, 540]]);
    assert.equal(f.db.prepare('SELECT COUNT(*) c FROM rejected_syncs').get().c, 0);
    // a later stop whose pair arrives newest-first BEFORE the earlier steps: held, then placed in order automatically
    r = await sync(f.C, exitC, entryC); assert.deepEqual(r.map((x) => x.placement), ['held', 'held']);
    r = await sync(f.B, entryB); assert.equal(r[0].placement, 'placed');
    assert.deepEqual(f.scans(run.id).map((s) => [s.kind, s.location_name_snapshot]), [['entry', 'Site A'], ['exit', 'Site A'], ['entry', 'Site B'], ['entry', 'Site C'], ['exit', 'Site C']]);
    assert.equal(f.runs()[0].status, 'completed'); assert.equal(f.deliveries().length, 1); assert.equal(f.db.prepare('SELECT COUNT(*) c FROM rejected_syncs').get().c, 0);
  });
  test('oldest-first and mixed batches give the same result (including a delivery record in the batch)', async () => {
    const f2 = await tripFixture(); try {
      const t = (await f2.A.req('GET', '/api/reference')).data.trucks; const tA = t.find((x) => x.snapshot.truck_code === 'T-TRIP'), plain = t.find((x) => x.snapshot.truck_code === 'T-100');
      const e = rec2(f2, tA, 1), x = rec2(f2, tA, 9), d = { client_record_id: rid(), snapshot: plain.snapshot, sig: plain.sig, client_recorded_at: f2.clock.at(5) };
      f2.clock.advance(30);
      const r = (await f2.A.req('POST', '/api/sync', { records: [x, d, e] })).data.results;
      assert.deepEqual(r.map((q) => q.status), ['accepted', 'accepted', 'accepted']); assert.deepEqual(f2.scans(f2.runs()[0].id).map((s) => s.kind), ['entry', 'exit']);
    } finally { f2.close(); }
  });
});
const rec2 = (f, t, m) => ({ type: 'trip_scan', client_record_id: rid(), snapshot: t.snapshot, sig: t.sig, client_recorded_at: f.clock.at(m) });

describe('minimum time between entry and exit at a stop', async () => {
  const f = await tripFixture({ minA: 5 }); after(() => f.close());
  test('route validation: only for entry+exit stops, whole minutes 1-1440', async () => {
    const mk = (stop1) => f.a.req('POST', '/api/admin/routes', { name: 'V' + Math.random(), stops: [stop1, { location_id: f.locB.id, scan_mode: 'entry' }] });
    for (const bad of [{ scan_mode: 'entry', min_minutes: 5 }, { scan_mode: 'exit', min_minutes: 5 }, { scan_mode: 'both', min_minutes: 0 }, { scan_mode: 'both', min_minutes: 2000 }, { scan_mode: 'both', min_minutes: 'abc' }, { scan_mode: 'both', min_minutes: 2.5 }])
      assert.equal((await mk({ location_id: f.locA.id, ...bad })).status, 400, JSON.stringify(bad));
    const ok = await mk({ location_id: f.locA.id, scan_mode: 'both', min_minutes: 3 }); assert.equal(ok.status, 200); assert.equal(ok.data.stops[0].min_minutes, 3); assert.equal(ok.data.stops[1].min_minutes, null);
    assert.equal((await mk({ location_id: f.locA.id, scan_mode: 'both', min_minutes: '' })).data.stops[0].min_minutes, null);
    assert.equal((await f.a.req('GET', '/api/admin/routes')).data.items.find((r) => r.id === f.route.id).stops[0].min_minutes, 5);
  });
  test('exit cannot be scanned before the minimum time; exactly the minimum is allowed; nothing is recorded when refused', async () => {
    assert.equal((await f.go(f.A)).status, 200);                                               // entry
    let p = await f.scan(f.A); assert.equal(p.status, 409); assert.equal(p.data.code, 'too_soon'); assert.match(p.data.error, /Too soon.*5 min.*entry and exit/);
    f.clock.advance(1); let r = await f.go(f.A); assert.equal(r.status, 409); assert.equal(r.data.code, 'too_soon'); assert.match(r.data.error, /4 min 00 s left/);
    f.clock.advance(3.5); r = await f.go(f.A); assert.equal(r.status, 409); assert.match(r.data.error, /30 s left/);
    assert.equal(f.scans(f.runs()[0].id).length, 1);                                           // the refused attempts left no trace
    f.clock.advance(0.5); r = await f.go(f.A); assert.equal(r.status, 200); assert.equal(r.data.scan.kind, 'exit'); assert.equal(r.data.scan.seconds_since_previous, 300);
    const s = f.scans(f.runs()[0].id); assert.deepEqual(s.map((x) => [x.kind, x.min_gap_minutes]), [['entry', null], ['exit', 5]]);
    assert.equal((await f.scan(f.B)).status, 200);                                             // the trip carries on normally
  });
  test('a running trip keeps the rule it started with, even if the route is edited', async () => {
    const f2 = await tripFixture({ minA: 5 }); try {
      await f2.go(f2.A);
      await f2.a.req('PUT', `/api/admin/routes/${f2.route.id}`, { name: 'Asphalt R1', stops: [{ location_id: f2.locA.id, scan_mode: 'both' }, { location_id: f2.locB.id, scan_mode: 'entry' }] });
      const r = await f2.go(f2.A); assert.equal(r.status, 409); assert.equal(r.data.code, 'too_soon');
    } finally { f2.close(); }
  });
  test('offline: a too-early exit is rejected (not held); a valid later exit is still placed; reversed batches work', async () => {
    const f2 = await tripFixture({ minA: 5 }); try {
      const tA = (await f2.A.req('GET', '/api/reference')).data.trucks.find((x) => x.snapshot.truck_code === 'T-TRIP');
      const entry = rec2(f2, tA, 1), early = rec2(f2, tA, 3), ok = rec2(f2, tA, 7);
      f2.clock.advance(30);
      const r = (await f2.A.req('POST', '/api/sync', { records: [early, entry] })).data.results;          // newest first, as an old phone would send
      assert.equal(r[0].status, 'rejected'); assert.match(r[0].reason, /Too soon/); assert.equal(r[1].placement, 'placed');
      assert.equal(f2.db.prepare('SELECT COUNT(*) c FROM trip_held WHERE client_record_id=?').get(early.client_record_id).c, 0);
      const r2 = (await f2.A.req('POST', '/api/sync', { records: [ok] })).data.results; assert.equal(r2[0].placement, 'placed');
      assert.deepEqual(f2.scans(f2.runs()[0].id).map((s) => [s.kind, s.seconds_since_previous]), [['entry', null], ['exit', 360]]);
    } finally { f2.close(); }
  });
  test('reference data tells the phone the minimum gap for its own stop (unsigned hint)', async () => {
    const hint = async (c, code) => (await c.req('GET', '/api/reference')).data.trucks.find((x) => x.snapshot.truck_code === code).trip_hint;
    assert.deepEqual(await hint(f.A, 'T-TRIP'), { min_gap_minutes: 5 });                       // stop A: entry + exit, min 5
    assert.deepEqual(await hint(f.B, 'T-TRIP'), { min_gap_minutes: null });                    // stop B has no entry/exit pair
    assert.equal(await hint(f.A, 'T-100'), null);                                              // truck without a route
  });
  test('admin trip detail and CSV show the minimum gap', async () => {
    const d = (await f.a.req('GET', `/api/admin/trips/${f.runs()[0].id}`)).data; assert.deepEqual(d.steps.map((s) => s.min_gap_minutes), [null, 5, null, null, null]);
    const csv = (await f.a.req('GET', '/api/admin/export/trip-scans.csv')).data.trim().split('\r\n'), head = csv[0].split(','); const exit = csv.find((l) => l.includes(',exit,')).split(',');
    assert.equal(exit[head.indexOf('Minimum entry-exit gap (minutes)')], '5');
  });
});
