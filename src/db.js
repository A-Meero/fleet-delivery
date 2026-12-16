'use strict';
const { DatabaseSync } = require('node:sqlite');
const { shiftFor } = require('./util');   // built into Node 22.13+; no native module to compile
const fs = require('fs');
const path = require('path');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS material_types (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  unit TEXT NOT NULL CHECK (length(unit) > 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','site_user')),
  assigned_location_id INTEGER REFERENCES locations(id),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  CHECK (role = 'admin' OR assigned_location_id IS NOT NULL)
);
-- Locations a site user may work at (one user can be assigned to several). users.assigned_location_id stays as the user's main location and is always one of these.
CREATE TABLE IF NOT EXISTS user_locations (
  user_id INTEGER NOT NULL REFERENCES users(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  PRIMARY KEY (user_id, location_id)
);
CREATE INDEX IF NOT EXISTS ix_user_locations_loc ON user_locations(location_id);
CREATE TABLE IF NOT EXISTS trucks (
  id INTEGER PRIMARY KEY,
  truck_code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT,
  material_type_id INTEGER NOT NULL REFERENCES material_types(id),
  capacity_milli INTEGER NOT NULL CHECK (capacity_milli > 0),
  qr_token TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY,
  client_record_id TEXT NOT NULL UNIQUE,
  truck_id INTEGER NOT NULL REFERENCES trucks(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  material_type_id INTEGER NOT NULL REFERENCES material_types(id),
  quantity_milli INTEGER NOT NULL CHECK (quantity_milli > 0),
  unit TEXT NOT NULL,
  truck_code_snapshot TEXT NOT NULL,
  material_name_snapshot TEXT NOT NULL,
  capacity_snapshot_milli INTEGER NOT NULL,
  confirmed_by_user_id INTEGER NOT NULL REFERENCES users(id),
  confirmed_at_utc TEXT NOT NULL,
  client_recorded_at_utc TEXT,
  server_received_at_utc TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('online','offline')),
  sync_status TEXT NOT NULL DEFAULT 'synced' CHECK (sync_status IN ('synced','needs_review')),
  review_note TEXT,
  is_corrected INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  deleted_at_utc TEXT, deleted_by_user_id INTEGER,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_del_time ON deliveries(confirmed_at_utc);
CREATE INDEX IF NOT EXISTS ix_del_truck_loc ON deliveries(truck_id, location_id, confirmed_at_utc);
CREATE INDEX IF NOT EXISTS ix_del_loc ON deliveries(location_id, confirmed_at_utc);
CREATE INDEX IF NOT EXISTS ix_del_user ON deliveries(confirmed_by_user_id, confirmed_at_utc);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at_utc TEXT NOT NULL,
  actor_user_id INTEGER,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT,
  before_json TEXT, after_json TEXT, reason TEXT
);
CREATE INDEX IF NOT EXISTS ix_audit_entity ON audit_log(entity, entity_id);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is immutable'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is immutable'); END;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rejected_syncs (
  id INTEGER PRIMARY KEY,
  client_record_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  received_at_utc TEXT NOT NULL,
  reviewed INTEGER NOT NULL DEFAULT 0,
  UNIQUE (client_record_id, user_id)
);
CREATE TABLE IF NOT EXISTS drivers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  employee_no TEXT,
  shift TEXT NOT NULL CHECK (shift IN ('morning','night')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_driver_empno ON drivers(employee_no) WHERE employee_no IS NOT NULL;
CREATE TABLE IF NOT EXISTS truck_drivers (
  truck_id INTEGER NOT NULL REFERENCES trucks(id),
  shift TEXT NOT NULL CHECK (shift IN ('morning','night')),
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  PRIMARY KEY (truck_id, shift)
);
CREATE TRIGGER IF NOT EXISTS truck_drivers_shift_match BEFORE INSERT ON truck_drivers
  BEGIN SELECT RAISE(ABORT, 'driver shift does not match the slot')
    WHERE (SELECT shift FROM drivers WHERE id = NEW.driver_id) <> NEW.shift; END;
CREATE TABLE IF NOT EXISTS routes (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS route_stops (
  id INTEGER PRIMARY KEY,
  route_id INTEGER NOT NULL REFERENCES routes(id),
  position INTEGER NOT NULL CHECK (position >= 1),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  scan_mode TEXT NOT NULL CHECK (scan_mode IN ('entry','exit','both')),
  max_minutes INTEGER CHECK (max_minutes IS NULL OR max_minutes > 0),
  UNIQUE (route_id, position)
);
CREATE TABLE IF NOT EXISTS trip_runs (
  id INTEGER PRIMARY KEY,
  truck_id INTEGER NOT NULL REFERENCES trucks(id),
  route_id INTEGER NOT NULL REFERENCES routes(id),
  route_name_snapshot TEXT NOT NULL,
  truck_code_snapshot TEXT NOT NULL,
  material_type_id INTEGER NOT NULL REFERENCES material_types(id),
  material_name_snapshot TEXT NOT NULL,
  unit TEXT NOT NULL,
  quantity_milli INTEGER NOT NULL CHECK (quantity_milli > 0),
  steps_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed','incomplete')),
  over_threshold INTEGER NOT NULL DEFAULT 0 CHECK (over_threshold IN (0,1)),
  delivery_id INTEGER REFERENCES deliveries(id),
  started_at_utc TEXT NOT NULL,
  closed_at_utc TEXT,
  closed_reason TEXT,
  closed_by_user_id INTEGER,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_trip_one_open_per_truck ON trip_runs(truck_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS ix_trip_status ON trip_runs(status, started_at_utc);
CREATE TABLE IF NOT EXISTS trip_scans (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES trip_runs(id),
  step_index INTEGER NOT NULL CHECK (step_index >= 0),
  stop_number INTEGER NOT NULL,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  location_name_snapshot TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('entry','exit')),
  scanned_by_user_id INTEGER NOT NULL REFERENCES users(id),
  scanned_at_utc TEXT NOT NULL,
  client_recorded_at_utc TEXT,
  server_received_at_utc TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('online','offline')),
  client_record_id TEXT NOT NULL UNIQUE,
  seconds_since_previous INTEGER,
  threshold_minutes INTEGER,
  exceeded INTEGER NOT NULL DEFAULT 0 CHECK (exceeded IN (0,1)),
  review_note TEXT,
  UNIQUE (run_id, step_index)
);
CREATE TRIGGER IF NOT EXISTS trip_scans_no_update BEFORE UPDATE ON trip_scans BEGIN SELECT RAISE(ABORT, 'trip scans are immutable'); END;
CREATE TRIGGER IF NOT EXISTS trip_scans_no_delete BEFORE DELETE ON trip_scans BEGIN SELECT RAISE(ABORT, 'trip scans are immutable'); END;
CREATE TABLE IF NOT EXISTS trip_held (
  id INTEGER PRIMARY KEY,
  client_record_id TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  truck_id INTEGER NOT NULL REFERENCES trucks(id),
  location_id INTEGER NOT NULL,
  recorded_at_utc TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  review_note TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held','placed','dismissed','rejected')),
  received_at_utc TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS driver_shift_locked BEFORE UPDATE OF shift ON drivers
  BEGIN SELECT RAISE(ABORT, 'unassign the driver from trucks before changing their shift')
    WHERE NEW.shift <> OLD.shift AND EXISTS (SELECT 1 FROM truck_drivers WHERE driver_id = OLD.id); END;
`;

// Columns added after the first release are added by migration so existing databases upgrade in place.
function addColumn(db, table, name, ddl) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
function migrate(db, tz) {
  addColumn(db, 'deliveries', 'driver_id', 'driver_id INTEGER REFERENCES drivers(id)');
  addColumn(db, 'deliveries', 'driver_name_snapshot', 'driver_name_snapshot TEXT');
  addColumn(db, 'route_stops', 'min_minutes', 'min_minutes INTEGER CHECK (min_minutes IS NULL OR min_minutes > 0)');
  addColumn(db, 'trip_scans', 'min_gap_minutes', 'min_gap_minutes INTEGER');
  addColumn(db, 'trucks', 'route_id', 'route_id INTEGER REFERENCES routes(id)');
  addColumn(db, 'deliveries', 'trip_run_id', 'trip_run_id INTEGER REFERENCES trip_runs(id)');
  addColumn(db, 'deliveries', 'shift', "shift TEXT CHECK (shift IN ('morning','night'))");
  // Users from before multi-location support keep their single location as their only assignment.
  db.exec('INSERT OR IGNORE INTO user_locations(user_id, location_id) SELECT id, assigned_location_id FROM users WHERE assigned_location_id IS NOT NULL');
  // Old deliveries get a shift from their recorded time; their driver stays blank (it was never recorded).
  const rows = db.prepare('SELECT id, confirmed_at_utc FROM deliveries WHERE shift IS NULL').all();
  if (rows.length) db.transaction(() => { const up = db.prepare('UPDATE deliveries SET shift=? WHERE id=?'); for (const r of rows) up.run(shiftFor(r.confirmed_at_utc, tz), r.id); })();
}

function openDb(file, tz = 'Asia/Kuwait') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  // Minimal transaction helper (BEGIN IMMEDIATE ... COMMIT/ROLLBACK); nested calls join the outer transaction.
  let depth = 0;
  db.transaction = (fn) => (...args) => {
    if (depth > 0) return fn(...args);
    db.exec('BEGIN IMMEDIATE'); depth = 1;
    try { const r = fn(...args); db.exec('COMMIT'); return r; }
    catch (e) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; }
    finally { depth = 0; }
  };
  migrate(db, tz);
  db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES('duplicate_window_minutes','5')").run();
  return db;
}

module.exports = { openDb, SCHEMA };
