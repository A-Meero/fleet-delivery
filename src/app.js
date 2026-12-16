'use strict';
const express = require('express');
const path = require('path');
const QRCode = require('qrcode');
const { openDb } = require('./db');
const { makeAuth, hashPassword, verifyPassword, DUMMY_HASH, checkPasswordPolicy, rateLimit } = require('./auth');
const { makeAudit } = require('./audit');
const { makeDeliveries } = require('./deliveries');
const { makeTrips } = require('./trips');
const { toCsv } = require('./csv');
const U = require('./util');
const { HttpError, bad, str, parseQty, fmtQty, nowIso, newToken, isConstraint } = U;

function createApp(cfg) {
  const db = openDb(cfg.dbFile, cfg.timezone);
  const audit = makeAudit(db);
  const auth = makeAuth(db, cfg);
  const svc = makeDeliveries(db, cfg, audit);
  const trips = makeTrips(db, cfg, audit, svc);
  svc.setTripHandler(trips.syncScan);
  const app = express();
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(self)');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '1mb' }));
  app.use(auth.loadSession);
  const A = [auth.requireAuth, auth.requireAdmin];
  const S = [auth.requireAuth, auth.requireSite];
  const toId = (v) => (typeof v === 'number' || (typeof v === 'string' && /^\d{1,12}$/.test(v)) ? Number(v) : NaN);
  const wrap = (fn) => (req, res, next) => { try { const r = fn(req, res); if (r !== undefined && !res.headersSent) res.json(r); } catch (e) { next(e); } };
  const loginLimit = rateLimit({ windowMs: 15 * 60000, max: 20 });
  const scanLimit = rateLimit({ windowMs: 60000, max: 60, key: (req) => 'u' + (req.user ? req.user.id : req.ip) });
  const settingsOut = () => ({ duplicate_window_minutes: svc.windowMinutes(), timezone: cfg.timezone });

  app.get('/health', (_req, res) => { try { db.prepare('SELECT 1').get(); res.json({ ok: true, time: nowIso() }); } catch { res.status(503).json({ ok: false }); } });

  // ---------- auth ----------
  const meOut = (req) => {
    const u = db.prepare('SELECT u.id,u.name,u.username,u.role,u.assigned_location_id,l.name AS location_name FROM users u LEFT JOIN locations l ON l.id=u.assigned_location_id WHERE u.id=?').get(req.user.id);
    u.locations = u.role === 'site_user' ? svc.userLocations(u.id).map((l) => ({ id: l.id, name: l.name, code: l.code, is_active: !!l.is_active })) : [];
    return { user: u, csrf: req.session.csrf, settings: settingsOut() };
  };
  app.post('/api/login', loginLimit, wrap((req, res) => {
    const username = str(req.body?.username, 'username', { max: 100 }), pw = typeof req.body?.password === 'string' ? req.body.password : '';
    const u = db.prepare('SELECT * FROM users WHERE username=?').get(username);
    const ok = verifyPassword(pw, u ? u.password_hash : DUMMY_HASH);
    if (!u || !ok || !u.is_active) throw new HttpError(401, 'Incorrect username or password', 'bad_login');
    const csrf = auth.createSession(res, u.id);
    req.user = u; req.session = { csrf };
    return meOut(req);
  }));
  app.get('/api/me', auth.requireAuth, wrap((req) => meOut(req)));
  app.post('/api/logout', wrap((req, res) => { auth.destroySession(req); auth.clearCookie(res); return { ok: true }; }));
  app.post('/api/account/password', auth.requireAuth, wrap((req) => {
    const { current_password, new_password } = req.body || {};
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
    if (!verifyPassword(String(current_password || ''), u.password_hash)) throw new HttpError(403, 'Current password is incorrect');
    checkPasswordPolicy(new_password);
    db.prepare('UPDATE users SET password_hash=?, updated_at=? WHERE id=?').run(hashPassword(new_password), nowIso(), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=? AND id_hash<>?').run(u.id, req.session.id_hash);
    return { ok: true };
  }));

  // ---------- site user ----------
  app.get('/api/reference', ...S, wrap((req) => svc.reference(req.user)));
  app.post('/api/scan', ...S, scanLimit, wrap((req) => {
    const view = svc.scan(req.user, req.body?.token, req.body?.location_id), truck = svc.truckByToken(req.body?.token);
    if (truck && truck.route_id) return { ...view, duplicate_warning: null, trip: trips.preview(req.user, truck, req.body?.location_id) };   // route trucks follow the trip steps
    return view;
  }));
  app.post('/api/deliveries', ...S, scanLimit, wrap((req) => {
    const args = { qr_token: req.body?.token, client_record_id: req.body?.client_record_id, location_id: req.body?.location_id }, truck = svc.truckByToken(args.qr_token);
    return truck && truck.route_id ? trips.confirm(req.user, args) : svc.confirmOnline(req.user, args);
  }));
  app.post('/api/sync', ...S, wrap((req) => ({ results: svc.sync(req.user, req.body?.records) })));
  app.get('/api/my/deliveries', ...S, wrap((req) => ({ deliveries: svc.myRecent(req.user), scans: trips.myScans(req.user) })));

  // ---------- admin: materials ----------
  const matOut = (m) => ({ ...m, is_active: !!m.is_active });
  app.get('/api/admin/materials', ...A, wrap(() => ({ items: db.prepare('SELECT * FROM material_types ORDER BY name').all().map(matOut) })));
  function saveSimple(table, entity, fields, req, id) {
    const b = req.body || {}, now = nowIso();
    const vals = fields.fn(b);
    const run = () => {
      if (id == null) {
        const r = db.prepare(`INSERT INTO ${table}(${Object.keys(vals).join(',')},is_active,created_at,updated_at) VALUES(${Object.keys(vals).map((k) => '@' + k).join(',')},1,@now,@now)`).run({ ...vals, now });
        audit(req.user.id, `${entity}.create`, entity, r.lastInsertRowid, null, vals);
        return db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(r.lastInsertRowid);
      }
      const before = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
      if (!before) throw new HttpError(404, 'Not found');
      const merged = { ...vals };
      if (b.is_active !== undefined) merged.is_active = b.is_active ? 1 : 0;
      db.prepare(`UPDATE ${table} SET ${Object.keys(merged).map((k) => `${k}=@${k}`).join(',')}, updated_at=@now WHERE id=@id`).run({ ...merged, now, id });
      const after = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
      audit(req.user.id, `${entity}.update`, entity, id, before, after);
      return after;
    };
    try { return db.transaction(run)(); } catch (e) { if (isConstraint(e)) throw new HttpError(409, 'Name or code already exists'); throw e; }
  }
  const matFields = { fn: (b) => ({ name: str(b.name, 'name', { max: 80 }), code: str(b.code, 'code', { max: 30 }), unit: str(b.unit, 'unit', { max: 30 }) }) };
  app.post('/api/admin/materials', ...A, wrap((req) => matOut(saveSimple('material_types', 'material', matFields, req))));
  app.put('/api/admin/materials/:id', ...A, wrap((req) => matOut(saveSimple('material_types', 'material', matFields, req, +req.params.id))));

  // ---------- admin: locations ----------
  const locFields = { fn: (b) => ({ name: str(b.name, 'name', { max: 80 }), code: str(b.code, 'code', { max: 30 }), description: str(b.description, 'description', { max: 300, required: false }) }) };
  app.get('/api/admin/locations', ...A, wrap(() => ({ items: db.prepare(`SELECT l.*, (SELECT COUNT(*) FROM users u WHERE u.is_active=1 AND (u.assigned_location_id=l.id OR EXISTS (SELECT 1 FROM user_locations ul WHERE ul.user_id=u.id AND ul.location_id=l.id))) AS active_users FROM locations l ORDER BY name`).all().map((l) => ({ ...l, is_active: !!l.is_active })) })));
  app.post('/api/admin/locations', ...A, wrap((req) => saveSimple('locations', 'location', locFields, req)));
  app.put('/api/admin/locations/:id', ...A, wrap((req) => saveSimple('locations', 'location', locFields, req, +req.params.id)));

  // ---------- admin: trucks ----------
  const truckOut = (t, map = tdMap()) => ({ ...(map[t.id] || { morning_driver: null, night_driver: null }), route_id: t.route_id ?? null, route: t.route_name ?? null, id: t.id, truck_code: t.truck_code, display_name: t.display_name, material_type_id: t.material_type_id, material: t.material_name, unit: t.unit, capacity: fmtQty(t.capacity_milli), is_active: !!t.is_active });
  const TQ = 'SELECT t.*, m.name AS material_name, m.unit AS unit, (SELECT r.name FROM routes r WHERE r.id = t.route_id) AS route_name FROM trucks t JOIN material_types m ON m.id=t.material_type_id';
  app.get('/api/admin/trucks', ...A, wrap((req) => {
    const q = `%${String(req.query.q || '').replace(/[%_]/g, '')}%`, m = tdMap();
    return { items: db.prepare(TQ + ' WHERE t.truck_code LIKE ? OR IFNULL(t.display_name,\'\') LIKE ? ORDER BY t.truck_code').all(q, q).map((t) => truckOut(t, m)) };
  }));
  app.post('/api/admin/trucks', ...A, wrap((req) => {
    const b = req.body || {};
    const row = { truck_code: str(b.truck_code, 'truck_code', { max: 40 }), display_name: str(b.display_name, 'display_name', { max: 80, required: false }) || null, material_type_id: toId(b.material_type_id), capacity_milli: parseQty(b.capacity, 'capacity'), route_id: parseRouteId(b.route_id, null) };
    if (!db.prepare('SELECT 1 FROM material_types WHERE id=?').get(row.material_type_id)) throw bad('Choose a material type');
    try {
      return db.transaction(() => {
        const now = nowIso();
        const r = db.prepare('INSERT INTO trucks(truck_code,display_name,material_type_id,capacity_milli,route_id,qr_token,is_active,created_at,updated_at) VALUES(@truck_code,@display_name,@material_type_id,@capacity_milli,@route_id,@tok,1,@now,@now)').run({ ...row, tok: newToken(), now });
        audit(req.user.id, 'truck.create', 'truck', r.lastInsertRowid, null, row);
        setTruckDrivers(req.user, Number(r.lastInsertRowid), b);
        return truckOut(db.prepare(TQ + ' WHERE t.id=?').get(r.lastInsertRowid));
      })();
    } catch (e) { if (isConstraint(e)) throw new HttpError(409, 'Truck code already exists'); throw e; }
  }));
  app.put('/api/admin/trucks/:id', ...A, wrap((req) => {
    const id = +req.params.id, b = req.body || {};
    const before = db.prepare('SELECT * FROM trucks WHERE id=?').get(id);
    if (!before) throw new HttpError(404, 'Truck not found');
    const upd = { truck_code: b.truck_code !== undefined ? str(b.truck_code, 'truck_code', { max: 40 }) : before.truck_code,
      display_name: b.display_name !== undefined ? (str(b.display_name, 'display_name', { max: 80, required: false }) || null) : before.display_name,
      material_type_id: b.material_type_id !== undefined ? toId(b.material_type_id) : before.material_type_id,
      capacity_milli: b.capacity !== undefined ? parseQty(b.capacity, 'capacity') : before.capacity_milli,
      route_id: b.route_id !== undefined ? parseRouteId(b.route_id, before.route_id) : before.route_id,
      is_active: b.is_active !== undefined ? (b.is_active ? 1 : 0) : before.is_active };
    if (!db.prepare('SELECT 1 FROM material_types WHERE id=?').get(upd.material_type_id)) throw bad('Unknown material type');
    try {
      return db.transaction(() => {
        db.prepare('UPDATE trucks SET truck_code=@truck_code,display_name=@display_name,material_type_id=@material_type_id,capacity_milli=@capacity_milli,route_id=@route_id,is_active=@is_active,updated_at=@now WHERE id=@id').run({ ...upd, now: nowIso(), id });
        const act = before.capacity_milli !== upd.capacity_milli ? 'truck.capacity_change' : before.material_type_id !== upd.material_type_id ? 'truck.material_change' : before.is_active !== upd.is_active ? 'truck.active_change' : before.route_id !== upd.route_id ? 'truck.route_change' : 'truck.update';
        audit(req.user.id, act, 'truck', id, { ...before, qr_token: undefined }, { ...upd });
        setTruckDrivers(req.user, id, b);
        return truckOut(db.prepare(TQ + ' WHERE t.id=?').get(id));
      })();
    } catch (e) { if (isConstraint(e)) throw new HttpError(409, 'Truck code already exists'); throw e; }
  }));
  const qrUrl = (tok) => `${cfg.publicBaseUrl.replace(/\/$/, '')}/t/${tok}`;
  app.get('/api/admin/trucks/:id/qr.png', ...A, async (req, res, next) => {
    try {
      const t = db.prepare('SELECT * FROM trucks WHERE id=?').get(+req.params.id);
      if (!t) throw new HttpError(404, 'Truck not found');
      const png = await QRCode.toBuffer(qrUrl(t.qr_token), { width: 600, margin: 2, errorCorrectionLevel: 'M' });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Content-Disposition', `attachment; filename="qr-${t.truck_code.replace(/[^\w-]/g, '_')}.png"`);
      res.send(png);
    } catch (e) { next(e); }
  });
  app.post('/api/admin/trucks/:id/rotate-qr', ...A, wrap((req) => {
    const id = +req.params.id;
    if (!db.prepare('SELECT 1 FROM trucks WHERE id=?').get(id)) throw new HttpError(404, 'Truck not found');
    db.transaction(() => {
      db.prepare('UPDATE trucks SET qr_token=?, updated_at=? WHERE id=?').run(newToken(), nowIso(), id);
      audit(req.user.id, 'truck.qr_rotate', 'truck', id, { note: 'old QR invalidated' }, { note: 'new QR issued' });
    })();
    return { ok: true };
  }));

  // ---------- admin: drivers (each truck has up to one morning and one night driver) ----------
  function tdMap() {
    const out = {};
    for (const r of db.prepare('SELECT td.truck_id, td.shift, d.id, d.name, d.is_active FROM truck_drivers td JOIN drivers d ON d.id = td.driver_id').all()) {
      (out[r.truck_id] ||= { morning_driver: null, night_driver: null })[r.shift + '_driver'] = { id: r.id, name: r.name, is_active: !!r.is_active };
    }
    return out;
  }
  function setTruckDrivers(actor, truckId, b) {
    const cur = {}; for (const r of db.prepare('SELECT shift, driver_id FROM truck_drivers WHERE truck_id=?').all(truckId)) cur[r.shift] = r.driver_id;
    const next = { ...cur };
    for (const shift of ['morning', 'night']) {
      const v = b[shift + '_driver_id'];
      if (v === undefined) continue;
      if (v === null || v === '') { delete next[shift]; continue; }
      const id = toId(v), dr = Number.isInteger(id) ? db.prepare('SELECT id, shift, is_active FROM drivers WHERE id=?').get(id) : null;
      if (!dr) throw bad('Unknown driver');
      if (dr.shift !== shift) throw bad(`That driver works the ${dr.shift} shift, not the ${shift} shift`);
      if (!dr.is_active && cur[shift] !== dr.id) throw bad('That driver is inactive');
      next[shift] = dr.id;
    }
    const norm = (o) => JSON.stringify([o.morning ?? null, o.night ?? null]);
    if (norm(cur) === norm(next)) return;
    db.prepare('DELETE FROM truck_drivers WHERE truck_id=?').run(truckId);
    for (const shift of ['morning', 'night']) if (next[shift]) db.prepare('INSERT INTO truck_drivers(truck_id,shift,driver_id) VALUES(?,?,?)').run(truckId, shift, next[shift]);
    audit(actor.id, 'truck.driver_change', 'truck', truckId, { morning_driver_id: cur.morning ?? null, night_driver_id: cur.night ?? null }, { morning_driver_id: next.morning ?? null, night_driver_id: next.night ?? null });
  }
  const DQL = "SELECT d.*, (SELECT group_concat(t.truck_code, ', ') FROM truck_drivers td JOIN trucks t ON t.id = td.truck_id WHERE td.driver_id = d.id) AS trucks FROM drivers d";
  const drvOut = (d) => ({ id: d.id, name: d.name, employee_no: d.employee_no, shift: d.shift, is_active: !!d.is_active, trucks: d.trucks || '' });
  const SHIFTS = ['morning', 'night'];
  app.get('/api/admin/drivers', ...A, wrap(() => ({ items: db.prepare(DQL + ' ORDER BY d.name').all().map(drvOut) })));
  app.post('/api/admin/drivers', ...A, wrap((req) => {
    const b = req.body || {};
    const row = { name: str(b.name, 'name', { max: 80 }), employee_no: str(b.employee_no, 'employee number', { max: 40, required: false }) || null, shift: b.shift };
    if (!SHIFTS.includes(row.shift)) throw bad('Choose the morning or night shift');
    try {
      return db.transaction(() => {
        const now = nowIso();
        const r = db.prepare('INSERT INTO drivers(name,employee_no,shift,is_active,created_at,updated_at) VALUES(@name,@employee_no,@shift,1,@now,@now)').run({ ...row, now });
        audit(req.user.id, 'driver.create', 'driver', r.lastInsertRowid, null, row);
        return drvOut(db.prepare(DQL + ' WHERE d.id=?').get(r.lastInsertRowid));
      })();
    } catch (e) { if (isConstraint(e)) throw new HttpError(409, 'Employee number already exists'); throw e; }
  }));
  app.put('/api/admin/drivers/:id', ...A, wrap((req) => {
    const id = +req.params.id, b = req.body || {};
    const before = db.prepare('SELECT * FROM drivers WHERE id=?').get(id);
    if (!before) throw new HttpError(404, 'Driver not found');
    const upd = { name: b.name !== undefined ? str(b.name, 'name', { max: 80 }) : before.name,
      employee_no: b.employee_no !== undefined ? (str(b.employee_no, 'employee number', { max: 40, required: false }) || null) : before.employee_no,
      shift: b.shift !== undefined ? b.shift : before.shift, is_active: b.is_active !== undefined ? (b.is_active ? 1 : 0) : before.is_active };
    if (!SHIFTS.includes(upd.shift)) throw bad('Choose the morning or night shift');
    if (upd.shift !== before.shift && db.prepare('SELECT 1 FROM truck_drivers WHERE driver_id=?').get(id)) throw new HttpError(409, 'Remove this driver from their trucks before changing the shift');
    try {
      return db.transaction(() => {
        db.prepare('UPDATE drivers SET name=@name,employee_no=@employee_no,shift=@shift,is_active=@is_active,updated_at=@now WHERE id=@id').run({ ...upd, now: nowIso(), id });
        audit(req.user.id, before.is_active !== upd.is_active ? 'driver.active_change' : 'driver.update', 'driver', id, before, upd);
        return drvOut(db.prepare(DQL + ' WHERE d.id=?').get(id));
      })();
    } catch (e) { if (isConstraint(e)) throw new HttpError(409, 'Employee number already exists'); throw e; }
  }));

  // ---------- admin: routes (ordered stops; each stop has entry, exit or both scans and an optional limit in minutes since the previous scan) ----------
  function parseRouteId(v, current) {
    if (v === null || v === '' ) return null;
    if (v === undefined) return current ?? null;
    const id = toId(v), r = Number.isInteger(id) ? db.prepare('SELECT id, is_active FROM routes WHERE id=?').get(id) : null;
    if (!r || (!r.is_active && id !== current)) throw bad('Unknown or inactive route');
    return id;
  }
  function parseStops(list) {
    if (!Array.isArray(list) || list.length < 1 || list.length > 30) throw bad('A route needs between 1 and 30 stops');
    return list.map((s, i) => {
      const loc = toId(s?.location_id), L = Number.isInteger(loc) ? db.prepare('SELECT id FROM locations WHERE id=?').get(loc) : null;
      if (!L) throw bad(`Stop ${i + 1}: choose a location`);
      if (!['entry', 'exit', 'both'].includes(s.scan_mode)) throw bad(`Stop ${i + 1}: choose entry, exit or both`);
      let max = null;
      if (s.max_minutes !== null && s.max_minutes !== undefined && s.max_minutes !== '') {
        max = toId(s.max_minutes);
        if (!Number.isInteger(max) || max < 1 || max > 1440) throw bad(`Stop ${i + 1}: the limit must be a whole number of minutes from 1 to 1440`);
        if (i === 0) throw bad('The first stop has no previous scan, so it cannot have a limit');
      }
      let min = null;
      if (s.min_minutes !== null && s.min_minutes !== undefined && s.min_minutes !== '') {
        min = toId(s.min_minutes);
        if (!Number.isInteger(min) || min < 1 || min > 1440) throw bad(`Stop ${i + 1}: the minimum time must be a whole number of minutes from 1 to 1440`);
        if (s.scan_mode !== 'both') throw bad(`Stop ${i + 1}: a minimum time between entry and exit needs both scans at the stop`);
      }
      return { position: i + 1, location_id: loc, scan_mode: s.scan_mode, max_minutes: max, min_minutes: min };
    });
  }
  function routeFull(id) {
    const r = db.prepare('SELECT * FROM routes WHERE id=?').get(id);
    const stops = db.prepare(`SELECT rs.position, rs.location_id, l.name AS location_name, l.is_active AS location_active, rs.scan_mode, rs.max_minutes, rs.min_minutes,
      (SELECT COUNT(*) FROM users u WHERE u.role='site_user' AND u.is_active=1 AND (u.assigned_location_id = rs.location_id OR EXISTS (SELECT 1 FROM user_locations ul WHERE ul.user_id=u.id AND ul.location_id=rs.location_id))) AS active_users
      FROM route_stops rs JOIN locations l ON l.id = rs.location_id WHERE rs.route_id=? ORDER BY rs.position`).all(id).map((s) => ({ ...s, location_active: !!s.location_active }));
    return { id: r.id, name: r.name, description: r.description, is_active: !!r.is_active, stops, trucks: db.prepare('SELECT truck_code FROM trucks WHERE route_id=? ORDER BY truck_code').all(id).map((t) => t.truck_code) };
  }
  function saveRoute(req, id) {
    const b = req.body || {}, stops = parseStops(b.stops), name = str(b.name, 'name', { max: 80 }), description = str(b.description, 'description', { max: 300, required: false }) || null, now = nowIso();
    try {
      return db.transaction(() => {
        const before = id ? routeFull(id) : null;
        if (id && !before) throw new HttpError(404, 'Route not found');
        if (!id) id = Number(db.prepare('INSERT INTO routes(name,description,is_active,created_at,updated_at) VALUES(?,?,1,?,?)').run(name, description, now, now).lastInsertRowid);
        else db.prepare('UPDATE routes SET name=?, description=?, is_active=?, updated_at=? WHERE id=?').run(name, description, b.is_active === undefined ? (before.is_active ? 1 : 0) : (b.is_active ? 1 : 0), now, id);
        db.prepare('DELETE FROM route_stops WHERE route_id=?').run(id);
        for (const s of stops) db.prepare('INSERT INTO route_stops(route_id,position,location_id,scan_mode,max_minutes,min_minutes) VALUES(?,?,?,?,?,?)').run(id, s.position, s.location_id, s.scan_mode, s.max_minutes, s.min_minutes);
        const after = routeFull(id);
        audit(req.user.id, before ? 'route.update' : 'route.create', 'route', id, before && { name: before.name, is_active: before.is_active, stops: before.stops.map(({ position, location_id, scan_mode, max_minutes, min_minutes }) => ({ position, location_id, scan_mode, max_minutes, min_minutes })) },
          { name: after.name, is_active: after.is_active, stops: after.stops.map(({ position, location_id, scan_mode, max_minutes, min_minutes }) => ({ position, location_id, scan_mode, max_minutes, min_minutes })) });
        return after;
      })();
    } catch (e) { if (isConstraint(e)) throw new HttpError(409, 'A route with this name already exists'); throw e; }
  }
  app.get('/api/admin/routes', ...A, wrap(() => ({ items: db.prepare('SELECT id FROM routes ORDER BY name').all().map((r) => routeFull(r.id)) })));
  app.post('/api/admin/routes', ...A, wrap((req) => saveRoute(req, null)));
  app.put('/api/admin/routes/:id', ...A, wrap((req) => saveRoute(req, +req.params.id)));

  // ---------- admin: trips ----------
  app.get('/api/admin/trips', ...A, wrap((req) => trips.list(req.query)));
  app.get('/api/admin/trips/held', ...A, wrap(() => ({ items: trips.listHeld() })));
  app.post('/api/admin/trips/held/:id/dismiss', ...A, wrap((req) => { trips.dismissHeld(req.user, +req.params.id); return { ok: true }; }));
  app.get('/api/admin/trips/:id', ...A, wrap((req) => trips.detail(+req.params.id)));
  app.post('/api/admin/trips/:id/close', ...A, wrap((req) => { trips.close(req.user, +req.params.id, str(req.body?.reason, 'reason', { max: 300, required: false })); return { ok: true }; }));
  app.get('/api/admin/export/trip-scans.csv', ...A, (req, res, next) => {
    try {
      const dFmt = new Intl.DateTimeFormat('en-CA', { timeZone: cfg.timezone }), tFmt = new Intl.DateTimeFormat('en-GB', { timeZone: cfg.timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
      const csv = toCsv(['Trip #', 'Route', 'Truck', 'Trip status', 'Trip flagged', 'Step', 'Stop', 'Location', 'Scan', 'Date', 'Time', 'Time zone', 'Scanned (UTC)', 'Scanned by', 'Origin', 'Seconds since previous scan', 'Limit (minutes)', 'Minimum entry-exit gap (minutes)', 'Over limit', 'Server received (UTC)'],
        trips.scanRows(req.query).map((s) => [s.rid, s.route_name_snapshot, s.truck_code_snapshot, s.run_status, s.over_threshold ? 'yes' : 'no', s.step_index + 1, s.stop_number, s.location_name_snapshot, s.kind, dFmt.format(new Date(s.scanned_at_utc)), tFmt.format(new Date(s.scanned_at_utc)),
          cfg.timezone, s.scanned_at_utc, s.user_name, s.origin, s.seconds_since_previous ?? '', s.threshold_minutes ?? '', s.min_gap_minutes ?? '', s.exceeded ? 'yes' : 'no', s.server_received_at_utc]));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="trip-scans.csv"'); res.send(csv);
    } catch (e) { next(e); }
  });

  // ---------- admin: users ----------
  // A site user can be assigned to several locations; assigned_location_id is their main one (always among them).
  const locsOf = (id) => svc.userLocations(id).map((l) => ({ id: l.id, name: l.name, is_active: !!l.is_active }));
  const userOut = (u) => { const locs = u.role === 'site_user' ? locsOf(u.id) : [];
    return { id: u.id, name: u.name, username: u.username, role: u.role, assigned_location_id: u.assigned_location_id, location_name: u.location_name, location_ids: locs.map((l) => l.id), locations: locs, is_active: !!u.is_active }; };
  const UQ = 'SELECT u.*, l.name AS location_name FROM users u LEFT JOIN locations l ON l.id=u.assigned_location_id';
  app.get('/api/admin/users', ...A, wrap(() => ({ items: db.prepare(UQ + ' ORDER BY u.role, u.name').all().map(userOut) })));
  const needLoc = (id) => { const n = toId(id); if (!Number.isInteger(n) || !db.prepare('SELECT 1 FROM locations WHERE id=?').get(n)) throw bad('Choose a location'); return n; };
  // location_ids: the user's locations (at least one). An older client may send only assigned_location_id: that becomes the only location.
  const needLocs = (b) => {
    const raw = b.location_ids !== undefined ? b.location_ids : b.assigned_location_id !== undefined ? [b.assigned_location_id] : undefined;
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || !raw.length || raw.length > 500) throw bad('Choose at least one location');
    return [...new Set(raw.map(needLoc))];
  };
  const mainOf = (ids, ...prefs) => prefs.map(toId).find((p) => ids.includes(p)) ?? ids[0];
  const setUserLocs = (id, ids) => { db.prepare('DELETE FROM user_locations WHERE user_id=?').run(id); const ins = db.prepare('INSERT INTO user_locations(user_id,location_id) VALUES(?,?)'); for (const l of ids) ins.run(id, l); };
  app.post('/api/admin/users', ...A, wrap((req) => {   // creates site users only; admins are provisioned via CLI
    const b = req.body || {};
    checkPasswordPolicy(b.password);
    const row = { name: str(b.name, 'name', { max: 80 }), username: str(b.username, 'username', { max: 60 }), locs: needLocs(b) };
    if (!row.locs) throw bad('Choose at least one location');
    row.loc = mainOf(row.locs, b.assigned_location_id);
    try {
      return db.transaction(() => {
        const now = nowIso();
        const r = db.prepare("INSERT INTO users(name,username,password_hash,role,assigned_location_id,is_active,created_at,updated_at) VALUES(?,?,?,'site_user',?,1,?,?)").run(row.name, row.username, hashPassword(b.password), row.loc, now, now);
        setUserLocs(Number(r.lastInsertRowid), row.locs);
        audit(req.user.id, 'user.create', 'user', r.lastInsertRowid, null, { name: row.name, username: row.username, role: 'site_user', assigned_location_id: row.loc, location_ids: row.locs });
        return userOut(db.prepare(UQ + ' WHERE u.id=?').get(r.lastInsertRowid));
      })();
    } catch (e) { if (isConstraint(e)) throw new HttpError(409, 'Username already exists'); throw e; }
  }));
  app.put('/api/admin/users/:id', ...A, wrap((req) => {
    const id = +req.params.id, b = req.body || {};
    const before = db.prepare('SELECT * FROM users WHERE id=?').get(id);
    if (!before) throw new HttpError(404, 'User not found');
    const beforeLocs = before.role === 'site_user' ? locsOf(id).map((l) => l.id) : [];
    const locs = before.role === 'site_user' ? needLocs(b) ?? beforeLocs : beforeLocs;
    const upd = { name: b.name !== undefined ? str(b.name, 'name', { max: 80 }) : before.name,
      assigned_location_id: before.role === 'site_user' ? mainOf(locs, b.assigned_location_id, before.assigned_location_id) : before.assigned_location_id,
      location_ids: locs,
      is_active: b.is_active !== undefined ? (b.is_active ? 1 : 0) : before.is_active };
    if (before.role === 'admin' && !upd.is_active && db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin' AND is_active=1 AND id<>?").get(id).c === 0) throw new HttpError(409, 'Cannot deactivate the last active administrator');
    db.transaction(() => {
      db.prepare('UPDATE users SET name=?,assigned_location_id=?,is_active=?,updated_at=? WHERE id=?').run(upd.name, upd.assigned_location_id, upd.is_active, nowIso(), id);
      if (before.role === 'site_user') setUserLocs(id, locs);
      if (!upd.is_active) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      const sameLocs = beforeLocs.length === locs.length && beforeLocs.every((l) => locs.includes(l));
      const act = before.assigned_location_id !== upd.assigned_location_id || !sameLocs ? 'user.location_change' : before.is_active !== upd.is_active ? 'user.active_change' : 'user.update';
      audit(req.user.id, act, 'user', id, { name: before.name, assigned_location_id: before.assigned_location_id, location_ids: beforeLocs, is_active: before.is_active }, upd);
      if (b.new_password) {
        checkPasswordPolicy(b.new_password);
        db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(b.new_password), id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
        audit(req.user.id, 'user.password_reset', 'user', id, null, null);
      }
    })();
    return userOut(db.prepare(UQ + ' WHERE u.id=?').get(id));
  }));

  // ---------- admin: deliveries / reports ----------
  function filters(q) {
    const w = ['1=1'], p = {};
    if (!q.include_deleted) w.push('d.is_deleted=0');
    if (q.from) { w.push('d.confirmed_at_utc >= @from'); p.from = U.localDayStartUtc(q.from, cfg.timezone); }
    if (q.to) { w.push('d.confirmed_at_utc < @to'); p.to = U.localDayStartUtc(U.addDays(q.to, 1), cfg.timezone); }
    for (const [k, col] of [['location_id', 'd.location_id'], ['truck_id', 'd.truck_id'], ['material_type_id', 'd.material_type_id'], ['user_id', 'd.confirmed_by_user_id']])
      if (q[k]) { w.push(`${col}=@${k}`); p[k] = Number(q[k]); }
    if (q.sync_status) { w.push('d.sync_status=@ss'); p.ss = String(q.sync_status); }
    return { where: w.join(' AND '), p };
  }
  const DQ = `SELECT d.*, l.name AS location_name, u.name AS user_name FROM deliveries d JOIN locations l ON l.id=d.location_id JOIN users u ON u.id=d.confirmed_by_user_id`;
  const dOut = (d) => ({ id: d.id, confirmed_at_utc: d.confirmed_at_utc, truck_id: d.truck_id, truck_code: d.truck_code_snapshot, material: d.material_name_snapshot, material_type_id: d.material_type_id,
    quantity: fmtQty(d.quantity_milli), unit: d.unit, location_id: d.location_id, location: d.location_name, user: d.user_name, driver: d.driver_name_snapshot, driver_id: d.driver_id, shift: d.shift, trip_run_id: d.trip_run_id, origin: d.origin, sync_status: d.sync_status,
    review_note: d.review_note, is_corrected: !!d.is_corrected, is_deleted: !!d.is_deleted, server_received_at_utc: d.server_received_at_utc });
  app.get('/api/admin/deliveries', ...A, wrap((req) => {
    const { where, p } = filters(req.query);
    const limit = Math.min(Number(req.query.limit) || 50, 200), offset = Math.max(Number(req.query.offset) || 0, 0);
    const total = db.prepare(`SELECT COUNT(*) c FROM deliveries d WHERE ${where}`).get(p).c;
    return { total, items: db.prepare(`${DQ} WHERE ${where} ORDER BY d.confirmed_at_utc DESC, d.id DESC LIMIT ${limit} OFFSET ${offset}`).all(p).map(dOut) };
  }));
  app.get('/api/admin/deliveries/:id', ...A, wrap((req) => {
    const d = db.prepare(DQ + ' WHERE d.id=?').get(+req.params.id);
    if (!d) throw new HttpError(404, 'Delivery not found');
    const history = db.prepare(`SELECT a.*, u.name AS actor FROM audit_log a LEFT JOIN users u ON u.id=a.actor_user_id WHERE a.entity='delivery' AND a.entity_id=? ORDER BY a.id`).all(String(d.id));
    return { delivery: dOut(d), history };
  }));
  app.put('/api/admin/deliveries/:id', ...A, wrap((req) => svc.correct(req.user, +req.params.id, req.body || {}, str(req.body?.reason, 'reason', { max: 300, required: false }))));
  app.delete('/api/admin/deliveries/:id', ...A, wrap((req) => { svc.remove(req.user, +req.params.id, str(req.body?.reason, 'reason', { max: 300, required: false })); return { ok: true }; }));

  const GROUPS = { date: ["strftime('%Y-%m-%d', datetime(d.confirmed_at_utc, @off))", 'Date'], location: ['l.name', 'Location'], material: ['d.material_name_snapshot', 'Material'], truck: ['d.truck_code_snapshot', 'Truck'] };
  function totals(q) {
    const g = GROUPS[q.group_by || 'date']; if (!g) throw bad('Invalid group_by');
    const { where, p } = filters(q);
    const offSec = Math.round(U.tzOffsetMs(new Date(), cfg.timezone) / 1000);
    const rows = db.prepare(`SELECT ${g[0]} AS grp, d.unit AS unit, COUNT(*) AS deliveries, SUM(d.quantity_milli) AS qty FROM deliveries d JOIN locations l ON l.id=d.location_id
      WHERE ${where} GROUP BY grp, d.unit ORDER BY grp DESC, d.unit`).all(q.group_by === 'date' || !q.group_by ? { ...p, off: `${offSec >= 0 ? '+' : '-'}${Math.abs(offSec)} seconds` } : p);
    return { label: g[1], rows: rows.map((r) => ({ group: r.grp, unit: r.unit, deliveries: r.deliveries, quantity: fmtQty(r.qty) })) };
  }
  app.get('/api/admin/reports/totals', ...A, wrap((req) => totals(req.query)));
  app.get('/api/admin/export/deliveries.csv', ...A, (req, res, next) => {
    try {
      const { where, p } = filters(req.query);
      const rows = db.prepare(`${DQ} WHERE ${where} ORDER BY d.confirmed_at_utc DESC, d.id DESC`).all(p);
      const dFmt = new Intl.DateTimeFormat('en-CA', { timeZone: cfg.timezone });   // YYYY-MM-DD
      const tFmt = new Intl.DateTimeFormat('en-GB', { timeZone: cfg.timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });   // HH:MM:SS
      const csv = toCsv(['ID', 'Date', 'Time', 'Time zone', 'Confirmed (UTC)', 'Truck', 'Material', 'Quantity', 'Unit', 'Location', 'Driver', 'Shift', 'Trip #', 'Confirmed by', 'Origin', 'Sync status', 'Corrected', 'Deleted', 'Server received (UTC)'],
        rows.map((d) => [d.id, dFmt.format(new Date(d.confirmed_at_utc)), tFmt.format(new Date(d.confirmed_at_utc)), cfg.timezone, d.confirmed_at_utc, d.truck_code_snapshot, d.material_name_snapshot, fmtQty(d.quantity_milli), d.unit, d.location_name,
          d.driver_name_snapshot || '', d.shift || '', d.trip_run_id || '', d.user_name, d.origin, d.sync_status, d.is_corrected ? 'yes' : 'no', d.is_deleted ? 'yes' : 'no', d.server_received_at_utc]));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="deliveries.csv"'); res.send(csv);
    } catch (e) { next(e); }
  });
  app.get('/api/admin/export/totals.csv', ...A, (req, res, next) => {
    try {
      const t = totals(req.query);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="totals.csv"');
      res.send(toCsv([t.label, 'Unit', 'Deliveries', 'Total quantity'], t.rows.map((r) => [r.group, r.unit, r.deliveries, r.quantity])));
    } catch (e) { next(e); }
  });

  app.get('/api/admin/dashboard', ...A, wrap(() => {
    const today = U.localYmd(new Date(), cfg.timezone), q = { from: today, to: today };
    const base = (g) => totals({ ...q, group_by: g }).rows;
    const { where, p } = filters(q);
    return { today, timezone: cfg.timezone, count_today: db.prepare(`SELECT COUNT(*) c FROM deliveries d WHERE ${where}`).get(p).c,
      by_unit: db.prepare(`SELECT unit, SUM(quantity_milli) q FROM deliveries d WHERE ${where} GROUP BY unit`).all(p).map((r) => ({ unit: r.unit, quantity: fmtQty(r.q) })),
      by_location: base('location'), by_material: base('material'), by_truck: base('truck'),
      recent: db.prepare(`${DQ} WHERE d.is_deleted=0 ORDER BY d.confirmed_at_utc DESC LIMIT 10`).all().map(dOut),
      needs_review: db.prepare("SELECT COUNT(*) c FROM deliveries WHERE sync_status='needs_review' AND is_deleted=0").get().c,
      rejected_syncs: db.prepare('SELECT COUNT(*) c FROM rejected_syncs WHERE reviewed=0').get().c };
  }));
  app.get('/api/admin/rejected-syncs', ...A, wrap(() => ({ items: db.prepare('SELECT r.id,r.client_record_id,r.reason,r.received_at_utc,r.reviewed,r.payload_json,u.name AS user FROM rejected_syncs r JOIN users u ON u.id=r.user_id ORDER BY r.id DESC LIMIT 200').all() })));
  app.post('/api/admin/rejected-syncs/:id/review', ...A, wrap((req) => { db.prepare('UPDATE rejected_syncs SET reviewed=1 WHERE id=?').run(+req.params.id); audit(req.user.id, 'sync.review', 'rejected_sync', req.params.id); return { ok: true }; }));
  app.get('/api/admin/audit', ...A, wrap((req) => ({ items: db.prepare(`SELECT a.*, u.name AS actor FROM audit_log a LEFT JOIN users u ON u.id=a.actor_user_id ORDER BY a.id DESC LIMIT ${Math.min(Number(req.query.limit) || 100, 500)}`).all() })));
  app.get('/api/admin/settings', ...A, wrap(() => settingsOut()));
  app.put('/api/admin/settings', ...A, wrap((req) => {
    const m = Number(req.body?.duplicate_window_minutes);
    if (!Number.isInteger(m) || m < 0 || m > 1440) throw bad('Duplicate window must be a whole number of minutes from 0 to 1440');
    const before = settingsOut();
    db.prepare("INSERT INTO settings(key,value) VALUES('duplicate_window_minutes',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(m));
    audit(req.user.id, 'settings.update', 'settings', 'duplicate_window_minutes', before, settingsOut());
    return settingsOut();
  }));

  // Public CA certificate download (so phones can trust the local HTTPS certificate). Only the PUBLIC root cert is served.
  app.get('/ca.crt', (_req, res, next) => {
    if (!cfg.caCertFile || !require('fs').existsSync(cfg.caCertFile)) return next(new HttpError(404, 'Not found'));
    res.setHeader('Content-Type', 'application/x-x509-ca-cert'); res.setHeader('Content-Disposition', 'attachment; filename="fleet-local-ca.crt"');
    res.send(require('fs').readFileSync(cfg.caCertFile));
  });

  // ---------- static / SPA ----------
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));
  const pub = path.join(__dirname, '..', 'public');
  app.use(express.static(pub, { index: false, setHeaders: (res, f) => { if (f.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache'); } }));
  app.get('*', (_req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(pub, 'index.html')); });

  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    if ((err instanceof TypeError || err instanceof Error) && /cannot be bound|Unknown named parameter/.test(err.message)) return res.status(400).json({ error: 'Invalid input value' });
    console.error(nowIso(), 'Unhandled error:', err.message, process.env.FD_DEBUG ? err.stack : '');   // no stack/secrets to client; no tokens logged
    res.status(500).json({ error: 'Unexpected server error' });
  });
  return { app, db, svc };
}
module.exports = { createApp };
