'use strict';
const fs = require('fs'), path = require('path');
// Minimal .env loader (no dependency). Real environment variables win.
try {
  for (const l of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* no .env */ }
function loadConfig(over = {}) {
  const c = {
    port: Number(process.env.PORT || 3000), host: process.env.HOST || '127.0.0.1',
    dbFile: process.env.DB_FILE || path.join(__dirname, '..', 'data', 'fleet.db'),
    snapshotSecret: process.env.SNAPSHOT_SECRET, publicBaseUrl: process.env.PUBLIC_BASE_URL || 'https://localhost',
    timezone: process.env.TIMEZONE || 'Asia/Kuwait', sessionDays: Number(process.env.SESSION_DAYS || 14),
    caCertFile: process.env.CA_CERT_FILE || '', cookieSecure: (process.env.COOKIE_SECURE || 'true') === 'true', ...over };
  if (!c.snapshotSecret || c.snapshotSecret.length < 32) throw new Error('SNAPSHOT_SECRET must be set to a random string of at least 32 characters (see .env.example)');
  return c;
}
module.exports = { loadConfig };
