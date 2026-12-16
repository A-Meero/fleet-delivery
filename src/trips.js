'use strict';
// Trips: a truck follows a route of ordered stops; each stop has an entry and/or exit scan.
//  - Strict order: the next expected step is always derived from the open run.
//  - The time between consecutive scans is stored; a stop's optional limit flags the trip (never blocks).
//  - The full load is counted ONCE per trip: one delivery is recorded at the first scan of the final stop.
const { nowIso, HttpError, bad, fmtQty, shiftFor, isConstraint, localDayStartUtc, addDays } = require('./util');

const ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SKEW_MS = 5 * 60 * 1000;
const orderErr = (m) => new HttpError(409, m, 'order');    // wrong place in the sequence: refused online, held when synced from a phone
const timeErr = (m) => new HttpError(409, m, 'time');      // impossible timing (device clock): rejected
const tooSoonErr = (m) => new HttpError(409, m, 'too_soon');   // exit scanned before the stop's minimum time after entry
const fmtLeft = (s) => { s = Math.ceil(s); if (s < 60) return `${s} s`; const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60; return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min ${String(r).padStart(2, '0')} s`; };

function makeTrips(db, cfg, audit, svc) {
  const clock = () => (cfg.clock ? cfg.clock() : new Date());   // injectable for tests
  const desc = (st) => `${st.kind === 'entry' ? 'Entry' : 'Exit'} at stop ${st.stop_number} (${st.location_name})`;
  const secondsBetween = (a, b) => Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000));

  // Flatten a route into ordered steps (one per required scan).
  function routeSteps(routeId) {
    const stops = db.prepare('SELECT rs.*, l.name AS location_name FROM route_stops rs JOIN locations l ON l.id = rs.location_id WHERE rs.route_id = ? ORDER BY rs.position').all(routeId);
    const steps = [];
    stops.forEach((s, si) => {
      (s.scan_mode === 'both' ? ['entry', 'exit'] : [s.scan_mode]).forEach((kind, ki) => steps.push({
        stop_index: si, stop_number: si + 1, location_id: s.location_id, location_name: s.location_name, kind,
        leg_start: ki === 0, threshold_minutes: ki === 0 && si > 0 ? (s.max_minutes ?? null) : null,
        min_gap_minutes: s.scan_mode === 'both' && ki === 1 ? (s.min_minutes ?? null) : null, last_stop: si === stops.length - 1 }));
    });
    return steps;
  }
  const lastScan = (runId) => db.prepare('SELECT * FROM trip_scans WHERE run_id=? ORDER BY step_index DESC LIMIT 1').get(runId);

  // Decide what a scan at `locationId` at time `atIso` means for this truck. Pure read; throws a clear error when not allowed.
  function decide(truck, locationId, atIso) {
    const run = db.prepare("SELECT * FROM trip_runs WHERE truck_id=? AND status='open'").get(truck.id);
    const route = truck.route_id ? db.prepare('SELECT * FROM routes WHERE id=?').get(truck.route_id) : null;
    const nowSteps = route && route.is_active ? routeSteps(route.id) : [];
    const notEarlier = (prevIso) => { if (prevIso && Date.parse(atIso) < Date.parse(prevIso)) throw timeErr('The scan time is earlier than the previous scan of this trip (check the device clock).'); };
    if (run) {
      const steps = JSON.parse(run.steps_json), last = lastScan(run.id), k = last ? last.step_index + 1 : 0, expected = steps[k];
      if (expected && expected.location_id === locationId) {
        notEarlier(last ? last.scanned_at_utc : run.started_at_utc);
        if (expected.min_gap_minutes && last && last.kind === 'entry' && last.stop_number === expected.stop_number) {   // exit too soon after entry at the same stop
          const secs = secondsBetween(last.scanned_at_utc, atIso), need = expected.min_gap_minutes * 60;
          if (secs < need) throw tooSoonErr(`Too soon. At least ${expected.min_gap_minutes} min must pass between entry and exit at this stop. ${fmtLeft(need - secs)} left.`);
        }
        return { kind: 'next', run, steps, k, prev: last };
      }
      if (nowSteps.length && nowSteps[0].location_id === locationId) {   // truck is back at the first stop: the unfinished trip is closed as incomplete
        notEarlier(last ? last.scanned_at_utc : run.started_at_utc);
        return { kind: 'restart', run: null, closing: run, steps: nowSteps, k: 0, prev: null, route };
      }
      throw orderErr(`Out of order. ${truck.truck_code} is on trip "${run.route_name_snapshot}". The next scan expected is: ${expected ? desc(expected) : 'none (trip finished)'}.`);
    }
    if (!route) throw new HttpError(409, `${truck.truck_code} is not assigned to a route.`, 'no_route');
    if (!route.is_active) throw new HttpError(409, `Route "${route.name}" is deactivated.`, 'route_inactive');
    if (!nowSteps.length) throw new HttpError(409, `Route "${route.name}" has no stops.`, 'no_route');
    if (nowSteps[0].location_id !== locationId) throw orderErr(`The trip for ${truck.truck_code} has not started. It begins with: ${desc(nowSteps[0])}.`);
    return { kind: 'start', run: null, steps: nowSteps, k: 0, prev: null, route };
  }

  function stepInfo(d, atIso) {
    const step = d.steps[d.k], prevAt = d.prev ? d.prev.scanned_at_utc : null;
    const elapsed = prevAt ? secondsBetween(prevAt, atIso) : null, thr = step.threshold_minutes ?? null;
    return { step, prevAt, elapsed, thr, exceeded: !!(thr && elapsed !== null && elapsed > thr * 60) };
  }

  // What the site user sees after scanning (no writes).
  function preview(user, truck, locationId) {
    const loc = svc.userLocation(user, locationId), at = clock().toISOString(), d = decide(truck, loc.id, at), i = stepInfo(d, at);
    return { route_name: d.kind === 'next' ? d.run.route_name_snapshot : d.route.name,
      step: { number: d.k + 1, of: d.steps.length, kind: i.step.kind, stop_number: i.step.stop_number, stop_name: i.step.location_name },
      starts_new_trip: d.kind !== 'next', closes_unfinished_trip: d.kind === 'restart', previous_scan_at_utc: i.prevAt, elapsed_seconds: i.elapsed,
      threshold_minutes: i.thr, min_gap_minutes: i.step.min_gap_minutes ?? null, over_threshold_now: i.exceeded, records_delivery: i.step.leg_start && i.step.last_stop };
  }

  function createDelivery(run, step, user, at, clientAt, origin, now) {
    const shift = shiftFor(at, cfg.timezone), drv = svc.driverFor(run.truck_id, shift);
    const r = db.prepare(`INSERT INTO deliveries(client_record_id,truck_id,location_id,material_type_id,quantity_milli,unit,truck_code_snapshot,material_name_snapshot,capacity_snapshot_milli,
      confirmed_by_user_id,confirmed_at_utc,client_recorded_at_utc,server_received_at_utc,origin,sync_status,review_note,created_at,updated_at,driver_id,driver_name_snapshot,shift,trip_run_id)
      VALUES(@cid,@truck,@loc,@mat,@q,@unit,@tc,@mn,@q,@user,@at,@client_at,@now,@origin,'synced',NULL,@now,@now,@driver_id,@driver_name,@shift,@run)`).run({
      cid: `trip-run-${run.id}`, truck: run.truck_id, loc: step.location_id, mat: run.material_type_id, q: run.quantity_milli, unit: run.unit, tc: run.truck_code_snapshot, mn: run.material_name_snapshot,
      user: user.id, at, client_at: clientAt || null, now, origin, driver_id: drv ? drv.id : null, driver_name: drv ? drv.name : null, shift, run: run.id });
    return Number(r.lastInsertRowid);
  }

  // Write the decided scan. Everything happens in one transaction.
  function commit(d, ctx) {
    const { truck, user, at, clientRecordId, origin, clientAt, snap, reviewNote } = ctx, now = nowIso();
    return db.transaction(() => {
      let run = d.run;
      if (d.kind === 'restart') {
        db.prepare("UPDATE trip_runs SET status='incomplete', closed_at_utc=?, closed_reason=?, updated_at=? WHERE id=?").run(at, 'A new trip began at the first stop before this trip was finished', now, d.closing.id);
        audit(user.id, 'trip.auto_incomplete', 'trip', d.closing.id, { status: 'open' }, { status: 'incomplete' });
      }
      if (d.kind !== 'next') {   // a new run snapshots the route and the load (offline: from the signed snapshot, never from current settings)
        const q = snap ? { milli: snap.capacity_milli, mid: snap.material_id, mname: snap.material_name, unit: snap.unit, tcode: snap.truck_code }
          : { milli: truck.capacity_milli, mid: truck.material_type_id, mname: truck.material_name, unit: truck.unit, tcode: truck.truck_code };
        const r = db.prepare(`INSERT INTO trip_runs(truck_id,route_id,route_name_snapshot,truck_code_snapshot,material_type_id,material_name_snapshot,unit,quantity_milli,steps_json,status,started_at_utc,created_at,updated_at)
          VALUES(@truck,@route,@rname,@tc,@mid,@mname,@unit,@q,@steps,'open',@at,@now,@now)`).run({ truck: truck.id, route: d.route.id, rname: d.route.name, tc: q.tcode, mid: q.mid, mname: q.mname, unit: q.unit, q: q.milli, steps: JSON.stringify(d.steps), at, now });
        run = db.prepare('SELECT * FROM trip_runs WHERE id=?').get(r.lastInsertRowid);
      }
      const i = stepInfo(d, at), step = i.step;
      db.prepare(`INSERT INTO trip_scans(run_id,step_index,stop_number,location_id,location_name_snapshot,kind,scanned_by_user_id,scanned_at_utc,client_recorded_at_utc,server_received_at_utc,origin,client_record_id,seconds_since_previous,threshold_minutes,exceeded,review_note,min_gap_minutes)
        VALUES(@run,@k,@stop,@loc,@lname,@kind,@user,@at,@client_at,@now,@origin,@cid,@secs,@thr,@ex,@note,@mg)`).run({ run: run.id, k: d.k, stop: step.stop_number, loc: step.location_id, lname: step.location_name, kind: step.kind, user: user.id, at,
        client_at: clientAt || null, now, origin, cid: clientRecordId, secs: i.elapsed, thr: i.thr, ex: i.exceeded ? 1 : 0, note: reviewNote || null, mg: step.min_gap_minutes ?? null });
      if (i.exceeded) db.prepare('UPDATE trip_runs SET over_threshold=1, updated_at=? WHERE id=?').run(now, run.id);
      let deliveryId = run.delivery_id;
      if (step.leg_start && step.last_stop && !deliveryId) {   // arrival at the final stop: the load is counted here, once per trip
        deliveryId = createDelivery(run, step, user, at, clientAt, origin, now);
        db.prepare('UPDATE trip_runs SET delivery_id=?, updated_at=? WHERE id=?').run(deliveryId, now, run.id);
      }
      const finished = d.k === d.steps.length - 1;
      if (finished) db.prepare("UPDATE trip_runs SET status='completed', closed_at_utc=?, updated_at=? WHERE id=?").run(at, now, run.id);
      const scan = db.prepare('SELECT * FROM trip_scans WHERE run_id=? AND step_index=?').get(run.id, d.k);
      return { run: db.prepare('SELECT * FROM trip_runs WHERE id=?').get(run.id), scan, deliveryId, finished, restarted: d.kind === 'restart' };
    })();
  }

  const scanOut = (s) => ({ id: s.id, run_id: s.run_id, step_index: s.step_index, kind: s.kind, stop_number: s.stop_number, location: s.location_name_snapshot, scanned_at_utc: s.scanned_at_utc,
    seconds_since_previous: s.seconds_since_previous, threshold_minutes: s.threshold_minutes, min_gap_minutes: s.min_gap_minutes ?? null, exceeded: !!s.exceeded, origin: s.origin });
  const resultOf = (res, already) => ({ already_recorded: already, scan: scanOut(res.scan),
    trip: { run_id: res.run.id, route_name: res.run.route_name_snapshot, status: res.run.status, finished: res.finished, flagged: !!res.run.over_threshold, exceeded: !!res.scan.exceeded, restarted: !!res.restarted },
    delivery: res.deliveryId && res.scan.step_index === JSON.parse(res.run.steps_json).findIndex((st) => st.leg_start && st.last_stop)
      ? svc.summary(db.prepare('SELECT * FROM deliveries WHERE id=?').get(res.deliveryId)) : null });
  const getScan = (cid) => db.prepare('SELECT * FROM trip_scans WHERE client_record_id=?').get(cid);
  const existingResult = (s) => { const run = db.prepare('SELECT * FROM trip_runs WHERE id=?').get(s.run_id); return resultOf({ run, scan: s, deliveryId: run.delivery_id, finished: run.status === 'completed' && s.step_index === JSON.parse(run.steps_json).length - 1, restarted: false }, true); };

  // Online confirmation of the next step.
  function confirm(user, { qr_token, client_record_id, location_id }) {
    if (!ID_RE.test(typeof client_record_id === 'string' ? client_record_id : '')) throw bad('client_record_id is invalid');
    const prior = getScan(client_record_id);
    if (prior) { if (prior.scanned_by_user_id !== user.id) throw new HttpError(409, 'This confirmation ID belongs to another user', 'id_conflict'); return existingResult(prior); }
    const loc = svc.userLocation(user, location_id), truck = svc.truckByToken(qr_token);
    svc.checkTruckUsable(truck);
    if (!loc.is_active) throw new HttpError(409, `Location "${loc.name}" is deactivated.`, 'location_inactive');
    const at = clock().toISOString();
    try {
      const res = commit(decide(truck, loc.id, at), { truck, user, at, clientRecordId: client_record_id, origin: 'online', clientAt: null });
      retryHeld(truck.id);
      return resultOf(res, false);
    } catch (e) {
      if (isConstraint(e)) { const p = getScan(client_record_id); if (p && p.scanned_by_user_id === user.id) return existingResult(p); }
      throw e;
    }
  }

  // ---------- scans captured offline: placed in order when synchronized; out-of-order ones are held ----------
  const userRow = (id) => db.prepare('SELECT id, name, username, role, assigned_location_id FROM users WHERE id=?').get(id);
  function retryHeld(truckId) {
    for (let progress = true; progress;) {
      progress = false;
      for (const h of db.prepare("SELECT * FROM trip_held WHERE truck_id=? AND status='held' ORDER BY recorded_at_utc, id").all(truckId)) {
        const truck = svc.truckById(truckId), user = userRow(h.user_id);
        try {
          const res = commit(decide(truck, h.location_id, h.recorded_at_utc), { truck, user, at: h.recorded_at_utc, clientRecordId: h.client_record_id, origin: 'offline', clientAt: h.recorded_at_utc, snap: JSON.parse(h.snapshot_json), reviewNote: h.review_note });
          db.prepare("UPDATE trip_held SET status='placed' WHERE id=?").run(h.id); progress = true; break;
        } catch (e) {
          if (e instanceof HttpError && (e.code === 'time' || e.code === 'too_soon')) { db.prepare("UPDATE trip_held SET status='rejected', reason=? WHERE id=?").run(e.message, h.id); progress = true; break; }
          if (e instanceof HttpError) continue;   // still out of order: keep holding
          throw e;
        }
      }
    }
  }
  function syncScan(user, rec) {
    const cid = rec && rec.client_record_id;
    const reject = (reason) => {
      if (typeof cid === 'string' && ID_RE.test(cid)) db.prepare(`INSERT INTO rejected_syncs(client_record_id,user_id,reason,payload_json,received_at_utc) VALUES(?,?,?,?,?)
        ON CONFLICT(client_record_id,user_id) DO UPDATE SET reason=excluded.reason, received_at_utc=excluded.received_at_utc, payload_json=excluded.payload_json`).run(cid, user.id, reason, JSON.stringify(rec).slice(0, 4000), nowIso());
      return { client_record_id: cid ?? null, status: 'rejected', reason };
    };
    if (typeof cid !== 'string' || !ID_RE.test(cid)) return { client_record_id: null, status: 'rejected', reason: 'Invalid record ID' };
    const prior = getScan(cid);
    if (prior) return prior.scanned_by_user_id === user.id ? { client_record_id: cid, status: 'duplicate', placement: 'placed' } : reject('Record ID already used by another user');
    const held = db.prepare('SELECT * FROM trip_held WHERE client_record_id=?').get(cid);
    if (held) return held.user_id === user.id ? { client_record_id: cid, status: 'duplicate', placement: held.status } : reject('Record ID already used by another user');
    const s = rec.snapshot;
    if (!svc.verifySnapshot(s, rec.sig)) return reject('Record failed integrity verification (modified or not issued by this server)');
    if (s.v !== 3 || !s.route_id) return reject('Not a trip-route snapshot');
    if (s.user_id !== user.id) return reject('Record was captured by a different user');
    const atMs = Date.parse(rec.client_recorded_at);
    if (!Number.isFinite(atMs)) return reject('Invalid recorded time');
    if (atMs > clock().getTime() + SKEW_MS) return reject('Recorded time is in the future');
    if (atMs < Date.parse(s.issued_at) - SKEW_MS) return reject('Recorded time is earlier than the reference data it used');
    const truck = svc.truckById(s.truck_id);
    if (!truck || !db.prepare('SELECT 1 FROM locations WHERE id=?').get(s.location_id)) return reject('Referenced truck or location no longer exists');
    const at = new Date(atMs).toISOString();
    const note = !svc.isAssigned(user.id, s.location_id) ? `Captured at "${s.location_name}"; user is no longer assigned to that location.` : null;
    try {
      const res = commit(decide(truck, s.location_id, at), { truck, user, at, clientRecordId: cid, origin: 'offline', clientAt: at, snap: s, reviewNote: note });
      retryHeld(truck.id);
      return { client_record_id: cid, status: 'accepted', placement: 'placed', sync_status: note ? 'needs_review' : 'synced', exceeded: !!res.scan.exceeded };
    } catch (e) {
      if (e instanceof HttpError && (e.code === 'time' || e.code === 'too_soon')) return reject(e.message);
      if (e instanceof HttpError) {   // out of order / no route right now: keep it safely on the server until earlier steps arrive
        db.prepare(`INSERT INTO trip_held(client_record_id,user_id,truck_id,location_id,recorded_at_utc,snapshot_json,review_note,reason,status,received_at_utc) VALUES(?,?,?,?,?,?,?,?,'held',?)`)
          .run(cid, user.id, truck.id, s.location_id, at, JSON.stringify(s), note, e.message, nowIso());
        return { client_record_id: cid, status: 'accepted', placement: 'held', reason: e.message, sync_status: 'held' };
      }
      if (isConstraint(e)) { const p = getScan(cid); if (p && p.scanned_by_user_id === user.id) return { client_record_id: cid, status: 'duplicate', placement: 'placed' }; }
      throw e;
    }
  }

  // ---------- site-user and admin views ----------
  const myScans = (user) => db.prepare(`SELECT s.*, r.truck_code_snapshot AS truck_code FROM trip_scans s JOIN trip_runs r ON r.id = s.run_id WHERE s.scanned_by_user_id=? ORDER BY s.scanned_at_utc DESC LIMIT 25`).all(user.id)
    .map((s) => ({ ...scanOut(s), truck_code: s.truck_code }));

  function filters(q) {
    const w = ['1=1'], p = {};
    if (q.status) { if (!['open', 'completed', 'incomplete'].includes(q.status)) throw bad('Invalid status'); w.push('r.status=@st'); p.st = q.status; }
    if (q.flagged) w.push('r.over_threshold=1');
    if (q.truck_id) { w.push('r.truck_id=@tid'); p.tid = Number(q.truck_id); }
    if (q.route_id) { w.push('r.route_id=@rid'); p.rid = Number(q.route_id); }
    if (q.from) { w.push('r.started_at_utc >= @from'); p.from = localDayStartUtc(q.from, cfg.timezone); }
    if (q.to) { w.push('r.started_at_utc < @to'); p.to = localDayStartUtc(addDays(q.to, 1), cfg.timezone); }
    return { where: w.join(' AND '), p };
  }
  const runOut = (r) => ({ id: r.id, truck_id: r.truck_id, truck_code: r.truck_code_snapshot, route: r.route_name_snapshot, status: r.status, over_threshold: !!r.over_threshold, started_at_utc: r.started_at_utc,
    closed_at_utc: r.closed_at_utc, closed_reason: r.closed_reason, steps_total: JSON.parse(r.steps_json).length, scans_done: r.scans_done ?? undefined, delivery_id: r.delivery_id, quantity: fmtQty(r.quantity_milli), unit: r.unit, material: r.material_name_snapshot,
    total_seconds: r.first_at && r.last_at ? secondsBetween(r.first_at, r.last_at) : null });
  const RUN_Q = `SELECT r.*, (SELECT COUNT(*) FROM trip_scans s WHERE s.run_id=r.id) AS scans_done, (SELECT MIN(scanned_at_utc) FROM trip_scans s WHERE s.run_id=r.id) AS first_at, (SELECT MAX(scanned_at_utc) FROM trip_scans s WHERE s.run_id=r.id) AS last_at FROM trip_runs r`;
  function list(q) {
    const { where, p } = filters(q), limit = Math.min(Number(q.limit) || 50, 200), offset = Math.max(Number(q.offset) || 0, 0);
    return { total: db.prepare(`SELECT COUNT(*) c FROM trip_runs r WHERE ${where}`).get(p).c, items: db.prepare(`${RUN_Q} WHERE ${where} ORDER BY r.started_at_utc DESC, r.id DESC LIMIT ${limit} OFFSET ${offset}`).all(p).map(runOut) };
  }
  function detail(id) {
    const r = db.prepare(RUN_Q + ' WHERE r.id=?').get(id);
    if (!r) throw new HttpError(404, 'Trip not found');
    const scans = db.prepare('SELECT s.*, u.name AS user_name FROM trip_scans s JOIN users u ON u.id=s.scanned_by_user_id WHERE s.run_id=? ORDER BY s.step_index').all(id);
    const steps = JSON.parse(r.steps_json).map((st, i) => { const s = scans.find((x) => x.step_index === i); return { index: i, stop_number: st.stop_number, location: st.location_name, kind: st.kind, threshold_minutes: st.threshold_minutes, min_gap_minutes: st.min_gap_minutes ?? null,
      scan: s ? { ...scanOut(s), user: s.user_name, review_note: s.review_note, client_recorded_at_utc: s.client_recorded_at_utc, server_received_at_utc: s.server_received_at_utc } : null }; });
    return { run: runOut(r), steps };
  }
  function close(admin, id, reason) {
    const r = db.prepare('SELECT * FROM trip_runs WHERE id=?').get(id);
    if (!r) throw new HttpError(404, 'Trip not found');
    if (r.status !== 'open') throw new HttpError(409, 'Only an open trip can be closed');
    const now = nowIso();
    db.transaction(() => {
      db.prepare("UPDATE trip_runs SET status='incomplete', closed_at_utc=?, closed_reason=?, closed_by_user_id=?, updated_at=? WHERE id=?").run(now, reason || 'Closed by an administrator', admin.id, now, id);
      audit(admin.id, 'trip.close', 'trip', id, { status: 'open' }, { status: 'incomplete' }, reason);
    })();
  }
  const listHeld = () => db.prepare(`SELECT h.id, h.client_record_id, h.reason, h.status, h.recorded_at_utc, h.received_at_utc, u.name AS user, t.truck_code, l.name AS location FROM trip_held h
    JOIN users u ON u.id=h.user_id JOIN trucks t ON t.id=h.truck_id JOIN locations l ON l.id=h.location_id ORDER BY (h.status='held') DESC, h.id DESC LIMIT 200`).all();
  function dismissHeld(admin, id) {
    const h = db.prepare("SELECT * FROM trip_held WHERE id=? AND status='held'").get(id);
    if (!h) throw new HttpError(404, 'Held scan not found');
    db.prepare("UPDATE trip_held SET status='dismissed' WHERE id=?").run(id); audit(admin.id, 'trip.dismiss_held', 'trip_held', id, { status: 'held' }, { status: 'dismissed' });
  }
  function scanRows(q) {
    const { where, p } = filters(q);
    return db.prepare(`SELECT s.*, r.id AS rid, r.route_name_snapshot, r.truck_code_snapshot, r.status AS run_status, r.over_threshold, u.name AS user_name FROM trip_scans s JOIN trip_runs r ON r.id=s.run_id JOIN users u ON u.id=s.scanned_by_user_id
      WHERE ${where} ORDER BY r.started_at_utc DESC, r.id DESC, s.step_index`).all(p);
  }

  return { preview, confirm, syncScan, myScans, list, detail, close, listHeld, dismissHeld, scanRows, routeSteps, retryHeld };
}
module.exports = { makeTrips };
