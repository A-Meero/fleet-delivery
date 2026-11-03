'use strict';
const crypto = require('crypto');
const { nowIso, HttpError, newToken, sha256 } = require('./util');

// scrypt (built into Node, no native dependency). Format: scrypt$N$salt$hash
const N = 16384;
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64, { N, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${salt.toString('base64')}$${h.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  try {
    const [, n, s, h] = stored.split('$');
    const calc = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 64, { N: Number(n), maxmem: 64 * 1024 * 1024 });
    return crypto.timingSafeEqual(calc, Buffer.from(h, 'base64'));
  } catch { return false; }
}
const DUMMY_HASH = hashPassword('dummy-password-for-timing');
function checkPasswordPolicy(pw) {
  if (typeof pw !== 'string' || pw.length < 10) throw new HttpError(400, 'Password must be at least 10 characters');
  if (pw.length > 200) throw new HttpError(400, 'Password is too long');
}

function parseCookies(h) {
  const out = {};
  (h || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}

function makeAuth(db, cfg) {
  const ttlMs = cfg.sessionDays * 86400000;
  function createSession(res, userId) {
    const sid = crypto.randomBytes(32).toString('base64url');
    const csrf = newToken();
    const now = Date.now();
    db.prepare('INSERT INTO sessions(id_hash,user_id,csrf,created_at,expires_at) VALUES(?,?,?,?,?)')
      .run(sha256(sid), userId, csrf, new Date(now).toISOString(), new Date(now + ttlMs).toISOString());
    res.setHeader('Set-Cookie', `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(ttlMs / 1000)}${cfg.cookieSecure ? '; Secure' : ''}`);
    return csrf;
  }
  function clearCookie(res) {
    res.setHeader('Set-Cookie', `sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${cfg.cookieSecure ? '; Secure' : ''}`);
  }
  // Loads req.user / req.session if a valid session exists.
  function loadSession(req, _res, next) {
    const sid = parseCookies(req.headers.cookie).sid;
    if (sid) {
      const row = db.prepare(`SELECT s.id_hash, s.csrf, s.expires_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`).get(sha256(sid));
      if (row && row.expires_at > nowIso() && row.is_active) {
        req.session = { id_hash: row.id_hash, csrf: row.csrf };
        req.user = { id: row.id, name: row.name, username: row.username, role: row.role, assigned_location_id: row.assigned_location_id };
      }
    }
    next();
  }
  function requireAuth(req, _res, next) {
    if (!req.user) return next(new HttpError(401, 'Authentication required', 'auth'));
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const t = req.headers['x-csrf-token'];
      if (!t || t.length !== req.session.csrf.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(req.session.csrf)))
        return next(new HttpError(403, 'Invalid CSRF token', 'csrf'));
    }
    next();
  }
  const requireAdmin = (req, _res, next) => (req.user.role === 'admin' ? next() : next(new HttpError(403, 'Administrator access required', 'forbidden')));
  const requireSite = (req, _res, next) => (req.user.role === 'site_user' ? next() : next(new HttpError(403, 'Site-user access required', 'forbidden')));
  function destroySession(req) { if (req.session) db.prepare('DELETE FROM sessions WHERE id_hash=?').run(req.session.id_hash); }
  return { createSession, clearCookie, loadSession, requireAuth, requireAdmin, requireSite, destroySession };
}

// Simple in-memory fixed-window limiter.
function rateLimit({ windowMs, max, key = (req) => req.ip }) {
  const hits = new Map();
  setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (v.reset < n) hits.delete(k); }, windowMs).unref();
  return (req, _res, next) => {
    const k = key(req), n = Date.now();
    let h = hits.get(k);
    if (!h || h.reset < n) { h = { c: 0, reset: n + windowMs }; hits.set(k, h); }
    if (++h.c > max) return next(new HttpError(429, 'Too many requests. Please wait and try again.', 'rate'));
    next();
  };
}

module.exports = { hashPassword, verifyPassword, DUMMY_HASH, checkPasswordPolicy, makeAuth, rateLimit };
