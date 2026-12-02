'use strict';
/* طبقة قاعدة بيانات موحدة:
   - محليًا للتطوير والاختبار: SQLite عبر node:sqlite (الافتراضي، بلا مفاتيح).
   - على Vercel/Neon: Postgres عبر DATABASE_URL باستخدام حزمة pg.
   كل شركة لها قاعدة Neon منفصلة؛ العزل بقاعدة منفصلة لكل نشر/شركة، لا بعمود tenant داخل قاعدة مشتركة. */
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const txContext = new AsyncLocalStorage();

const ROOT = path.join(__dirname, '..');
const DATABASE_URL = process.env.DATABASE_URL || '';
const DB_PATH = process.env.SHIPPING_DB || path.join(ROOT, 'data', 'shipping.db');
const isPg = !!DATABASE_URL;

let sqlite = null;
let pool = null;
let initPromise = null;

function pgSql(sql) {
  // ترجمة ? إلى $n خارج النصوص المفردة فقط، حتى لا تُفسد علامة استفهام داخل قيمة نصية.
  let i = 0; let out = ''; let inQuote = false;
  for (let p = 0; p < sql.length; p++) {
    const ch = sql[p];
    if (ch === "'") { out += ch; if (inQuote && sql[p + 1] === "'") { out += sql[++p]; continue; } inQuote = !inQuote; continue; }
    if (ch === '?' && !inQuote) { out += '$' + (++i); continue; }
    out += ch;
  }
  return out;
}

