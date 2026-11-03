'use strict';
const crypto = require('crypto');

const nowIso = () => new Date().toISOString();
class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
const bad = (m, code) => new HttpError(400, m, code);

// Quantities are stored as integer thousandths (no floating point in storage).
function parseQty(v, field = 'quantity') {
  const s = String(v ?? '').trim();
  if (!/^\d{1,12}(\.\d{1,3})?$/.test(s)) throw bad(`${field} must be a positive number with at most 3 decimals`);
  const [i, f = ''] = s.split('.');
  const milli = Number(i) * 1000 + Number((f + '000').slice(0, 3));
  if (!(milli > 0)) throw bad(`${field} must be greater than zero`);
  return milli;
}
function fmtQty(milli) {
  const i = Math.floor(milli / 1000), f = String(milli % 1000).padStart(3, '0').replace(/0+$/, '');
  return f ? `${i}.${f}` : String(i);
}
const newToken = () => crypto.randomBytes(24).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function str(v, field, { max = 200, required = true } = {}) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (required && !s) throw bad(`${field} is required`);
  if (s.length > max) throw bad(`${field} is too long`);
  return s;
}

// ---- time zone helpers (default Asia/Kuwait) ----
function tzOffsetMs(date, tz) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(date).reduce((a, x) => (a[x.type] = x.value, a), {});
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}
// 'YYYY-MM-DD' at 00:00 local -> UTC ISO
function localDayStartUtc(ymd, tz) {
  if (typeof ymd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) throw bad('Dates must be YYYY-MM-DD');
  const [y, m, d] = ymd.split('-').map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d));
  return new Date(guess.getTime() - tzOffsetMs(guess, tz)).toISOString();
}
function addDays(ymd, n) { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function localYmd(date, tz) { return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(date); }

// Shift from the time of day in the configured time zone: 06:00-17:59 morning, 18:00-05:59 night.
function shiftFor(when, tz) {
  const d = new Date(when);
  const hour = new Date(d.getTime() + tzOffsetMs(d, tz)).getUTCHours();
  return hour >= 6 && hour < 18 ? 'morning' : 'night';
}

// SQLITE_CONSTRAINT family (primary result code 19): unique, check, foreign key, not null.
const isConstraint = (e) => !!e && typeof e.errcode === 'number' && (e.errcode & 0xff) === 19;

module.exports = { shiftFor, isConstraint, nowIso, HttpError, bad, parseQty, fmtQty, newToken, sha256, str, localDayStartUtc, addDays, localYmd, tzOffsetMs };
