'use strict';
// Consistent online backup (safe while the app runs). Keeps the newest BACKUP_KEEP files (default 30).
const fs = require('fs'), path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { loadConfig } = require('../src/config');
(async () => {
  const cfg = loadConfig(), dir = process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups'), keep = Number(process.env.BACKUP_KEEP || 30);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `fleet-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
  if (!fs.existsSync(cfg.dbFile)) throw new Error('Database file not found: ' + cfg.dbFile);
  const db = new DatabaseSync(cfg.dbFile);
  db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);   // consistent snapshot, safe while the app is running
  db.close();
  const chk = new DatabaseSync(dest); chk.exec('PRAGMA journal_mode = DELETE'); const ok = chk.prepare('PRAGMA integrity_check').get().integrity_check; chk.close();   // single self-contained file
  if (ok !== 'ok') throw new Error('Backup failed integrity check: ' + ok);
  const files = fs.readdirSync(dir).filter((f) => /^fleet-.*\.db$/.test(f)).sort();
  files.slice(0, Math.max(0, files.length - keep)).forEach((f) => fs.unlinkSync(path.join(dir, f)));
  console.log('Backup written:', dest);
})().catch((e) => { console.error('Backup error:', e.message); process.exit(1); });