const TABLES = [
  ['users', `id PK, username TEXT UNIQUE NOT NULL, phone TEXT DEFAULT '', name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('manager','office','followup','courier','warehouse')), password_hash TEXT NOT NULL, active INTEGER DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['sessions', `token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['login_attempts', `ip TEXT PRIMARY KEY, failures INTEGER DEFAULT 0, window_started_at TEXT DEFAULT '', blocked_until TEXT DEFAULT '', updated_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['merchants', `id PK, name TEXT NOT NULL, phone TEXT DEFAULT '', opening_balance REAL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['areas', `id PK, name TEXT NOT NULL, courier_fee_base REAL DEFAULT 0, company_profit_base REAL DEFAULT 0, default_cod_amount REAL DEFAULT 0`],
  ['orders', `id PK, code TEXT UNIQUE NOT NULL, merchant_id INTEGER REFERENCES merchants(id), customer_name TEXT DEFAULT '', phone TEXT DEFAULT '', address TEXT DEFAULT '', area_id INTEGER REFERENCES areas(id), cod_amount REAL DEFAULT 0, actual_collected_amount REAL DEFAULT 0, status TEXT DEFAULT 'new', multiplier REAL DEFAULT 1, extra_bearer TEXT DEFAULT 'sender', is_exchange INTEGER DEFAULT 0, exchange_received INTEGER DEFAULT 0, warehouse_received INTEGER DEFAULT 0, postpone_count INTEGER DEFAULT 0, partial_desc TEXT DEFAULT '', partial_photo TEXT DEFAULT '', settled INTEGER DEFAULT 0, settled_in_trip_id INTEGER, statement_id INTEGER, version INTEGER DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['trips', `id PK, courier_user_id INTEGER NOT NULL REFERENCES users(id), status TEXT DEFAULT 'active', cash_received REAL, cash_shortage REAL DEFAULT 0, close_requested_by TEXT DEFAULT '', close_requested_at TEXT DEFAULT '', closed_by TEXT DEFAULT '', closed_at TEXT DEFAULT '', edited_after_close INTEGER DEFAULT 0, edit_count INTEGER DEFAULT 0, last_edited_by TEXT DEFAULT '', last_edited_at TEXT DEFAULT '', last_edit_reason TEXT DEFAULT '', treasury_diff_total REAL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['trip_orders', `id PK, trip_id INTEGER NOT NULL REFERENCES trips(id), order_id INTEGER NOT NULL REFERENCES orders(id), attempt_no INTEGER DEFAULT 1, assigned_at TEXT DEFAULT CURRENT_TIMESTAMP, result_status TEXT DEFAULT '', closed_at TEXT DEFAULT '', UNIQUE(trip_id, order_id)`],
  ['evasion_requests', `id PK, order_id INTEGER NOT NULL REFERENCES orders(id), trip_id INTEGER, courier_user_id INTEGER, location_text TEXT DEFAULT '', lat REAL, lng REAL, gps INTEGER DEFAULT 0, photo_path TEXT DEFAULT '', photo_name TEXT DEFAULT '', status TEXT DEFAULT 'pending', reviewed_by TEXT DEFAULT '', reviewed_at TEXT DEFAULT '', reject_target TEXT DEFAULT 'postponed', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['courier_ledger', `id PK, courier_user_id INTEGER NOT NULL, trip_id INTEGER, amount REAL NOT NULL, reason TEXT DEFAULT '', order_code TEXT DEFAULT '', created_by TEXT DEFAULT '', settled_by_trip_id INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['merchant_statements', `id PK, merchant_id INTEGER NOT NULL, opening_balance REAL DEFAULT 0, period_net REAL DEFAULT 0, closing_balance REAL DEFAULT 0, next_opening_balance REAL DEFAULT 0, collection_from_sender REAL DEFAULT 0, closed_by TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['audit_logs', `id PK, user_id INTEGER, user_name TEXT DEFAULT '', action TEXT NOT NULL, entity TEXT DEFAULT '', entity_id TEXT DEFAULT '', before_json TEXT DEFAULT '', after_json TEXT DEFAULT '', reason TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['settings', `key TEXT PRIMARY KEY, value TEXT NOT NULL`],
  ['import_templates', `id PK, name TEXT NOT NULL, merchant_id INTEGER REFERENCES merchants(id), merchant_name TEXT DEFAULT '', mapping_json TEXT NOT NULL, created_by TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(name, merchant_name)`],
  ['sync_operations', `id PK, client_op_id TEXT NOT NULL, event_id TEXT DEFAULT '', user_id INTEGER NOT NULL, kind TEXT NOT NULL, action TEXT DEFAULT '', order_id INTEGER, trip_id INTEGER, base_version INTEGER, status TEXT NOT NULL, result_json TEXT DEFAULT '', client_created_at TEXT DEFAULT '', received_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, client_op_id)`],
  ['sync_exceptions', `id PK, event_id TEXT NOT NULL, user_id INTEGER NOT NULL, action TEXT NOT NULL, order_id INTEGER, trip_id INTEGER, reason TEXT NOT NULL, payload_json TEXT DEFAULT '', status TEXT DEFAULT 'open', resolution TEXT DEFAULT '', resolved_by TEXT DEFAULT '', resolved_at TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['sync_conflicts', `id PK, client_op_id TEXT NOT NULL, user_id INTEGER NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL, payload_json TEXT DEFAULT '', status TEXT DEFAULT 'open', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['sync_photos', `id PK, user_id INTEGER NOT NULL, client_photo_id TEXT NOT NULL, photo_name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, client_photo_id)`],
  ['idempotency_keys', `id PK, scope TEXT NOT NULL, idem_key TEXT NOT NULL, user_id INTEGER, request_hash TEXT DEFAULT '', response_json TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(scope, idem_key)`]
];

/* فهارس المسارات اليومية: قوائم الشحنات المفلترة، تقفيلة الرحلة، الكشوف، اليومية، وسجل الحركات.
   بدونها تتحول كل قائمة إلى مسح كامل للجدول مع نمو البيانات. */
const INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status)',
  'CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_orders_merchant ON orders(merchant_id, settled_in_trip_id, statement_id)',
  'CREATE INDEX IF NOT EXISTS idx_orders_area ON orders(area_id)',
  'CREATE INDEX IF NOT EXISTS idx_orders_warehouse ON orders(status, warehouse_received, settled)',
  'CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(phone)',
  'CREATE INDEX IF NOT EXISTS idx_trips_courier_status ON trips(courier_user_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_trips_closed ON trips(closed_at)',
  'CREATE INDEX IF NOT EXISTS idx_trip_orders_trip ON trip_orders(trip_id)',
  'CREATE INDEX IF NOT EXISTS idx_trip_orders_order ON trip_orders(order_id)',
  'CREATE INDEX IF NOT EXISTS idx_evasion_order ON evasion_requests(order_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_evasion_trip ON evasion_requests(trip_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_ledger_courier_open ON courier_ledger(courier_user_id, settled_by_trip_id)',
  'CREATE INDEX IF NOT EXISTS idx_ledger_created ON courier_ledger(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_statements_merchant ON merchant_statements(merchant_id)',
  'CREATE INDEX IF NOT EXISTS idx_statements_created ON merchant_statements(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_logs(entity, entity_id)',
  'CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(action)',
  'CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_sync_exceptions_open ON sync_exceptions(status, trip_id)'
];

function schemaSql() {
  const pk = isPg ? 'INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  // REAL في Postgres أحادية الدقة (float4) وتُفقد دقة المال؛ DOUBLE PRECISION تقابل REAL في SQLite.
  const real = isPg ? 'DOUBLE PRECISION' : 'REAL';
  return TABLES.map(([name, cols]) => `CREATE TABLE IF NOT EXISTS ${name}(${cols.replace(/\bPK\b/g, pk).replace(/\bREAL\b/g, real)});`).join('\n');
}

/* ترحيلات قواعد قائمة: CREATE TABLE IF NOT EXISTS لا يضيف أعمدة ولا يحدّث قيود CHECK. */
async function migratePg() {
  await pool.query('ALTER TABLE areas ADD COLUMN IF NOT EXISTS default_cod_amount DOUBLE PRECISION DEFAULT 0');
  const checks = await pool.query("SELECT conname, pg_get_constraintdef(oid) def FROM pg_constraint WHERE conrelid='users'::regclass AND contype='c'");
  const roleChecks = checks.rows.filter(r => /role/.test(r.def));
  if (!roleChecks.some(r => /warehouse/.test(r.def))) {
    for (const r of roleChecks) await pool.query('ALTER TABLE users DROP CONSTRAINT "' + String(r.conname).replace(/"/g, '') + '"');
    await pool.query("ALTER TABLE users ADD CONSTRAINT users_role_check CHECK(role IN ('manager','office','followup','courier','warehouse'))");
  }
  for (const ix of INDEXES) await pool.query(ix);
}
function migrateSqlite() {
  const areaCols = sqlite.prepare('PRAGMA table_info(areas)').all().map(c => c.name);
  if (!areaCols.includes('default_cod_amount')) sqlite.exec('ALTER TABLE areas ADD COLUMN default_cod_amount REAL DEFAULT 0');
  const usersSql = (sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get() || {}).sql || '';
  if (!usersSql.includes('warehouse')) {
    // SQLite لا يعدّل CHECK في مكانه؛ يُعاد بناء جدول users مع إيقاف FK مؤقتًا (sessions تشير إليه).
    sqlite.exec(`PRAGMA foreign_keys=OFF;
      BEGIN;
      CREATE TABLE users_new(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, phone TEXT DEFAULT '', name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('manager','office','followup','courier','warehouse')), password_hash TEXT NOT NULL, active INTEGER DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
      INSERT INTO users_new(id,username,phone,name,role,password_hash,active,created_at) SELECT id,username,phone,name,role,password_hash,active,created_at FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;
      COMMIT;
      PRAGMA foreign_keys=ON;`);
  }
  for (const ix of INDEXES) sqlite.exec(ix);
}

async function init() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    if (isPg) {
      let Pool;
      try { ({ Pool } = require('pg')); }
      catch (e) { throw new Error('DATABASE_URL مضبوط لكن حزمة pg غير مثبتة. شغّل npm install قبل النشر.'); }
      pool = new Pool({ connectionString: DATABASE_URL, max: 5 });
      await pool.query(schemaSql());
      await migratePg();
    } else {
      const { DatabaseSync } = require('node:sqlite');
      fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
      sqlite = new DatabaseSync(DB_PATH);
      sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
      sqlite.exec(schemaSql());
      migrateSqlite();
    }
  })();
  return initPromise;
}

async function all(sql, params) {
  await init();
  params = params || [];
  if (isPg) { const client = txContext.getStore() || pool; const r = await client.query(pgSql(sql), params); return r.rows; }
  return sqlite.prepare(sql).all(...params);
}
async function get(sql, params) { const rows = await all(sql, params); return rows[0] || null; }
async function run(sql, params) {
  await init();
  params = params || [];
  if (isPg) { const client = txContext.getStore() || pool; const r = await client.query(pgSql(sql), params); return { changes: r.rowCount, lastInsertRowid: r.rows && r.rows[0] ? r.rows[0].id : null }; }
  const r = sqlite.prepare(sql).run(...params);
  return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
}
async function insertId(sql, params) {
  if (isPg) { const r = await run(sql + ' RETURNING id', params); return Number(r.lastInsertRowid); }
  const r = await run(sql, params); return Number(r.lastInsertRowid);
}
async function exec(sql) {
  await init();
  if (isPg) { await pool.query(sql); return; }
  sqlite.exec(sql);
}
async function transaction(fn) {
  await init();
  if (isPg) {
    const client = await pool.connect();
    const tx = {
      all: async (sql, params) => (await client.query(pgSql(sql), params || [])).rows,
      get: async (sql, params) => { const r = await client.query(pgSql(sql), params || []); return r.rows[0] || null; },
      run: async (sql, params) => { const r = await client.query(pgSql(sql), params || []); return { changes: r.rowCount, lastInsertRowid: r.rows && r.rows[0] ? r.rows[0].id : null }; },
      insertId: async (sql, params) => { const r = await client.query(pgSql(sql + ' RETURNING id'), params || []); return Number(r.rows[0].id); }
    };
    try { await client.query('BEGIN'); const out = await txContext.run(client, () => fn(tx)); await client.query('COMMIT'); return out; }
    catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
  }
  sqlite.exec('BEGIN');
  const tx = { all, get, run, insertId };
  try { const out = await fn(tx); sqlite.exec('COMMIT'); return out; }
  catch (e) { sqlite.exec('ROLLBACK'); throw e; }
}

async function backupLocal() {
  await init();
  if (isPg) return { provider: 'neon', note: 'النسخ الاحتياطي على Neon من لوحة Neon (Backups/PITR حسب خطة الحساب) أو pg_dump بـ DATABASE_URL من جهاز موثوق. لا نسخ محلي على Vercel.' };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(ROOT, 'backups', stamp);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, 'shipping.db');
  sqlite.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  return { provider: 'sqlite', dir, db: target };
}

module.exports = { init, all, get, run, insertId, exec, transaction, backupLocal, isPg, DB_PATH, pgSql, schemaSql, TABLES, INDEXES };
