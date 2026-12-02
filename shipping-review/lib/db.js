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
/* عند تغيير الجداول أو الفهارس أو الترحيلات يجب رفع هذه النسخة حتى تُعاد التهيئة مرة واحدة. */
const SCHEMA_VERSION = '2026-12-02-prelaunch-3a-v1';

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
  ['merchant_area_prices', `id PK, merchant_id INTEGER NOT NULL REFERENCES merchants(id), area_id INTEGER NOT NULL REFERENCES areas(id), office_service REAL NOT NULL, courier_fee REAL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(merchant_id, area_id)`],
  ['orders', `id PK, code TEXT UNIQUE NOT NULL, merchant_id INTEGER REFERENCES merchants(id), customer_name TEXT DEFAULT '', phone TEXT DEFAULT '', address TEXT DEFAULT '', area_id INTEGER REFERENCES areas(id), cod_amount REAL DEFAULT 0, actual_collected_amount REAL DEFAULT 0, status TEXT DEFAULT 'new', multiplier REAL DEFAULT 1, extra_bearer TEXT DEFAULT 'sender', frozen_courier_fee_base REAL, frozen_company_profit_base REAL, frozen_courier_fee REAL, frozen_office_service REAL, frozen_company_profit REAL, current_trip_id INTEGER, delivery_channel TEXT DEFAULT 'courier', is_exchange INTEGER DEFAULT 0, exchange_received INTEGER DEFAULT 0, warehouse_received INTEGER DEFAULT 0, postpone_count INTEGER DEFAULT 0, partial_desc TEXT DEFAULT '', partial_photo TEXT DEFAULT '', settled INTEGER DEFAULT 0, settled_in_trip_id INTEGER, statement_id INTEGER, custody_status TEXT DEFAULT 'awaiting_pickup', custody_since TEXT DEFAULT '', intake_batch_id INTEGER, received_at TEXT DEFAULT '', returned_at TEXT DEFAULT '', handover_id INTEGER, handed_to_sender_at TEXT DEFAULT '', external_ref TEXT DEFAULT '', notes TEXT DEFAULT '', status_reason_code TEXT DEFAULT '', status_reason_note TEXT DEFAULT '', status_reason_at TEXT DEFAULT '', status_reason_by TEXT DEFAULT '', order_photo_name TEXT DEFAULT '', incident_type TEXT DEFAULT '', incident_bearer TEXT DEFAULT '', incident_amount REAL DEFAULT 0, incident_note TEXT DEFAULT '', incident_by TEXT DEFAULT '', incident_at TEXT DEFAULT '', incident_trip_id INTEGER, incident_courier_user_id INTEGER, incident_ledger_id INTEGER, allow_open INTEGER DEFAULT 0, incident_scope TEXT DEFAULT '', version INTEGER DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['intake_batches', `id PK, merchant_id INTEGER REFERENCES merchants(id), source_name TEXT DEFAULT '', expected_count INTEGER DEFAULT 0, created_by TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['intake_receipts', `id PK, merchant_id INTEGER NOT NULL REFERENCES merchants(id), declared_count INTEGER DEFAULT 0, received_count INTEGER DEFAULT 0, shortage_count INTEGER DEFAULT 0, extra_count INTEGER DEFAULT 0, codes_json TEXT DEFAULT '[]', rejected_json TEXT DEFAULT '[]', created_by TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['return_handovers', `id PK, merchant_id INTEGER NOT NULL REFERENCES merchants(id), order_count INTEGER DEFAULT 0, codes_json TEXT DEFAULT '[]', created_by TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['cloud_events', `id PK, event_id TEXT UNIQUE, type TEXT DEFAULT '', external_ref TEXT DEFAULT '', courier_username TEXT DEFAULT '', payload_json TEXT DEFAULT '{}', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['trips', `id PK, courier_user_id INTEGER NOT NULL REFERENCES users(id), status TEXT DEFAULT 'active', cash_received REAL, cash_shortage REAL DEFAULT 0, close_requested_by TEXT DEFAULT '', close_requested_at TEXT DEFAULT '', closed_by TEXT DEFAULT '', closed_at TEXT DEFAULT '', edited_after_close INTEGER DEFAULT 0, edit_count INTEGER DEFAULT 0, last_edited_by TEXT DEFAULT '', last_edited_at TEXT DEFAULT '', last_edit_reason TEXT DEFAULT '', treasury_diff_total REAL DEFAULT 0, external_ref TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['trip_orders', `id PK, trip_id INTEGER NOT NULL REFERENCES trips(id), order_id INTEGER NOT NULL REFERENCES orders(id), attempt_no INTEGER DEFAULT 1, assigned_at TEXT DEFAULT CURRENT_TIMESTAMP, result_status TEXT DEFAULT '', closed_at TEXT DEFAULT '', UNIQUE(trip_id, order_id)`],
  ['evasion_requests', `id PK, order_id INTEGER NOT NULL REFERENCES orders(id), trip_id INTEGER, courier_user_id INTEGER, location_text TEXT DEFAULT '', lat REAL, lng REAL, gps INTEGER DEFAULT 0, photo_path TEXT DEFAULT '', photo_name TEXT DEFAULT '', status TEXT DEFAULT 'pending', reviewed_by TEXT DEFAULT '', reviewed_at TEXT DEFAULT '', reject_target TEXT DEFAULT 'postponed', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['courier_ledger', `id PK, courier_user_id INTEGER NOT NULL, trip_id INTEGER, amount REAL NOT NULL, reason TEXT DEFAULT '', order_code TEXT DEFAULT '', created_by TEXT DEFAULT '', settled_by_trip_id INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['merchant_statements', `id PK, merchant_id INTEGER NOT NULL, opening_balance REAL DEFAULT 0, period_net REAL DEFAULT 0, closing_balance REAL DEFAULT 0, next_opening_balance REAL DEFAULT 0, collection_from_sender REAL DEFAULT 0, payout_to_sender REAL DEFAULT 0, closed_by TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
  ['merchant_payouts', `id PK, merchant_id INTEGER NOT NULL REFERENCES merchants(id), amount REAL NOT NULL, statement_id INTEGER, method TEXT DEFAULT 'cash', note TEXT DEFAULT '', created_by TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP`],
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
  'CREATE INDEX IF NOT EXISTS idx_sync_exceptions_open ON sync_exceptions(status, trip_id)',
  'CREATE INDEX IF NOT EXISTS idx_orders_custody ON orders(custody_status, custody_since)',
  'CREATE INDEX IF NOT EXISTS idx_orders_custody_merchant ON orders(merchant_id, custody_status)',
  'CREATE INDEX IF NOT EXISTS idx_orders_intake_batch ON orders(intake_batch_id)',
  'CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_name)',
  'CREATE INDEX IF NOT EXISTS idx_orders_recent ON orders(created_at, id)',
  'CREATE INDEX IF NOT EXISTS idx_orders_current_trip ON orders(current_trip_id)',
  'CREATE INDEX IF NOT EXISTS idx_payouts_merchant ON merchant_payouts(merchant_id)',
  'CREATE INDEX IF NOT EXISTS idx_intake_receipts_merchant ON intake_receipts(merchant_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_orders_incident ON orders(incident_type, incident_bearer)',
  'CREATE INDEX IF NOT EXISTS idx_orders_reason ON orders(status_reason_code)',
  'CREATE INDEX IF NOT EXISTS idx_merchant_area_prices ON merchant_area_prices(merchant_id, area_id)'
];

/* فهارس بحث نصي لحجم آلاف الشحنات يوميًا:
   Postgres: pg_trgm + GIN على الكود والاسم والهاتف فيسرّع ILIKE الجزئي.
   SQLite: FTS5 بمجزّئ trigram (أقرب بديل) مع مشغلات مزامنة، وبحث MATCH عند توفره. */
const PG_SEARCH_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_orders_code_trgm ON orders USING GIN (code gin_trgm_ops)',
  'CREATE INDEX IF NOT EXISTS idx_orders_customer_trgm ON orders USING GIN (customer_name gin_trgm_ops)',
  'CREATE INDEX IF NOT EXISTS idx_orders_phone_trgm ON orders USING GIN (phone gin_trgm_ops)'
];
const SQLITE_FTS_SQL = [
  "CREATE VIRTUAL TABLE IF NOT EXISTS orders_fts USING fts5(code, customer_name, phone, content='orders', content_rowid='id', tokenize='trigram')",
  `CREATE TRIGGER IF NOT EXISTS orders_fts_ai AFTER INSERT ON orders BEGIN
     INSERT INTO orders_fts(rowid, code, customer_name, phone) VALUES (new.id, new.code, new.customer_name, new.phone); END`,
  `CREATE TRIGGER IF NOT EXISTS orders_fts_ad AFTER DELETE ON orders BEGIN
     INSERT INTO orders_fts(orders_fts, rowid, code, customer_name, phone) VALUES ('delete', old.id, old.code, old.customer_name, old.phone); END`,
  `CREATE TRIGGER IF NOT EXISTS orders_fts_au AFTER UPDATE OF code, customer_name, phone ON orders BEGIN
     INSERT INTO orders_fts(orders_fts, rowid, code, customer_name, phone) VALUES ('delete', old.id, old.code, old.customer_name, old.phone);
     INSERT INTO orders_fts(rowid, code, customer_name, phone) VALUES (new.id, new.code, new.customer_name, new.phone); END`
];
let ftsReady = false;
async function setupSearchIndexes(query) {
  if (isPg) {
    const q = query || pool.query.bind(pool);
    try {
      await q('CREATE EXTENSION IF NOT EXISTS pg_trgm');
      for (const ix of PG_SEARCH_INDEXES) await q(ix);
    } catch (e) { /* امتداد غير متاح على بعض الاستضافات: تبقى فهارس B-tree والبحث ILIKE يعمل */ }
    return;
  }
  try {
    for (const sql of SQLITE_FTS_SQL) sqlite.exec(sql);
    const ftsCount = sqlite.prepare('SELECT COUNT(*) c FROM orders_fts').get().c;
    const ordCount = sqlite.prepare('SELECT COUNT(*) c FROM orders').get().c;
    if (Number(ftsCount) !== Number(ordCount)) sqlite.exec("INSERT INTO orders_fts(orders_fts) VALUES('rebuild')");
    ftsReady = true;
  } catch (e) { ftsReady = false; }
}
/* شرط بحث نصي سريع: FTS5 MATCH على SQLite عند توفره، وإلا ILIKE/LIKE (مسرّع بـ GIN على Postgres). */
function searchClause(q) {
  const term = String(q || '').trim();
  if (!term) return null;
  if (!isPg && ftsReady && term.replace(/\s+/g, '').length >= 3 && !/[%_]/.test(term)) {
    const phrase = '"' + term.replace(/"/g, '""') + '"';
    return { sql: 'id IN (SELECT rowid FROM orders_fts WHERE orders_fts MATCH ?)', params: [phrase] };
  }
  const pat = '%' + term.replace(/[\\%_]/g, ch => '\\' + ch) + '%';
  const op = isPg ? ' ILIKE ?' : ' LIKE ?';
  return { sql: '(code' + op + " ESCAPE '\\' OR customer_name" + op + " ESCAPE '\\' OR phone" + op + " ESCAPE '\\')", params: [pat, pat, pat] };
}

function schemaSql() {
  const pk = isPg ? 'INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  // REAL في Postgres أحادية الدقة (float4) وتُفقد دقة المال؛ DOUBLE PRECISION تقابل REAL في SQLite.
  const real = isPg ? 'DOUBLE PRECISION' : 'REAL';
  return TABLES.map(([name, cols]) => `CREATE TABLE IF NOT EXISTS ${name}(${cols.replace(/\bPK\b/g, pk).replace(/\bREAL\b/g, real)});`).join('\n');
}

/* ترحيلات قواعد قائمة: CREATE TABLE IF NOT EXISTS لا يضيف أعمدة ولا يحدّث قيود CHECK. */
const ORDER_CUSTODY_COLUMNS = [
  ['custody_status', "TEXT DEFAULT 'awaiting_pickup'"],
  ['custody_since', "TEXT DEFAULT ''"],
  ['intake_batch_id', 'INTEGER'],
  ['received_at', "TEXT DEFAULT ''"],
  ['returned_at', "TEXT DEFAULT ''"],
  ['handover_id', 'INTEGER'],
  ['handed_to_sender_at', "TEXT DEFAULT ''"],
  ['external_ref', "TEXT DEFAULT ''"]
];
/* تجميد مالي: أسعار المنطقة تُنسخ على الشحنة لحظة إنشائها/تعديل منطقتها؛
   تعديل أسعار منطقة لاحقًا لا يغيّر الشحنات القائمة ولا التقفيلات والكشوف السابقة. */
const ORDER_FREEZE_COLUMNS = [
  ['frozen_courier_fee_base', 'REAL'],
  ['frozen_company_profit_base', 'REAL'],
  ['frozen_courier_fee', 'REAL'],
  ['frozen_office_service', 'REAL'],
  ['frozen_company_profit', 'REAL'],
  ['current_trip_id', 'INTEGER'],
  ['delivery_channel', "TEXT DEFAULT 'courier'"]
];
/* أعمدة الجولة الثانية: ملاحظات الشحنة، أسباب التأجيل/المرتجع المنظمة، صورة الأوردر،
   وحالات المفقود/التالف الرسمية بمتحمل التكلفة وقيد التسوية المرتبط. */
const ORDER_ROUND8_COLUMNS = [
  ['notes', "TEXT DEFAULT ''"],
  ['status_reason_code', "TEXT DEFAULT ''"],
  ['status_reason_note', "TEXT DEFAULT ''"],
  ['status_reason_at', "TEXT DEFAULT ''"],
  ['status_reason_by', "TEXT DEFAULT ''"],
  ['order_photo_name', "TEXT DEFAULT ''"],
  ['incident_type', "TEXT DEFAULT ''"],
  ['incident_bearer', "TEXT DEFAULT ''"],
  ['incident_amount', 'REAL DEFAULT 0'],
  ['incident_note', "TEXT DEFAULT ''"],
  ['incident_by', "TEXT DEFAULT ''"],
  ['incident_at', "TEXT DEFAULT ''"],
  ['incident_trip_id', 'INTEGER'],
  ['incident_courier_user_id', 'INTEGER'],
  ['incident_ledger_id', 'INTEGER']
];
/* تعبئة رجعية لمرة واحدة: القيم المجمدة من أسعار المنطقة الحالية (أقرب تقريب متاح للشحنات القديمة)،
   وcurrent_trip_id من رابط الرحلة النشطة القائم. تعمل فقط على الصفوف غير المعبأة. */
const FREEZE_BACKFILL_SQL = `UPDATE orders SET
  frozen_courier_fee_base = COALESCE((SELECT courier_fee_base FROM areas WHERE areas.id = orders.area_id), 0),
  frozen_company_profit_base = COALESCE((SELECT company_profit_base FROM areas WHERE areas.id = orders.area_id), 0)
  WHERE frozen_courier_fee_base IS NULL`;
const FREEZE_FINALS_BACKFILL_SQL = `UPDATE orders SET
  frozen_courier_fee = ROUND(COALESCE(frozen_courier_fee_base,0) * COALESCE(multiplier,1), 2),
  frozen_office_service = CASE WHEN extra_bearer='company'
    THEN ROUND(COALESCE(frozen_courier_fee_base,0) + COALESCE(frozen_company_profit_base,0), 2)
    ELSE ROUND(COALESCE(frozen_courier_fee_base,0) * COALESCE(multiplier,1) + COALESCE(frozen_company_profit_base,0), 2) END,
  frozen_company_profit = CASE WHEN extra_bearer='company'
    THEN ROUND(COALESCE(frozen_courier_fee_base,0) + COALESCE(frozen_company_profit_base,0) - COALESCE(frozen_courier_fee_base,0) * COALESCE(multiplier,1), 2)
    ELSE ROUND(COALESCE(frozen_company_profit_base,0), 2) END
  WHERE frozen_courier_fee IS NULL`;
const CURRENT_TRIP_BACKFILL_SQL = `UPDATE orders SET current_trip_id = (
  SELECT to2.trip_id FROM trip_orders to2 JOIN trips t ON t.id = to2.trip_id
  WHERE to2.order_id = orders.id AND t.status IN ('active','awaiting_close') ORDER BY to2.id DESC LIMIT 1)
  WHERE current_trip_id IS NULL`;
/* استنتاج العهدة للشحنات القائمة قبل جولة الحجم من حالتها الحالية، حتى لا تظهر راكدة بلا مكان. */
const CUSTODY_BACKFILL_SQL = `UPDATE orders SET custody_status = CASE
    WHEN status='postponed' AND warehouse_received=1 THEN 'warehouse_postponed'
    WHEN settled=1 AND status IN ('returned','partial','cancelled','evasion') AND warehouse_received=1 THEN 'warehouse_return_final'
    WHEN status='delivered' AND is_exchange=1 AND exchange_received=0 THEN 'with_courier'
    WHEN status='delivered' THEN 'closed'
    WHEN status IN ('returned','partial','cancelled','evasion') AND warehouse_received=1 THEN 'warehouse_return_final'
    WHEN status IN ('returned','postponed','partial','cancelled','evasion','withCourier') THEN 'with_courier'
    ELSE 'awaiting_pickup' END,
  custody_since = CASE WHEN custody_since='' OR custody_since IS NULL THEN created_at ELSE custody_since END
  WHERE custody_since='' OR custody_since IS NULL`;
/* فصل العهدة العائدة في القواعد القائمة: المؤجل لإعادة التوزيع، والباقي مرتجع نهائي. */
const CUSTODY_SPLIT_SQL = `UPDATE orders SET custody_status = CASE WHEN status='postponed' THEN 'warehouse_postponed' ELSE 'warehouse_return_final' END
  WHERE custody_status='warehouse_return'`;

/* الجولة 3-أ: مسموح بالفتح للبوليصة، ونطاق الحادثة (مندوب/مخزن) حتى لا تمس
   حادثة المخزن تقفيلة المندوب المقفولة. */
const ORDER_PRELAUNCH_COLUMNS = [
  ['allow_open', 'INTEGER DEFAULT 0'],
  ['incident_scope', "TEXT DEFAULT ''"]
];

async function migratePg(query) {
  const q = query || pool.query.bind(pool);
  await q('ALTER TABLE areas ADD COLUMN IF NOT EXISTS default_cod_amount DOUBLE PRECISION DEFAULT 0');
  for (const [col, def] of ORDER_CUSTODY_COLUMNS) await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS ' + col + ' ' + def);
  for (const [col, def] of ORDER_FREEZE_COLUMNS) await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS ' + col + ' ' + def.replace('REAL', 'DOUBLE PRECISION'));
  for (const [col, def] of ORDER_ROUND8_COLUMNS) await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS ' + col + ' ' + def.replace('REAL', 'DOUBLE PRECISION'));
  for (const [col, def] of ORDER_PRELAUNCH_COLUMNS) await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS ' + col + ' ' + def);
  await q('ALTER TABLE merchant_statements ADD COLUMN IF NOT EXISTS payout_to_sender DOUBLE PRECISION DEFAULT 0');
  await q(FREEZE_BACKFILL_SQL);
  await q(`UPDATE orders SET
    frozen_courier_fee = ROUND((COALESCE(frozen_courier_fee_base,0) * COALESCE(multiplier,1))::numeric, 2)::double precision,
    frozen_office_service = CASE WHEN extra_bearer='company'
      THEN ROUND((COALESCE(frozen_courier_fee_base,0) + COALESCE(frozen_company_profit_base,0))::numeric, 2)::double precision
      ELSE ROUND((COALESCE(frozen_courier_fee_base,0) * COALESCE(multiplier,1) + COALESCE(frozen_company_profit_base,0))::numeric, 2)::double precision END,
    frozen_company_profit = CASE WHEN extra_bearer='company'
      THEN ROUND((COALESCE(frozen_courier_fee_base,0) + COALESCE(frozen_company_profit_base,0) - COALESCE(frozen_courier_fee_base,0) * COALESCE(multiplier,1))::numeric, 2)::double precision
      ELSE ROUND(COALESCE(frozen_company_profit_base,0)::numeric, 2)::double precision END
    WHERE frozen_courier_fee IS NULL`);
  await q(CURRENT_TRIP_BACKFILL_SQL);
  await q("ALTER TABLE trips ADD COLUMN IF NOT EXISTS external_ref TEXT DEFAULT ''");
  await q(CUSTODY_BACKFILL_SQL);
  await q(CUSTODY_SPLIT_SQL);
  const checks = await q("SELECT conname, pg_get_constraintdef(oid) def FROM pg_constraint WHERE conrelid='users'::regclass AND contype='c'");
  const roleChecks = checks.rows.filter(r => /role/.test(r.def));
  if (!roleChecks.some(r => /warehouse/.test(r.def))) {
    for (const r of roleChecks) await q('ALTER TABLE users DROP CONSTRAINT "' + String(r.conname).replace(/"/g, '') + '"');
    await q("ALTER TABLE users ADD CONSTRAINT users_role_check CHECK(role IN ('manager','office','followup','courier','warehouse'))");
  }
  for (const ix of INDEXES) await q(ix);
}
function migrateSqlite() {
  const areaCols = sqlite.prepare('PRAGMA table_info(areas)').all().map(c => c.name);
  if (!areaCols.includes('default_cod_amount')) sqlite.exec('ALTER TABLE areas ADD COLUMN default_cod_amount REAL DEFAULT 0');
  const orderCols = sqlite.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
  for (const [col, def] of ORDER_CUSTODY_COLUMNS) if (!orderCols.includes(col)) sqlite.exec('ALTER TABLE orders ADD COLUMN ' + col + ' ' + def);
  for (const [col, def] of ORDER_FREEZE_COLUMNS) if (!orderCols.includes(col)) sqlite.exec('ALTER TABLE orders ADD COLUMN ' + col + ' ' + def);
  for (const [col, def] of ORDER_ROUND8_COLUMNS) if (!orderCols.includes(col)) sqlite.exec('ALTER TABLE orders ADD COLUMN ' + col + ' ' + def);
  for (const [col, def] of ORDER_PRELAUNCH_COLUMNS) if (!orderCols.includes(col)) sqlite.exec('ALTER TABLE orders ADD COLUMN ' + col + ' ' + def);
  const stmtCols = sqlite.prepare('PRAGMA table_info(merchant_statements)').all().map(c => c.name);
  if (!stmtCols.includes('payout_to_sender')) sqlite.exec('ALTER TABLE merchant_statements ADD COLUMN payout_to_sender REAL DEFAULT 0');
  sqlite.exec(FREEZE_BACKFILL_SQL);
  sqlite.exec(FREEZE_FINALS_BACKFILL_SQL);
  sqlite.exec(CURRENT_TRIP_BACKFILL_SQL);
  const tripCols = sqlite.prepare('PRAGMA table_info(trips)').all().map(c => c.name);
  if (!tripCols.includes('external_ref')) sqlite.exec("ALTER TABLE trips ADD COLUMN external_ref TEXT DEFAULT ''");
  sqlite.exec(CUSTODY_BACKFILL_SQL);
  sqlite.exec(CUSTODY_SPLIT_SQL);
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

async function pgSchemaIsCurrent(query) {
  try {
    const r = await query("SELECT value FROM settings WHERE key='schema_version'");
    return !!r.rows[0] && r.rows[0].value === SCHEMA_VERSION;
  } catch (e) {
    if (e && e.code === '42P01') return false;
    throw e;
  }
}
async function initPg() {
  let Pool;
  try { ({ Pool } = require('pg')); }
  catch (e) { throw new Error('DATABASE_URL مضبوط لكن حزمة pg غير مثبتة. شغّل npm install قبل النشر.'); }
  pool = new Pool({ connectionString: DATABASE_URL, max: 5 });
  // مسار سريع للإقلاع البارد بعد اكتمال التهيئة: علامة النسخة لا تُكتب إلا بعد نجاح كل DDL.
  if (await pgSchemaIsCurrent(pool.query.bind(pool))) return;
  const client = await pool.connect();
  const q = client.query.bind(client);
  let locked = false;
  try {
    // قفل استشاري على مستوى مخطط الشركة يمنع تصادم CREATE TABLE/INDEX بين نسخ خادم متزامنة.
    await q('SELECT pg_advisory_lock(hashtext(current_schema()), 20261202)');
    locked = true;
    if (await pgSchemaIsCurrent(q)) return;
    await q(schemaSql());
    await migratePg(q);
    await setupSearchIndexes(q);
    await q("INSERT INTO settings(key,value) VALUES('schema_version',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [SCHEMA_VERSION]);
  } finally {
    if (locked) { try { await q('SELECT pg_advisory_unlock(hashtext(current_schema()), 20261202)'); } catch (e) {} }
    client.release();
  }
}

async function init() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    if (isPg) {
      await initPg();
    } else {
      const { DatabaseSync } = require('node:sqlite');
      fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
      sqlite = new DatabaseSync(DB_PATH);
      sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
      sqlite.exec(schemaSql());
      migrateSqlite();
      await setupSearchIndexes();
    }
  })().catch(async e => {
    initPromise = null;
    sqlite = null;
    if (pool) { const p = pool; pool = null; try { await p.end(); } catch (err) {} }
    throw e;
  });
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

module.exports = { init, all, get, run, insertId, exec, transaction, backupLocal, isPg, DB_PATH, SCHEMA_VERSION, pgSql, schemaSql, TABLES, INDEXES, PG_SEARCH_INDEXES, searchClause, get ftsReady() { return ftsReady; } };
