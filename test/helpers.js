'use strict';
process.env.SNAPSHOT_SECRET = 's'.repeat(48);
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { hashPassword } = require('../src/auth');

async function boot(over = {}) {
  const cfg = loadConfig({ dbFile: ':memory:', cookieSecure: false, ...over });
  const { app, db, svc } = createApp(cfg);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const now = new Date().toISOString();
  const addUser = (username, role, loc, pw = 'password-1234') =>
    db.prepare('INSERT INTO users(name,username,password_hash,role,assigned_location_id,is_active,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)').run(username + ' Name', username, hashPassword(pw), role, loc ?? null, now, now).lastInsertRowid;
  function client() {
    const c = { cookie: '', csrf: '' };
    c.req = async (method, path, body, opts = {}) => {
      const headers = { 'Content-Type': 'application/json' };
      if (c.cookie) headers.Cookie = c.cookie;
      if (c.csrf && !opts.noCsrf) headers['X-CSRF-Token'] = c.csrf;
      const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const sc = r.headers.get('set-cookie'); if (sc) c.cookie = sc.split(';')[0];
      const ct = r.headers.get('content-type') || '';
      const data = ct.includes('json') ? await r.json() : await r.text();
      return { status: r.status, data, headers: r.headers };
    };
    c.login = async (u, p = 'password-1234') => { const r = await c.req('POST', '/api/login', { username: u, password: p }); if (r.status === 200) c.csrf = r.data.csrf; return r; };
    return c;
  }
  return { cfg, db, svc, base, server, addUser, client, close: () => server.close() };
}
let n = 0;
const rid = () => 'rec-' + String(++n).padStart(6, '0') + '-abcdefghij';

// Standard fixture: material, 2 locations, truck, admin, site user.
async function fixture(over) {
  const t = await boot(over);
  const a = t.client(); const adminId = t.addUser('admin', 'admin');
  await a.login('admin');
  const mat = (await a.req('POST', '/api/admin/materials', { name: 'Fuel', code: 'FUEL', unit: 'litres' })).data;
  const mat2 = (await a.req('POST', '/api/admin/materials', { name: 'Gypsum', code: 'GYP', unit: 'tonnes' })).data;
  const locA = (await a.req('POST', '/api/admin/locations', { name: 'Site A', code: 'A' })).data;
  const locB = (await a.req('POST', '/api/admin/locations', { name: 'Site B', code: 'B' })).data;
  const truck = (await a.req('POST', '/api/admin/trucks', { truck_code: 'T-100', material_type_id: mat.id, capacity: '30000' })).data;
  const truck2 = (await a.req('POST', '/api/admin/trucks', { truck_code: 'T-200', material_type_id: mat2.id, capacity: '12.5' })).data;
  const drvM = (await a.req('POST', '/api/admin/drivers', { name: 'Ali Morning', employee_no: 'E1', shift: 'morning' })).data;
  const drvN = (await a.req('POST', '/api/admin/drivers', { name: 'Omar Night', employee_no: 'E2', shift: 'night' })).data;
  await a.req('PUT', `/api/admin/trucks/${truck.id}`, { morning_driver_id: drvM.id, night_driver_id: drvN.id });   // truck2 deliberately has no drivers
  const uid = t.addUser('site1', 'site_user', locA.id);
  const s = t.client(); await s.login('site1');
  const token = (id) => t.db.prepare('SELECT qr_token FROM trucks WHERE id=?').get(id).qr_token;
  return { ...t, a, s, adminId, mat, mat2, locA, locB, truck, truck2, uid, token, drvM, drvN };
}
module.exports = { boot, fixture, rid };
