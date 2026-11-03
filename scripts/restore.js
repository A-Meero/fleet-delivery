'use strict';
// Usage: node scripts/restore.js <backup-file>   -- STOP the app first. Current DB is kept as *.before-restore.
const fs = require('fs'); const { DatabaseSync } = require('node:sqlite');
const { loadConfig } = require('../src/config');
const src = process.argv[2]; if (!src || !fs.existsSync(src)) { console.error('Usage: node scripts/restore.js <backup-file>'); process.exit(1); }
const chk = new DatabaseSync(src, { readOnly: true }); const ok = chk.prepare('PRAGMA integrity_check').get().integrity_check; chk.close();
if (ok !== 'ok') { console.error('Backup file is corrupt:', ok); process.exit(1); }
const cfg = loadConfig();
if (fs.existsSync(cfg.dbFile)) fs.renameSync(cfg.dbFile, cfg.dbFile + '.before-restore');
for (const x of ['-wal', '-shm']) if (fs.existsSync(cfg.dbFile + x)) fs.renameSync(cfg.dbFile + x, cfg.dbFile + x + '.before-restore');
fs.copyFileSync(src, cfg.dbFile);
console.log('Restored', src, '->', cfg.dbFile, '. Start the app again.');
