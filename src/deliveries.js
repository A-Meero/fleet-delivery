'use strict';
const crypto = require('crypto');
const { nowIso, HttpError, bad, parseQty, fmtQty, sha256, str, isConstraint, shiftFor } = require('./util');

const ID_RE_RAW = /^[A-Za-z0-9_-]{16,64}$/;
const ID_RE = { test: (v) => typeof v === 'string' && ID_RE_RAW.test(v) };   // strings only (objects/arrays would be bound as named parameters)
const intOrBad = (v, what) => { if (typeof v !== 'number' && !(typeof v === 'string' && /^\d{1,12}$/.test(v))) throw bad('Unknown ' + what); return Number(v); };
const SKEW_MS = 5 * 60 * 1000;

function makeDeliveries(db, cfg, audit) {
  // ---------- signed snapshots (anti-tamper for offline records) ----------
  // v1 = original snapshots (still accepted so records captured before the upgrade can sync); v2 adds the truck's drivers.
  const FIELDS_V1 = ['v', 'truck_id', 'truck_code', 'material_id', 'material_name', 'unit', 'capacity_milli', 'token_hash', 'user_id', 'location_id', 'location_name', 'issued_at'];
  const FIELDS_V2 = [...FIELDS_V1, 'morning_driver_id', 'morning_driver_name', 'night_driver_id', 'night_driver_name'];
  const FIELDS_V3 = [...FIELDS_V2, 'route_id', 'route_name'];   // v3 adds the truck's trip route
  const canon = (s) => JSON.stringify((s.v === 1 ? FIELDS_V1 : s.v === 2 ? FIELDS_V2 : FIELDS_V3).map((k) => s[k]));
  const sign = (s) => crypto.createHmac('sha256', cfg.snapshotSecret).update(canon(s)).digest('base64url');
  function verifySnapshot(s, sig) {
    if (!s || typeof s !== 'object' || typeof sig !== 'string' || (s.v !== 1 && s.v !== 2 && s.v !== 3)) return false;
    const a = Buffer.from(sign(s)), b = Buffer.from(sig);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  const getSetting = (k) => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value;
  // Active driver of a truck for a shift (an inactive driver counts as no driver).
  const driverQ = db.prepare('SELECT td.shift, d.id, d.name FROM truck_drivers td JOIN drivers d ON d.id = td.driver_id WHERE td.truck_id = ? AND d.is_active = 1');
  const driverFor = (truckId, shift) => driverQ.all(truckId).find((r) => r.shift === shift) || null;
  const windowMinutes = () => Math.max(0, Number(getSetting('duplicate_window_minutes') ?? 5));

  function recentDuplicate(truckId, locationId) {
    const since = new Date(Date.now() - windowMinutes() * 60000).toISOString();
    return db.prepare(`SELECT d.confirmed_at_utc, d.origin, u.name AS confirmed_by FROM deliveries d JOIN users u ON u.id = d.confirmed_by_user_id
      WHERE d.truck_id=? AND d.location_id=? AND d.is_deleted=0 AND d.confirmed_at_utc >= ? ORDER BY d.confirmed_at_utc DESC LIMIT 1`).get(truckId, locationId, since) || null;
  }

  // Every location the user is assigned to (the main one plus any extra ones), by name.
  const userLocations = (userId) => db.prepare(`SELECT * FROM locations WHERE id IN (SELECT location_id FROM user_locations WHERE user_id=@u
    UNION SELECT assigned_location_id FROM users WHERE id=@u AND assigned_location_id IS NOT NULL) ORDER BY name`).all({ u: userId });
  const isAssigned = (userId, locationId) => userLocations(userId).some((l) => l.id === locationId);
  // The location a scan happens at: the one the user picked (it must be one of theirs). Without a pick, the user's main location.
  function userLocation(user, locationId) {
    const all = userLocations(user.id);
    if (!all.length) throw new HttpError(409, 'No location is assigned to your account. Contact an administrator.', 'no_location');
    if (locationId === undefined || locationId === null || locationId === '') return all.find((l) => l.id === user.assigned_location_id) || all[0];
    const id = typeof locationId === 'number' || (typeof locationId === 'string' && /^\d{1,12}$/.test(locationId)) ? Number(locationId) : NaN;
    const loc = all.find((l) => l.id === id);
    if (!loc) throw new HttpError(403, 'You are not assigned to that location. Choose one of your locations.', 'location_not_assigned');
    return loc;
  }
  function checkTruckUsable(truck) {
    if (!truck) throw new HttpError(404, 'Unknown QR code. This truck is not registered.', 'unknown_token');
    if (!truck.is_active) throw new HttpError(409, `Truck ${truck.truck_code} is deactivated and cannot receive deliveries.`, 'truck_inactive');
    if (!truck.material_active) throw new HttpError(409, `Material "${truck.material_name}" is deactivated.`, 'material_inactive');
  }
  const TRUCK_Q = `SELECT t.*, m.name AS material_name, m.unit AS unit, m.is_active AS material_active, (SELECT r.name FROM routes r WHERE r.id = t.route_id) AS route_name FROM trucks t JOIN material_types m ON m.id=t.material_type_id`;
  const truckById = (id) => db.prepare(TRUCK_Q + ' WHERE t.id=?').get(id);
  const truckByToken = (tok) => (typeof tok === 'string' && tok.length >= 16 && tok.length <= 200 ? db.prepare(TRUCK_Q + ' WHERE t.qr_token=?').get(tok) : undefined);

  function truckView(t, loc, dup) {
    return { truck_code: t.truck_code, display_name: t.display_name, material: t.material_name, unit: t.unit,
      capacity: fmtQty(t.capacity_milli), location: { id: loc.id, name: loc.name, code: loc.code },
      duplicate_warning: dup ? { confirmed_at_utc: dup.confirmed_at_utc, confirmed_by: dup.confirmed_by, origin: dup.origin, window_minutes: windowMinutes() } : null };
  }

  function scan(user, token, locationId) {
    const loc = userLocation(user, locationId);
    const truck = truckByToken(token);
    checkTruckUsable(truck);
    if (!loc.is_active) throw new HttpError(409, `Location "${loc.name}" is deactivated. Contact an administrator.`, 'location_inactive');
    const view = truckView(truck, loc, recentDuplicate(truck.id, loc.id));
    const shift = shiftFor(new Date(), cfg.timezone), dr = driverFor(truck.id, shift);
    return { ...view, shift, driver: dr ? { name: dr.name } : null };
  }

  let tripHandler = null;   // set by the trips module (records of type 'trip_scan')
  const getByClientId = (id) => db.prepare('SELECT * FROM deliveries WHERE client_record_id=?').get(id);
  const INSERT = `INSERT INTO deliveries(client_record_id,truck_id,location_id,material_type_id,quantity_milli,unit,truck_code_snapshot,material_name_snapshot,capacity_snapshot_milli,
    confirmed_by_user_id,confirmed_at_utc,client_recorded_at_utc,server_received_at_utc,origin,sync_status,review_note,created_at,updated_at,driver_id,driver_name_snapshot,shift)
    VALUES(@client_record_id,@truck_id,@location_id,@material_type_id,@q,@unit,@tc,@mn,@q,@user,@at,@client_at,@now,@origin,@sync_status,@note,@now,@now,@driver_id,@driver_name,@shift)`;
  const isUniqueErr = isConstraint;

  // Online confirmation: every authoritative value comes from the server.
  function confirmOnline(user, { qr_token, client_record_id, location_id }) {
    if (!ID_RE.test(client_record_id || '')) throw bad('client_record_id is invalid');
    const prior = getByClientId(client_record_id);
    if (prior) {
      if (prior.confirmed_by_user_id !== user.id) throw new HttpError(409, 'This confirmation ID belongs to another user', 'id_conflict');
      return { delivery: summary(prior), already_recorded: true };
    }
    const loc = userLocation(user, location_id);
    const truck = truckByToken(qr_token);
    checkTruckUsable(truck);
    if (truck.route_id) throw new HttpError(409, `${truck.truck_code} runs a trip route; scans are recorded as trip steps.`, 'trip_truck');
    if (!loc.is_active) throw new HttpError(409, `Location "${loc.name}" is deactivated.`, 'location_inactive');
    const now = nowIso(), shift = shiftFor(now, cfg.timezone), drv = driverFor(truck.id, shift);
    try {
      const r = db.prepare(INSERT).run({ client_record_id, truck_id: truck.id, location_id: loc.id, material_type_id: truck.material_type_id, q: truck.capacity_milli,
        unit: truck.unit, tc: truck.truck_code, mn: truck.material_name, user: user.id, at: now, client_at: null, now, origin: 'online', sync_status: 'synced', note: null, driver_id: drv ? drv.id : null, driver_name: drv ? drv.name : null, shift });
      return { delivery: summary(db.prepare('SELECT * FROM deliveries WHERE id=?').get(r.lastInsertRowid)), already_recorded: false };
    } catch (e) {
      if (isUniqueErr(e)) { const p = getByClientId(client_record_id); if (p && p.confirmed_by_user_id === user.id) return { delivery: summary(p), already_recorded: true }; }
      throw e;
    }
  }

  const summary = (d) => ({ id: d.id, client_record_id: d.client_record_id, truck_code: d.truck_code_snapshot, material: d.material_name_snapshot,
    quantity: fmtQty(d.quantity_milli), unit: d.unit, confirmed_at_utc: d.confirmed_at_utc, origin: d.origin, sync_status: d.sync_status, shift: d.shift, driver: d.driver_name_snapshot });

  // Reference data for offline use: signed snapshots, one per truck and per location of this user (the phone picks the one for where the user is).
  function reference(user) {
    const main = userLocation(user), locs = userLocations(user.id);
    const issued = nowIso();
    const trucks = db.prepare(TRUCK_Q + ' WHERE t.is_active=1 AND m.is_active=1').all().flatMap((t) => locs.map((loc) => {
      const dm = driverFor(t.id, 'morning'), dn = driverFor(t.id, 'night');
      const snapshot = { v: 3, truck_id: t.id, truck_code: t.truck_code, material_id: t.material_type_id, material_name: t.material_name, unit: t.unit,
        capacity_milli: t.capacity_milli, token_hash: sha256(t.qr_token), user_id: user.id, location_id: loc.id, location_name: loc.name, issued_at: issued,
        morning_driver_id: dm ? dm.id : null, morning_driver_name: dm ? dm.name : null, night_driver_id: dn ? dn.id : null, night_driver_name: dn ? dn.name : null,
        route_id: t.route_id ?? null, route_name: t.route_id ? t.route_name : null };
      // Unsigned hint for the phone (the server re-checks everything): minimum minutes between entry and exit at this user's stop.
      const gap = t.route_id ? db.prepare("SELECT min_minutes FROM route_stops WHERE route_id=? AND location_id=? AND scan_mode='both' ORDER BY position LIMIT 1").get(t.route_id, loc.id) : null;
      return { snapshot, sig: sign(snapshot), display_name: t.display_name, trip_hint: t.route_id ? { min_gap_minutes: gap && gap.min_minutes ? gap.min_minutes : null } : null };
    }));
    const since = new Date(Date.now() - 24 * 3600000).toISOString();
    const recent = db.prepare(`SELECT truck_id, location_id, confirmed_at_utc FROM deliveries WHERE location_id IN (${locs.map(() => '?').join(',')}) AND is_deleted=0 AND confirmed_at_utc>=?`).all(...locs.map((l) => l.id), since);
    const locOut = (l) => ({ id: l.id, name: l.name, code: l.code, is_active: !!l.is_active });
    return { location: locOut(main), locations: locs.map(locOut), trucks, recent, duplicate_window_minutes: windowMinutes(), server_time_utc: issued };
  }

  // Idempotent batch sync of offline records.
  function syncOne(user, rec) {
    const cid = rec && rec.client_record_id;
    const reject = (reason) => {
      if (ID_RE.test(cid || '')) {
        db.prepare(`INSERT INTO rejected_syncs(client_record_id,user_id,reason,payload_json,received_at_utc) VALUES(?,?,?,?,?)
          ON CONFLICT(client_record_id,user_id) DO UPDATE SET reason=excluded.reason, received_at_utc=excluded.received_at_utc, payload_json=excluded.payload_json`)
          .run(cid, user.id, reason, JSON.stringify(rec).slice(0, 4000), nowIso());
      }
      return { client_record_id: cid, status: 'rejected', reason };
    };
    if (!rec || !ID_RE.test(cid || '')) return { client_record_id: cid ?? null, status: 'rejected', reason: 'Invalid record ID' };
    const prior = getByClientId(cid);
    if (prior) return prior.confirmed_by_user_id === user.id
      ? { client_record_id: cid, status: 'duplicate', delivery_id: prior.id, sync_status: prior.sync_status }
      : reject('Record ID already used by another user');
    const s = rec.snapshot;
    if (!verifySnapshot(s, rec.sig)) return reject('Record failed integrity verification (modified or not issued by this server)');
    if (s.v === 3 && s.route_id) return reject('This truck runs a trip route; its scans must be submitted as trip scans');
    if (s.user_id !== user.id) return reject('Record was captured by a different user');
    const at = Date.parse(rec.client_recorded_at);
    if (!Number.isFinite(at)) return reject('Invalid recorded time');
    if (at > Date.now() + SKEW_MS) return reject('Recorded time is in the future');
    if (at < Date.parse(s.issued_at) - SKEW_MS) return reject('Recorded time is earlier than the reference data it used');
    const truck = db.prepare('SELECT id FROM trucks WHERE id=?').get(s.truck_id);
    const loc = db.prepare('SELECT id FROM locations WHERE id=?').get(s.location_id);
    const mat = db.prepare('SELECT id FROM material_types WHERE id=?').get(s.material_id);
    if (!truck || !loc || !mat) return reject('Referenced truck, location or material no longer exists');
    const moved = !isAssigned(user.id, s.location_id);
    const now = nowIso();
    // Shift is decided by the server from the recorded time; the driver is the one in the signed snapshot for that shift (v1 snapshots carry none).
    const shift = shiftFor(new Date(at), cfg.timezone);
    const sd = { id: s.v >= 2 ? s[shift + '_driver_id'] : null, name: s.v >= 2 ? s[shift + '_driver_name'] : null };
    if (sd.id && !db.prepare('SELECT 1 FROM drivers WHERE id=?').get(sd.id)) sd.id = null;
    try {
      const r = db.prepare(INSERT).run({ client_record_id: cid, truck_id: s.truck_id, location_id: s.location_id, material_type_id: s.material_id, q: s.capacity_milli, unit: s.unit,
        tc: s.truck_code, mn: s.material_name, user: user.id, at: new Date(at).toISOString(), client_at: new Date(at).toISOString(), now, origin: 'offline',
        driver_id: sd.id ?? null, driver_name: sd.name ?? null, shift,
        sync_status: moved ? 'needs_review' : 'synced', note: moved ? `Captured at "${s.location_name}"; user is no longer assigned to that location.` : null });
      db.prepare('DELETE FROM rejected_syncs WHERE client_record_id=? AND user_id=?').run(cid, user.id);
      return { client_record_id: cid, status: 'accepted', delivery_id: r.lastInsertRowid, sync_status: moved ? 'needs_review' : 'synced' };
    } catch (e) {
      if (isUniqueErr(e)) { const p = getByClientId(cid); if (p && p.confirmed_by_user_id === user.id) return { client_record_id: cid, status: 'duplicate', delivery_id: p.id }; }
      throw e;
    }
  }
  function sync(user, records) {
    if (!Array.isArray(records) || records.length > 200) throw bad('records must be an array of at most 200 items');
    // Trip scans depend on their order (entry before exit), but a phone may upload them newest-first. Process trip scans oldest-first
    // (other records keep their order) and answer in the order of the request.
    const order = records.map((_, i) => i), slots = order.filter((i) => records[i] && records[i].type === 'trip_scan');
    const at = (i) => { const v = Date.parse(records[i].client_recorded_at); return Number.isFinite(v) ? v : Infinity; };
    const sorted = slots.slice().sort((a, b) => at(a) - at(b) || a - b);
    slots.forEach((slot, n) => { order[slot] = sorted[n]; });
    const results = new Array(records.length);
    for (const i of order) {
      const r = records[i];
      try { results[i] = r && r.type === 'trip_scan' ? (tripHandler ? tripHandler(user, r) : syncOne(user, { ...r, type: undefined })) : syncOne(user, r); }
      catch (e) { results[i] = { client_record_id: r?.client_record_id ?? null, status: 'error', reason: 'Temporary server error; retry' }; }
    }
    return results;
  }

  const myRecent = (user) => db.prepare(`SELECT * FROM deliveries WHERE confirmed_by_user_id=? AND is_deleted=0 ORDER BY confirmed_at_utc DESC LIMIT 25`).all(user.id).map(summary);

  // ---------- admin corrections ----------
  const publicRow = (d) => ({ id: d.id, truck_id: d.truck_id, location_id: d.location_id, material_type_id: d.material_type_id, quantity: fmtQty(d.quantity_milli), unit: d.unit,
    truck_code: d.truck_code_snapshot, material: d.material_name_snapshot, confirmed_at_utc: d.confirmed_at_utc, confirmed_by_user_id: d.confirmed_by_user_id, origin: d.origin, sync_status: d.sync_status, is_corrected: d.is_corrected, is_deleted: d.is_deleted,
    driver_id: d.driver_id, driver: d.driver_name_snapshot, shift: d.shift });

  function correct(admin, id, body, reason) {
    const d = db.prepare('SELECT * FROM deliveries WHERE id=?').get(id);
    if (!d) throw new HttpError(404, 'Delivery not found');
    if (d.is_deleted) throw new HttpError(409, 'Deleted deliveries cannot be edited');
    const before = publicRow(d);
    const upd = {};
    if (body.truck_id !== undefined) {
      const t = db.prepare('SELECT id, truck_code FROM trucks WHERE id=?').get(intOrBad(body.truck_id, 'truck'));
      if (!t) throw bad('Unknown truck'); upd.truck_id = t.id; upd.truck_code_snapshot = t.truck_code;
    }
    if (body.location_id !== undefined) {
      upd.location_id = intOrBad(body.location_id, 'location'); if (!db.prepare('SELECT 1 FROM locations WHERE id=?').get(upd.location_id)) throw bad('Unknown location');
    }
    if (body.material_type_id !== undefined) {
      const m = db.prepare('SELECT id,name,unit FROM material_types WHERE id=?').get(intOrBad(body.material_type_id, 'material'));
      if (!m) throw bad('Unknown material'); upd.material_type_id = m.id; upd.material_name_snapshot = m.name;
      if (body.unit === undefined) upd.unit = m.unit;
    }
    if (body.unit !== undefined) upd.unit = str(body.unit, 'unit', { max: 30 });
    if (body.quantity !== undefined) upd.quantity_milli = parseQty(body.quantity);
    if (body.confirmed_at_utc !== undefined) {
      const t = Date.parse(body.confirmed_at_utc); if (!Number.isFinite(t)) throw bad('Invalid time'); upd.confirmed_at_utc = new Date(t).toISOString();
    }
    if (body.driver_id !== undefined) {
      if (body.driver_id === null || body.driver_id === '') { upd.driver_id = null; upd.driver_name_snapshot = null; }
      else {
        const dr = db.prepare('SELECT id, name FROM drivers WHERE id=?').get(intOrBad(body.driver_id, 'driver'));
        if (!dr) throw bad('Unknown driver'); upd.driver_id = dr.id; upd.driver_name_snapshot = dr.name;
      }
    }
    if (upd.confirmed_at_utc) upd.shift = shiftFor(upd.confirmed_at_utc, cfg.timezone);   // a corrected time recalculates the shift
    if (!Object.keys(upd).length) throw bad('No changes supplied');
    upd.is_corrected = 1; upd.updated_at = nowIso();
    const tx = db.transaction(() => {
      db.prepare(`UPDATE deliveries SET ${Object.keys(upd).map((k) => `${k}=@${k}`).join(',')} WHERE id=@id`).run({ ...upd, id });
      const after = publicRow(db.prepare('SELECT * FROM deliveries WHERE id=?').get(id));
      audit(admin.id, 'delivery.correct', 'delivery', id, before, after, reason);
      return after;
    });
    return tx();
  }
  function remove(admin, id, reason) {
    const d = db.prepare('SELECT * FROM deliveries WHERE id=?').get(id);
    if (!d) throw new HttpError(404, 'Delivery not found');
    if (d.is_deleted) throw new HttpError(409, 'Already deleted');
    db.transaction(() => {
      const now = nowIso();
      db.prepare('UPDATE deliveries SET is_deleted=1, deleted_at_utc=?, deleted_by_user_id=?, updated_at=? WHERE id=?').run(now, admin.id, now, id);
      audit(admin.id, 'delivery.delete', 'delivery', id, publicRow(d), null, reason);
    })();
  }

  return { scan, confirmOnline, reference, sync, myRecent, correct, remove, windowMinutes, verifySnapshot, sign, summary,
    truckByToken, truckById, userLocation, userLocations, isAssigned, checkTruckUsable, driverFor, setTripHandler: (fn) => { tripHandler = fn; } };
}
module.exports = { makeDeliveries };
