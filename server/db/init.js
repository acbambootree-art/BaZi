const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

let db;

function getDb() {
  if (db) return db;

  const dbPath = process.env.DB_PATH || path.join(__dirname, 'bazi.db');
  const dbDir = path.dirname(dbPath);

  // Ensure the directory exists (important for production persistent disk)
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  db = new Database(dbPath);

  // Enable WAL mode for better concurrent read performance
  db.pragma('journal_mode = WAL');

  // Migrations: add columns to existing tables before running full schema
  const tableExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get();
  if (tableExists) {
    const cols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
    if (!cols.includes('session_token')) {
      db.exec("ALTER TABLE users ADD COLUMN session_token TEXT");
      db.exec("ALTER TABLE users ADD COLUMN session_expires_at TEXT");
      console.log('[DB] Migrated: added session_token columns');
    }
  }

  const drExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='decision_readings'").get();
  if (drExists) {
    const drCols = db.prepare("PRAGMA table_info(decision_readings)").all().map(c => c.name);
    if (!drCols.includes('reading_text')) {
      db.exec("ALTER TABLE decision_readings ADD COLUMN reading_text TEXT");
      db.exec("ALTER TABLE decision_readings ADD COLUMN reading_model TEXT");
      db.exec("ALTER TABLE decision_readings ADD COLUMN reading_generated_at TEXT");
      console.log('[DB] Migrated: added reading columns to decision_readings');
    }
    if (!drCols.includes('followed_up_at')) {
      db.exec("ALTER TABLE decision_readings ADD COLUMN followed_up_at TEXT");
      console.log('[DB] Migrated: added followed_up_at to decision_readings');
    }
    if (!drCols.includes('product')) {
      db.exec("ALTER TABLE decision_readings ADD COLUMN product TEXT NOT NULL DEFAULT 'decision'");
      console.log('[DB] Migrated: added product column to decision_readings');
    }
    if (!drCols.includes('topic')) {
      db.exec("ALTER TABLE decision_readings ADD COLUMN topic TEXT");
      console.log('[DB] Migrated: added topic column to decision_readings');
    }
    if (!drCols.includes('source')) {
      db.exec("ALTER TABLE decision_readings ADD COLUMN source TEXT");
      console.log('[DB] Migrated: added source column to decision_readings');
    }
    if (!drCols.includes('reminded_at')) {
      db.exec("ALTER TABLE decision_readings ADD COLUMN reminded_at TEXT");
      console.log('[DB] Migrated: added reminded_at column to decision_readings');
    }
    if (!drCols.includes('commission_paid_at')) {
      db.exec("ALTER TABLE decision_readings ADD COLUMN commission_paid_at TEXT");
      console.log('[DB] Migrated: added commission_paid_at column to decision_readings');
    }
  }

  const lpExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='luopan_consults'").get();
  if (lpExists) {
    const lpCols = db.prepare("PRAGMA table_info(luopan_consults)").all().map(c => c.name);
    if (!lpCols.includes('narrative')) {
      db.exec("ALTER TABLE luopan_consults ADD COLUMN narrative TEXT");
      db.exec("ALTER TABLE luopan_consults ADD COLUMN narrative_model TEXT");
      console.log('[DB] Migrated: added narrative columns to luopan_consults');
    }
  }

  // Run schema (creates tables + indexes if not exist)
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  db.exec(schema);

  console.log(`[DB] SQLite initialized at ${dbPath}`);
  return db;
}

module.exports = { getDb };
