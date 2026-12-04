'use strict';
/* سيستم شحن — Vercel + Neon (Postgres لكل شركة) مع تشغيل محلي SQLite للتطوير والاختبار.
   Offline-first: حركات المندوب والمكتب تمر بصندوق صادر ومزامنة Idempotent؛ السيرفر مرجع نهائي
   في التقفيلة والاعتمادات المالية، والتعارض يظهر للمكتب ولا يُكتب صامتًا. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const C = require('./assets/calc.js');
const DB = require('./lib/db.js');
const storage = require('./lib/storage.js');
const { parseXlsx } = require('./lib/xlsx.js');
const { buildXlsx } = require('./lib/xlsxwrite.js');
const { cairoDayBounds, formatSqlUtc } = require('./lib/cairo.js');
const { validateEgyptianPhone, PHONE_ERROR } = require('./lib/validate.js');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 4173);
const LOGIN_MAX_FAILURES = 5;
const LOGIN_BLOCK_MINUTES = 15;

function hashPw(pw) { const salt = crypto.randomBytes(16).toString('hex'); const h = crypto.scryptSync(String(pw), salt, 64).toString('hex'); return salt + ':' + h; }
function verifyPw(pw, stored) { const [salt, h] = String(stored || '').split(':'); if (!salt || !h) return false; const c = crypto.scryptSync(String(pw), salt, 64); const hb = Buffer.from(h, 'hex'); return hb.length === c.length && crypto.timingSafeEqual(hb, c); }
function nowIso() { return new Date().toISOString(); }
function clientIp(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim(); }
/* قفل عهدة داخل العملية: استلام الرجوع ونقل العهدة والإسناد بالمسح لا يتداخلون
   في نفس الخادم؛ وعلى Postgres متعدد النسخ تحسم القيود والتحديثات المشروطة السباق. */
let custodyLockChain = Promise.resolve();
function withCustodyLock(fn) {
  const task = custodyLockChain.then(() => fn());
  custodyLockChain = task.then(() => undefined, () => undefined);
  return task;
}
async function acquireCustodyLock() {
  let release;
  const prev = custodyLockChain;
  custodyLockChain = new Promise(resolve => { release = resolve; });
  await prev;
  return release;
}
const UNKNOWN_SCAN_MESSAGE = 'كود غير معروف — اربطه بشحنة أولًا';
function parcelShortageMessage(shortages) {
  const codes = (shortages || []).map(s => s.order_code || s.order_id).join(', ');
  return 'المندوب عليه عجز طرد ' + codes + ' — راجع المكتب';
}
function normalizeExternalBarcode(raw) { return C.normalizeScanInput(String(raw || '').trim()).trim(); }
function externalBarcodeFormatError(code) {
  if (!code) return '';
  if (/^ord-\d+$/i.test(code)) return 'هذا الكود محجوز لمرجع المزامنة الداخلي؛ استخدم باركود شركة مختلفًا.';
  if (/^LOC-/i.test(code) || /^C-/i.test(code)) return 'هذا الكود محجوز لأكواد الأماكن/المناديب؛ استخدم باركود شركة مختلفًا.';
  if (code.length > 80) return 'باركود الشركة طويل جدًا.';
  return '';
}
/* شحنة «نشطة» لأغراض تكرار الباركود الخارجي: لم تُسوَّ ولم تُقفل عهدتها ولم
   تُسلَّم للراسل؛ المنتهية/المسوّاة لا تمنع إعادة استخدام ملصقها. */
const ACTIVE_BARCODE_SQL = "settled=0 AND custody_status<>'closed' AND COALESCE(handed_to_sender_at,'')=''";
async function externalBarcodeError(code, selfId, piecesCount) {
  const formatError = externalBarcodeFormatError(code);
  if (formatError) return formatError;
  if (!code) return '';
  /* الباركود الخارجي ملصق واحد للشحنة كلها؛ لا يصلح لعدّ القطع، فلا يُربط
     بشحنة متعددة القطع حتى لا تُحتسب كاملة بمسحة واحدة. */
  let pieces = piecesCount;
  if (pieces === undefined && selfId) {
    const self = await DB.get('SELECT pieces_count FROM orders WHERE id=?', [selfId]);
    pieces = self ? self.pieces_count : 1;
  }
  if (Math.max(1, Number(pieces) || 1) > 1) return 'الشحنة متعددة القطع؛ الباركود الخارجي لا يُربط بها — استخدم ملصق كل قطعة داخليًا.';
  const used = await DB.get('SELECT id,code FROM orders WHERE external_ref=? AND id<>? AND ' + ACTIVE_BARCODE_SQL + ' ORDER BY id DESC LIMIT 1', [code, selfId || 0]);
  if (used) return 'الباركود مستخدم لشحنة نشطة أخرى (' + used.code + ')؛ لا يمكن ربطه مرتين.';
  const codeOwner = await DB.get('SELECT id,code,pieces_count FROM orders WHERE code=?', [code]);
  if (codeOwner && Number(codeOwner.id) !== Number(selfId || 0)) return 'الباركود يطابق كود شحنة قائمة (' + codeOwner.code + ')؛ استخدم ملصقًا مختلفًا.';
  const m = code.match(/^(.*)-(\d+)$/);
  if (m) {
    const base = await DB.get('SELECT id,code,pieces_count FROM orders WHERE code=?', [m[1]]);
    if (base && Number(base.id) !== Number(selfId || 0) && Number(m[2]) >= 1 && Number(m[2]) <= Math.max(1, Number(base.pieces_count) || 1)) return 'الباركود يطابق كود قطعة لشحنة قائمة (' + code + ')؛ استخدم ملصقًا مختلفًا.';
  }
  return '';
}

let seeded = null;
async function ensureSeed() {
  if (seeded) return seeded;
  seeded = (async () => {
    await DB.init();
    await DB.transaction(async () => {
      // قفل معاملة على Postgres يمنع تكرار البذرة أو تصادم أسماء المستخدمين بين نسخ خادم باردة.
      if (DB.isPg) await DB.run('SELECT pg_advisory_xact_lock(hashtext(current_schema()), 20261203)');
      const n = await DB.get('SELECT COUNT(*) c FROM users');
      if (!Number(n.c)) {
        const ins = 'INSERT INTO users(username,phone,name,role,password_hash) VALUES(?,?,?,?,?) ON CONFLICT(username) DO NOTHING';
        await DB.run(ins, ['manager', '01000000001', 'المدير', 'manager', hashPw(process.env.SEED_MANAGER_PASSWORD || 'manager123')]);
        await DB.run(ins, ['office', '01000000002', 'المحاسب', 'office', hashPw('office123')]);
        await DB.run(ins, ['followup', '01000000003', 'المتابعة', 'followup', hashPw('followup123')]);
        await DB.run(ins, ['courier', '01000000004', 'المندوب التجريبي', 'courier', hashPw('courier123')]);
        await DB.run(ins, ['courier2', '01000000005', 'مندوب ثانٍ', 'courier', hashPw('courier123')]);
        await DB.run(ins, ['warehouse', '01000000006', 'أمين المخزن', 'warehouse', hashPw('warehouse123')]);
      }
      if (!Number((await DB.get('SELECT COUNT(*) c FROM areas')).c)) {
        const a = 'INSERT INTO areas(name,courier_fee_base,company_profit_base,sort_code,governorate) VALUES(?,?,?,?,?)';
        await DB.run(a, ['القاهرة', 40, 25, 'A-01', 'القاهرة']); await DB.run(a, ['الجيزة', 45, 25, 'A-02', 'الجيزة']); await DB.run(a, ['الشرقية', 55, 30, 'A-03', 'الشرقية']); await DB.run(a, ['البحيرة', 60, 30, 'A-04', 'البحيرة']);
      }
      if (!Number((await DB.get('SELECT COUNT(*) c FROM merchants')).c)) {
        await DB.run('INSERT INTO merchants(name,phone) VALUES(?,?)', ['راسل تجريبي أ', '01111111111']);
        await DB.run('INSERT INTO merchants(name,phone) VALUES(?,?)', ['راسل تجريبي ب', '01222222222']);
      }
      for (const [k, v] of [['evasion_fee_mode', 'full'], ['return_charge', 'free'], ['postponed_policy', 'warehouse'], ['cash_shortage_policy', 'record'], ['company_name', 'شركة شحن'], ['hotline', ''], ['license_no', ''], ['commercial_register', '']]) {
        await DB.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING', [k, v]);
      }
      /* رف المشاكل موجود دائمًا: تعارض العهدة يُحسم بمسحة واحدة إليه دون إيقاف أمين المخزن. */
      await DB.run("INSERT INTO warehouse_locations(code,name,kind) VALUES(?,?,?) ON CONFLICT(code) DO NOTHING", ['PROBLEMS', 'رف مشاكل/مراجعة', 'problems']);
      await cleanupSessions();
    });
  })().catch(e => { seeded = null; throw e; });
  return seeded;
}
async function cleanupSessions() { await DB.run('DELETE FROM sessions WHERE expires_at<=?', [nowIso()]); }
setInterval(() => { cleanupSessions().catch(() => {}); }, 30 * 60 * 1000).unref?.();

async function setting(key) { const r = await DB.get('SELECT value FROM settings WHERE key=?', [key]); return r ? r.value : ''; }
async function setSetting(key, value) { await DB.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, String(value)]); }

/* ---------- المعمارية الهجينة: مكتب محلي مرجع مالي وأرشيفي + سحابة نافذة تشغيل مؤقتة ----------
   SYNC_ROLE=office: قاعدة المكتب المحلية هي المرجع الوحيد؛ الخادم يعمل على الشبكة الداخلية
   ويتصل بالسحابة كعميل مزامنة بمفتاح شركة. SYNC_ROLE=cloud: تحمل الرحلات النشطة وأوردرات
   اليوم فقط، وتُمسح بيانات الرحلة بعد إغلاقها أو بعد 24 ساعة. */
const SYNC_ROLE = process.env.SYNC_ROLE || (process.env.DATABASE_URL ? 'cloud' : 'office');
const COMPANY_KEY = process.env.COMPANY_SYNC_KEY || '';
const CLOUD_URL = String(process.env.CLOUD_SYNC_URL || '').replace(/\/$/, '');
function hybridConfigured() { return SYNC_ROLE === 'office' && !!CLOUD_URL && !!COMPANY_KEY; }
function companyKeyOk(req) {
  if (!COMPANY_KEY) return false;
  const given = Buffer.from(String(req.headers['x-company-key'] || ''));
  const expected = Buffer.from(COMPANY_KEY);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
async function cloudFetch(pathname, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(CLOUD_URL + pathname, {
      method: options.method || 'GET',
      headers: { 'x-company-key': COMPANY_KEY, 'content-type': 'application/json' },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: ctrl.signal
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
    return data;
  } finally { clearTimeout(timer); }
}
function tripExternalRef(tripId) { return 'trip-' + tripId; }
function tripCourierExternalRef(tripId, tripCourierId) { return 'trip-' + tripId + '-courier-' + tripCourierId; }
async function hybridPendingCount() {
  const since = await setting('hybrid_last_push_at');
  if (!since) return 1;
  const r = await DB.get('SELECT COUNT(*) c FROM orders WHERE updated_at>?', [since]);
  const t = await DB.get('SELECT COUNT(*) c FROM trips WHERE created_at>?', [since]);
  const s = await DB.get('SELECT COUNT(*) c FROM trip_couriers WHERE updated_at>? OR created_at>?', [since, since]);
  return (r ? r.c : 0) + (t ? t.c : 0) + (s ? s.c : 0);
}
/* دفع من المكتب: حسابات المناديب، المناطق، الرحلات المجمعة وأقسام مناديبها المفتوحة، وقرارات المتابعة. */
async function hybridBuildPush() {
  const couriers = await DB.all("SELECT username,phone,name,password_hash,active FROM users WHERE role='courier'");
  const areas = await DB.all('SELECT name,courier_fee_base,company_profit_base,default_cod_amount,sort_code,governorate FROM areas');
  const trips = await DB.all(`SELECT t.* FROM trips t
    WHERE t.status='active' OR EXISTS (SELECT 1 FROM trip_couriers tc WHERE tc.trip_id=t.id AND tc.status IN ('active','awaiting_close'))`);
  const sections = await DB.all(`SELECT tc.*, u.username courier_username FROM trip_couriers tc JOIN users u ON u.id=tc.courier_user_id
    WHERE tc.status IN ('active','awaiting_close')`);
  const orders = await DB.all(`SELECT o.*, m.name merchant_name, a.name area_name, to2.trip_id, to2.trip_courier_id, to2.id route_order, u.username courier_username
    FROM trip_orders to2 JOIN orders o ON o.id=to2.order_id JOIN trip_couriers tc ON tc.id=to2.trip_courier_id JOIN users u ON u.id=tc.courier_user_id
    JOIN merchants m ON m.id=o.merchant_id LEFT JOIN areas a ON a.id=o.area_id
    WHERE tc.status IN ('active','awaiting_close') AND COALESCE(to2.result_status,'')<>'transferred_out'`);
  const decisionsSince = await setting('hybrid_decisions_since');
  const decisions = await DB.all(`SELECT e.status decision, e.reviewed_by, o.id order_id, e.trip_id, e.trip_courier_id FROM evasion_requests e JOIN orders o ON o.id=e.order_id
    WHERE e.status IN ('approved','rejected') AND e.reviewed_at>?`, [decisionsSince || '']);
  let archives = [];
  try { archives = JSON.parse(await setting('hybrid_pending_archives') || '[]'); } catch { archives = []; }
  try { JSON.parse(await setting('hybrid_pending_wipes') || '[]').forEach(r => { if (!archives.includes(r)) archives.push(r); }); } catch {}
  return {
    couriers,
    areas,
    trips: trips.map(t => ({ external_ref: tripExternalRef(t.id), trip_code: t.trip_code || '', title: t.title || '', trip_date: t.trip_date || '', status: t.status })),
    trip_couriers: sections.map(s => ({ external_ref: tripCourierExternalRef(s.trip_id, s.id), trip_external_ref: tripExternalRef(s.trip_id), courier_username: s.courier_username, status: s.status })),
    orders: orders.map(o => ({
      external_ref: 'ord-' + o.id, company_barcode: o.external_ref || '', code: o.code, customer_name: o.customer_name, phone: o.phone, address: o.address,
      cod_amount: o.cod_amount, prepaid: o.prepaid ? 1 : 0, multiplier: o.multiplier, extra_bearer: o.extra_bearer, is_exchange: o.is_exchange, allow_open: o.allow_open || 0,
      frozen_courier_fee_base: o.frozen_courier_fee_base, frozen_company_profit_base: o.frozen_company_profit_base,
      frozen_courier_fee: o.frozen_courier_fee, frozen_office_service: o.frozen_office_service, frozen_company_profit: o.frozen_company_profit,
      version: o.version || 1,
      merchant_name: o.merchant_name, area_name: o.area_name || '', trip_external_ref: tripExternalRef(o.trip_id),
      trip_courier_external_ref: tripCourierExternalRef(o.trip_id, o.trip_courier_id), courier_username: o.courier_username,
      route_order: o.route_order, status: o.status, custody_status: o.custody_status,
      notes: o.notes || '', status_reason_code: o.status_reason_code || '', status_reason_note: o.status_reason_note || '',
      incident_type: o.incident_type || '', incident_bearer: o.incident_bearer || '', incident_amount: o.incident_amount || 0, incident_note: o.incident_note || '', incident_scope: o.incident_scope || ''
    })),
    decisions: decisions.map(d => ({ order_external_ref: 'ord-' + d.order_id, decision: d.decision, decided_by: d.reviewed_by, trip_external_ref: d.trip_id ? tripExternalRef(d.trip_id) : '', trip_courier_external_ref: d.trip_id && d.trip_courier_id ? tripCourierExternalRef(d.trip_id, d.trip_courier_id) : '' })),
    archives
  };
}
/* سحب من السحابة: أحداث المندوب تُطبق محليًا بنفس محرك المزامنة، والصور تُنسخ لجهاز المكتب. */
async function hybridPull() {
  const since = Number(await setting('hybrid_last_pull_id')) || 0;
  const data = await cloudFetch('/api/hybrid/pull?since=' + since);
  let applied = 0;
  for (const ev of data.events || []) {
    const payload = ev.payload || {};
    const order = ev.external_ref ? await DB.get('SELECT * FROM orders WHERE id=?', [Number(String(ev.external_ref).replace('ord-', '')) || 0]) : null;
    const courier = ev.courier_username ? await DB.get("SELECT * FROM users WHERE username=? AND role='courier'", [ev.courier_username]) : null;
    if (!courier) continue;
    if (payload.client_photo_id) {
      const exists = await DB.get('SELECT id FROM sync_photos WHERE user_id=? AND client_photo_id=?', [courier.id, payload.client_photo_id]);
      if (!exists) {
        const ph = await cloudFetch('/api/hybrid/photo?courier=' + encodeURIComponent(ev.courier_username) + '&client_photo_id=' + encodeURIComponent(payload.client_photo_id));
        if (ph && ph.base64) {
          const name = await storage.putPhoto(Buffer.from(ph.base64, 'base64'), '.jpg');
          await DB.run('INSERT INTO sync_photos(user_id,client_photo_id,photo_name) VALUES(?,?,?)', [courier.id, payload.client_photo_id, name]);
        }
      }
    }
    let localTripId = null;
    let localTripCourierId = null;
    const sectionMatch = String(payload.trip_courier_external_ref || '').match(/^trip-(\d+)-courier-(\d+)$/);
    if (sectionMatch) { localTripId = Number(sectionMatch[1]); localTripCourierId = Number(sectionMatch[2]); }
    else if (payload.trip_external_ref) localTripId = Number(String(payload.trip_external_ref).replace('trip-', '')) || null;
    const r = await applySyncOperation(courier, {
      event_id: ev.event_id, action: ev.type,
      order_id: order ? order.id : null, trip_id: localTripId, trip_courier_id: localTripCourierId,
      base_version: payload.base_version != null ? Number(payload.base_version) : (order ? order.version : null),
      payload: { ...payload, order_id: order ? order.id : null, trip_id: localTripId, trip_courier_id: localTripCourierId },
      client_created_at: ev.created_at || ''
    });
    if (r.status === 'applied' || r.status === 'duplicate') applied++;
  }
  if (data.max_id) await setSetting('hybrid_last_pull_id', data.max_id);
  return { pulled: (data.events || []).length, applied };
}
async function hybridSyncNow() {
  if (!hybridConfigured()) throw new Error('المزامنة الهجينة غير مضبوطة على هذا الخادم.');
  const pull1 = await hybridPull();
  const payload = await hybridBuildPush();
  const pushRes = await cloudFetch('/api/hybrid/push', { method: 'POST', body: payload });
  await setSetting('hybrid_last_push_at', custodySqlStamp());
  await setSetting('hybrid_decisions_since', custodySqlStamp());
  if (payload.archives && payload.archives.length) { await setSetting('hybrid_pending_archives', '[]'); await setSetting('hybrid_pending_wipes', '[]'); }
  await setSetting('hybrid_last_sync_at', custodySqlStamp());
  await setSetting('hybrid_last_error', '');
  return { pull: pull1, push: pushRes };
}
/* بوابة تقفيلة القسم: سحب آخر الأحداث وقفل قسم المندوب سحابيًا قبل إغلاقه محليًا،
   دون انتظار بقية مناديب الرحلة المجمعة. */
async function hybridCloseGateSection(section) {
  if (!hybridConfigured()) return { gated: false };
  await hybridPull();
  await cloudFetch('/api/hybrid/lock-trip', { method: 'POST', body: { trip_external_ref: tripExternalRef(section.trip_id), trip_courier_external_ref: tripCourierExternalRef(section.trip_id, section.id) } });
  return { gated: true };
}
/* بعد تقفيلة القسم محليًا يُؤرشف القسم على السحابة 48 ساعة بدل مسحه فورًا، حتى تصل
   الحركات المتأخرة من هاتف المندوب وتفرغ صندوقه ثم تتحول لاستثناءات محليًا. */
async function hybridQueueArchiveSection(section) {
  if (!hybridConfigured() || !section) return;
  let archives = [];
  try { archives = JSON.parse(await setting('hybrid_pending_archives') || '[]'); } catch { archives = []; }
  const ref = tripCourierExternalRef(section.trip_id, section.id);
  if (!archives.includes(ref)) archives.push(ref);
  await setSetting('hybrid_pending_archives', JSON.stringify(archives));
  try { await cloudFetch('/api/hybrid/archive-trip', { method: 'POST', body: { trip_courier_external_refs: [ref] } }); await setSetting('hybrid_pending_archives', JSON.stringify(archives.filter(w => w !== ref))); } catch { /* يُؤرشف عند المزامنة التالية */ }
}
/* مسح قسم مندوب من السحابة بعد انتهاء أرشفته: أوردراته الحالية وطلبات تهربه وأحداثه.
   الرحلة المجمعة لا تُحذف إلا إذا لم يتبق لها أقسام أو روابط. */
async function cloudWipeTripCourier(sectionRow) {
  const orderRows = await DB.all('SELECT id, external_ref, sync_ref FROM orders WHERE current_trip_courier_id=?', [sectionRow.id]);
  const orderIds = orderRows.map(r => r.id);
  const refs = orderRows.map(r => r.sync_ref || (/^ord-\d+$/.test(r.external_ref || '') ? r.external_ref : '')).filter(Boolean);
  await DB.transaction(async () => {
    for (let i = 0; i < orderIds.length; i += 400) {
      const chunk = orderIds.slice(i, i + 400);
      if (!chunk.length) continue;
      await DB.run('DELETE FROM evasion_requests WHERE order_id IN (' + placeholders(chunk.length) + ')', chunk);
      await DB.run('DELETE FROM trip_orders WHERE order_id IN (' + placeholders(chunk.length) + ')', chunk);
      await DB.run('DELETE FROM orders WHERE id IN (' + placeholders(chunk.length) + ')', chunk);
    }
    for (let i = 0; i < refs.length; i += 400) {
      const chunk = refs.slice(i, i + 400);
      if (chunk.length) await DB.run('DELETE FROM cloud_events WHERE external_ref IN (' + placeholders(chunk.length) + ')', chunk);
    }
    await DB.run('DELETE FROM trip_orders WHERE trip_courier_id=?', [sectionRow.id]);
    await DB.run('DELETE FROM trip_couriers WHERE id=?', [sectionRow.id]);
    await DB.run('DELETE FROM trips WHERE id=? AND NOT EXISTS (SELECT 1 FROM trip_couriers WHERE trip_id=?) AND NOT EXISTS (SELECT 1 FROM trip_orders WHERE trip_id=?)', [sectionRow.trip_id, sectionRow.trip_id, sectionRow.trip_id]);
  });
  return orderIds.length;
}
async function cloudWipeTrip(tripRow) {
  const sections = await DB.all('SELECT * FROM trip_couriers WHERE trip_id=?', [tripRow.id]);
  let wiped = 0;
  for (const s of sections) wiped += await cloudWipeTripCourier(s);
  await DB.run('DELETE FROM trips WHERE id=? AND NOT EXISTS (SELECT 1 FROM trip_couriers WHERE trip_id=?) AND NOT EXISTS (SELECT 1 FROM trip_orders WHERE trip_id=?)', [tripRow.id, tripRow.id, tripRow.id]);
  return wiped;
}
const CLOUD_ARCHIVE_HOURS = 48;
async function cloudArchiveTripCourier(sectionRow) {
  if (!sectionRow || sectionRow.status === 'closed') return 0;
  const closedAt = sectionRow.closed_at || custodySqlStamp();
  const r = await DB.run("UPDATE trip_couriers SET status='closed', closed_at=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status<>'closed'", [closedAt, sectionRow.id]);
  const open = await DB.get("SELECT COUNT(*) c FROM trip_couriers WHERE trip_id=? AND status<>'closed'", [sectionRow.trip_id]);
  if (!Number(open.c)) await DB.run("UPDATE trips SET status='closed', closed_at=CASE WHEN closed_at='' OR closed_at IS NULL THEN ? ELSE closed_at END WHERE id=?", [closedAt, sectionRow.trip_id]);
  return r.changes;
}
async function cloudArchiveTrip(tripRow) {
  const sections = await DB.all('SELECT * FROM trip_couriers WHERE trip_id=?', [tripRow.id]);
  let archived = 0;
  for (const s of sections) archived += await cloudArchiveTripCourier(s);
  if (!sections.length) await DB.run("UPDATE trips SET status='closed', closed_at=CASE WHEN closed_at='' OR closed_at IS NULL THEN ? ELSE closed_at END WHERE id=?", [tripRow.closed_at || custodySqlStamp(), tripRow.id]);
  return archived;
}
async function cloudCleanupExpired() {
  const cutoff = custodySqlStamp(CLOUD_ARCHIVE_HOURS * 3600 * 1000);
  const old = await DB.all("SELECT * FROM trip_couriers WHERE status='closed' AND closed_at!='' AND closed_at<?", [cutoff]);
  for (const s of old) await cloudWipeTripCourier(s);
  return old.length;
}
/* مزامنة خلفية كل 60 ثانية عند وجود حركات جديدة فقط + نسخ احتياطي يومي لمجلد قابل للضبط. */
if (SYNC_ROLE === 'office') {
  setInterval(async () => {
    try {
      if (hybridConfigured() && await hybridPendingCount() > 0) await hybridSyncNow();
    } catch (e) { try { await setSetting('hybrid_last_error', String(e.message || e).slice(0, 200)); } catch {} }
  }, 60 * 1000).unref?.();
  setInterval(async () => {
    try {
      const dir = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
      const dayDir = path.join(dir, new Date().toISOString().slice(0, 10));
      if (fs.existsSync(path.join(dayDir, 'shipping.db'))) return;
      fs.mkdirSync(dayDir, { recursive: true });
      if (!DB.isPg) await DB.exec(`VACUUM INTO '${path.join(dayDir, 'shipping.db').replace(/'/g, "''")}'`);
      await storage.copyUploadsTo(path.join(dayDir, 'uploads'));
      DB.pruneOldBackups(dir, 14);
      await setSetting('last_daily_backup', dayDir);
    } catch {}
  }, 60 * 60 * 1000).unref?.();
}
/* إشعارات محلية لحظية SSE على الشبكة الداخلية فقط (خادم المكتب): مسح المخزن يحدّث
   شاشة المحاسب فورًا دون أي Polling سحابي. على السحابة لا تعمل النقطة أصلًا. */
const sseClients = new Set();
function broadcastLocal(type, data) {
  if (SYNC_ROLE !== 'office' || !sseClients.size) return;
  const frame = 'data: ' + JSON.stringify({ type, ...(data || {}), at: nowIso() }) + '\n\n';
  for (const client of [...sseClients]) {
    try { client.res.write(frame); } catch { sseClients.delete(client); }
  }
}
async function audit(user, action, entity, entityId, before, after, reason) {
  await DB.run('INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,before_json,after_json,reason) VALUES(?,?,?,?,?,?,?,?)',
    [user ? user.id : null, user ? user.name : '', action, entity || '', String(entityId || ''), before ? JSON.stringify(before) : '', after ? JSON.stringify(after) : '', reason || '']);
}
async function settingsMap() {
  const rows = await DB.all('SELECT key,value FROM settings');
  return Object.fromEntries(rows.map(r => [r.key, r.value]));
}
/* سياسة مرتجع الراسل تتفوق على الإعداد العام: free/charged صريحة للراسل،
   وinherit (أو غيابها) تعني إعداد الشركة العام. */
function effectiveReturnCharge(o, settings) {
  const mode = o && o.merchant_return_mode;
  if (mode === 'free' || mode === 'charged') return mode;
  return settings && settings.return_charge === 'charged' ? 'charged' : 'free';
}
function moneyWithSettings(o, settings) {
  const m = C.computeOrderMoney(o, o.area);
  if (o.status === 'evasion' && o.evasionApproved && settings.evasion_fee_mode === 'half') {
    m.courier_due = C.round2(m.courier_fee / 2);
    // ربح الشركة هو الباقي من خدمة المكتب بعد عمولة المندوب الفعلية، حتى تبقى
    // المعادلة مقفولة: المحصل = صافي الراسل + عمولة المندوب + ربح الشركة.
    m.company_earned = C.round2(m.office_charged - m.courier_due);
  }
  if (o.status === 'evasion' && o.evasionApproved && settings.evasion_fee_mode === 'none') {
    /* رسوم شحنة التهرب «بدون»: لا رسم على الراسل ولا أجرة مندوب ولا ربح شركة. */
    m.courier_due = 0; m.office_charged = 0; m.company_earned = 0; m.merchant_net = 0;
  }
  if (o.status === 'returned' && o.return_snapshot) {
    /* مؤجل حُوّل لمرتجع نهائي من المخزن: اللقطة وقت التحويل هي المرجع لا سياسة
       اليوم؛ عمولة المندوب صفر دائمًا (تقفيلته لا تُفتح)، والرسم إن وجد للشركة. */
    m.courier_due = 0;
    m.office_charged = o.return_snapshot === 'charged' ? m.office_service_fee : 0;
    m.company_earned = o.return_snapshot === 'charged' ? m.company_profit : 0;
    m.merchant_net = C.round2(0 - m.office_charged);
  } else if (o.status === 'returned' && effectiveReturnCharge(o, settings) === 'charged' && o.incident_scope !== 'warehouse') {
    m.courier_due = m.courier_fee; m.office_charged = m.office_service_fee; m.company_earned = m.company_profit; m.merchant_net = C.round2(0 - m.office_charged);
  }
  return m;
}
async function moneyFor(o) { return moneyWithSettings(o, await settingsMap()); }
/* تسعير راسل×منطقة: السعر المخصص (خدمة مكتب خاصة + عمولة مندوب اختيارية) يتفوق على
   أسعار المنطقة العامة لحظة تجميد الشحنة؛ بلا سعر خاص تُستخدم أسعار المنطقة. */
async function resolvePricing(merchantId, area) {
  if (!area) return C.effectiveAreaPricing(null, null);
  if (!merchantId) return C.effectiveAreaPricing(area, null);
  const custom = await DB.get('SELECT * FROM merchant_area_prices WHERE merchant_id=? AND area_id=?', [merchantId, area.id]);
  return C.effectiveAreaPricing(area, custom);
}
async function pricingMap() {
  const rows = await DB.all('SELECT * FROM merchant_area_prices');
  return new Map(rows.map(r => [r.merchant_id + ':' + r.area_id, r]));
}
/* أسباب التأجيل/المرتجع: مصدر واحد من calc حتى لا تختلف الواجهة عن الخادم. */
function statusReasonOf(payload) {
  const p = payload || {};
  return C.validateStatusReason(String(p.status || ''), p.status_reason_code || p.reason_code || '', p.status_reason_note || p.reason_note || p.note || '');
}
function reasonFieldsOf(payload, user) {
  const v = statusReasonOf(payload);
  if (!v.ok) return v;
  return { ok: true, code: v.code, note: v.note, at: custodySqlStamp(), by: user ? user.name : '' };
}
/* تحويل مؤجل بالمخزن إلى مرتجع نهائي للراسل: قرار متابعة/مكتب/مدير على orders
   فقط؛ سطور الرحلة وقسم المندوب التاريخية لا تُمس، ويُسمح بعد تقفيلة القسم
   كاستثناء عهدة مخزن. المحاسبة لقطة وقت التحويل: مجاني يجمّد الكل بصفر، وبشحن
   تبقى خدمة المكتب المجمدة رسمًا للشركة بعمولة مندوب صفر فتبقى المعادلة مقفولة. */
async function convertPostponedToReturn(user, raw, reasonCode, reasonNote) {
  const v = C.validateReturnConversionReason(reasonCode, reasonNote);
  if (!v.ok) return { error: v.error, code: 400 };
  if (!raw) return { error: 'شحنة غير موجودة.', code: 404 };
  if (raw.status !== 'postponed') return { error: 'التحويل للمؤجلات فقط؛ حالة الشحنة الحالية: ' + (C.STATUSES[raw.status] || raw.status) + '.', code: 400 };
  if (raw.current_trip_courier_id || await activeTripLink(raw.id)) return { error: 'الشحنة خرجت في رحلة نشطة حاليًا — اسحبها من الرحلة أولًا', code: 400 };
  if (raw.custody_status !== 'warehouse_postponed') return { error: 'التحويل لمؤجل بعهدة المخزن فقط؛ العهدة الحالية: ' + (CUSTODY_LABELS[raw.custody_status] || raw.custody_status) + '.', code: 400 };
  if (raw.statement_id || raw.settled) return { error: 'الشحنة مُدرجة في كشف راسل مقفول ولا تُحوّل بعده.', code: 400 };
  if (raw.incident_type) return { error: 'على الشحنة حادثة مسجلة (' + (raw.incident_type === 'lost' ? 'مفقود' : 'تالف') + ')؛ الحادثة تحسم مصيرها ولا تُحوّل لمرتجع.', code: 400 };
  const settings = await settingsMap();
  const merchantPolicy = raw.merchant_id ? await DB.get('SELECT return_charge_mode FROM merchants WHERE id=?', [raw.merchant_id]) : null;
  const snapshot = effectiveReturnCharge({ merchant_return_mode: merchantPolicy ? merchantPolicy.return_charge_mode : '' }, settings);
  const area = raw.area_id ? await DB.get('SELECT * FROM areas WHERE id=?', [raw.area_id]) : null;
  const officeFee = snapshot === 'charged' ? C.computeOrderMoney(raw, area).office_service_fee : 0;
  const stamp = custodySqlStamp();
  const returnLocation = await defaultWarehouseLocation({ ...raw, status: 'returned' }, 'warehouse_return_final');
  await DB.run(`UPDATE orders SET status='returned', custody_status='warehouse_return_final', custody_since=?, returned_at=?,
    actual_collected_amount=0, return_snapshot=?, warehouse_location_id=?,
    frozen_courier_fee_base=0, frozen_company_profit_base=?, frozen_courier_fee=0, frozen_office_service=?, frozen_company_profit=?,
    status_reason_code=?, status_reason_note=?, status_reason_at=?, status_reason_by=?, version=version+1, updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND status='postponed' AND custody_status='warehouse_postponed' AND statement_id IS NULL`,
    [stamp, stamp, snapshot, returnLocation ? returnLocation.id : null, officeFee, officeFee, officeFee, v.code, v.note, stamp, user.name, raw.id]);
  const fresh = await DB.get('SELECT * FROM orders WHERE id=?', [raw.id]);
  if (!fresh || fresh.status !== 'returned' || fresh.return_snapshot !== snapshot) return { error: 'تغيرت حالة الشحنة أثناء التحويل؛ حدّث القائمة وحاول مجددًا.', code: 409 };
  await audit(user, 'order.return_conversion', 'order', raw.id,
    { status: raw.status, custody_status: raw.custody_status, frozen_office_service: raw.frozen_office_service, frozen_courier_fee: raw.frozen_courier_fee, frozen_company_profit: raw.frozen_company_profit },
    { status: 'returned', custody_status: 'warehouse_return_final', return_snapshot: snapshot, office_charged: officeFee, status_reason_code: v.code, status_reason_note: v.note },
    (C.statusReasonLabel(v.code) || v.code) + (v.note ? ' — ' + v.note : ''));
  broadcastLocal('warehouse.return_conversion', { order_id: raw.id, code: raw.code, by: user.name });
  return { ok: true, snapshot, office_charged: officeFee, order: await orderRow(fresh) };
}
/* حالة العرض في كشف الراسل: الحادثة المخزنية تظهر مفقود/تالف دون تغيير حالة الشحنة الداخلية. */
function statementDisplayStatus(o) {
  if (o.incident_scope === 'warehouse' && (o.incident_type === 'lost' || o.incident_type === 'damaged')) return o.incident_type;
  return o.status;
}
function orderNotesText(o) {
  const parts = [];
  if (o.status_reason_code) parts.push('السبب: ' + (C.statusReasonLabel(o.status_reason_code) || o.status_reason_code) + (o.status_reason_note ? ' — ' + o.status_reason_note : ''));
  if (o.incident_type) parts.push((o.incident_type === 'lost' ? 'مفقود' : 'تالف') + ' — المتحمل: ' + ({ company: 'الشركة', courier: 'المندوب', source: 'المصدر' }[o.incident_bearer] || o.incident_bearer) + (o.incident_note ? ' — ' + o.incident_note : ''));
  if (o.notes) parts.push(String(o.notes));
  return parts.join(' | ');
}
function placeholders(n) { return Array.from({ length: n }, () => '?').join(','); }
/* إدخال مجمّع متعدد الصفوف في استعلام واحد لكل دفعة (يعمل على SQLite وPostgres عبر ترجمة ?).
   حجم الدفعة يبقي عدد المعاملات أقل من 900 حتى لا تتجاوز حدود المحركين. */
async function bulkInsert(table, columns, rows) {
  if (!rows.length) return 0;
  const perChunk = Math.max(1, Math.floor(900 / columns.length));
  let inserted = 0;
  for (let i = 0; i < rows.length; i += perChunk) {
    const chunk = rows.slice(i, i + perChunk);
    const valuesSql = chunk.map(() => '(' + placeholders(columns.length) + ')').join(',');
    const params = [];
    chunk.forEach(r => columns.forEach((c, ci) => params.push(r[ci])));
    const res = await DB.run('INSERT INTO ' + table + '(' + columns.join(',') + ') VALUES ' + valuesSql, params);
    inserted += res.changes;
  }
  return inserted;
}
/* بحث نصي بلا حساسية لحالة الأحرف على المحركين (ILIKE في Postgres وLIKE في SQLite)،
   مع تجريد رموز النمط من مدخل المستخدم حتى لا تتحول إلى Wildcards صامتة. */
function likeClause(column) { return column + (DB.isPg ? ' ILIKE ?' : ' LIKE ?') + " ESCAPE '\\'"; }
function likePattern(q) { return '%' + String(q).replace(/[\\%_]/g, ch => '\\' + ch) + '%'; }
async function latestEvasionsByOrder(ids) {
  const map = new Map();
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    if (!chunk.length) continue;
    const rows = await DB.all('SELECT * FROM evasion_requests WHERE order_id IN (' + placeholders(chunk.length) + ') ORDER BY id DESC', chunk);
    for (const ev of rows) if (!map.has(ev.order_id)) map.set(ev.order_id, ev);
  }
  return map;
}
/* تجميع دفعي: استعلامات مجمعة لكل القائمة (مناطق + آخر تهرب + إعدادات + محاولات/رحلة حالية)
   بدل استعلامات لكل شحنة. المال يُحسب من القيم المجمدة على الشحنة لا من أسعار المنطقة الحالية. */
async function orderRowsBatch(rows) {
  if (!rows.length) return [];
  const ids = rows.map(r => r.id);
  const attemptsByOrder = new Map();
  const activeTripByOrder = new Map();
  const lastTripByOrder = new Map();
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    (await DB.all("SELECT order_id, COUNT(*) c FROM trip_orders WHERE COALESCE(result_status,'')<>'transferred_out' AND order_id IN (" + placeholders(chunk.length) + ') GROUP BY order_id', chunk))
      .forEach(r => attemptsByOrder.set(r.order_id, Number(r.c)));
    (await DB.all("SELECT t.order_id, tr.id trip_id, tr.trip_code, tr.title trip_title, tr.status trip_status, t.trip_courier_id, tc.status section_status, tc.courier_user_id, u.name courier_name FROM trip_orders t JOIN trips tr ON tr.id=t.trip_id JOIN trip_couriers tc ON tc.id=t.trip_courier_id LEFT JOIN users u ON u.id=tc.courier_user_id WHERE COALESCE(t.result_status,'')<>'transferred_out' AND t.order_id IN (" + placeholders(chunk.length) + ") ORDER BY t.id", chunk))
      .forEach(r => {
        const link = { id: r.trip_id, trip_id: r.trip_id, trip_code: r.trip_code || '', title: r.trip_title || '', status: r.trip_status, trip_status: r.trip_status, trip_courier_id: r.trip_courier_id, section_status: r.section_status, courier_user_id: r.courier_user_id, courier_name: r.courier_name || '' };
        lastTripByOrder.set(r.order_id, link);
        if (r.section_status === 'active' || r.section_status === 'awaiting_close') activeTripByOrder.set(r.order_id, link);
      });
  }
  const [areas, evasions, settings, merchantModes, locations] = await Promise.all([
    DB.all('SELECT * FROM areas ORDER BY id'),
    latestEvasionsByOrder(ids),
    settingsMap(),
    DB.all('SELECT id, phone, return_charge_mode, max_attempts FROM merchants'),
    DB.all('SELECT * FROM warehouse_locations ORDER BY code')
  ]);
  const areaById = new Map(areas.map(a => [a.id, a]));
  const locationById = new Map(locations.map(l => [Number(l.id), l]));
  const merchantModeById = new Map(merchantModes.map(m => [m.id, m]));
  const transferByOrder = new Map();
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    (await DB.all("SELECT * FROM custody_transfer_requests WHERE status='approved' AND order_id IN (" + placeholders(chunk.length) + ') ORDER BY id DESC', chunk))
      .forEach(r => { if (!transferByOrder.has(r.order_id)) transferByOrder.set(r.order_id, r); });
  }
  return rows.map(o => {
    const area = o.area_id ? areaById.get(o.area_id) : null;
    const loc = o.warehouse_location_id ? locationById.get(Number(o.warehouse_location_id)) : null;
    const ev = evasions.get(o.id) || null;
    const base = {
      id: o.id, code: o.code, merchant_id: o.merchant_id, senderId: o.merchant_id, customer_name: o.customer_name,
      phone: o.phone, address: o.address, area_id: o.area_id, cod_amount: o.cod_amount, actual_collected_amount: o.actual_collected_amount,
      status: o.status, multiplier: o.multiplier, extraBearer: o.extra_bearer, is_exchange: !!o.is_exchange,
      frozen_courier_fee_base: o.frozen_courier_fee_base, frozen_company_profit_base: o.frozen_company_profit_base,
      frozen_courier_fee: o.frozen_courier_fee, frozen_office_service: o.frozen_office_service, frozen_company_profit: o.frozen_company_profit,
      current_trip_id: o.current_trip_id || null, current_trip_courier_id: o.current_trip_courier_id || null, settled_in_trip_courier_id: o.settled_in_trip_courier_id || null, incident_trip_courier_id: o.incident_trip_courier_id || null, delivery_channel: o.delivery_channel || 'courier',
      attempts_count: attemptsByOrder.get(o.id) || 0,
      current_trip: activeTripByOrder.get(o.id) || null,
      last_trip: lastTripByOrder.get(o.id) || null,
      exchange_received: !!o.exchange_received, warehouse_received: !!o.warehouse_received, postpone_count: o.postpone_count,
      notes: o.notes || '', status_reason_code: o.status_reason_code || '', status_reason_label: C.statusReasonLabel(o.status_reason_code),
      status_reason_note: o.status_reason_note || '', status_reason_at: o.status_reason_at || '', status_reason_by: o.status_reason_by || '',
      order_photo_name: o.order_photo_name || '', order_photo_path: o.order_photo_name ? '/api/photos/' + o.order_photo_name : '',
      incident_type: o.incident_type || '', incident_bearer: o.incident_bearer || '', incident_amount: C.num(o.incident_amount),
      incident_note: o.incident_note || '', incident_by: o.incident_by || '', incident_at: o.incident_at || '',
      incident_scope: o.incident_scope || '', allow_open: !!o.allow_open, return_snapshot: o.return_snapshot || '',
      pieces_count: Math.max(1, Number(o.pieces_count) || 1), sender_order_ref: o.sender_order_ref || '', phone2: o.phone2 || '', content_desc: o.content_desc || '',
      labels_printed_at: o.labels_printed_at || '', postpone_until: o.postpone_until || '',
      prepaid: !!o.prepaid, needs_review: !!o.needs_review,
      external_ref: o.external_ref || '',
      merchant_phone: (merchantModeById.get(o.merchant_id) || {}).phone || '',
      whatsapp_sender_notified_at: o.whatsapp_sender_notified_at || '', whatsapp_sender_notified_by: o.whatsapp_sender_notified_by || '',
      whatsapp_customer_notified_at: o.whatsapp_customer_notified_at || '', whatsapp_customer_notified_by: o.whatsapp_customer_notified_by || '',
      last_transfer_approval_type: (transferByOrder.get(o.id) || {}).approval_type || '',
      last_transfer_decided_by: (transferByOrder.get(o.id) || {}).decided_by || '',
      last_transfer_decided_at: (transferByOrder.get(o.id) || {}).decided_at || '',
      transfer_approval_label: (transferByOrder.get(o.id) || {}).approval_type === 'office' ? 'اعتماد مكتب' : ((transferByOrder.get(o.id) || {}).approval_type === 'giver' ? 'موافقة المسلِّم' : ''),
      merchant_return_mode: (merchantModeById.get(o.merchant_id) || {}).return_charge_mode || 'inherit',
      merchant_max_attempts: (merchantModeById.get(o.merchant_id) || {}).max_attempts ?? null,
      incident_trip_id: o.incident_trip_id || null, incident_courier_user_id: o.incident_courier_user_id || null, incident_ledger_id: o.incident_ledger_id || null,
      partial_desc: o.partial_desc, partial_photo: o.partial_photo, settled: !!o.settled, settled_in_trip_id: o.settled_in_trip_id,
      statement_id: o.statement_id, version: o.version || 1, ...custodyViewFields(o, null, loc), area: area ? { id: area.id, name: area.name, courier_fee_base: area.courier_fee_base, company_profit_base: area.company_profit_base, default_cod_amount: area.default_cod_amount || 0, sort_code: area.sort_code || '' } : null,
      evasionApproved: ev ? ev.status === 'approved' : false, evasionRejected: ev ? ev.status === 'rejected' : false,
      evasion: ev ? { ...ev, photo_path: ev.photo_name ? '/api/photos/' + ev.photo_name : '' } : null, created_at: o.created_at, updated_at: o.updated_at
    };
    base.custody_summary = custodySummaryFor(o, base.current_trip, loc);
    base.money = moneyWithSettings(base, settings);
    return base;
  });
}
/* عرض المندوب: بلا ربح شركة ولا خدمة مكتب ولا صافي راسل ولا أسعار مناطق. */
function courierOrderView(o) {
  const m = o.money || {};
  return {
    ...o,
    merchant_phone: undefined,
    frozen_courier_fee_base: undefined, frozen_company_profit_base: undefined,
    frozen_courier_fee: undefined, frozen_office_service: undefined, frozen_company_profit: undefined,
    area: o.area ? { id: o.area.id, name: o.area.name } : null,
    money: {
      cod_amount: m.cod_amount, actual_collected_amount: m.actual_collected_amount,
      courier_fee: m.courier_fee, courier_due: m.courier_due, courier_pending: m.courier_pending,
      courier_deduction: m.courier_deduction || 0, courier_net_due: m.courier_net_due != null ? m.courier_net_due : m.courier_due,
      multiplier: m.multiplier, extra_bearer: m.extra_bearer
    }
  };
}
async function orderRow(o) {
  if (!o) return null;
  return (await orderRowsBatch([o]))[0];
}
async function tripOrders(tripId, opts) {
  const rows = await DB.all("SELECT o.* FROM trip_orders t JOIN orders o ON o.id=t.order_id WHERE t.trip_id=? AND COALESCE(t.result_status,'')<>'transferred_out' ORDER BY t.id", [tripId]);
  const out = await orderRowsBatch(rows);
  return opts && opts.courierView ? out.map(courierOrderView) : out;
}
async function tripCourierOrders(tripCourierId, opts) {
  const rows = await DB.all("SELECT o.* FROM trip_orders t JOIN orders o ON o.id=t.order_id WHERE t.trip_courier_id=? AND COALESCE(t.result_status,'')<>'transferred_out' ORDER BY t.id", [tripCourierId]);
  const out = await orderRowsBatch(rows);
  return opts && opts.courierView ? out.map(courierOrderView) : out;
}

/* ---------- أمين المخزن: طرود عائدة فقط، بلا أسعار ---------- */
const WAREHOUSE_RETURN_STATUSES = ['returned', 'postponed', 'partial', 'evasion', 'cancelled'];
/* شرط واحد لعدّاد المخزن وقائمة المرتجعات: عهدة عائدة فعليًا من قسم مندوب ولم تُستلم بعد.
   يشمل نتيجة عودة مسجلة، أو قسمًا بانتظار التقفيلة عاد بطرده للمكتب، ولا يعتمد على حالة الرحلة القديمة. */
const WAREHOUSE_PENDING_SQL = `(settled=0 AND (
  (status IN ('delivered','partial') AND is_exchange=1 AND exchange_received=0)
  OR (custody_status='with_courier' AND (
    (status IN ('returned','postponed','partial','evasion','cancelled') AND warehouse_received=0)
    OR (warehouse_received=0 AND EXISTS (
      SELECT 1 FROM trip_orders t JOIN trip_couriers tc ON tc.id=t.trip_courier_id
      WHERE t.order_id=orders.id AND tc.status='awaiting_close' AND COALESCE(t.result_status,'')<>'transferred_out'
    ))
  ))
))`;
const WAREHOUSE_SQL = WAREHOUSE_PENDING_SQL;
function isWarehousePending(o, sectionStatus) {
  if (!o || o.settled) return false;
  // جزئي + طرد مقابل طرد: يظل معلقًا حتى يُستلم الباقي والطرد البديل معًا، فلا طريق مسدود.
  if (o.status === 'partial') return !o.warehouse_received || (!!o.is_exchange && !o.exchange_received);
  if (o.status === 'delivered' && o.is_exchange) return !o.exchange_received;
  if (o.custody_status !== 'with_courier') return false;
  if (WAREHOUSE_RETURN_STATUSES.includes(o.status)) return !o.warehouse_received;
  return sectionStatus === 'awaiting_close' && !o.warehouse_received;
}
async function warehouseSectionStatuses(ids) {
  const map = new Map();
  const list = [...new Set((ids || []).map(Number).filter(n => Number.isFinite(n) && n > 0))];
  for (let i = 0; i < list.length; i += 400) {
    const chunk = list.slice(i, i + 400);
    const rows = await DB.all(`SELECT t.order_id, t.trip_courier_id, tc.status section_status, tc.courier_user_id, u.name courier_name
      FROM trip_orders t JOIN trip_couriers tc ON tc.id=t.trip_courier_id LEFT JOIN users u ON u.id=tc.courier_user_id
      WHERE t.order_id IN (${placeholders(chunk.length)}) AND COALESCE(t.result_status,'')<>'transferred_out'
      ORDER BY t.id`, chunk);
    rows.forEach(r => map.set(Number(r.order_id), { trip_courier_id: r.trip_courier_id, section_status: r.section_status, courier_user_id: r.courier_user_id, courier_name: r.courier_name || '' }));
  }
  return map;
}
function warehouseOrderView(o, areaById, merchantById, sectionInfo, location) {
  const area = o.area_id ? areaById.get(o.area_id) : null;
  const merchant = o.merchant_id ? merchantById.get(o.merchant_id) : null;
  const sectionStatus = sectionInfo ? sectionInfo.section_status : '';
  return {
    id: o.id, code: o.code, merchant_id: o.merchant_id, merchant_name: merchant ? merchant.name : '',
    customer_name: o.customer_name, phone: o.phone, address: o.address, area_id: o.area_id,
    area: area ? { id: area.id, name: area.name, sort_code: area.sort_code || '' } : null,
    status: o.status, external_ref: o.external_ref || '', is_exchange: !!o.is_exchange, exchange_received: !!o.exchange_received,
    trip_courier_id: sectionInfo ? sectionInfo.trip_courier_id : null, section_status: sectionStatus,
    courier_user_id: sectionInfo ? sectionInfo.courier_user_id : null, courier_name: sectionInfo ? (sectionInfo.courier_name || '') : '',
    warehouse_received: !!o.warehouse_received, warehouse_pending: isWarehousePending(o, sectionStatus),
    ...custodyViewFields(o, null, location || null),
    custody_summary: custodySummaryFor(o, sectionInfo && sectionInfo.courier_name ? { courier_name: sectionInfo.courier_name } : null, location || null),
    notes: o.notes || '', status_reason_code: o.status_reason_code || '', status_reason_label: C.statusReasonLabel(o.status_reason_code), status_reason_note: o.status_reason_note || '',
    incident_type: o.incident_type || '', incident_bearer: o.incident_bearer || '', incident_note: o.incident_note || '',
    postpone_count: o.postpone_count, partial_desc: o.partial_desc, version: o.version || 1, created_at: o.created_at
  };
}
async function warehouseRowsBatch(rows) {
  if (!rows.length) return [];
  const [areas, merchants, sections, locations] = await Promise.all([
    DB.all('SELECT id,name,sort_code FROM areas ORDER BY id'),
    DB.all('SELECT id,name FROM merchants ORDER BY id'),
    warehouseSectionStatuses(rows.map(o => o.id)),
    DB.all('SELECT * FROM warehouse_locations ORDER BY code')
  ]);
  const areaById = new Map(areas.map(a => [a.id, a]));
  const merchantById = new Map(merchants.map(m => [m.id, m]));
  const locationById = new Map(locations.map(l => [Number(l.id), l]));
  return rows.map(o => warehouseOrderView(o, areaById, merchantById, sections.get(Number(o.id)), o.warehouse_location_id ? locationById.get(Number(o.warehouse_location_id)) : null));
}
/* جلسة رجوع إجبارية: طرد بعهدة مندوب لا يُستلم رجوعًا إلا بجلسة مندوب عهدته
   (أو قسمه). الاستلام العام اختيار صريح لطرود الراسل فقط؛ وطرد المندوب فيه
   أو في جلسة مندوب آخر يذهب رف المشاكل كتعارض دون إقفال عهدة صاحبه. */
async function resolveReturnSession(body) {
  const b = body || {};
  const sectionId = Number(b.return_trip_courier_id || b.trip_courier_id || 0) || null;
  let courierId = Number(b.return_courier_user_id || b.return_session_courier_user_id || b.session_courier_user_id || 0) || null;
  const general = !!(b.general_intake || b.return_mode === 'general');
  if (sectionId) {
    const sec = await DB.get('SELECT * FROM trip_couriers WHERE id=?', [sectionId]);
    if (!sec) return { error: 'قسم جلسة الرجوع غير موجود.' };
    if (courierId && Number(sec.courier_user_id) !== courierId) return { error: 'جلسة الرجوع لا تطابق قسم المندوب.' };
    courierId = Number(sec.courier_user_id);
  }
  if (courierId) {
    const cu = await DB.get("SELECT id,name FROM users WHERE id=? AND role='courier' AND active=1", [courierId]);
    if (!cu) return { error: 'جلسة الرجوع لمندوب غير صالح أو معطّل.' };
    return { courierId, sectionId, courierName: cu.name, general: false };
  }
  return { courierId: null, sectionId: null, courierName: '', general };
}
function returnSessionMatches(session, sectionInfo) {
  if (!session || !sectionInfo) return false;
  if (session.sectionId && Number(session.sectionId) === Number(sectionInfo.trip_courier_id)) return true;
  return !!(session.courierId && Number(session.courierId) === Number(sectionInfo.courier_user_id));
}
function hasCourierCustody(o, sectionInfo) {
  return !!(o && o.custody_status === 'with_courier' && sectionInfo && sectionInfo.courier_user_id);
}
/* تقدم جلسة الرجوع حيًا: ما يلزم رجوعه فعليًا من قسم المندوب النشط هو غير
   المسلّم المسجل رجوعه/تأجيله/إلغاؤه (وما يماثله في منطق الإقفال: جزئي وتهرب
   وبديل طرد مقابل طرد) ولم يُستلم بالمخزن بعد، مع عدّ القطع الناقصة. */
async function returnSessionProgress(courierUserId) {
  const courier = await DB.get("SELECT id,name FROM users WHERE id=? AND role='courier'", [courierUserId]);
  if (!courier) return null;
  const rows = await DB.all(`SELECT o.*, tc.status section_status FROM trip_orders t
    JOIN trip_couriers tc ON tc.id=t.trip_courier_id JOIN orders o ON o.id=t.order_id
    WHERE tc.courier_user_id=? AND tc.status IN ('active','awaiting_close') AND COALESCE(t.result_status,'')<>'transferred_out'
    ORDER BY o.id`, [courierUserId]);
  const expected = rows.filter(o => WAREHOUSE_RETURN_STATUSES.includes(o.status) || (o.status === 'delivered' && o.is_exchange && !o.exchange_received));
  const missing = [];
  for (const o of expected) {
    const total = piecesTotalOf(o);
    const returnedPieces = total > 1 ? await pieceScanCount(o.id, 'return') : (o.warehouse_received ? 1 : 0);
    const received = !isWarehousePending(o, o.section_status) && returnedPieces >= total;
    if (!received) missing.push({ id: o.id, code: o.code, status: o.status, pieces_total: total, pieces_returned: Math.min(returnedPieces, total), pieces_missing: Math.max(0, total - returnedPieces) });
  }
  return { courier_user_id: courier.id, courier_name: courier.name, expected_total: expected.length, returned_count: expected.length - missing.length, missing };
}
async function markCustodyConflict(user, o, sectionInfo) {
  const problem = await problemWarehouseLocation();
  const courierName = sectionInfo.courier_name || await courierNameById(sectionInfo.courier_user_id);
  await DB.run("UPDATE orders SET warehouse_location_id=?, custody_conflict_courier_user_id=?, custody_conflict_at=?, custody_conflict_by=?, custody_conflict_reason='' WHERE id=?",
    [problem ? problem.id : null, sectionInfo.courier_user_id, custodySqlStamp(), user.name, o.id]);
  await audit(user, 'order.custody_conflict', 'order', o.id, { custody_status: o.custody_status, status: o.status }, { courier_user_id: sectionInfo.courier_user_id, courier_name: courierName, warehouse_location_id: problem ? problem.id : null, location_code: problem ? problem.code : '' });
  return { courierName, problem, message: 'الأوردر ده متسجل مع المندوب ' + courierName + ' — اتحط على رف المشاكل والمكتب هيحسم؛ كمل شغلك.' };
}
/* واتساب بضغطة زر: رابط wa.me برقم مصري مطبّع ورسالة حالة جاهزة؛ الإرسال
   الفعلي يتم في واتساب نفسه، والضغط يختم الشحنة ويسجل في التدقيق من ومتى. */
function egyptWhatsAppNumber(raw) {
  const v = validateEgyptianPhone(raw || '');
  return v.ok ? '20' + v.phone.slice(1) : '';
}
function cairoDateTimeText(value) {
  const s = String(value || '').trim();
  const d = s ? new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') + 'Z' : s) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('ar-EG-u-nu-latn', { timeZone: 'Africa/Cairo', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(d);
}
const WHATSAPP_STATUS_LABELS = { new: 'جديد', withCourier: 'مع المندوب', delivered: 'تم التسليم', partial: 'تسليم جزئي', postponed: 'مؤجل', cancelled: 'لاغي', returned: 'مرتجع', evasion: 'تهرب عميل', lost: 'مفقود', damaged: 'تالف' };
function whatsappStatusText(o, evasion) {
  if (o.status === 'evasion') return evasion && evasion.status === 'approved' ? 'تهرب — الشحن على الراسل' : 'تهرب عميل — بانتظار قرار المتابعة';
  if (o.status === 'postponed' && o.status_reason_code === 'no_answer') return 'لا يرد — مؤجل';
  return WHATSAPP_STATUS_LABELS[o.status] || 'حالة غير معروفة';
}

/* ---------- العهدة المكانية: أين الطرد فعليًا الآن؟ ----------
   awaiting_pickup بانتظار الاستلام من الراسل، warehouse_ready بالمخزن جاهز للتوزيع،
   with_courier عهدة مندوب، warehouse_return بالمخزن مرتجع بانتظار الراسل، closed مقفول. */
const CUSTODY_LABELS = {
  awaiting_pickup: 'بانتظار الاستلام من الراسل',
  warehouse_ready: 'بالمخزن جاهز للتوزيع',
  with_courier: 'عهدة مندوب',
  warehouse_postponed: 'بالمخزن — مؤجل لإعادة التوزيع',
  warehouse_return_final: 'بالمخزن — مرتجع نهائي للراسل',
  warehouse_return: 'بالمخزن — مرتجع نهائي للراسل',
  closed: 'مقفول'
};
/* العهدة العائدة منقسمة: المؤجل يعود للتوزيع، والنهائي (مرتجع/ملغي/باقي جزئي/تهرب/بديل)
   يعود للراسل بإذن تسليم. الخلط بينهما كان يسلّم المؤجلة للراسل بالخطأ. */
const FINAL_RETURN_STATUSES = ['returned', 'cancelled', 'partial', 'evasion'];
function returnedCustodyFor(o) {
  if (!o) return 'warehouse_return_final';
  if (o.status === 'postponed') return 'warehouse_postponed';
  return 'warehouse_return_final';
}
function isFinalReturnCustody(o) {
  if (!o || o.status === 'postponed') return false;
  if (o.custody_status === 'warehouse_return_final') return true;
  if (o.custody_status === 'warehouse_return') return FINAL_RETURN_STATUSES.includes(o.status) || (o.status === 'delivered' && o.is_exchange);
  return false;
}
function custodyAgeHours(o, nowMs) {
  const raw = o.custody_since || o.created_at || '';
  if (!raw) return 0;
  const t = Date.parse(String(raw).includes('T') ? raw : String(raw).replace(' ', 'T') + 'Z');
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, ((nowMs || Date.now()) - t) / 3600000);
}
function custodyAlert(o, nowMs) {
  const age = custodyAgeHours(o, nowMs);
  if (isFinalReturnCustody(o) && age > 72) return 'return_overdue';
  if (['awaiting_pickup', 'warehouse_ready', 'with_courier', 'warehouse_postponed'].includes(o.custody_status)) {
    if (age > 48) return 'stale_red';
    if (age > 24) return 'stale_yellow';
  }
  return '';
}
function custodySqlStamp(offsetMs) { return formatSqlUtc(new Date(Date.now() - (offsetMs || 0))); }
function custodyViewFields(o, nowMs, location) {
  const loc = location || null;
  return {
    custody_status: o.custody_status || 'awaiting_pickup',
    custody_label: CUSTODY_LABELS[o.custody_status] || 'بانتظار الاستلام من الراسل',
    custody_since: o.custody_since || o.created_at || '',
    custody_age_hours: Math.round(custodyAgeHours(o, nowMs) * 10) / 10,
    custody_alert: custodyAlert(o, nowMs),
    intake_batch_id: o.intake_batch_id || null,
    received_at: o.received_at || '',
    returned_at: o.returned_at || '',
    handover_id: o.handover_id || null,
    handed_to_sender_at: o.handed_to_sender_at || '',
    warehouse_location_id: o.warehouse_location_id || null,
    warehouse_location: loc ? locationView(loc) : null,
    warehouse_location_code: loc ? loc.code : '',
    warehouse_location_name: loc ? loc.name : '',
    warehouse_location_scan_code: loc ? locationScanCode(loc) : '',
    warehouse_location_label: loc ? locationScanCode(loc) + ' — ' + loc.name : '',
    not_found: !!o.not_found,
    not_found_at: o.not_found_at || '',
    not_found_by: o.not_found_by || '',
    last_scan_stage: o.last_scan_stage || '',
    last_scan_label: LAST_SCAN_LABELS[o.last_scan_stage] || o.last_scan_stage || '',
    last_scan_at: o.last_scan_at || '',
    last_scan_by: o.last_scan_by || '',
    custody_conflict_courier_user_id: o.custody_conflict_courier_user_id || null,
    custody_conflict_at: o.custody_conflict_at || '',
    custody_conflict_by: o.custody_conflict_by || '',
    custody_conflict_reason: o.custody_conflict_reason || ''
  };
}
/* ---------- مكان فعلي بالمخزن وتعقب المسح ----------
   الطرد العادي مكانه رف فرز منطقته تلقائيًا؛ الاستثناءات لها رفوف: مرتجعات ولاغي
   لكل راسل، مؤجل بتاريخ التأجيل، ورف مشاكل/مراجعة لتعارض العهدة. جلسة مكان في
   الواجهة ترسل كود الرف مرة واحدة فتنسب الطرود التالية له حتى مسح رف آخر. */
const WAREHOUSE_CUSTODIES = ['warehouse_ready', 'warehouse_postponed', 'warehouse_return_final', 'warehouse_return'];
const LOCATION_KINDS = ['general', 'sort', 'returns', 'cancelled', 'postponed', 'problems'];
const LAST_SCAN_LABELS = {
  intake: 'استلام من الراسل', return: 'استلام رجوع بالمخزن', assign: 'إسناد لمندوب',
  handover: 'تسليم مرتجعات للراسل', warehouse_scan: 'مسح بالمخزن', conflict_scan: 'مسح تعارض عهدة بالمخزن',
  transfer: 'مسح نقل عهدة', register: 'تسجيل وجود بالمخزن', locate: 'بحث بالمخزن'
};
function normalizeLocationCode(raw) {
  let code = String(raw || '').trim().toUpperCase();
  if (code.startsWith('LOC-')) code = code.slice(4);
  return /^[A-Z0-9][A-Z0-9_-]{0,23}$/.test(code) ? code : '';
}
function locationScanCode(loc) { return loc ? 'LOC-' + loc.code : ''; }
function locationView(loc) {
  if (!loc) return null;
  return { id: loc.id, code: loc.code, name: loc.name, kind: loc.kind || 'general', merchant_id: loc.merchant_id || null, area_id: loc.area_id || null, postpone_until: loc.postpone_until || '', active: loc.active == null ? 1 : loc.active, scan_code: locationScanCode(loc) };
}
async function warehouseLocationsMap() {
  const rows = await DB.all('SELECT * FROM warehouse_locations ORDER BY code');
  return new Map(rows.map(r => [Number(r.id), r]));
}
async function resolveWarehouseLocationInput(body) {
  const b = body || {};
  const idRaw = b.warehouse_location_id ?? b.location_id;
  if (idRaw !== undefined && idRaw !== null && String(idRaw).trim() !== '') {
    const loc = await DB.get('SELECT * FROM warehouse_locations WHERE id=?', [Number(idRaw)]);
    if (!loc || Number(loc.active) === 0) return { error: 'مكان مخزن غير صالح أو معطّل.' };
    return { location: loc, provided: true };
  }
  const codeRaw = b.warehouse_location_code ?? b.location_code ?? b.session_location_code ?? b.loc_code;
  if (codeRaw !== undefined && codeRaw !== null && String(codeRaw).trim() !== '') {
    const code = normalizeLocationCode(codeRaw);
    if (!code) return { error: 'كود مكان المخزن غير صالح؛ الصيغة LOC-<code>.' };
    const loc = await DB.get('SELECT * FROM warehouse_locations WHERE code=?', [code]);
    if (!loc || Number(loc.active) === 0) return { error: 'لا مكان مخزن بهذا الكود: LOC-' + code + '؛ أنشئه من البيانات الأساسية أولًا.' };
    return { location: loc, provided: true };
  }
  return { location: null, provided: false };
}
async function ensureWarehouseLocation(spec) {
  const code = normalizeLocationCode(spec.code);
  if (!code) return null;
  const existing = await DB.get('SELECT * FROM warehouse_locations WHERE code=?', [code]);
  if (existing) return existing;
  try {
    const id = await DB.insertId('INSERT INTO warehouse_locations(code,name,kind,merchant_id,area_id,postpone_until) VALUES(?,?,?,?,?,?)',
      [code, spec.name || code, LOCATION_KINDS.includes(spec.kind) ? spec.kind : 'general', spec.merchant_id || null, spec.area_id || null, spec.postpone_until || '']);
    return await DB.get('SELECT * FROM warehouse_locations WHERE id=?', [id]);
  } catch (e) {
    return await DB.get('SELECT * FROM warehouse_locations WHERE code=?', [code]);
  }
}
async function problemWarehouseLocation() {
  return await ensureWarehouseLocation({ code: 'PROBLEMS', name: 'رف مشاكل/مراجعة', kind: 'problems' });
}
async function defaultWarehouseLocation(order, custody) {
  const o = order || {};
  if (custody === 'warehouse_postponed') {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(o.postpone_until || '')) ? String(o.postpone_until) : cairoDayBounds().date;
    return await ensureWarehouseLocation({ code: 'POST-' + date, name: 'رف مؤجل — ' + date, kind: 'postponed', postpone_until: date });
  }
  if (custody === 'warehouse_return_final' || custody === 'warehouse_return') {
    const merchantId = Number(o.merchant_id || 0) || null;
    const merchant = merchantId ? await DB.get('SELECT name FROM merchants WHERE id=?', [merchantId]) : null;
    const suffix = merchantId ? String(merchantId) : 'GENERAL';
    if (o.status === 'cancelled') return await ensureWarehouseLocation({ code: 'CAN-' + suffix, name: 'رف لاغي — ' + (merchant ? merchant.name : 'عام'), kind: 'cancelled', merchant_id: merchantId });
    return await ensureWarehouseLocation({ code: 'RET-' + suffix, name: 'رف مرتجعات — ' + (merchant ? merchant.name : 'عام'), kind: 'returns', merchant_id: merchantId });
  }
  const area = o.area_id ? await DB.get('SELECT * FROM areas WHERE id=?', [o.area_id]) : null;
  const sortCode = normalizeLocationCode(area && area.sort_code) || ('A-' + String(Number(o.area_id || 0)).padStart(2, '0'));
  return await ensureWarehouseLocation({ code: sortCode, name: 'رف فرز ' + (area ? area.name : sortCode), kind: 'sort', area_id: o.area_id || null });
}
async function locationForWarehouseReceipt(order, custody, explicitLocation) {
  if (explicitLocation) return explicitLocation;
  return await defaultWarehouseLocation(order, custody);
}
/* أي مسح فعلي يحدّث آخر مسح ويزيل علامة «مش لاقيه» تلقائيًا مع سجل تدقيق؛
   العلامة لا تمس أي حساب مالي. */
async function noteOrderScanById(order, stage, userId) {
  if (!order || !order.id) return false;
  const actor = userId ? await DB.get('SELECT id,name FROM users WHERE id=?', [userId]) : null;
  const wasNotFound = Number(order.not_found) === 1;
  await DB.run("UPDATE orders SET last_scan_stage=?, last_scan_at=?, last_scan_by=?, not_found=0, not_found_at=CASE WHEN not_found=1 THEN '' ELSE not_found_at END, not_found_by=CASE WHEN not_found=1 THEN '' ELSE not_found_by END WHERE id=?",
    [stage || 'warehouse_scan', custodySqlStamp(), actor ? actor.name : '', order.id]);
  if (wasNotFound) await audit(actor ? { id: actor.id, name: actor.name } : null, 'order.not_found_cleared', 'order', order.id, { not_found: 1 }, { not_found: 0, stage: stage || 'warehouse_scan' });
  return wasNotFound;
}
async function courierNameById(courierUserId) {
  if (!Number(courierUserId)) return '';
  const u = await DB.get('SELECT name FROM users WHERE id=?', [Number(courierUserId)]);
  return u ? u.name : '';
}
/* تعارض حقيقي: الطرد مسجل على مندوب بقسم نشط ولم يُسجل له خروج/رجوع بعد، لكنه
   يُمسح فعليًا بالمخزن. الرجوع العادي (حالة رجوع مسجلة) ليس تعارضًا. */
async function custodyConflictFor(order, sectionStatus) {
  if (!order || order.custody_status !== 'with_courier') return null;
  if (!['withCourier', 'new'].includes(order.status)) return null;
  const link = await activeTripLink(order.id);
  if (!link) return null;
  /* التعارض الحقيقي لقسم نشط فقط؛ قسم بانتظار التقفيلة عهدته راجعة أصلًا
     واستلامه يشترط تسجيل حالة الشحنة أولًا كالمسار القائم. */
  if (link.section_status !== 'active') return null;
  if (sectionStatus && sectionStatus !== link.section_status) { /* معلومة القسم من الاستعلام المجمع إن وجدت */ }
  const courierName = await courierNameById(link.courier_user_id);
  return {
    courier_user_id: link.courier_user_id, courier_name: courierName,
    trip_id: link.trip_id, trip_courier_id: link.trip_courier_id, section_status: link.section_status,
    message: 'الأوردر ده متسجل مع المندوب ' + courierName
  };
}
function custodySummaryFor(order, activeLink, location) {
  if (!order) return '';
  if (order.custody_status === 'with_courier') {
    const name = activeLink && activeLink.courier_name ? activeLink.courier_name : '';
    return name ? 'مع المندوب ' + name : 'عهدة مندوب';
  }
  if (WAREHOUSE_CUSTODIES.includes(order.custody_status)) {
    return 'في المخزن' + (location ? ' — ' + locationScanCode(location) + ' ' + location.name : ' — بلا مكان مسجل');
  }
  if (order.custody_status === 'awaiting_pickup') return 'مع الراسل — بانتظار الاستلام';
  if (order.custody_status === 'closed') {
    if (order.status === 'delivered') return 'تم التسليم للعميل';
    if (order.handover_id || order.handed_to_sender_at) return 'مع الراسل — سُلّم بإذن مرتجعات';
    return 'مقفول';
  }
  return CUSTODY_LABELS[order.custody_status] || order.custody_status || '';
}
async function openParcelShortagesForCourier(courierUserId) {
  return await DB.all("SELECT * FROM parcel_shortages WHERE courier_user_id=? AND status='open' ORDER BY id", [courierUserId]);
}
async function resolveParcelShortagesForOrder(orderId, user, resolution) {
  const open = await DB.all("SELECT * FROM parcel_shortages WHERE order_id=? AND status='open'", [orderId]);
  if (!open.length) return 0;
  await DB.run("UPDATE parcel_shortages SET status='resolved', resolved_by=?, resolved_at=?, resolution=? WHERE order_id=? AND status='open'",
    [user ? user.name : '', custodySqlStamp(), resolution || 'ظهر الطرد بمسح مخزن', orderId]);
  for (const s of open) await audit(user, 'parcel_shortage.resolved', 'order', orderId, { shortage_id: s.id, status: 'open' }, { status: 'resolved', resolution: resolution || 'ظهر الطرد بمسح مخزن' });
  return open.length;
}
/* قائمة أكواد ملصوقة: مسافات أو فواصل أو أسطر، بلا تكرار داخلي. */
function parseCodeList(input) {
  const raw = Array.isArray(input) ? input.join('\n') : String(input || '');
  return [...new Set(raw.split(/[\s,;،]+/).map(s => C.normalizeScanInput(s.trim()).trim()).filter(Boolean))].slice(0, 2000);
}
async function setCustodyBulk(ids, status, extraSql, extraParams) {
  const list = [...new Set((ids || []).map(Number).filter(n => Number.isFinite(n) && n > 0))];
  if (!list.length) return 0;
  let changed = 0;
  for (let i = 0; i < list.length; i += 400) {
    const chunk = list.slice(i, i + 400);
    const sql = 'UPDATE orders SET custody_status=?, custody_since=?, version=version+1, updated_at=CURRENT_TIMESTAMP' +
      (extraSql ? ', ' + extraSql : '') + ' WHERE id IN (' + placeholders(chunk.length) + ')';
    const r = await DB.run(sql, [status, custodySqlStamp(), ...(extraParams || []), ...chunk]);
    changed += r.changes;
  }
  return changed;
}
/* تنبيهات أعمار البقاء مجمعة للوحة والمخزن دون جلب الشحنات. */
async function custodyAlerts() {
  const h24 = custodySqlStamp(24 * 3600000);
  const h48 = custodySqlStamp(48 * 3600000);
  const h72 = custodySqlStamp(72 * 3600000);
  const since = "CASE WHEN custody_since='' OR custody_since IS NULL THEN created_at ELSE custody_since END";
  const staleScope = "custody_status IN ('awaiting_pickup','warehouse_ready','with_courier','warehouse_postponed')";
  const [byCustody, staleYellow, staleRed, returnOverdue, notFound, custodyConflicts, parcelShortages, batches] = await Promise.all([
    DB.all('SELECT custody_status, COUNT(*) c FROM orders GROUP BY custody_status'),
    DB.get('SELECT COUNT(*) c FROM orders WHERE ' + staleScope + ' AND ' + since + '<=? AND ' + since + '>?', [h24, h48]),
    DB.get('SELECT COUNT(*) c FROM orders WHERE ' + staleScope + ' AND ' + since + '<=?', [h48]),
    DB.get("SELECT COUNT(*) c FROM orders WHERE custody_status IN ('warehouse_return_final','warehouse_return') AND status<>'postponed' AND " + since + '<=?', [h72]),
    DB.get('SELECT COUNT(*) c FROM orders WHERE not_found=1'),
    DB.get("SELECT COUNT(*) c FROM orders WHERE custody_conflict_courier_user_id IS NOT NULL AND custody_status='with_courier'"),
    DB.get("SELECT COUNT(*) c FROM parcel_shortages WHERE status='open'"),
    DB.all(`SELECT b.id, b.merchant_id, b.source_name, b.expected_count, b.created_at,
      COUNT(o.id) received_count
      FROM intake_batches b LEFT JOIN orders o ON o.intake_batch_id=b.id AND o.custody_status<>'awaiting_pickup'
      WHERE b.created_at>=?
      GROUP BY b.id, b.merchant_id, b.source_name, b.expected_count, b.created_at
      ORDER BY b.id DESC LIMIT 50`, [custodySqlStamp(14 * 86400000)])
  ]);
  const counts = {};
  byCustody.forEach(r => { counts[r.custody_status] = Number(r.c); });
  const shortages = batches.map(b => ({
    id: b.id, merchant_id: b.merchant_id, source_name: b.source_name || '',
    expected_count: Number(b.expected_count), received_count: Number(b.received_count),
    shortage: Math.max(0, Number(b.expected_count) - Number(b.received_count)), created_at: b.created_at
  })).filter(b => b.shortage > 0);
  return {
    custody_counts: counts,
    stale_yellow: Number(staleYellow.c),
    stale_red: Number(staleRed.c),
    return_overdue: Number(returnOverdue.c),
    not_found: Number(notFound.c),
    custody_conflicts: Number(custodyConflicts.c),
    parcel_shortages: Number(parcelShortages.c),
    intake_shortages: shortages
  };
}

/* مبلغ التحصيل صريح دائمًا: «مدفوع مسبقًا» علامة مستقلة لا صفر غامض،
   ولا تعويض من سعر المنطقة في أي مسار (يدوي/استيراد/مزامنة). */
function hasManualPrice(body) { return body.cod_amount !== undefined && body.cod_amount !== null && String(body.cod_amount).trim() !== ''; }
const PREPAID_TEXTS = ['مدفوع مسبقًا', 'مدفوع مسبقا', 'مدفوع مقدما', 'مدفوع مقدمًا', 'prepaid', 'paid'];
function isPrepaidText(v) { return PREPAID_TEXTS.includes(String(v == null ? '' : v).trim().toLowerCase()); }
function truthyFlag(v) { return v === 1 || v === true || ['1', 'true', 'نعم', 'yes'].includes(String(v == null ? '' : v).trim().toLowerCase()); }
/* يعيد {state:'ok'|'missing'|'invalid', cod, prepaid, error} لأي مصدر إدخال. */
function parseCodInput(body) {
  const rawCod = body ? body.cod_amount : undefined;
  const prepaidFlag = truthyFlag(body && body.prepaid) || isPrepaidText(rawCod);
  if (isPrepaidText(rawCod)) return { state: 'ok', cod: 0, prepaid: 1 };
  const hasCod = rawCod !== undefined && rawCod !== null && String(rawCod).trim() !== '';
  if (!hasCod) return prepaidFlag ? { state: 'ok', cod: 0, prepaid: 1 } : { state: 'missing', cod: 0, prepaid: 0 };
  const cod = C.num(rawCod);
  if (!(cod >= 0)) return { state: 'invalid', cod: 0, prepaid: 0, error: 'مبلغ التحصيل غير صالح.' };
  if (prepaidFlag && cod > 0) return { state: 'invalid', cod, prepaid: 1, error: 'لا يجتمع مبلغ تحصيل موجب مع علامة «مدفوع مسبقًا».' };
  if (cod === 0 && !prepaidFlag) return { state: 'invalid', cod: 0, prepaid: 0, error: 'مبلغ التحصيل صفر دون علامة «مدفوع مسبقًا»؛ اكتب المبلغ أو علّم مدفوعًا مسبقًا.' };
  return { state: 'ok', cod, prepaid: prepaidFlag ? 1 : 0 };
}
function resolveCodAmount(body) {
  const parsed = parseCodInput(body || {});
  return parsed.state === 'ok' ? parsed.cod : 0;
}
/* تعديل مبلغ التحصيل بعد طباعة البوليصة أو الإسناد لمندوب: مدير فقط وبسبب
   إلزامي يُحفظ في سجل التدقيق؛ قبل الطباعة والإسناد التعديل حر للمكتب. */
async function codEditGuard(user, raw, newCod, reason) {
  if (newCod === undefined || newCod === null || String(newCod).trim() === '') return null;
  if (C.round2(C.num(newCod)) === C.round2(C.num(raw.cod_amount))) return null;
  const assigned = !!(raw.current_trip_courier_id || await activeTripLink(raw.id));
  if (!raw.labels_printed_at && !assigned) return null;
  if (!user || user.role !== 'manager') return { code: 403, error: 'تعديل مبلغ التحصيل بعد طباعة البوليصة أو الإسناد للمندوب للمدير فقط.' };
  if (!String(reason || '').trim()) return { code: 400, error: 'سبب تعديل مبلغ التحصيل إلزامي بعد طباعة البوليصة أو الإسناد للمندوب.' };
  return null;
}

/* ---------- منع التكرار للبوابات المالية ---------- */
function idempotencyKeyOf(req, body) {
  const raw = (req && req.headers && req.headers['idempotency-key']) || (body && (body.idempotency_key || body.idempotencyKey || body.client_op_id)) || '';
  const key = String(raw).trim();
  return key && key.length <= 200 ? key : '';
}
function requestHash(obj) { return crypto.createHash('sha256').update(JSON.stringify(obj || {})).digest('hex'); }
async function findIdempotent(scope, key) {
  if (!key) return null;
  return DB.get('SELECT * FROM idempotency_keys WHERE scope=? AND idem_key=?', [scope, key]);
}
async function storeIdempotent(scope, key, user, hash, response) {
  if (!key) return;
  await DB.run('INSERT INTO idempotency_keys(scope,idem_key,user_id,request_hash,response_json) VALUES(?,?,?,?,?) ON CONFLICT(scope,idem_key) DO NOTHING',
    [scope, key, user ? user.id : null, hash, JSON.stringify(response)]);
}
/* يعيد true إن أُرسلت استجابة مكررة جاهزة (نفس المفتاح ونفس الطلب)، ويرسل 409 عند اختلاف الطلب. */
async function replayIdempotent(res, scope, key, hash) {
  const prior = await findIdempotent(scope, key);
  if (!prior) return false;
  if (prior.request_hash && hash && prior.request_hash !== hash) {
    err(res, 409, 'مفتاح منع التكرار مستخدم من قبل بطلب مختلف؛ لم يُنفَّذ شيء.');
    return true;
  }
  let stored = {};
  try { stored = JSON.parse(prior.response_json || '{}'); } catch (e) { stored = {}; }
  send(res, 200, { ...stored, ok: true, duplicate: true });
  return true;
}

/* ---------- ترقيم وفلترة من الخادم ---------- */
function parsePagination(url) {
  const page = Math.max(1, Math.floor(Number(url.searchParams.get('page')) || 1));
  const pageSize = Math.min(200, Math.max(1, Math.floor(Number(url.searchParams.get('page_size')) || 50)));
  return { page, pageSize, offset: (page - 1) * pageSize };
}
function pageMeta(total, pg) { return { page: pg.page, page_size: pg.pageSize, total: Number(total), total_pages: Math.max(1, Math.ceil(Number(total) / pg.pageSize)) }; }
/* ترقيم مؤشري (Keyset) بمعرّف آخر صف: ثابت السرعة مهما كبر الجدول، بلا تكلفة OFFSET المتزايدة. */
function parseKeyset(url) {
  const limit = Math.min(200, Math.max(1, Math.floor(Number(url.searchParams.get('limit') || url.searchParams.get('page_size'))) || 50));
  const cursorRaw = url.searchParams.get('cursor');
  const cursor = cursorRaw != null && cursorRaw !== '' && Number.isFinite(Number(cursorRaw)) ? Number(cursorRaw) : null;
  return { limit, cursor };
}
async function keysetQuery(table, whereSql, params, url, idColumn) {
  const ks = parseKeyset(url);
  const idCol = idColumn || 'id';
  const total = Number((await DB.get('SELECT COUNT(*) c FROM ' + table + whereSql, params)).c);
  const cursorSql = ks.cursor != null ? (whereSql ? ' AND ' : ' WHERE ') + idCol + '<?' : '';
  const rows = await DB.all('SELECT * FROM ' + table + whereSql + cursorSql + ' ORDER BY ' + idCol + ' DESC LIMIT ?', [...params, ...(ks.cursor != null ? [ks.cursor] : []), ks.limit + 1]);
  const hasMore = rows.length > ks.limit;
  const pageRows = hasMore ? rows.slice(0, ks.limit) : rows;
  return {
    rows: pageRows, total,
    page_size: ks.limit,
    has_more: hasMore,
    next_cursor: hasMore && pageRows.length ? pageRows[pageRows.length - 1][idCol] : null
  };
}
/* النطاق الافتراضي لقائمة الشحنات: 14 يومًا تقويميًا بتوقيت القاهرة شاملة اليوم الحالي،
   والأرشيف الأقدم بطلب صريح (archive=1). البداية من أول يوم القاهرة قبل 13 يومًا حتى لا تُستبعد شحنات اليوم. */
const RECENT_DAYS = 14;
function recentScope(url) {
  const archive = url.searchParams.get('archive') === '1';
  const today = cairoDayBounds().date;
  const startDate = new Date(today + 'T00:00:00Z');
  startDate.setUTCDate(startDate.getUTCDate() - (RECENT_DAYS - 1));
  const fromSql = cairoDayBounds(startDate.toISOString().slice(0, 10)).startSql;
  return { archive, days: RECENT_DAYS, fromSql };
}
async function courierBreakdownFor(section, orders) {
  let delivery = 0, evasion = 0, pending = 0, deductions = 0, compensation = 0, cash = 0;
  orders.forEach(o => {
    const m = o.money || {};
    cash += C.num(m.actual_collected_amount);
    pending += C.num(m.courier_pending);
    deductions += C.num(m.courier_deduction);
    compensation += C.num(m.compensation);
    if (o.status === 'delivered' || o.status === 'partial') delivery += C.num(m.courier_due);
    if (o.status === 'evasion' && o.evasionApproved) evasion += C.num(m.courier_due);
  });
  const ledgerRows = await DB.all('SELECT id,trip_id,trip_courier_id,amount,reason,order_code,created_by,created_at FROM courier_ledger WHERE courier_user_id=? AND settled_by_trip_courier_id IS NULL AND (trip_courier_id IS NULL OR trip_courier_id<>?) ORDER BY id', [section.courier_user_id, section.id]);
  const ledgerBalance = C.round2(ledgerRows.reduce((s, e) => s + C.num(e.amount), 0));
  const gross = C.round2(delivery + evasion);
  const netService = C.round2(gross - deductions - ledgerBalance);
  return {
    delivery_commissions: C.round2(delivery),
    evasion_commissions: C.round2(evasion),
    pending_evasion_commissions: C.round2(pending),
    gross_service: gross,
    incident_deductions: C.round2(deductions),
    compensation_total: C.round2(compensation),
    ledger_balance: ledgerBalance,
    ledger_entries: ledgerRows.map(e => ({ id: e.id, trip_id: e.trip_id, trip_courier_id: e.trip_courier_id, amount: C.round2(C.num(e.amount)), reason: e.reason || '', order_code: e.order_code || '', created_by: e.created_by || '', created_at: e.created_at })),
    net_service_due: netService,
    cash_collected: C.round2(cash),
    cash_to_remit: C.round2(cash - netService)
  };
}
async function closingForSection(sectionId) {
  const section = await DB.get('SELECT tc.*, u.name courier_name, u.username courier_username FROM trip_couriers tc JOIN users u ON u.id=tc.courier_user_id WHERE tc.id=?', [sectionId]);
  if (!section) return null;
  const trip = await DB.get('SELECT * FROM trips WHERE id=?', [section.trip_id]);
  const orders = await tripCourierOrders(section.id);
  const open = await DB.get('SELECT COALESCE(SUM(amount),0) s FROM courier_ledger WHERE courier_user_id=? AND settled_by_trip_courier_id IS NULL AND (trip_courier_id IS NULL OR trip_courier_id<>?)', [section.courier_user_id, section.id]);
  const r = C.tripClosing(orders, { openingCourierBalance: C.round2(Number(open.s)) });
  let cash = 0, due = 0, pending = 0, earned = 0, deductions = 0;
  orders.forEach(o => { const m = o.money; cash += m.actual_collected_amount; due += m.courier_due; pending += m.courier_pending; earned += m.company_earned; deductions += m.courier_deduction || 0; });
  r.cashCollected = C.round2(cash); r.courierGrossDue = C.round2(due); r.courierDeductions = C.round2(deductions);
  r.courierDue = C.round2(due - deductions); r.courierPending = C.round2(pending); r.companyEarned = C.round2(earned);
  r.courierRemitBeforeBalance = C.round2(cash - r.courierDue); r.courierRemitToOffice = C.round2(r.courierRemitBeforeBalance + r.openingCourierBalance);
  r.courier_breakdown = await courierBreakdownFor(section, orders);
  // تجميع الرواسل من مال الخادم نفسه (بعد إعدادات التهرب/المرتجع) لا من حساب الأساس،
  // حتى تطابق معاينة التقفيلة كشف الراسل والمعادلة المحاسبية تمامًا.
  const bySender = {};
  orders.forEach(o => {
    const key = o.merchant_id || 'غير محدد';
    if (!bySender[key]) bySender[key] = { sender: key, orders: 0, cod: 0, collected: 0, officeCharged: 0, merchantNet: 0 };
    const s = bySender[key]; const m = o.money;
    s.orders += 1;
    s.cod = C.round2(s.cod + m.cod_amount);
    s.collected = C.round2(s.collected + m.actual_collected_amount);
    s.officeCharged = C.round2(s.officeCharged + m.office_charged);
    s.merchantNet = C.round2(s.merchantNet + m.merchant_net);
  });
  r.bySender = Object.values(bySender);
  r.trip = trip;
  r.trip_courier = section;
  r.section = section;
  r.orders = orders;
  return r;
}
function aggregateSectionClosings(sections) {
  const numeric = ['openingCourierBalance', 'cashToCollect', 'courierFees', 'companyProfit', 'merchantDeductions', 'merchantNet', 'cashCollected', 'courierGrossDue', 'courierDeductions', 'courierDue', 'courierPending', 'companyEarned', 'courierRemitBeforeBalance', 'courierRemitToOffice'];
  const out = {};
  numeric.forEach(f => { out[f] = C.round2(sections.reduce((a, s) => a + C.num(s[f]), 0)); });
  const bySender = {};
  sections.forEach(s => (s.bySender || []).forEach(r => {
    const key = r.sender;
    if (!bySender[key]) bySender[key] = { sender: key, orders: 0, cod: 0, collected: 0, officeCharged: 0, merchantNet: 0 };
    const t = bySender[key];
    t.orders += Number(r.orders || 0);
    t.cod = C.round2(t.cod + C.num(r.cod));
    t.collected = C.round2(t.collected + C.num(r.collected));
    t.officeCharged = C.round2(t.officeCharged + C.num(r.officeCharged));
    t.merchantNet = C.round2(t.merchantNet + C.num(r.merchantNet));
  }));
  out.bySender = Object.values(bySender);
  const bFields = ['delivery_commissions', 'evasion_commissions', 'pending_evasion_commissions', 'gross_service', 'incident_deductions', 'compensation_total', 'ledger_balance', 'net_service_due', 'cash_collected', 'cash_to_remit'];
  const breakdown = {};
  bFields.forEach(f => { breakdown[f] = C.round2(sections.reduce((a, s) => a + C.num((s.courier_breakdown || {})[f]), 0)); });
  const ledgerById = new Map();
  sections.forEach(s => ((s.courier_breakdown || {}).ledger_entries || []).forEach(e => ledgerById.set(e.id, e)));
  breakdown.ledger_entries = [...ledgerById.values()];
  out.courier_breakdown = breakdown;
  out.pendingEvasions = sections.flatMap(s => s.pendingEvasions || []);
  out.parcelsMissing = sections.flatMap(s => s.parcelsMissing || []);
  return out;
}
async function closingFor(tripId) {
  const trip = await DB.get('SELECT * FROM trips WHERE id=?', [tripId]);
  if (!trip) return null;
  const sectionRows = await DB.all('SELECT id FROM trip_couriers WHERE trip_id=? ORDER BY id', [tripId]);
  const sectionClosings = [];
  for (const s of sectionRows) sectionClosings.push(await closingForSection(s.id));
  const aggregate = aggregateSectionClosings(sectionClosings);
  aggregate.trip = trip;
  aggregate.orders = sectionClosings.flatMap(s => s.orders);
  aggregate.sections = sectionClosings.map(s => {
    const { orders, ...summary } = s;
    return { trip_courier: s.trip_courier, courier_user_id: s.trip_courier.courier_user_id, courier_name: s.trip_courier.courier_name || '', summary, orders };
  });
  return aggregate;
}
/* يومية لوحة المؤشرات: تجميعات SQL خفيفة بحدود يوم Africa/Cairo (الطوابع مخزنة UTC). */
async function dailyDashboard(dateInput) {
  const b = cairoDayBounds(dateInput || undefined);
  const range = [b.startSql, b.endSql];
  const [created, byStatus, tripsCreated, tripsClosed, ledger, statements, evasionCreated, evasionPending, warehousePending] = await Promise.all([
    DB.get('SELECT COUNT(*) c, COALESCE(SUM(cod_amount),0) cod, COALESCE(SUM(actual_collected_amount),0) collected FROM orders WHERE created_at>=? AND created_at<?', range),
    DB.all('SELECT status, COUNT(*) c FROM orders WHERE created_at>=? AND created_at<? GROUP BY status', range),
    DB.get('SELECT COUNT(*) c FROM trips WHERE created_at>=? AND created_at<?', range),
    DB.get("SELECT COUNT(*) c, COALESCE(SUM(cash_received),0) cash, COALESCE(SUM(cash_shortage),0) shortage FROM trip_couriers WHERE closed_at>=? AND closed_at<? AND closed_at<>''", range),
    DB.get('SELECT COUNT(*) c, COALESCE(SUM(amount),0) amount FROM courier_ledger WHERE created_at>=? AND created_at<?', range),
    DB.get('SELECT COUNT(*) c, COALESCE(SUM(period_net),0) net FROM merchant_statements WHERE created_at>=? AND created_at<?', range),
    DB.get('SELECT COUNT(*) c FROM evasion_requests WHERE created_at>=? AND created_at<?', range),
    DB.get("SELECT COUNT(*) c FROM evasion_requests WHERE status='pending'"),
    DB.get('SELECT COUNT(*) c FROM orders WHERE ' + WAREHOUSE_PENDING_SQL)
  ]);
  const statusCounts = {};
  byStatus.forEach(r => { statusCounts[r.status] = Number(r.c); });
  return {
    timezone: b.timezone, date: b.date, bounds: { start_utc: b.startUtc, end_utc: b.endUtc },
    orders_created: Number(created.c), cod_total: C.round2(Number(created.cod)), collected_total: C.round2(Number(created.collected)),
    orders_by_status: statusCounts,
    trips_created: Number(tripsCreated.c), trips_closed: Number(tripsClosed.c),
    cash_received_total: C.round2(Number(tripsClosed.cash)), cash_shortage_total: C.round2(Number(tripsClosed.shortage)),
    ledger_entries: Number(ledger.c), ledger_amount_total: C.round2(Number(ledger.amount)),
    statements_created: Number(statements.c), statements_net_total: C.round2(Number(statements.net)),
    evasion_created: Number(evasionCreated.c), evasion_pending: Number(evasionPending.c),
    warehouse_pending: Number(warehousePending.c)
  };
}
/* ضغط استجابات API: gzip عند قبول العميل، فيقل حجم القوائم الكبيرة على شبكات الهاتف. */
function send(res, code, obj) {
  const b = JSON.stringify(obj);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Vary': 'Accept-Encoding' };
  if (res._acceptGzip && Buffer.byteLength(b) > 1024) {
    const gz = require('node:zlib').gzipSync(Buffer.from(b, 'utf8'));
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = gz.length;
    res.writeHead(code, headers);
    return res.end(gz);
  }
  headers['Content-Length'] = Buffer.byteLength(b);
  res.writeHead(code, headers);
  res.end(b);
}
function err(res, code, msg) { send(res, code, { ok: false, error: msg }); }
function readBody(req) { return new Promise((resolve, reject) => { let d = ''; req.on('data', c => { d += c; if (d.length > 12e6) reject(new Error('too large')); }); req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } }); }); }
function sessionToken(req) {
  const m = String(req.headers.cookie || '').match(/sid=([a-f0-9]+)/);
  return m ? m[1] : '';
}
function isHttpsRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https' || !!(req.socket && req.socket.encrypted);
}
/* كوكي دائم بعمر جلسة الخادم نفسه: كوكي بلا Max-Age يسقطه متصفح الهاتف عند إغلاق التبويب. */
function sessionCookie(req, token, role) {
  const maxAge = sessionHours(role) * 3600;
  return 'sid=' + token + '; HttpOnly; Path=/; SameSite=Lax; Max-Age=' + maxAge + (isHttpsRequest(req) ? '; Secure' : '');
}
async function sessionUser(req, res) {
  const token = sessionToken(req); if (!token) return null;
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const s = await DB.get('SELECT * FROM sessions WHERE token_hash=? AND expires_at>?', [hash, nowIso()]);
  if (!s) return null;
  const user = await DB.get('SELECT id,username,phone,name,role FROM users WHERE id=? AND active=1', [s.user_id]);
  if (!user) return null;
  /* تجديد منزلق: نشاط المستخدم قبل منتصف العمر يمدّ الجلسة والكوكي، فلا تنقطع أثناء العمل. */
  const durationMs = sessionHours(user.role) * 3600000;
  const remainingMs = Date.parse(s.expires_at) - Date.now();
  if (Number.isFinite(remainingMs) && remainingMs < durationMs / 2) {
    const expires = new Date(Date.now() + durationMs).toISOString();
    const upd = await DB.run('UPDATE sessions SET expires_at=? WHERE token_hash=? AND expires_at>?', [expires, hash, nowIso()]);
    if (!upd.changes) return null;
    if (res && !res.headersSent) res.setHeader('Set-Cookie', sessionCookie(req, token, user.role));
  }
  return user;
}
function requireRole(res, user, roles) { if (!user) { err(res, 401, 'سجل الدخول أولًا.'); return false; } if (!roles.includes(user.role)) { err(res, 403, 'صلاحية غير كافية لهذا الإجراء.'); return false; } return true; }
function sessionHours(role) { return role === 'courier' ? 24 : 12; }

async function loginBlocked(ip) {
  const r = await DB.get('SELECT * FROM login_attempts WHERE ip=?', [ip]);
  return r && r.blocked_until && r.blocked_until > nowIso() ? r : null;
}
async function recordLoginFailure(ip) {
  const r = await DB.get('SELECT * FROM login_attempts WHERE ip=?', [ip]);
  const failures = (r ? Number(r.failures) : 0) + 1;
  const blocked = failures >= LOGIN_MAX_FAILURES ? new Date(Date.now() + LOGIN_BLOCK_MINUTES * 60000).toISOString() : '';
  await DB.run('INSERT INTO login_attempts(ip,failures,window_started_at,blocked_until,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(ip) DO UPDATE SET failures=excluded.failures, blocked_until=excluded.blocked_until, updated_at=excluded.updated_at',
    [ip, failures, r ? r.window_started_at : nowIso(), blocked, nowIso()]);
  return blocked;
}
async function clearLoginFailures(ip) { await DB.run('DELETE FROM login_attempts WHERE ip=?', [ip]); }

/* ---------- الرحلة المجمعة وأقسام المناديب ----------
   trips رحلة مجمعة تضم كل المناديب؛ trip_couriers قسم كل مندوب وتقفيلته المستقلة.
   الإسناد والتقفيلة والتهرب والمزامنة تعمل على القسم، وإجماليات الرحلة مجموع أقسامها. */
async function getTripCourier(id) {
  if (!Number(id)) return null;
  return await DB.get('SELECT tc.*, u.name courier_name, u.username courier_username FROM trip_couriers tc JOIN users u ON u.id=tc.courier_user_id WHERE tc.id=?', [Number(id)]);
}
async function tripSections(tripId) {
  return await DB.all('SELECT tc.*, u.name courier_name, u.username courier_username FROM trip_couriers tc JOIN users u ON u.id=tc.courier_user_id WHERE tc.trip_id=? ORDER BY tc.id', [tripId]);
}
async function sectionForCourier(tripId, courierUserId) {
  return await DB.get('SELECT tc.*, u.name courier_name, u.username courier_username FROM trip_couriers tc JOIN users u ON u.id=tc.courier_user_id WHERE tc.trip_id=? AND tc.courier_user_id=?', [tripId, courierUserId]);
}
async function pendingExceptionSection(courierUserId, exceptSectionId) {
  return await DB.get(`SELECT tc.* FROM trip_couriers tc JOIN trips t ON t.id=tc.trip_id
    WHERE tc.courier_user_id=? AND t.status='closed' AND tc.status<>'closed' AND tc.id<>? ORDER BY tc.id LIMIT 1`, [courierUserId, exceptSectionId || 0]);
}
async function ensureTripCourier(tripId, courierUserId) {
  const trip = await DB.get('SELECT * FROM trips WHERE id=?', [tripId]);
  if (!trip) return { error: 'رحلة غير موجودة.' };
  if (trip.status !== 'active') return { error: 'الرحلة المجمعة مقفولة؛ الموجة الثانية رحلة جديدة.' };
  const courier = await DB.get("SELECT id,name,username FROM users WHERE id=? AND role='courier' AND active=1", [courierUserId]);
  if (!courier) return { error: 'المندوب غير موجود أو غير مفعّل.' };
  const existing = await sectionForCourier(tripId, courierUserId);
  if (existing) {
    if (existing.status === 'closed') return { error: 'قسم المندوب مقفول في هذه الرحلة؛ الإسناد الجديد في رحلة جديدة.' };
    return { section: existing };
  }
  const pending = await pendingExceptionSection(courierUserId, 0);
  if (pending) return { error: 'المندوب لديه عهدة معلقة في رحلة مقفولة استثنائيًا؛ لا إسناد جديد حتى يقفل قسمه.' };
  const inserted = await DB.run('INSERT INTO trip_couriers(trip_id,courier_user_id,status,external_ref) VALUES(?,?,?,?)', [tripId, courierUserId, 'active', '']);
  const sectionId = inserted.id || (await sectionForCourier(tripId, courierUserId)).id;
  await DB.run('UPDATE trip_couriers SET external_ref=? WHERE id=?', [tripCourierExternalRef(tripId, sectionId), sectionId]);
  return { section: await getTripCourier(sectionId) };
}
async function resolveTripCourier(trip, body, user, opts) {
  const b = body || {};
  const o = opts || {};
  if (b.trip_courier_id) {
    const s = await getTripCourier(b.trip_courier_id);
    if (!s || Number(s.trip_id) !== Number(trip.id)) return { error: 'قسم المندوب لا يخص هذه الرحلة.' };
    return { section: s };
  }
  if (b.courier_user_id) {
    const s = await sectionForCourier(trip.id, Number(b.courier_user_id));
    if (s) return { section: s };
    if (o.create) return await ensureTripCourier(trip.id, Number(b.courier_user_id));
    return { error: 'لا يوجد قسم لهذا المندوب في الرحلة.' };
  }
  if (user && user.role === 'courier') {
    const s = await sectionForCourier(trip.id, user.id);
    return s ? { section: s } : { error: 'لا يوجد قسم لك في هذه الرحلة.' };
  }
  const sections = await tripSections(trip.id);
  if (sections.length === 1) return { section: sections[0] };
  const open = sections.filter(s => s.status !== 'closed');
  if (open.length === 1) return { section: open[0] };
  if (!sections.length && trip.courier_user_id && o.create) return await ensureTripCourier(trip.id, trip.courier_user_id);
  return { error: 'اختر المندوب صاحب القسم داخل الرحلة المجمعة.' };
}
async function maybeCloseAggregateTrip(tripId, closedBy) {
  const open = await DB.get("SELECT COUNT(*) c FROM trip_couriers WHERE trip_id=? AND status<>'closed'", [tripId]);
  if (Number(open.c)) return false;
  await DB.run("UPDATE trips SET status='closed', closed_at=CASE WHEN closed_at='' OR closed_at IS NULL THEN ? ELSE closed_at END, closed_by=CASE WHEN closed_by='' OR closed_by IS NULL THEN ? ELSE closed_by END WHERE id=?", [nowIso(), closedBy || '', tripId]);
  return true;
}
async function activeTripLink(orderId) {
  return await DB.get(`SELECT tr.id, tr.id trip_id, tr.trip_code, tr.title, tr.trip_date, tr.status trip_status,
      t.id trip_order_id, t.trip_courier_id, t.result_status, tc.status, tc.status section_status, tc.courier_user_id, tc.locked_at
    FROM trip_orders t JOIN trips tr ON tr.id=t.trip_id JOIN trip_couriers tc ON tc.id=t.trip_courier_id
    WHERE t.order_id=? AND tc.status IN ('active','awaiting_close') AND COALESCE(t.result_status,'')<>'transferred_out' ORDER BY t.id DESC LIMIT 1`, [orderId]);
}
async function latestTripLink(orderId) {
  return await DB.get(`SELECT tr.id, tr.id trip_id, tr.trip_code, tr.title, tr.trip_date, tr.status trip_status,
      t.id trip_order_id, t.trip_courier_id, t.result_status, tc.status, tc.status section_status, tc.courier_user_id, tc.locked_at
    FROM trip_orders t JOIN trips tr ON tr.id=t.trip_id JOIN trip_couriers tc ON tc.id=t.trip_courier_id
    WHERE t.order_id=? AND COALESCE(t.result_status,'')<>'transferred_out' ORDER BY t.id DESC LIMIT 1`, [orderId]);
}
async function assignOrder(tid, oid) { return (await assignOrdersBatch(tid, [oid])).assigned === 1; }
/* بوليصة لكل قطعة تحمل code-i؛ المسح يطبّع اللاحقة لكود الشحنة الأساسي.
   التطابق التام أولًا حتى لا تُبتلع أكواد أساسية تنتهي برقم. */
async function findOrderByScannedCode(code) {
  const scanned = C.normalizeScanInput(String(code || '').trim()).trim();
  const exact = await DB.get('SELECT * FROM orders WHERE code=?', [scanned]);
  if (exact) return exact;
  /* عند تكرار تاريخي للباركود الخارجي تُفضَّل الشحنة النشطة حتى لا يلتبس المسح. */
  const external = await DB.get("SELECT * FROM orders WHERE external_ref=? AND external_ref<>'' ORDER BY CASE WHEN " + ACTIVE_BARCODE_SQL + ' THEN 0 ELSE 1 END, id DESC LIMIT 1', [scanned]);
  if (external) return external;
  const m = scanned.match(/^(.*)-(\d+)$/);
  if (!m) return null;
  const base = await DB.get("SELECT * FROM orders WHERE code=? OR (external_ref=? AND external_ref<>'')", [m[1], m[1]]);
  if (!base) return null;
  const idx = Number(m[2]);
  return idx >= 1 && idx <= Math.max(1, Number(base.pieces_count) || 1) ? base : null;
}
async function ordersByScannedCodes(codes) {
  const map = new Map();
  const list = [...new Set((codes || []).map(c => C.normalizeScanInput(String(c).trim()).trim()).filter(Boolean))];
  for (let i = 0; i < list.length; i += 400) {
    const chunk = list.slice(i, i + 400);
    (await DB.all('SELECT * FROM orders WHERE code IN (' + placeholders(chunk.length) + ')', chunk)).forEach(r => map.set(String(r.code), r));
    (await DB.all("SELECT * FROM orders WHERE external_ref IN (" + placeholders(chunk.length) + ") AND external_ref<>'' ORDER BY CASE WHEN " + ACTIVE_BARCODE_SQL + ' THEN 0 ELSE 1 END, id DESC', chunk)).forEach(r => { if (!map.has(String(r.external_ref))) map.set(String(r.external_ref), r); });
  }
  const missing = list.filter(c => !map.has(c));
  const bases = [...new Set(missing.map(c => (c.match(/^(.*)-(\d+)$/) || [])[1]).filter(Boolean))];
  if (bases.length) {
    const baseRows = await DB.all("SELECT * FROM orders WHERE code IN (" + placeholders(bases.length) + ") OR (external_ref IN (" + placeholders(bases.length) + ") AND external_ref<>'')", [...bases, ...bases]);
    const byBase = new Map();
    baseRows.forEach(r => { byBase.set(String(r.code), r); if (r.external_ref) byBase.set(String(r.external_ref), r); });
    for (const c of missing) {
      const m = c.match(/^(.*)-(\d+)$/);
      const base = m && byBase.get(m[1]);
      if (base && Number(m[2]) >= 1 && Number(m[2]) <= Math.max(1, Number(base.pieces_count) || 1)) map.set(c, base);
    }
  }
  return map;
}
/* تتبع القطع: كل قطعة تُمسح في مرحلتها (intake استلام أول، return رجوع، assign إسناد).
   الكود الأساسي لشحنة متعددة القطع لا يكفي؛ المسح يكون code-i لكل قطعة. */
function piecesTotalOf(o) { return Math.max(1, Number(o && o.pieces_count) || 1); }
function scannedPieceIndex(code, order) {
  if (!order) return null;
  const c = C.normalizeScanInput(String(code || '').trim()).trim();
  if (c === order.code || (order.external_ref && c === order.external_ref)) return piecesTotalOf(order) > 1 ? null : 1;
  /* لاحقة قطعة على الباركود الخارجي لا تُحتسب قطعة؛ عدّ القطع بملصقاتها الداخلية فقط. */
  const m = c.match(/^(.*)-(\d+)$/);
  if (!m || m[1] !== order.code) return null;
  const idx = Number(m[2]);
  return idx >= 1 && idx <= piecesTotalOf(order) ? idx : null;
}
async function pieceScanCount(orderId, stage) {
  const r = await DB.get('SELECT COUNT(*) c FROM piece_scans WHERE order_id=? AND stage=?', [orderId, stage]);
  return Number(r && r.c) || 0;
}
async function recordPieceScans(order, stage, indexes, userId) {
  const total = piecesTotalOf(order);
  const valid = [...new Set((indexes || []).map(Number))].filter(idx => idx >= 1 && idx <= total);
  for (const idx of valid) {
    await DB.run('INSERT INTO piece_scans(order_id,piece_index,stage,user_id) VALUES(?,?,?,?) ON CONFLICT DO NOTHING', [order.id, idx, stage, userId || null]);
  }
  /* مسح فعلي فقط يحدّث آخر مسح ويزيل «مش لاقيه»؛ فحص التقدم بلا قطع لا يُعد مسحًا. */
  if (valid.length) await noteOrderScanById(order, stage, userId);
  /* نقل العهدة: قطع المندوب الطالب وحده تُحسب؛ مسح مندوب آخر لا يكمل طلبه. */
  const count = stage === 'transfer' && userId
    ? Number((await DB.get('SELECT COUNT(*) c FROM piece_scans WHERE order_id=? AND stage=? AND user_id=?', [order.id, stage, userId]) || {}).c) || 0
    : await pieceScanCount(order.id, stage);
  return { count, total, complete: count >= total };
}
async function recordAllPieceScans(order, stage, userId) {
  return recordPieceScans(order, stage, Array.from({ length: piecesTotalOf(order) }, (_, i) => i + 1), userId);
}
async function clearPieceScans(orderId, stages) {
  await DB.run('DELETE FROM piece_scans WHERE order_id=? AND stage IN (' + placeholders(stages.length) + ')', [orderId, ...stages]);
}
function pieceProgressMessage(progress) {
  return 'اتستلم ' + progress.count + ' من ' + progress.total + ' — ناقص قطعة؛ الشحنة لم تكتمل بعد.';
}
async function pieceScanIndexes(orderId, stage) {
  const rows = await DB.all('SELECT piece_index FROM piece_scans WHERE order_id=? AND stage=? ORDER BY piece_index', [orderId, stage]);
  return rows.map(r => Number(r.piece_index));
}
function missingPieceIndexes(order, scanned) {
  const have = new Set(scanned || []);
  const missing = [];
  for (let i = 1; i <= piecesTotalOf(order); i++) if (!have.has(i)) missing.push(i);
  return missing;
}
/* سبب رفض إسناد شحنة واحدة؛ null يعني قابلة للإسناد.
   الإسناد من المخزن فقط: جاهزة للتوزيع أو مؤجلة بالمخزن لإعادة التوزيع. */
function assignRejection(o, hasActiveLink) {
  if (!o) return 'شحنة غير موجودة في النظام.';
  if (o.needs_review) return 'الشحنة محتاجة مراجعة مبلغ التحصيل قبل الإسناد؛ اكتب المبلغ أو علّمها مدفوعًا مسبقًا من شاشة الشحنات.';
  if (o.not_found) return 'الشحنة معلّمة «مش لاقيه» بالمخزن؛ امسحها فعليًا أولًا حتى تزول العلامة ثم أسندها.';
  if (o.settled || o.statement_id) return 'الشحنة مُسوّاة في كشف راسل مغلق ولا تُسند من جديد.';
  if (hasActiveLink) return 'الشحنة مسندة لرحلة نشطة بالفعل.';
  if (o.custody_status === 'awaiting_pickup') return 'الشحنة بانتظار الاستلام من الراسل؛ استلمها بالمخزن أولًا ثم أسندها.';
  if (o.custody_status === 'with_courier') return 'عهدة الشحنة مع مندوب حاليًا ولا تُسند قبل عودتها للمخزن.';
  if (o.custody_status === 'warehouse_return_final' || o.custody_status === 'warehouse_return') return 'الشحنة مرتجع نهائي بالمخزن بانتظار الراسل ولا تُسند.';
  if (o.custody_status === 'closed') return 'الشحنة مقفولة ولا تُسند.';
  if (o.custody_status !== 'warehouse_ready' && o.custody_status !== 'warehouse_postponed') return 'عهدة الشحنة الحالية لا تقبل الإسناد: ' + (CUSTODY_LABELS[o.custody_status] || o.custody_status) + '.';
  if (['delivered', 'partial', 'evasion', 'cancelled', 'returned', 'lost', 'damaged'].includes(o.status)) return 'حالة الشحنة (' + o.status + ') لا تقبل الإسناد.';
  return null;
}
/* إسناد دفعي: قراءات مجمعة ثم إدخال وتحديث مجمعان، مع سبب رفض صريح لكل شحنة مرفوضة.
   يعيد {assigned, rejected:[{id, code, reason}]} ويحدّث current_trip_id عند الإسناد. */
async function assignOrdersBatch(tid, orderIds, courierUserId) {
  const ids = [...new Set((orderIds || []).map(Number).filter(n => Number.isFinite(n) && n > 0))];
  const trip = await DB.get('SELECT * FROM trips WHERE id=?', [tid]);
  if (!trip) return { assigned: 0, rejected: ids.map(id => ({ id, code: '', reason: 'رحلة غير موجودة.' })) };
  if (trip.status !== 'active') return { assigned: 0, rejected: ids.map(id => ({ id, code: '', reason: 'الرحلة المجمعة مقفولة؛ الموجة الثانية رحلة جديدة.' })) };
  const resolved = await resolveTripCourier(trip, { courier_user_id: courierUserId }, null, { create: true });
  if (resolved.error) return { assigned: 0, rejected: ids.map(id => ({ id, code: '', reason: resolved.error })) };
  const section = resolved.section;
  if (section.status === 'closed') return { assigned: 0, trip_courier_id: section.id, rejected: ids.map(id => ({ id, code: '', reason: 'قسم المندوب مقفول؛ الإسناد الجديد في رحلة جديدة.' })) };
  if (section.status !== 'active') return { assigned: 0, trip_courier_id: section.id, rejected: ids.map(id => ({ id, code: '', reason: 'قسم المندوب بانتظار التقفيلة ومجمد عن الإسناد.' })) };
  const pending = await pendingExceptionSection(section.courier_user_id, section.id);
  if (pending) return { assigned: 0, trip_courier_id: section.id, rejected: ids.map(id => ({ id, code: '', reason: 'المندوب لديه عهدة معلقة في رحلة مقفولة استثنائيًا؛ لا إسناد جديد حتى يقفل قسمه.' })) };
  const shortages = await openParcelShortagesForCourier(section.courier_user_id);
  if (shortages.length) return { assigned: 0, trip_courier_id: section.id, rejected: ids.map(id => ({ id, code: '', reason: parcelShortageMessage(shortages) })) };
  if (!ids.length) return { assigned: 0, trip_courier_id: section.id, rejected: [] };
  const active = new Set();
  const activeCourierByOrder = new Map();
  const maxAttempt = new Map();
  const byId = new Map();
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    (await DB.all("SELECT t.order_id, tc.courier_user_id, u.name courier_name FROM trip_orders t JOIN trip_couriers tc ON tc.id=t.trip_courier_id LEFT JOIN users u ON u.id=tc.courier_user_id WHERE t.order_id IN (" + placeholders(chunk.length) + ") AND tc.status IN ('active','awaiting_close') AND COALESCE(t.result_status,'')<>'transferred_out'", chunk))
      .forEach(r => { active.add(r.order_id); activeCourierByOrder.set(r.order_id, r); });
    (await DB.all("SELECT order_id, MAX(attempt_no) m FROM trip_orders WHERE COALESCE(result_status,'')<>'transferred_out' AND order_id IN (" + placeholders(chunk.length) + ') GROUP BY order_id', chunk))
      .forEach(r => maxAttempt.set(r.order_id, Number(r.m) || 0));
    (await DB.all('SELECT * FROM orders WHERE id IN (' + placeholders(chunk.length) + ')', chunk))
      .forEach(r => byId.set(r.id, r));
  }
  const toAssign = [];
  const rejected = [];
  /* الإسناد الجماعي للشحنات كاملة القطع المستلمة فقط: عدّ مسح الاستلام/الرجوع يجب أن يكتمل. */
  const pieceReceived = new Map();
  const multiIds = ids.filter(oid => byId.get(oid) && piecesTotalOf(byId.get(oid)) > 1);
  for (let i = 0; i < multiIds.length; i += 400) {
    const chunk = multiIds.slice(i, i + 400);
    (await DB.all("SELECT order_id, COUNT(DISTINCT piece_index) c FROM piece_scans WHERE stage IN ('intake','return') AND order_id IN (" + placeholders(chunk.length) + ') GROUP BY order_id', chunk))
      .forEach(r => pieceReceived.set(r.order_id, Number(r.c) || 0));
  }
  for (const oid of ids) {
    const o = byId.get(oid);
    let reason = assignRejection(o, active.has(oid));
    if (reason && active.has(oid)) {
      const cur = activeCourierByOrder.get(oid);
      reason = Number(cur && cur.courier_user_id) === Number(section.courier_user_id)
        ? 'الأوردر ده متسجل مع المندوب ' + (cur.courier_name || '') + ' بالفعل.'
        : 'الأوردر ده متسجل مع المندوب ' + ((cur && cur.courier_name) || '') + '؛ النقل لمندوب آخر يحتاج تأكيد نقل صريحًا.';
    }
    if (!reason && o && piecesTotalOf(o) > 1 && (pieceReceived.get(oid) || 0) < piecesTotalOf(o)) {
      reason = 'قطع الشحنة ناقصة الاستلام بالمخزن (اتستلم ' + (pieceReceived.get(oid) || 0) + ' من ' + piecesTotalOf(o) + ')؛ امسح كل قطعة أولًا.';
    }
    if (reason) rejected.push({ id: oid, code: o ? o.code : '', reason });
    else toAssign.push(oid);
  }
  if (toAssign.length) {
    await bulkInsert('trip_orders', ['trip_id', 'trip_courier_id', 'order_id', 'attempt_no'], toAssign.map(oid => [tid, section.id, oid, (maxAttempt.get(oid) || 0) + 1]));
    for (let i = 0; i < toAssign.length; i += 400) {
      const chunk = toAssign.slice(i, i + 400);
      await DB.run("UPDATE orders SET status='withCourier', warehouse_received=0, custody_status='with_courier', custody_since=?, current_trip_id=?, current_trip_courier_id=?, warehouse_location_id=NULL, custody_conflict_courier_user_id=NULL, custody_conflict_at='', custody_conflict_by='', custody_conflict_reason='', version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id IN (" + placeholders(chunk.length) + ") AND settled=0", [custodySqlStamp(), tid, section.id, ...chunk]);
      /* دورة عهدة جديدة: مسح الرجوع والإسناد القادمان يبدآن من الصفر بعد الإسناد. */
      await DB.run("DELETE FROM piece_scans WHERE stage IN ('intake','return','assign') AND order_id IN (" + placeholders(chunk.length) + ')', chunk);
    }
  }
  return { assigned: toAssign.length, trip_courier_id: section.id, courier_user_id: section.courier_user_id, rejected };
}
/* سحب إسناد: ما دامت الرحلة نشطة والشحنة لم تُسلَّم بعد؛ تعود الشحنة لعهدة المخزن
   ويُصفَّر current_trip_id. الرابط غير المنفَّذ يُحذف حتى لا يُحتسب محاولة. */
async function unassignOrdersBatch(tid, orderIds, body) {
  const ids = [...new Set((orderIds || []).map(Number).filter(n => Number.isFinite(n) && n > 0))];
  const trip = await DB.get('SELECT * FROM trips WHERE id=?', [tid]);
  if (!trip) return { unassigned: 0, rejected: ids.map(id => ({ id, code: '', reason: 'رحلة غير موجودة.' })) };
  if (trip.status !== 'active') return { unassigned: 0, rejected: ids.map(id => ({ id, code: '', reason: 'السحب من رحلة مجمعة نشطة فقط؛ الرحلة مقفولة.' })) };
  const rejected = [];
  const done = [];
  for (const oid of ids) {
    const o = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
    if (!o) { rejected.push({ id: oid, code: '', reason: 'شحنة غير موجودة.' }); continue; }
    const link = await DB.get("SELECT t.*, tc.status section_status FROM trip_orders t JOIN trip_couriers tc ON tc.id=t.trip_courier_id WHERE t.trip_id=? AND t.order_id=? AND COALESCE(t.result_status,'')<>'transferred_out' ORDER BY t.id DESC LIMIT 1", [tid, oid]);
    if (!link) { rejected.push({ id: oid, code: o.code, reason: 'الشحنة ليست في هذه الرحلة.' }); continue; }
    if (body && body.trip_courier_id && Number(body.trip_courier_id) !== Number(link.trip_courier_id)) { rejected.push({ id: oid, code: o.code, reason: 'الشحنة في قسم مندوب آخر داخل الرحلة.' }); continue; }
    if (link.section_status !== 'active') { rejected.push({ id: oid, code: o.code, reason: 'قسم المندوب مجمد/مقفول ولا يقبل السحب.' }); continue; }
    if (o.settled || o.statement_id) { rejected.push({ id: oid, code: o.code, reason: 'الشحنة مُسوّاة ماليًا ولا تُسحب.' }); continue; }
    if (o.status !== 'withCourier') { rejected.push({ id: oid, code: o.code, reason: 'الشحنة نفّذت حركة بالفعل (' + o.status + ') ولا تُسحب؛ أكمل دورة القسم والتقفيلة.' }); continue; }
    const backToPostponed = Number(o.postpone_count) > 0;
    /* السحب يعيد الطرد للمخزن كاملًا: قطع الاستلام مكتملة، ومسح الإسناد يبدأ من جديد. */
    await recordAllPieceScans(o, 'intake', null);
    await clearPieceScans(oid, ['assign']);
    await DB.run('DELETE FROM trip_orders WHERE id=?', [link.id]);
    const backCustody = backToPostponed ? 'warehouse_postponed' : 'warehouse_ready';
    const backLocation = await defaultWarehouseLocation(o, backCustody);
    await DB.run('UPDATE orders SET status=?, custody_status=?, custody_since=?, current_trip_id=NULL, current_trip_courier_id=NULL, warehouse_location_id=?, custody_conflict_courier_user_id=NULL, custody_conflict_at=\'\', custody_conflict_by=\'\', custody_conflict_reason=\'\', version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
      [backToPostponed ? 'postponed' : 'new', backCustody, custodySqlStamp(), backLocation ? backLocation.id : null, oid]);
    done.push(oid);
  }
  return { unassigned: done.length, rejected };
}
/* استلام المخزن الفعلي يلغي أي نقل معلّق للطرد: الطرد وصل المخزن فلا نقل بعده. */
async function rejectPendingTransfersOnWarehouse(orderIds, actorId) {
  for (const orderId of orderIds || []) {
    await DB.run("UPDATE custody_transfer_requests SET status='rejected', decided_by=?, decided_at=?, decision_reason='وصل الطرد المخزن فأُلغي النقل المعلّق' WHERE order_id=? AND status='pending'", [actorId || null, nowIso(), orderId]);
  }
}
/* نقل عهدة شحنة غير مسلّمة بين مندوبين داخل نفس الرحلة المجمعة: سطر الأول يُغلق
   transferred_out وسطر الثاني يصبح المسؤول عن الكاش والمرتجع وحده. */
async function transferCustodyTx(user, orderId, toCourierUserId, note) {
  const fail = (msg, code) => { const e = new Error(msg); e.custodyCode = code || 400; throw e; };
  const o = await DB.get('SELECT * FROM orders WHERE id=?', [orderId]);
  if (!o) return { error: 'شحنة غير موجودة.', code: 404 };
  if (o.settled || o.statement_id) return { error: 'الشحنة مُسوّاة ماليًا ولا تُنقل عهدتها.', code: 400 };
  if (o.custody_status !== 'with_courier' || o.warehouse_received) return { error: 'الطرد استُلم بالمخزن أو خرج من عهدة المندوب؛ لا نقل عهدة له.', code: 400 };
  if (o.custody_conflict_courier_user_id) return { error: 'الطرد على رف المشاكل بتعارض عهدة؛ حسم المكتب أولًا قبل نقل العهدة.', code: 400 };
  const link = await activeTripLink(orderId);
  if (!link) return { error: 'الشحنة ليست في عهدة مندوب داخل رحلة نشطة.', code: 400 };
  if (link.section_status !== 'active') return { error: 'قسم المندوب الحالي مجمد/مقفول ولا يقبل نقل العهدة.', code: 400 };
  if (!['withCourier', 'postponed', 'returned', 'cancelled', 'evasion'].includes(o.status)) return { error: 'نقل العهدة لشحنة غير مسلّمة فقط.', code: 400 };
  if (Number(link.courier_user_id) === Number(toCourierUserId)) return { error: 'الشحنة في عهدة هذا المندوب بالفعل.', code: 400 };
  const dest = await ensureTripCourier(link.trip_id, Number(toCourierUserId));
  if (dest.error) return { error: dest.error, code: 400 };
  if (dest.section.status !== 'active') return { error: 'قسم المندوب المستلم مجمد/مقفول ولا يقبل نقل العهدة.', code: 400 };
  const stamp = custodySqlStamp();
  const claim = await DB.run("UPDATE trip_orders SET result_status='transferred_out', transferred_to_trip_courier_id=?, closed_at=? WHERE id=? AND COALESCE(result_status,'')<>'transferred_out'", [dest.section.id, stamp, link.trip_order_id]);
  if (claim.changes !== 1) fail('تغيرت عهدة الشحنة أثناء النقل؛ لم يتغير شيء.', 409);
  const maxAttempt = await DB.get("SELECT COALESCE(MAX(attempt_no),0) m FROM trip_orders WHERE order_id=? AND COALESCE(result_status,'')<>'transferred_out'", [orderId]);
  await DB.run('INSERT INTO trip_orders(trip_id,trip_courier_id,order_id,attempt_no) VALUES(?,?,?,?)', [link.trip_id, dest.section.id, orderId, Number(maxAttempt.m || 0) + 1]);
  const movedOrder = await DB.run("UPDATE orders SET status='withCourier', warehouse_received=0, exchange_received=0, custody_status='with_courier', custody_since=?, current_trip_id=?, current_trip_courier_id=?, warehouse_location_id=NULL, custody_conflict_courier_user_id=NULL, custody_conflict_at='', custody_conflict_by='', custody_conflict_reason='', version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=? AND custody_status='with_courier' AND warehouse_received=0 AND COALESCE(current_trip_courier_id,0)=?", [stamp, link.trip_id, dest.section.id, orderId, Number(link.trip_courier_id) || 0]);
  if (movedOrder.changes !== 1) fail('تغيرت عهدة الشحنة أثناء النقل؛ لم يتغير شيء.', 409);
  await clearPieceScans(orderId, ['transfer']);
  await DB.run('UPDATE evasion_requests SET trip_courier_id=? WHERE order_id=? AND trip_id=? AND status=?', [dest.section.id, orderId, link.trip_id, 'pending']);
  await audit(user, 'transfer_custody', 'order', orderId, { code: o.code, trip_id: link.trip_id, from_trip_courier_id: link.trip_courier_id, to_trip_courier_id: dest.section.id, from_courier_user_id: link.courier_user_id, to_courier_user_id: Number(toCourierUserId), note: note || '' });
  return { ok: true, trip_id: link.trip_id, from_trip_courier_id: link.trip_courier_id, to_trip_courier_id: dest.section.id };
}
async function transferCustody(user, orderId, toCourierUserId, note) {
  try {
    return await DB.transaction(async () => transferCustodyTx(user, orderId, toCourierUserId, note));
  } catch (e) {
    if (e && e.custodyCode) return { error: e.message, code: e.custodyCode };
    throw e;
  }
}
/* حسم طلب نقل في معاملة واحدة: ادعاء الطلب مشروط بالانتظار، ثم نقل العهدة
   داخل نفس المعاملة؛ فشل النقل يُرجع الطلب معلقًا ولا يترك اعتمادًا بلا نقل. */
async function decideTransferRequest(user, requestId, decision, approvalType, reason) {
  try {
    return await DB.transaction(async () => {
      const request = await DB.get('SELECT * FROM custody_transfer_requests WHERE id=?', [requestId]);
      if (!request) return { error: 'طلب نقل غير موجود.', code: 404 };
      if (request.status !== 'pending') return { duplicate: true, status: request.status };
      const claim = await DB.run("UPDATE custody_transfer_requests SET status=?, decided_by=?, decided_at=?, approval_type=?, decision_reason=? WHERE id=? AND status='pending'",
        [decision === 'approve' ? 'approved' : 'rejected', user.name, custodySqlStamp(), approvalType, reason || '', requestId]);
      if (claim.changes !== 1) return { duplicate: true, status: 'decided' };
      if (decision === 'reject') {
        await clearPieceScans(request.order_id, ['transfer']);
        await audit(user, 'custody_transfer.rejected', 'order', request.order_id, { request_id: requestId }, { status: 'rejected', approval_type: approvalType, decision_reason: reason || '' });
        return { status: 'rejected', request };
      }
      const moved = await transferCustodyTx(user, request.order_id, request.to_courier_user_id, approvalType === 'office' ? 'نقل بالمسح باعتماد مكتب' : 'نقل بالمسح بموافقة المندوب المسلِّم');
      if (moved.error) { const e = new Error(moved.error); e.custodyCode = moved.code || 400; throw e; }
      await DB.run('UPDATE custody_transfer_requests SET to_trip_courier_id=? WHERE id=?', [moved.to_trip_courier_id, requestId]);
      await audit(user, 'custody_transfer.approved', 'order', request.order_id, { request_id: requestId, from_courier_user_id: request.from_courier_user_id }, { status: 'approved', approval_type: approvalType, decision_reason: reason || '', decided_by: user.name, to_courier_user_id: request.to_courier_user_id, to_trip_courier_id: moved.to_trip_courier_id });
      return { status: 'approved', moved, request };
    });
  } catch (e) {
    if (e && e.custodyCode) return { error: e.message, code: e.custodyCode };
    throw e;
  }
}
/* شحنة داخل رحلة مقفولة: لا تعديل صامت؛ التصحيح بمسار المدير الموثق فقط.
   شحنة أُعيد إسنادها لرحلة نشطة بعد تقفيلة سابقة تخرج من الحارس (محاولة جديدة مشروعة). */
async function closedTripOf(orderId) {
  const active = await activeTripLink(orderId);
  if (active) return null;
  const latest = await latestTripLink(orderId);
  return latest && latest.section_status === 'closed' ? latest : null;
}

/* ---------- Offline-first sync: Idempotency + تعارضات ظاهرة ---------- */
function isUuid(v) { return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || '')); }

async function applyCourierStatus(user, payload, event) {
  const oid = Number((event && event.order_id) || payload.order_id);
  const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
  if (!raw) return { status: 'exception', reason: 'شحنة غير موجودة على السيرفر.' };
  if (raw.settled) return { status: 'exception', reason: 'الشحنة مُسوّاة ماليًا على السيرفر؛ حركة المندوب لا تُقبل.', trip_id: raw.settled_in_trip_id };
  const link = await activeTripLink(oid);
  if (!link || link.courier_user_id !== user.id) return { status: 'exception', reason: 'قفل ملكية الإسناد: الشحنة ليست مسندة لهذا المندوب حاليًا (حركة مندوب سابق/إسناد مختلف).', trip_id: link ? link.id : null };
  if (event && event.trip_id && Number(event.trip_id) !== link.trip_id) return { status: 'exception', reason: 'قفل ملكية الإسناد: الحدث من رحلة سابقة لا تطابق الإسناد الحالي.', trip_id: link.trip_id, trip_courier_id: link.trip_courier_id };
  if (event && event.trip_courier_id && Number(event.trip_courier_id) !== Number(link.trip_courier_id)) return { status: 'exception', reason: 'قفل ملكية الإسناد: الحدث من قسم مندوب سابق لا يطابق الإسناد الحالي.', trip_id: link.trip_id, trip_courier_id: link.trip_courier_id };
  if (link.status !== 'active') return { status: 'exception', reason: 'قسم المندوب مجمد/مقفول على السيرفر؛ التقفيلة مرجع نهائي.', trip_id: link.trip_id, trip_courier_id: link.trip_courier_id };
  const st = String(payload.status || '');
  if (!['delivered', 'postponed', 'returned', 'cancelled', 'withCourier'].includes(st)) return { status: 'exception', reason: 'حالة غير صالحة.', trip_id: link.id };
  const reasonCheck = reasonFieldsOf({ ...payload, status: st }, user);
  if (!reasonCheck.ok) return { status: 'exception', reason: reasonCheck.error, trip_id: link.id };
  if (raw.status === st && (raw.status_reason_code || '') === reasonCheck.code && (raw.status_reason_note || '') === reasonCheck.note) return { status: 'applied', result: { order_id: oid, status: st, noop: true, version: raw.version } };
  if (['delivered', 'partial'].includes(raw.status)) return { status: 'exception', reason: 'الشحنة مسجلة منجزة على السيرفر (' + raw.status + ')؛ تعارض يحتاج مراجعة مكتب.', trip_id: link.id };
  /* مقارنة الإصدار: حركة مبنية على نسخة قديمة من الشحنة لا تُطبق صامتًا؛
     استثناء وحيد: تسليم بسعر مرئي مختلف يُطبق كواقعة ميدانية مع استثناء سعر (أدناه). */
  const baseVersion = event && event.base_version != null ? Number(event.base_version) : null;
  const versionConflict = baseVersion != null && Number(raw.version || 1) !== baseVersion;
  const priceSeenDiffers = st === 'delivered' && payload.cod_amount_seen != null && C.num(payload.cod_amount_seen) !== C.num(raw.cod_amount);
  if (versionConflict && !priceSeenDiffers) return { status: 'exception', reason: 'تعارض إصدار: حركة المندوب مبنية على نسخة v' + baseVersion + ' بينما نسخة الشحنة على السيرفر v' + (raw.version || 1) + ' (تعديل مكتبي لاحق). لم تُطبق الحركة؛ راجع المكتب.', trip_id: link.id, result: { order_id: oid, server_version: raw.version || 1, base_version: baseVersion } };
  // المكتب يملك السعر، والميدان يملك التسليم الفعلي ما دامت الرحلة نشطة:
  // اختلاف السعر المرئي للمندوب عن سعر السيرفر يُطبق التسليم ويُنشأ استثناء للمحاسب، ويمنع الإغلاق حتى الحسم.
  let priceConflict = false;
  let collected = st === 'delivered' ? raw.cod_amount : 0;
  if (st === 'delivered' && payload.cod_amount_seen != null && C.num(payload.cod_amount_seen) !== C.num(raw.cod_amount)) {
    priceConflict = true;
    collected = C.num(payload.cod_amount_seen);
  }
  const custody = st === 'delivered' && !raw.is_exchange ? 'closed' : 'with_courier';
  const postponeUntil = st === 'postponed' && /^\d{4}-\d{2}-\d{2}$/.test(String(payload.postpone_until || '')) ? String(payload.postpone_until) : '';
  await DB.run('UPDATE orders SET status=?, actual_collected_amount=?, delivery_channel=CASE WHEN ?=? THEN ? ELSE delivery_channel END, warehouse_received=CASE WHEN ? IN (?,?) THEN 0 ELSE warehouse_received END, postpone_count=postpone_count+CASE WHEN ?=? THEN 1 ELSE 0 END, current_trip_id=CASE WHEN ?=? THEN NULL ELSE current_trip_id END, current_trip_courier_id=CASE WHEN ?=? THEN NULL ELSE current_trip_courier_id END, custody_status=?, custody_since=?, warehouse_location_id=CASE WHEN ? IN (?,?) THEN NULL ELSE warehouse_location_id END, status_reason_code=?, status_reason_note=?, status_reason_at=?, status_reason_by=?, postpone_until=?, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
    [st, collected, st, 'delivered', 'courier', st, 'postponed', 'returned', (st === 'postponed' && raw.status !== 'postponed') ? 1 : 0, 1, st, 'postponed', st, 'postponed', custody, custodySqlStamp(), custody, 'closed', 'with_courier', reasonCheck.code, reasonCheck.note, reasonCheck.at, reasonCheck.by, postponeUntil, oid]);
  await DB.run('UPDATE trip_orders SET result_status=? WHERE id=?', [st, link.trip_order_id]);
  await audit(user, 'sync.order_status', 'order', oid, { status: raw.status, version: raw.version }, { status: st, collected, price_conflict: priceConflict, status_reason_code: reasonCheck.code, status_reason_note: reasonCheck.note });
  if (priceConflict) return { status: 'exception', reason: 'تعارض سعر: سلّم المندوب بسعر ' + C.num(payload.cod_amount_seen) + ' بينما سعر المكتب الحالي ' + C.num(raw.cod_amount) + '. يحتاج حسم المحاسب قبل الإغلاق.', trip_id: link.id, result: { order_id: oid, status: st, price_conflict: true } };
  return { status: 'applied', result: { order_id: oid, status: st } };
}

async function applyCourierPartial(user, payload, event) {
  const oid = Number((event && event.order_id) || payload.order_id);
  const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
  if (!raw) return { status: 'exception', reason: 'شحنة غير موجودة على السيرفر.' };
  if (raw.settled) return { status: 'exception', reason: 'الشحنة مُسوّاة ماليًا على السيرفر.', trip_id: raw.settled_in_trip_id };
  const link = await activeTripLink(oid);
  if (!link || link.courier_user_id !== user.id || link.status !== 'active') return { status: 'exception', reason: 'قفل ملكية الإسناد/الرحلة ليست نشطة لهذا المندوب على السيرفر.', trip_id: link ? link.id : null };
  if (raw.status === 'partial' && C.round2(C.num(raw.actual_collected_amount)) === C.round2(C.num(payload.actual_collected_amount))) {
    return { status: 'applied', result: { order_id: oid, status: 'partial', noop: true, version: raw.version } };
  }
  const baseVersion = event && event.base_version != null ? Number(event.base_version) : null;
  if (baseVersion != null && Number(raw.version || 1) !== baseVersion && !(payload.cod_amount_seen != null && C.num(payload.cod_amount_seen) !== C.num(raw.cod_amount))) {
    return { status: 'exception', reason: 'تعارض إصدار في تسليم جزئي: حركة المندوب مبنية على نسخة v' + baseVersion + ' بينما نسخة الشحنة على السيرفر v' + (raw.version || 1) + '. لم تُطبق الحركة؛ راجع المكتب.', trip_id: link.id, result: { order_id: oid, server_version: raw.version || 1, base_version: baseVersion } };
  }
  const o = await orderRow(raw);
  const tmp = { ...o };
  const r = C.applyPartial(tmp, payload);
  if (!r.ok) return { status: 'exception', reason: r.error, trip_id: link.id };
  await DB.run('UPDATE orders SET status=?, actual_collected_amount=?, partial_desc=?, partial_photo=?, warehouse_received=0, custody_status=?, custody_since=?, warehouse_location_id=NULL, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
    ['partial', tmp.actual_collected_amount, tmp.partialReturnedDesc, tmp.partialReturnedPhoto, 'with_courier', custodySqlStamp(), oid]);
  await DB.run('UPDATE trip_orders SET result_status=? WHERE id=?', ['partial', link.trip_order_id]);
  await audit(user, 'sync.order_partial', 'order', oid, null, { actual_collected_amount: tmp.actual_collected_amount });
  if (payload.cod_amount_seen != null && C.num(payload.cod_amount_seen) !== C.num(raw.cod_amount)) {
    return { status: 'exception', reason: 'تعارض سعر في تسليم جزئي: سعر المندوب المرئي ' + C.num(payload.cod_amount_seen) + ' وسعر المكتب ' + C.num(raw.cod_amount) + '.', trip_id: link.id, result: { order_id: oid, status: 'partial', price_conflict: true } };
  }
  return { status: 'applied', result: { order_id: oid, status: 'partial' } };
}

async function storePhotoFromDataUrl(dataUrl) {
  const m = String(dataUrl || '').match(/^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 2e6) throw new Error('الصورة أكبر من 2MB بعد الضغط.');
  return await storage.putPhoto(buf, m[1] === 'png' ? '.png' : '.jpg');
}
/* صورة الأوردر عند الإدخال اليدوي: تُرفع مضغوطة أو تُربط بصورة مزامنة مرفوعة سلفًا. */
async function resolveOrderPhoto(user, payload) {
  const p = payload || {};
  if (p.client_photo_id) {
    const ph = await DB.get('SELECT * FROM sync_photos WHERE user_id=? AND client_photo_id=?', [user.id, p.client_photo_id]);
    if (!ph) throw new Error('صورة الأوردر غير مكتملة المزامنة؛ ارفع الصورة أولًا ثم أعد الإنشاء.');
    return ph.photo_name;
  }
  if (p.data_url) {
    const name = await storePhotoFromDataUrl(p.data_url);
    if (!name) throw new Error('صورة الأوردر غير صالحة.');
    return name;
  }
  if (p.order_photo_name && storage.safeName(p.order_photo_name)) return p.order_photo_name;
  if (p.photo_name && storage.safeName(p.photo_name)) return p.photo_name;
  return '';
}

async function applyCourierEvasion(user, payload, event) {
  const oid = Number((event && event.order_id) || payload.order_id);
  const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
  if (!raw) return { status: 'exception', reason: 'شحنة غير موجودة على السيرفر.' };
  if (raw.settled) return { status: 'exception', reason: 'الشحنة مُسوّاة ماليًا على السيرفر.', trip_id: raw.settled_in_trip_id };
  const link = await activeTripLink(oid);
  if (!link || link.courier_user_id !== user.id || link.status !== 'active') return { status: 'exception', reason: 'قفل ملكية الإسناد/الرحلة ليست نشطة لهذا المندوب على السيرفر.', trip_id: link ? link.id : null };
  const existing = await DB.get("SELECT id FROM evasion_requests WHERE order_id=? AND status IN ('pending','approved') ORDER BY id DESC LIMIT 1", [oid]);
  if (existing) return { status: 'exception', reason: 'يوجد طلب تهرب قائم/معتمد لهذه الشحنة على السيرفر؛ لم يُنشأ طلب مكرر.', trip_id: link.id };
  const baseVersion = event && event.base_version != null ? Number(event.base_version) : null;
  if (baseVersion != null && Number(raw.version || 1) !== baseVersion) {
    return { status: 'exception', reason: 'تعارض إصدار في طلب تهرب: حركة المندوب مبنية على نسخة v' + baseVersion + ' بينما نسخة الشحنة على السيرفر v' + (raw.version || 1) + '. لم يُنشأ الطلب؛ راجع المكتب.', trip_id: link.id, result: { order_id: oid, server_version: raw.version || 1, base_version: baseVersion } };
  }
  if (!String(payload.location_text || '').trim() && payload.lat == null) return { status: 'exception', reason: 'موقع التهرب مطلوب.', trip_id: link.id };
  let photoName = '';
  if (payload.client_photo_id) {
    const ph = await DB.get('SELECT * FROM sync_photos WHERE user_id=? AND client_photo_id=?', [user.id, payload.client_photo_id]);
    if (!ph) return { status: 'exception', reason: 'صورة التهرب غير مكتملة المزامنة؛ ارفع الصورة أولًا ثم أعد الحدث.', trip_id: link.id };
    photoName = ph.photo_name;
  } else if (payload.data_url) photoName = await storePhotoFromDataUrl(payload.data_url);
  else if (payload.photo_name && storage.safeName(payload.photo_name)) photoName = payload.photo_name;
  await DB.run('UPDATE orders SET status=?, warehouse_received=0, custody_status=?, custody_since=?, warehouse_location_id=NULL, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', ['evasion', 'with_courier', custodySqlStamp(), oid]);
  const evId = await DB.insertId('INSERT INTO evasion_requests(order_id,trip_id,trip_courier_id,courier_user_id,location_text,lat,lng,gps,photo_path,photo_name) VALUES(?,?,?,?,?,?,?,?,?,?)',
    [oid, link.trip_id, link.trip_courier_id, user.id, payload.location_text || '', payload.lat ?? null, payload.lng ?? null, payload.gps ? 1 : 0, photoName ? '/api/photos/' + photoName : '', photoName]);
  await DB.run('UPDATE trip_orders SET result_status=? WHERE id=?', ['evasion', link.trip_order_id]);
  await audit(user, 'sync.evasion_create', 'order', oid, null, { evasionId: evId, gps: !!payload.gps });
  return { status: 'applied', result: { order_id: oid, evasion_id: evId, photo_name: photoName } };
}

async function applyOfficeOrderCreate(user, payload) {
  const code = String(payload.code || '').trim();
  if (!code) return { status: 'conflict', reason: 'كود الشحنة مطلوب للمزامنة دون تكرار.' };
  const phoneCheck = validateEgyptianPhone(payload.phone || '');
  if (!phoneCheck.ok) return { status: 'conflict', reason: PHONE_ERROR };
  const exists = await DB.get('SELECT id FROM orders WHERE code=?', [code]);
  if (exists) return { status: 'applied', result: { id: exists.id, code, duplicate_code: true } };
  const area = payload.area_id ? await DB.get('SELECT * FROM areas WHERE id=?', [payload.area_id]) : null;
  const multiplier = C.num(payload.multiplier) || 1;
  const extraBearer = payload.extra_bearer === 'company' ? 'company' : 'sender';
  const frozen = C.freezeFromArea({ multiplier, extraBearer }, await resolvePricing(payload.merchant_id || null, area));
  let photoName = '';
  try { photoName = await resolveOrderPhoto(user, payload); } catch (e) { return { status: 'conflict', reason: e.message }; }
  const phone2Check = payload.phone2 ? validateEgyptianPhone(payload.phone2) : { ok: true, phone: '' };
  if (!phone2Check.ok) return { status: 'conflict', reason: 'رقم الهاتف الثاني غير صحيح.' };
  /* بلا مبلغ تحصيل وبلا علامة مدفوع مسبقًا: تدخل الشحنة مراجعة بمبلغ غير قابل
     للاستخدام حتى يكتب المكتب المبلغ؛ لا تعويض من سعر المنطقة أبدًا. */
  const codParsed = parseCodInput(payload);
  if (codParsed.state === 'invalid') return { status: 'conflict', reason: codParsed.error };
  const needsReview = codParsed.state === 'missing' ? 1 : 0;
  const externalRef = normalizeExternalBarcode(payload.external_ref);
  if (externalRef && externalRef === code) return { status: 'conflict', reason: 'باركود الشركة يطابق كود الشحنة؛ استخدم ملصقًا مختلفًا.' };
  const barcodeError = await externalBarcodeError(externalRef, 0, Math.max(1, Math.floor(C.num(payload.pieces_count)) || 1));
  if (barcodeError) return { status: 'conflict', reason: barcodeError };
  const id = await DB.insertId('INSERT INTO orders(code,merchant_id,customer_name,phone,address,area_id,cod_amount,multiplier,extra_bearer,frozen_courier_fee_base,frozen_company_profit_base,frozen_courier_fee,frozen_office_service,frozen_company_profit,is_exchange,allow_open,custody_status,custody_since,notes,order_photo_name,pieces_count,sender_order_ref,phone2,content_desc,prepaid,needs_review,external_ref) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [code, payload.merchant_id || null, payload.customer_name || '', phoneCheck.phone, payload.address || '', payload.area_id || null, codParsed.cod, multiplier, extraBearer, frozen.frozen_courier_fee_base, frozen.frozen_company_profit_base, frozen.frozen_courier_fee, frozen.frozen_office_service, frozen.frozen_company_profit, payload.is_exchange ? 1 : 0, payload.allow_open ? 1 : 0, 'awaiting_pickup', custodySqlStamp(), String(payload.notes || ''), photoName, Math.max(1, Math.floor(C.num(payload.pieces_count)) || 1), String(payload.sender_order_ref || '').trim(), phone2Check.phone, String(payload.content_desc || '').trim(), codParsed.prepaid, needsReview, externalRef]);
  await audit(user, 'sync.order_create', 'order', id, null, { code, order_photo: !!photoName, needs_review: !!needsReview });
  return { status: 'applied', result: { id, code, needs_review: !!needsReview } };
}

async function applyOfficeWarehouse(user, payload) {
  const oid = Number(payload.order_id);
  const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
  if (!raw) return { status: 'conflict', reason: 'شحنة غير موجودة على السيرفر.' };
  if (raw.settled) return { status: 'conflict', reason: 'الشحنة مُسوّاة ماليًا على السيرفر.' };
  const sectionInfo = (await warehouseSectionStatuses([oid])).get(oid);
  if (!isWarehousePending(raw, sectionInfo && sectionInfo.section_status)) return { status: 'applied', result: { order_id: oid, duplicate: true } };
  const returnSession = await resolveReturnSession(payload);
  if (returnSession.error) return { status: 'conflict', reason: returnSession.error };
  if (hasCourierCustody(raw, sectionInfo) && !returnSessionMatches(returnSession, sectionInfo)) {
    const conflict = await markCustodyConflict(user, raw, sectionInfo);
    return { status: 'conflict', reason: 'الطرد بعهدة المندوب ' + conflict.courierName + '؛ استلام الرجوع يحتاج جلسة رجوعه، ووُضع على رف المشاكل.' };
  }
  if (raw.status === 'withCourier' || raw.status === 'new') return { status: 'conflict', reason: 'سجّل حالة الشحنة أولًا قبل تأكيد استلامها بالمخزن.' };
  /* حدث مزامنة على مستوى الشحنة: يُسجل استلام كل القطع حتى لا تتعطل دورة العهدة. */
  await recordAllPieceScans(raw, 'return', user.id);
  await clearPieceScans(oid, ['assign']);
  const custody = returnedCustodyFor(raw);
  const locInput = await resolveWarehouseLocationInput(payload);
  const location = locInput.error ? await defaultWarehouseLocation(raw, custody) : await locationForWarehouseReceipt(raw, custody, locInput.location);
  const applied = await DB.run('UPDATE orders SET warehouse_received=1, exchange_received=CASE WHEN ? THEN 1 ELSE exchange_received END, custody_status=?, custody_since=?, returned_at=?, warehouse_location_id=?, custody_conflict_courier_user_id=NULL, custody_conflict_at=\'\', custody_conflict_by=\'\', custody_conflict_reason=\'\', version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=? AND (custody_status=\'with_courier\' OR (is_exchange=1 AND exchange_received=0)) AND COALESCE(current_trip_courier_id,0)=?', [payload.exchange || (raw.is_exchange && ['delivered', 'partial'].includes(raw.status)) ? 1 : 0, custody, custodySqlStamp(), custodySqlStamp(), location ? location.id : null, oid, Number(raw.current_trip_courier_id) || 0]);
  if (applied.changes !== 1) return { status: 'conflict', reason: 'تغيرت عهدة الشحنة أثناء المزامنة؛ لم يُستلم الطرد.' };
  await rejectPendingTransfersOnWarehouse([oid], user.id);
  await resolveParcelShortagesForOrder(oid, user, 'استُلم الطرد بالمخزن بمسح رجوع');
  await audit(user, 'sync.warehouse_receive', 'order', oid, null, { exchange: !!payload.exchange, warehouse_location_id: location ? location.id : null });
  return { status: 'applied', result: { order_id: oid } };
}

async function applyCourierRequestClose(user, payload, event) {
  const tid = Number((event && event.trip_id) || payload.trip_id);
  const sectionId = Number((event && event.trip_courier_id) || payload.trip_courier_id || 0);
  const trip = await DB.get('SELECT * FROM trips WHERE id=?', [tid]);
  if (!trip) return { status: 'exception', reason: 'طلب تقفيلة لرحلة غير موجودة.', trip_id: tid || null };
  const resolved = await resolveTripCourier(trip, { trip_courier_id: sectionId || undefined }, user, {});
  if (resolved.error) return { status: 'exception', reason: resolved.error, trip_id: tid };
  const section = resolved.section;
  if (section.courier_user_id !== user.id) return { status: 'exception', reason: 'طلب تقفيلة لقسم ليس لهذا المندوب.', trip_id: tid, trip_courier_id: section.id };
  if (section.status === 'awaiting_close') return { status: 'applied', trip_id: tid, trip_courier_id: section.id, result: { trip_id: tid, trip_courier_id: section.id, status: 'awaiting_close', noop: true } };
  if (section.status !== 'active') return { status: 'exception', reason: 'قسم المندوب ليس نشطًا على السيرفر.', trip_id: tid, trip_courier_id: section.id };
  await DB.run("UPDATE trip_couriers SET status='awaiting_close', close_requested_by=?, close_requested_at=CURRENT_TIMESTAMP, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?", [user.name, section.id]);
  await audit(user, 'sync.trip_request_close', 'trip_courier', section.id, null, { trip_id: tid });
  return { status: 'applied', trip_id: tid, trip_courier_id: section.id, result: { trip_id: tid, trip_courier_id: section.id, status: 'awaiting_close' } };
}

async function applySyncOperation(user, op) {
  const eventId = String(op.event_id || op.client_op_id || '');
  const action = String(op.action || op.kind || '');
  const payload = op.payload || {};
  const orderId = op.order_id != null ? Number(op.order_id) : (payload.order_id != null ? Number(payload.order_id) : null);
  const tripId = op.trip_id != null ? Number(op.trip_id) : (payload.trip_id != null ? Number(payload.trip_id) : null);
  const tripCourierId = op.trip_courier_id != null ? Number(op.trip_courier_id) : (payload.trip_courier_id != null ? Number(payload.trip_courier_id) : null);
  const baseVersion = op.base_version != null ? Number(op.base_version) : null;
  if (!isUuid(eventId)) return { event_id: eventId, client_op_id: eventId, status: 'error', reason: 'event_id يجب أن يكون UUID من المتصفح.' };
  const prior = await DB.get('SELECT * FROM sync_operations WHERE user_id=? AND client_op_id=?', [user.id, eventId]);
  if (prior) return { event_id: eventId, client_op_id: eventId, status: 'duplicate', result: prior.result_json ? JSON.parse(prior.result_json) : null };
  let outcome;
  const event = { event_id: eventId, action, order_id: orderId, trip_id: tripId, trip_courier_id: tripCourierId, base_version: baseVersion };
  try {
    /* على السحابة: حركة متأخرة لرحلة مقفولة/مؤرشفة تُقبل لتفريغ صندوق المندوب وتُسجل
       كحدث سحابي، دون أي مساس بحالة الشحنة أو مالها؛ المكتب يحولها لاستثناء عند السحب. */
    if (SYNC_ROLE === 'cloud' && user.role === 'courier' && ['courier.status', 'order.status', 'courier.partial', 'order.partial', 'courier.evasion', 'order.evasion', 'courier.request_close', 'trip.request_close'].includes(action)) {
      let lateSection = tripCourierId ? await getTripCourier(tripCourierId) : null;
      if (!lateSection && orderId) lateSection = await DB.get(`SELECT tc.*, u.name courier_name, u.username courier_username FROM trip_orders t JOIN trip_couriers tc ON tc.id=t.trip_courier_id JOIN users u ON u.id=tc.courier_user_id WHERE t.order_id=? AND COALESCE(t.result_status,'')<>'transferred_out' ORDER BY t.id DESC LIMIT 1`, [orderId]);
      if (!lateSection && tripId) lateSection = await sectionForCourier(tripId, user.id);
      if (lateSection && lateSection.courier_user_id === user.id && (lateSection.status === 'closed' || lateSection.locked_at)) {
        outcome = { status: 'applied', trip_id: lateSection.trip_id, trip_courier_id: lateSection.id, result: { order_id: orderId, archived_late: true, trip_status: lateSection.status, trip_courier_id: lateSection.id } };
        await DB.run('INSERT INTO sync_operations(client_op_id,event_id,user_id,kind,action,order_id,trip_id,trip_courier_id,base_version,status,result_json,client_created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
          [eventId, eventId, user.id, action, action, orderId, lateSection.trip_id, lateSection.id, baseVersion, 'applied', JSON.stringify(outcome.result), String(op.client_created_at || '')]);
        return { event_id: eventId, client_op_id: eventId, status: 'applied', result: outcome.result, reason: '' };
      }
    }
    if (action === 'courier.status' || action === 'order.status') {
      outcome = user.role !== 'courier' ? { status: 'exception', reason: 'حركة مندوب من حساب غير مندوب.', trip_id: tripId } : await applyCourierStatus(user, payload, event);
    } else if (action === 'courier.partial' || action === 'order.partial') {
      outcome = user.role !== 'courier' ? { status: 'exception', reason: 'حركة مندوب من حساب غير مندوب.', trip_id: tripId } : await applyCourierPartial(user, payload, event);
    } else if (action === 'courier.evasion' || action === 'order.evasion') {
      outcome = user.role !== 'courier' ? { status: 'exception', reason: 'حركة مندوب من حساب غير مندوب.', trip_id: tripId } : await applyCourierEvasion(user, payload, event);
    } else if (action === 'courier.request_close' || action === 'trip.request_close') {
      outcome = user.role !== 'courier' ? { status: 'exception', reason: 'طلب تقفيلة المندوب من حساب غير مندوب.', trip_id: tripId } : await applyCourierRequestClose(user, payload, event);
    } else if (action === 'office.order_create' || action === 'order.create') {
      outcome = !['office', 'manager'].includes(user.role) ? { status: 'exception', reason: 'إنشاء أوردر صلاحية مكتب/مدير.' } : await applyOfficeOrderCreate(user, payload);
    } else if (action === 'office.warehouse' || action === 'order.warehouse' || action === 'warehouse.receive') {
      outcome = !['warehouse', 'manager'].includes(user.role) ? { status: 'exception', reason: 'تأكيد استلام المخزن صلاحية أمين المخزن/المدير.' } : await applyOfficeWarehouse(user, { ...payload, order_id: orderId });
    } else {
      outcome = { status: 'exception', reason: 'إجراء غير مدعوم في صندوق الصادر؛ البوابات المالية (إغلاق نهائي/اعتماد تهرب/كشف راسل/تعديل مقفولة) أونلاين فقط على السيرفر.', trip_id: tripId };
    }
  } catch (e) {
    outcome = { status: 'error', reason: e.message, trip_id: tripId };
  }
  const finalTripId = outcome.trip_id != null ? outcome.trip_id : tripId;
  let finalTripCourierId = outcome.trip_courier_id != null ? outcome.trip_courier_id : tripCourierId;
  if (finalTripCourierId == null && orderId) {
    const link = await latestTripLink(orderId);
    if (link) finalTripCourierId = link.trip_courier_id;
  }
  await DB.run('INSERT INTO sync_operations(client_op_id,event_id,user_id,kind,action,order_id,trip_id,trip_courier_id,base_version,status,result_json,client_created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    [eventId, eventId, user.id, action, action, orderId, finalTripId, finalTripCourierId, baseVersion, outcome.status, JSON.stringify(outcome.result || { reason: outcome.reason || '' }), String(op.client_created_at || '')]);
  if (outcome.status === 'exception' || outcome.status === 'conflict') {
    await DB.run('INSERT INTO sync_exceptions(event_id,user_id,action,order_id,trip_id,trip_courier_id,reason,payload_json) VALUES(?,?,?,?,?,?,?,?)',
      [eventId, user.id, action, orderId, finalTripId, finalTripCourierId, outcome.reason || 'استثناء مزامنة', JSON.stringify(payload).slice(0, 4000)]);
  }
  return { event_id: eventId, client_op_id: eventId, status: outcome.status, result: outcome.result || null, reason: outcome.reason || '' };
}

/* ---------- استيراد CSV/XLSX بقوالب ---------- */
const FIELD_ALIASES = {
  code: ['code', 'الكود', 'كود', 'رقم الشحنة', 'رقم الشحنه', 'shipment', 'tracking'],
  customer_name: ['customer_name', 'اسم العميل', 'المرسل إليه', 'المرسل اليه', 'العميل', 'customer'],
  phone: ['phone', 'رقم التليفون', 'التليفون', 'تليفون', 'موبايل', 'mobile', 'رقم الهاتف'],
  address: ['address', 'العنوان', 'عنوان'],
  merchant_name: ['merchant_name', 'الراسل', 'راسل', 'الحساب', 'المرسل', 'sender', 'merchant'],
  area_name: ['area_name', 'المدينة', 'المحافظة', 'المنطقة', 'المسار', 'city', 'area'],
  cod_amount: ['cod_amount', 'السعر', 'تحصيل نقدي', 'التحصيل', 'المبلغ', 'price', 'cod'],
  prepaid: ['prepaid', 'مدفوع مسبقًا', 'مدفوع مسبقا', 'مدفوع مقدمًا', 'حالة الدفع'],
  multiplier: ['multiplier', 'معامل المندوب', 'المعامل', 'معامل'],
  extra_bearer: ['extra_bearer', 'متحمل الزيادة', 'تحمل الزيادة', 'زيادة المعامل على', 'extra bearer'],
  notes: ['notes', 'الملاحظات', 'ملاحظات', 'ملاحظات الراسل', 'تعليمات خاصة', 'note'],
  pieces_count: ['pieces_count', 'عدد القطع', 'القطع', 'عدد الطرود', 'pieces'],
  sender_order_ref: ['sender_order_ref', 'رقم أوردر الراسل', 'رقم الأوردر', 'رقم الطلب', 'مرجع الراسل', 'order ref'],
  phone2: ['phone2', 'تليفون ثان', 'هاتف ثان', 'رقم آخر', 'موبايل ثان', 'هاتف آخر'],
  content_desc: ['content_desc', 'وصف المحتوى', 'المحتوى', 'وصف المنتج', 'المنتج', 'content'],
  is_exchange: ['is_exchange', 'طرد مقابل طرد', 'تبديل', 'exchange'],
  allow_open: ['allow_open', 'مسموح بالفتح', 'فتح الطرد', 'الفتح مسموح', 'open']
};
const MAX_IMPORT_ROWS = 10000;
function normalizeExtraBearer(v) {
  const s = String(v || '').trim().toLowerCase();
  if (['company', 'الشركة', 'الشركه', 'شركة الشحن', 'على الشركة'].includes(s)) return 'company';
  return 'sender';
}
function normHeader(h) { return String(h || '').trim().replace(/\s+/g, ' '); }
function autoMapping(headers) {
  const mapping = {};
  const usedHeaders = new Set();
  /* التطابق التام أولًا حتى لا يبتلع حقل عام (الراسل) عنوانًا أدق (رقم أوردر الراسل). */
  headers.forEach(h => {
    const n = normHeader(h);
    for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
      if (!mapping[field] && aliases.some(a => normHeader(a) === n)) { mapping[field] = h; usedHeaders.add(h); break; }
    }
  });
  headers.forEach(h => {
    if (usedHeaders.has(h)) return;
    const n = normHeader(h);
    for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
      if (!mapping[field] && aliases.some(a => n.includes(normHeader(a)))) { mapping[field] = h; usedHeaders.add(h); break; }
    }
  });
  return mapping;
}
function mapRow(headers, cells, mapping) {
  const byHeader = {};
  headers.forEach((h, i) => { byHeader[h] = cells[i] ?? ''; });
  const out = {};
  for (const [field, header] of Object.entries(mapping || {})) out[field] = byHeader[header] ?? '';
  out.is_exchange = ['1', 'true', 'نعم', 'yes'].includes(String(out.is_exchange || '').trim().toLowerCase());
  out.allow_open = ['1', 'true', 'نعم', 'yes'].includes(String(out.allow_open || '').trim().toLowerCase());
  return out;
}
/* تحقق صفوف الاستيراد دون حفظ: هاتف مصري، سعر صفري/مفقود (مع تعويض افتراضي المنطقة)،
   وتكرار داخل الملف أو مع شحنة موجودة. قراءات دفعية فقط (أكواد موجودة + مناطق + رواسل). */
async function validateImportRows(mappedRows) {
  const rows = Array.isArray(mappedRows) ? mappedRows : [];
  const codes = rows.map(r => String(r.code || '').trim()).filter(Boolean);
  const existingCodes = new Set();
  for (let i = 0; i < codes.length; i += 400) {
    const chunk = codes.slice(i, i + 400);
    if (!chunk.length) continue;
    (await DB.all('SELECT code FROM orders WHERE code IN (' + placeholders(chunk.length) + ')', chunk)).forEach(r => existingCodes.add(r.code));
  }
  const [areas, merchants] = await Promise.all([DB.all('SELECT * FROM areas'), DB.all('SELECT id,name FROM merchants')]);
  const areaById = new Map(areas.map(a => [a.id, a]));
  const areaByName = new Map(areas.map(a => [String(a.name).trim(), a]));
  const merchantNames = new Set(merchants.map(m => String(m.name).trim()));
  const seen = new Set();
  const details = rows.map((row, i) => {
    const errors = [];
    const warnings = [];
    const code = String(row.code || '').trim();
    if (!code) errors.push('كود الشحنة مفقود.');
    else if (seen.has(code)) errors.push('تكرار الكود داخل الملف: ' + code);
    else if (existingCodes.has(code)) errors.push('كود مكرر مع شحنة موجودة: ' + code);
    if (code) seen.add(code);
    const phoneCheck = validateEgyptianPhone(row.phone || '');
    if (!phoneCheck.ok) errors.push(PHONE_ERROR);
    const area = (row.area_id && areaById.get(Number(row.area_id))) || (row.area_name && areaByName.get(String(row.area_name).trim())) || null;
    /* مبلغ التحصيل صريح في الشيت: فارغ = خطأ معاينة، و«مدفوع مسبقًا» مقبول نصًا
       أو بعمود prepaid؛ لا تعويض من سعر المنطقة أبدًا. */
    const codParsed = parseCodInput(row);
    const effectivePrice = codParsed.cod;
    if (codParsed.state === 'missing') errors.push('مبلغ التحصيل فارغ؛ اكتب المبلغ أو «مدفوع مسبقًا».');
    else if (codParsed.state === 'invalid') errors.push(codParsed.error);
    if (row.merchant_name && !merchantNames.has(String(row.merchant_name).trim())) warnings.push('راسل جديد سيُنشأ عند الاستيراد: ' + row.merchant_name);
    if (row.area_name && !area) warnings.push('منطقة جديدة ستُنشأ عند الاستيراد: ' + row.area_name);
    let multiplier = 1;
    if (row.multiplier !== undefined && row.multiplier !== null && String(row.multiplier).trim() !== '') {
      multiplier = C.num(row.multiplier);
      if (!(multiplier > 0)) errors.push('معامل المندوب غير صالح.');
    }
    const extraBearer = normalizeExtraBearer(row.extra_bearer);
    if (row.extra_bearer !== undefined && String(row.extra_bearer).trim() !== '' && !['company', 'sender', 'الشركة', 'الشركه', 'الراسل', 'شركة الشحن', 'على الشركة', 'على الراسل'].includes(String(row.extra_bearer).trim().toLowerCase())) warnings.push('متحمل الزيادة غير معروف؛ سيُعامل كالراسل.');
    let piecesCount = 1;
    if (row.pieces_count !== undefined && String(row.pieces_count).trim() !== '') {
      piecesCount = Math.floor(C.num(row.pieces_count));
      if (!(piecesCount >= 1)) errors.push('عدد القطع غير صالح.');
    }
    const phone2Check = row.phone2 ? validateEgyptianPhone(row.phone2) : { ok: true, phone: '' };
    if (!phone2Check.ok) errors.push('رقم الهاتف الثاني غير صحيح.');
    return { row: i + 1, code, valid: errors.length === 0, errors, warnings, phone: phoneCheck.phone, phone2: phone2Check.phone, cod_amount: effectivePrice, prepaid: codParsed.prepaid, merchant_name: row.merchant_name || '', area_name: row.area_name || '', multiplier, extra_bearer: extraBearer, notes: String(row.notes || ''), pieces_count: piecesCount, sender_order_ref: String(row.sender_order_ref || '').trim(), content_desc: String(row.content_desc || '').trim() };
  });
  const invalid = details.filter(d => !d.valid);
  return {
    total: rows.length, valid_count: details.length - invalid.length, invalid_count: invalid.length,
    rows: details,
    errors: invalid.map(d => ({ row: d.row, code: d.code, errors: d.errors })),
    rejected_rows: invalid.map(d => ({ row: d.row, code: d.code, errors: d.errors, warnings: d.warnings, data: rows[d.row - 1] || {} }))
  };
}
/* استيراد جماعي سريع: التحقق (بما فيه فحص التكرار المجمع) والإدخال داخل معاملة واحدة.
   الرواسل والمناطق الجديدة تُدخل مجمعة مرة واحدة لكل اسم، والشحنات تُدخل متعددة الصفوف
   بدفعات، فلا يوجد أي استعلام لكل صف. */
async function importMappedRows(user, mappedRows) {
  let validation = null;
  let created = 0;
  let createdCodes = [];
  let importBatches = [];
  await DB.transaction(async () => {
    validation = await validateImportRows(mappedRows);
    const valid = validation.rows.map((detail, i) => ({ detail, row: mappedRows[i] })).filter(x => x.detail.valid);
    if (!valid.length) return;
    const [areas, merchants] = await Promise.all([DB.all('SELECT * FROM areas'), DB.all('SELECT id,name FROM merchants')]);
    let areaByName = new Map(areas.map(a => [String(a.name).trim(), a]));
    let merchantByName = new Map(merchants.map(m => [String(m.name).trim(), m.id]));
    const newMerchantNames = [...new Set(valid.map(x => String(x.row.merchant_name || '').trim()).filter(name => name && !merchantByName.has(name)))];
    if (newMerchantNames.length) {
      await bulkInsert('merchants', ['name'], newMerchantNames.map(name => [name]));
      merchantByName = new Map((await DB.all('SELECT id,name FROM merchants')).map(m => [String(m.name).trim(), m.id]));
    }
    const newAreaNames = [...new Set(valid.map(x => String(x.row.area_name || '').trim()).filter(name => name && !areaByName.has(name)))];
    if (newAreaNames.length) {
      await bulkInsert('areas', ['name', 'courier_fee_base', 'company_profit_base'], newAreaNames.map(name => [name, 40, 25]));
      for (const name of newAreaNames) {
        const createdArea = await DB.get('SELECT id FROM areas WHERE name=?', [name]);
        if (createdArea) await DB.run('UPDATE areas SET sort_code=? WHERE id=?', ['A-' + String(createdArea.id).padStart(2, '0'), createdArea.id]);
      }
      areaByName = new Map((await DB.all('SELECT * FROM areas')).map(a => [String(a.name).trim(), a]));
    }
    /* دفعة استلام لكل راسل في هذا الاستيراد: المتوقع من الشيت مقابل المستلم فعليًا بالمخزن،
       فيظهر نقص الاستلام فورًا بدل اكتشافه عند التقفيلة. */
    const batchByMerchant = new Map();
    const stamp = custodySqlStamp();
    for (const { row } of valid) {
      const merchantId = row.merchant_id || (row.merchant_name ? (merchantByName.get(String(row.merchant_name).trim()) || null) : null);
      const key = merchantId || 0;
      if (!batchByMerchant.has(key)) batchByMerchant.set(key, { merchantId, count: 0 });
      batchByMerchant.get(key).count += 1;
    }
    for (const batch of batchByMerchant.values()) {
      batch.id = await DB.insertId('INSERT INTO intake_batches(merchant_id,source_name,expected_count,created_by) VALUES(?,?,?,?)',
        [batch.merchantId, 'استيراد شيت', batch.count, user.name]);
    }
    const areaById = new Map([...areaByName.values()].map(a => [a.id, a]));
    const prices = await pricingMap();
    const values = valid.map(({ detail, row }) => {
      const merchantId = row.merchant_id || (row.merchant_name ? (merchantByName.get(String(row.merchant_name).trim()) || null) : null);
      const areaId = row.area_id || (row.area_name ? ((areaByName.get(String(row.area_name).trim()) || {}).id || null) : null);
      const batch = batchByMerchant.get(merchantId || 0);
      const area = areaId ? areaById.get(areaId) : null;
      const frozen = C.freezeFromArea({ multiplier: detail.multiplier, extraBearer: detail.extra_bearer }, C.effectiveAreaPricing(area, merchantId && areaId ? prices.get(merchantId + ':' + areaId) : null));
      return [detail.code, merchantId, row.customer_name || '', detail.phone, row.address || '', areaId, detail.cod_amount, detail.multiplier, detail.extra_bearer, frozen.frozen_courier_fee_base, frozen.frozen_company_profit_base, frozen.frozen_courier_fee, frozen.frozen_office_service, frozen.frozen_company_profit, row.is_exchange ? 1 : 0, row.allow_open ? 1 : 0, 'awaiting_pickup', stamp, batch ? batch.id : null, detail.notes || '', detail.pieces_count || 1, detail.sender_order_ref || '', detail.phone2 || '', detail.content_desc || '', detail.prepaid ? 1 : 0, 0];
    });
    created = await bulkInsert('orders', ['code', 'merchant_id', 'customer_name', 'phone', 'address', 'area_id', 'cod_amount', 'multiplier', 'extra_bearer', 'frozen_courier_fee_base', 'frozen_company_profit_base', 'frozen_courier_fee', 'frozen_office_service', 'frozen_company_profit', 'is_exchange', 'allow_open', 'custody_status', 'custody_since', 'intake_batch_id', 'notes', 'pieces_count', 'sender_order_ref', 'phone2', 'content_desc', 'prepaid', 'needs_review'], values);
    createdCodes = valid.map(({ detail }) => detail.code);
    importBatches = [...batchByMerchant.values()].map(batch => ({
      merchant_id: batch.merchantId, batch_id: batch.id, count: batch.count,
      codes: valid.filter(({ row }) => (row.merchant_id || (row.merchant_name ? (merchantByName.get(String(row.merchant_name).trim()) || null) : null) || 0) === (batch.merchantId || 0)).map(({ detail }) => detail.code)
    }));
  });
  const skipped = validation.invalid_count;
  const warnings = validation.rows.flatMap(d => d.warnings.map(w => 'صف ' + d.row + ': ' + w));
  validation.errors.forEach(e => { if (e.errors.some(x => x.includes('مكرر') || x.includes('تكرار'))) warnings.push('مكرر: ' + e.code); });
  await audit(user, 'order.import', 'order', '', null, { created, skipped });
  return { created, skipped, rejected: skipped, warnings, errors: validation.errors, rejected_rows: validation.rejected_rows, created_codes: createdCodes, import_batches: importBatches, validation: { total: validation.total, valid_count: validation.valid_count, invalid_count: validation.invalid_count } };
}

async function api(req, res, url) {
  res._acceptGzip = /gzip/.test(String(req.headers['accept-encoding'] || ''));
  await ensureSeed();
  const p = url.pathname;
  if (p === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const blocked = await loginBlocked(ip);
    if (blocked) return err(res, 429, 'حُظر الدخول مؤقتًا بعد محاولات فاشلة متكررة. حاول بعد قليل.');
    const b = await readBody(req);
    const u = await DB.get('SELECT * FROM users WHERE (username=? OR phone=?) AND active=1', [String(b.username || ''), String(b.username || '')]);
    if (!u || !verifyPw(b.password || '', u.password_hash)) {
      await recordLoginFailure(ip);
      return err(res, 401, 'بيانات الدخول غير صحيحة.');
    }
    await clearLoginFailures(ip);
    await cleanupSessions();
    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + sessionHours(u.role) * 3600000).toISOString();
    await DB.run('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)', [crypto.createHash('sha256').update(token).digest('hex'), u.id, expires]);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': sessionCookie(req, token, u.role) });
    return res.end(JSON.stringify({ ok: true, user: { id: u.id, username: u.username, name: u.name, role: u.role }, expires_at: expires }));
  }
  const user = await sessionUser(req, res);
  if (p === '/api/logout' && req.method === 'POST') {
    const token = sessionToken(req);
    if (token) await DB.run('DELETE FROM sessions WHERE token_hash=?', [crypto.createHash('sha256').update(token).digest('hex')]);
    res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' + (isHttpsRequest(req) ? '; Secure' : ''));
    return send(res, 200, { ok: true });
  }
  if (p === '/api/me') { if (!user) return err(res, 401, 'غير مسجل.'); return send(res, 200, { ok: true, user }); }

  const photoMatch = p.match(/^\/api\/photos\/([0-9a-f-]{36}\.(?:jpg|png))$/i);
  if (photoMatch && req.method === 'GET') {
    if (!user) return err(res, 401, 'سجل الدخول أولًا.');
    if (user.role === 'warehouse') return err(res, 403, 'أمين المخزن لا يرى صور التهرب.');
    const name = photoMatch[1];
    const ev = await DB.get('SELECT * FROM evasion_requests WHERE photo_name=? ORDER BY id DESC LIMIT 1', [name]);
    if (!ev) {
      /* صورة أوردر الإدخال اليدوي: للمكتب/المدير/المتابعة، وللمندوب صاحب الشحنة فقط. */
      const ord = await DB.get('SELECT * FROM orders WHERE order_photo_name=? ORDER BY id DESC LIMIT 1', [name]);
      if (!ord) return err(res, 404, 'صورة غير موجودة.');
      if (user.role === 'courier') {
        const link = await DB.get('SELECT t.id FROM trip_orders t JOIN trip_couriers tc ON tc.id=t.trip_courier_id WHERE t.order_id=? AND tc.courier_user_id=? AND COALESCE(t.result_status,?)<>? ORDER BY t.id DESC LIMIT 1', [ord.id, user.id, '', 'transferred_out']);
        if (!link) return err(res, 403, 'الصورة ليست من شحناتك.');
      } else if (!['office', 'manager', 'followup'].includes(user.role)) return err(res, 403, 'صلاحية غير كافية لعرض صورة الأوردر.');
      const buf = await storage.getPhoto(name);
      if (!buf) return err(res, 404, 'صورة غير موجودة في التخزين.');
      res.writeHead(200, { 'Content-Type': name.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'private, no-store' });
      return res.end(buf);
    }
    if (user.role === 'courier' && ev.courier_user_id !== user.id) return err(res, 403, 'الصورة ليست من رحلاتك.');
    const buf = await storage.getPhoto(name);
    if (!buf) return err(res, 404, 'صورة غير موجودة في التخزين.');
    res.writeHead(200, { 'Content-Type': name.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'private, no-store' });
    return res.end(buf);
  }
  /* نقاط السحابة الهجينة: مصادقة بمفتاح الشركة فقط، بلا جلسة مستخدم.
     الاستثناء الوحيد /api/hybrid/status: نقطة حالة للواجهة بجلسة مستخدم عادية،
     حتى لا يتحول رفض مفتاح الشركة إلى «انتهت الجلسة» عند مستخدم مسجل. */
  if (p.startsWith('/api/hybrid/') && SYNC_ROLE === 'cloud' && !(p === '/api/hybrid/status' && req.method === 'GET')) {
    if (!companyKeyOk(req)) return err(res, 401, 'مفتاح شركة غير صالح.');
    if (p === '/api/hybrid/push' && req.method === 'POST') {
      const b = await readBody(req);
      await cloudCleanupExpired();
      let counts = { couriers: 0, trips: 0, orders: 0, decisions: 0, wiped: 0 };
      await DB.transaction(async () => {
        for (const c of b.couriers || []) {
          const ex = await DB.get('SELECT id FROM users WHERE username=?', [c.username]);
          if (ex) await DB.run('UPDATE users SET name=?,phone=?,password_hash=?,active=? WHERE id=?', [c.name, c.phone || '', c.password_hash, c.active ? 1 : 0, ex.id]);
          else await DB.run("INSERT INTO users(username,phone,name,role,password_hash,active) VALUES(?,?,?,'courier',?,?)", [c.username, c.phone || '', c.name, c.password_hash, c.active ? 1 : 0]);
          counts.couriers++;
        }
        const areaByName = new Map();
        for (const a of b.areas || []) {
          let row = await DB.get('SELECT id FROM areas WHERE name=?', [a.name]);
          if (!row) { const id = await DB.insertId('INSERT INTO areas(name,courier_fee_base,company_profit_base,default_cod_amount,sort_code,governorate) VALUES(?,?,?,?,?,?)', [a.name, a.courier_fee_base || 0, a.company_profit_base || 0, a.default_cod_amount || 0, String(a.sort_code || '').trim(), String(a.governorate || '').trim()]); if (!String(a.sort_code || '').trim()) await DB.run('UPDATE areas SET sort_code=? WHERE id=?', ['A-' + String(id).padStart(2, '0'), id]); row = { id }; }
          else await DB.run('UPDATE areas SET courier_fee_base=?,company_profit_base=?,default_cod_amount=?,sort_code=?,governorate=? WHERE id=?', [a.courier_fee_base || 0, a.company_profit_base || 0, a.default_cod_amount || 0, String(a.sort_code || '').trim() || ('A-' + String(row.id).padStart(2, '0')), String(a.governorate || '').trim(), row.id]);
          areaByName.set(a.name, row.id);
        }
        const merchantByName = new Map();
        for (const o of b.orders || []) {
          if (!merchantByName.has(o.merchant_name)) {
            let m = await DB.get('SELECT id FROM merchants WHERE name=?', [o.merchant_name]);
            if (!m) { const id = await DB.insertId('INSERT INTO merchants(name) VALUES(?)', [o.merchant_name]); m = { id }; }
            merchantByName.set(o.merchant_name, m.id);
          }
        }
        const tripByRef = new Map();
        for (const t of b.trips || []) {
          let row = await DB.get('SELECT * FROM trips WHERE external_ref=?', [t.external_ref]);
          if (!row) {
            const id = await DB.insertId('INSERT INTO trips(trip_code,title,trip_date,status,external_ref) VALUES(?,?,?,?,?)', [t.trip_code || '', t.title || '', t.trip_date || '', t.status === 'closed' ? 'closed' : 'active', t.external_ref]);
            row = { id, status: t.status === 'closed' ? 'closed' : 'active' };
          } else if (row.status !== 'closed') {
            await DB.run('UPDATE trips SET trip_code=?,title=?,trip_date=?,status=? WHERE id=?', [t.trip_code || row.trip_code || '', t.title || row.title || '', t.trip_date || row.trip_date || '', t.status === 'closed' ? 'closed' : 'active', row.id]);
          }
          tripByRef.set(t.external_ref, row.id);
          counts.trips++;
        }
        const sectionByRef = new Map();
        for (const s of b.trip_couriers || []) {
          const tid = tripByRef.get(s.trip_external_ref);
          const courier = await DB.get("SELECT id FROM users WHERE username=? AND role='courier'", [s.courier_username]);
          if (!tid || !courier) continue;
          let row = await DB.get('SELECT * FROM trip_couriers WHERE external_ref=?', [s.external_ref]);
          if (!row) row = await DB.get('SELECT * FROM trip_couriers WHERE trip_id=? AND courier_user_id=?', [tid, courier.id]);
          if (!row) {
            const id = await DB.insertId('INSERT INTO trip_couriers(trip_id,courier_user_id,status,external_ref) VALUES(?,?,?,?)', [tid, courier.id, s.status === 'awaiting_close' ? 'awaiting_close' : 'active', s.external_ref]);
            row = { id, status: 'active', locked_at: '' };
          } else if (row.status !== 'closed' && !row.locked_at) {
            await DB.run('UPDATE trip_couriers SET status=?,external_ref=? WHERE id=?', [s.status === 'awaiting_close' ? 'awaiting_close' : 'active', s.external_ref, row.id]);
          }
          sectionByRef.set(s.external_ref, row.id);
          counts.trip_couriers = (counts.trip_couriers || 0) + 1;
        }
        for (const o of b.orders || []) {
          const tid = tripByRef.get(o.trip_external_ref);
          let sectionId = sectionByRef.get(o.trip_courier_external_ref);
          if (!sectionId && tid && o.courier_username) {
            const courier = await DB.get("SELECT id FROM users WHERE username=? AND role='courier'", [o.courier_username]);
            if (courier) { const sec = await DB.get('SELECT id FROM trip_couriers WHERE trip_id=? AND courier_user_id=?', [tid, courier.id]); if (sec) sectionId = sec.id; }
          }
          if (!tid || !sectionId) continue;
          const areaId = o.area_name ? areaByName.get(o.area_name) || null : null;
          let row = await DB.get('SELECT * FROM orders WHERE sync_ref=? OR external_ref=?', [o.external_ref, o.external_ref]);
          const cloudStatus = ['lost', 'damaged'].includes(o.status) ? o.status : 'withCourier';
          const cloudCustody = o.status === 'lost' ? 'closed' : o.status === 'damaged' ? 'warehouse_return_final' : 'with_courier';
          if (!row) {
            const id = await DB.insertId('INSERT INTO orders(code,merchant_id,customer_name,phone,address,area_id,cod_amount,status,multiplier,extra_bearer,frozen_courier_fee_base,frozen_company_profit_base,frozen_courier_fee,frozen_office_service,frozen_company_profit,current_trip_id,current_trip_courier_id,version,is_exchange,custody_status,custody_since,sync_ref,external_ref,notes,status_reason_code,status_reason_note,incident_type,incident_bearer,incident_amount,incident_note,allow_open,incident_scope,prepaid) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
              [o.code, merchantByName.get(o.merchant_name), o.customer_name || '', o.phone || '', o.address || '', areaId, o.cod_amount || 0, cloudStatus, o.multiplier || 1, o.extra_bearer || 'sender', o.frozen_courier_fee_base ?? null, o.frozen_company_profit_base ?? null, o.frozen_courier_fee ?? null, o.frozen_office_service ?? null, o.frozen_company_profit ?? null, tid, sectionId, o.version || 1, o.is_exchange ? 1 : 0, cloudCustody, custodySqlStamp(), o.external_ref, o.company_barcode || '', o.notes || '', o.status_reason_code || '', o.status_reason_note || '', o.incident_type || '', o.incident_bearer || '', o.incident_amount || 0, o.incident_note || '', o.allow_open ? 1 : 0, o.incident_scope || '', o.prepaid ? 1 : 0]);
            row = { id };
          } else {
            await DB.run('UPDATE orders SET customer_name=?,phone=?,address=?,area_id=?,cod_amount=?,prepaid=?,multiplier=?,extra_bearer=?,frozen_courier_fee_base=?,frozen_company_profit_base=?,frozen_courier_fee=?,frozen_office_service=?,frozen_company_profit=?,current_trip_id=?,current_trip_courier_id=?,version=?,is_exchange=?,sync_ref=?,external_ref=?,notes=?,status_reason_code=?,status_reason_note=?,incident_type=?,incident_bearer=?,incident_amount=?,incident_note=?,allow_open=?,incident_scope=?,status=CASE WHEN ? IN (?,?) THEN ? ELSE status END,custody_status=CASE WHEN ? IN (?,?) THEN ? ELSE custody_status END,updated_at=CURRENT_TIMESTAMP WHERE id=?',
              [o.customer_name || '', o.phone || '', o.address || '', areaId, o.cod_amount || 0, o.prepaid ? 1 : 0, o.multiplier || 1, o.extra_bearer || 'sender', o.frozen_courier_fee_base ?? null, o.frozen_company_profit_base ?? null, o.frozen_courier_fee ?? null, o.frozen_office_service ?? null, o.frozen_company_profit ?? null, tid, sectionId, o.version || 1, o.is_exchange ? 1 : 0, o.external_ref, o.company_barcode || '', o.notes || '', o.status_reason_code || '', o.status_reason_note || '', o.incident_type || '', o.incident_bearer || '', o.incident_amount || 0, o.incident_note || '', o.allow_open ? 1 : 0, o.incident_scope || '', o.status, 'lost', 'damaged', cloudStatus, o.status, 'lost', 'damaged', cloudCustody, row.id]);
          }
          const link = await DB.get("SELECT id,trip_courier_id FROM trip_orders WHERE trip_id=? AND order_id=? AND COALESCE(result_status,'')<>'transferred_out' ORDER BY id DESC LIMIT 1", [tid, row.id]);
          if (!link) await DB.run('INSERT INTO trip_orders(trip_id,trip_courier_id,order_id) VALUES(?,?,?)', [tid, sectionId, row.id]);
          else if (Number(link.trip_courier_id) !== Number(sectionId)) {
            await DB.run("UPDATE trip_orders SET result_status='transferred_out',transferred_to_trip_courier_id=?,closed_at=? WHERE id=?", [sectionId, custodySqlStamp(), link.id]);
            await DB.run('INSERT INTO trip_orders(trip_id,trip_courier_id,order_id) VALUES(?,?,?)', [tid, sectionId, row.id]);
          }
          counts.orders++;
        }
        for (const d of b.decisions || []) {
          const ord = await DB.get('SELECT * FROM orders WHERE sync_ref=? OR external_ref=?', [d.order_external_ref, d.order_external_ref]);
          if (!ord) continue;
          const ev = await DB.get("SELECT * FROM evasion_requests WHERE order_id=? AND status='pending' ORDER BY id DESC LIMIT 1", [ord.id]);
          if (!ev) continue;
          await DB.run('UPDATE evasion_requests SET status=?,reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=?', [d.decision, d.decided_by || '', ev.id]);
          if (d.decision === 'approved') await DB.run("UPDATE orders SET status='evasion',custody_status='with_courier',version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?", [ord.id]);
          else await DB.run("UPDATE orders SET status='withCourier',version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?", [ord.id]);
          counts.decisions++;
        }
      });
      for (const ref of [...(b.archives || []), ...(b.wipes || [])]) {
        const s = await DB.get('SELECT * FROM trip_couriers WHERE external_ref=?', [ref]);
        if (s) { await cloudArchiveTripCourier(s); counts.wiped++; continue; }
        const t = await DB.get('SELECT * FROM trips WHERE external_ref=?', [ref]);
        if (t) { await cloudArchiveTrip(t); counts.wiped++; }
      }
      return send(res, 200, { ok: true, counts });
    }
    if (p === '/api/hybrid/pull' && req.method === 'GET') {
      await cloudCleanupExpired();
      const since = Number(url.searchParams.get('since')) || 0;
      const rows = await DB.all('SELECT * FROM cloud_events WHERE id>? ORDER BY id LIMIT 500', [since]);
      return send(res, 200, { ok: true, events: rows.map(r => ({ id: r.id, event_id: r.event_id, type: r.type, external_ref: r.external_ref, courier_username: r.courier_username, payload: JSON.parse(r.payload_json || '{}'), created_at: r.created_at })), max_id: rows.length ? rows[rows.length - 1].id : since });
    }
    if (p === '/api/hybrid/photo' && req.method === 'GET') {
      const courier = await DB.get("SELECT id FROM users WHERE username=? AND role='courier'", [url.searchParams.get('courier') || '']);
      if (!courier) return err(res, 404, 'مندوب غير موجود.');
      const ph = await DB.get('SELECT * FROM sync_photos WHERE user_id=? AND client_photo_id=?', [courier.id, url.searchParams.get('client_photo_id') || '']);
      if (!ph) return err(res, 404, 'صورة غير موجودة.');
      const buf = await storage.getPhoto(ph.photo_name);
      if (!buf) return err(res, 404, 'صورة غير موجودة في التخزين.');
      return send(res, 200, { ok: true, base64: buf.toString('base64') });
    }
    if (p === '/api/hybrid/lock-trip' && req.method === 'POST') {
      const b = await readBody(req);
      let s = b.trip_courier_external_ref ? await DB.get('SELECT * FROM trip_couriers WHERE external_ref=?', [b.trip_courier_external_ref]) : null;
      if (!s && b.trip_external_ref) {
        const t = await DB.get('SELECT * FROM trips WHERE external_ref=?', [b.trip_external_ref]);
        if (t) s = await DB.get('SELECT * FROM trip_couriers WHERE trip_id=? ORDER BY id LIMIT 1', [t.id]);
      }
      if (!s) return err(res, 404, 'قسم مندوب غير موجود على السحابة.');
      await DB.run("UPDATE trip_couriers SET locked_at=CASE WHEN locked_at='' OR locked_at IS NULL THEN ? ELSE locked_at END, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status<>'closed'", [custodySqlStamp(), s.id]);
      return send(res, 200, { ok: true, locked: true, trip_courier_external_ref: s.external_ref });
    }
    if ((p === '/api/hybrid/archive-trip' || p === '/api/hybrid/wipe') && req.method === 'POST') {
      const b = await readBody(req);
      let archived = 0;
      for (const ref of b.trip_courier_external_refs || []) {
        const s = await DB.get('SELECT * FROM trip_couriers WHERE external_ref=?', [ref]);
        if (s) { await cloudArchiveTripCourier(s); archived++; }
      }
      for (const ref of b.trip_external_refs || []) {
        const t = await DB.get('SELECT * FROM trips WHERE external_ref=?', [ref]);
        if (t) { await cloudArchiveTrip(t); archived++; }
      }
      return send(res, 200, { ok: true, archived, wiped: archived });
    }
    return err(res, 404, 'نقطة مزامنة غير موجودة.');
  }
  if (!user) return err(res, 401, 'سجل الدخول أولًا.');

  if (p === '/api/events' && req.method === 'GET') {
    if (SYNC_ROLE !== 'office') return err(res, 404, 'الإشعارات المحلية تعمل على خادم المكتب فقط.');
    if (!requireRole(res, user, ['manager', 'office', 'warehouse', 'followup'])) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('data: ' + JSON.stringify({ type: 'hello', at: nowIso() }) + '\n\n');
    const client = { res, userId: user.id };
    sseClients.add(client);
    const heartbeat = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 25000);
    heartbeat.unref?.();
    req.on('close', () => { clearInterval(heartbeat); sseClients.delete(client); });
    return;
  }

  if (p === '/api/hybrid/status' && req.method === 'GET') {
    if (!requireRole(res, user, ['office', 'manager', 'followup'])) return;
    return send(res, 200, {
      ok: true, role: SYNC_ROLE, configured: hybridConfigured(),
      last_sync_at: await setting('hybrid_last_sync_at'), last_error: await setting('hybrid_last_error'),
      pending: hybridConfigured() ? await hybridPendingCount() : 0,
      last_daily_backup: await setting('last_daily_backup')
    });
  }
  if (p === '/api/hybrid/sync-now' && req.method === 'POST') {
    if (!requireOnlineGate(req, res)) return;
    if (!requireRole(res, user, ['office', 'manager'])) return;
    try {
      const r = await hybridSyncNow();
      await audit(user, 'hybrid.sync_now', 'sync', '', null, r);
      return send(res, 200, { ok: true, ...r, last_sync_at: await setting('hybrid_last_sync_at') });
    } catch (e) {
      await setSetting('hybrid_last_error', String(e.message || e).slice(0, 200));
      return err(res, 502, 'تعذرت المزامنة مع السحابة: ' + e.message);
    }
  }

  /* بدء خفيف لحجم آلاف الشحنات: مستخدم وصلاحيات وإعدادات ومناطق وأسماء رواسل وعدّادات فقط.
     قوائم الشحنات والرحلات والكشوف تُجلب من نقاطها عند فتح كل شاشة. */
  if (p === '/api/boot' && req.method === 'GET') {
    const officeLike = ['manager', 'office'].includes(user.role);
    const [merchants, areas, couriers, settings, alerts, daily, locations] = await Promise.all([
      ['courier', 'warehouse'].includes(user.role)
        ? DB.all('SELECT id,name FROM merchants ORDER BY id')
        : DB.all('SELECT id,name,phone,opening_balance,display_name,hide_sender_name,return_charge_mode,max_attempts FROM merchants ORDER BY id'),
      user.role === 'warehouse' ? DB.all('SELECT id,name FROM areas ORDER BY id') : DB.all('SELECT * FROM areas ORDER BY id'),
      DB.all("SELECT id,name FROM users WHERE role='courier' AND active=1 ORDER BY id"),
      settingsMap(),
      custodyAlerts(),
      ['manager', 'office', 'followup'].includes(user.role) ? dailyDashboard() : Promise.resolve(null),
      user.role === 'courier' ? Promise.resolve([]) : DB.all('SELECT * FROM warehouse_locations ORDER BY code')
    ]);
    const counts = { ...alerts.custody_counts };
    const [tripsAwaiting, tripsActive, pendingCustody, evasionPending, warehousePending, exceptionsOpen, templates] = await Promise.all([
      DB.get("SELECT COUNT(*) c FROM trip_couriers WHERE status='awaiting_close'"),
      DB.get("SELECT COUNT(*) c FROM trips WHERE status='active'"),
      DB.get("SELECT COUNT(*) c FROM trip_couriers tc JOIN trips t ON t.id=tc.trip_id WHERE t.status='closed' AND tc.status<>'closed'"),
      DB.get("SELECT COUNT(*) c FROM evasion_requests WHERE status='pending'"),
      DB.get('SELECT COUNT(*) c FROM orders WHERE ' + WAREHOUSE_PENDING_SQL),
      officeLike ? DB.get("SELECT COUNT(*) c FROM sync_exceptions WHERE status='open'") : Promise.resolve({ c: 0 }),
      officeLike ? DB.all('SELECT id,name,merchant_name FROM import_templates ORDER BY id DESC') : Promise.resolve([])
    ]);
    const permissions = {
      manager: ['dashboard', 'entry', 'orders', 'trips', 'couriers', 'senders', 'warehouse', 'followup', 'settings'],
      office: ['dashboard', 'entry', 'orders', 'trips', 'couriers', 'senders', 'warehouse', 'settings'],
      warehouse: ['warehouse'],
      followup: ['followup'],
      courier: ['courier']
    }[user.role] || [];
    return send(res, 200, {
      ok: true, user, permissions,
      merchants, areas, couriers, warehouse_locations: locations.map(locationView),
      settings: user.role === 'warehouse' ? {} : settings,
      import_templates: templates,
      counts: {
        orders_today: daily ? daily.orders_created : 0,
        awaiting_pickup: counts.awaiting_pickup || 0,
        warehouse_ready: counts.warehouse_ready || 0,
        with_courier: counts.with_courier || 0,
        warehouse_postponed: counts.warehouse_postponed || 0,
        warehouse_return_final: (counts.warehouse_return_final || 0) + (counts.warehouse_return || 0),
        warehouse_return: (counts.warehouse_return_final || 0) + (counts.warehouse_return || 0),
        closed: counts.closed || 0,
        stale_yellow: alerts.stale_yellow,
        stale_red: alerts.stale_red,
        return_overdue: alerts.return_overdue,
        trips_awaiting_close: Number(tripsAwaiting.c),
        trip_couriers_awaiting_close: Number(tripsAwaiting.c),
        trips_active: Number(tripsActive.c),
        couriers_out: Number((await DB.get("SELECT COUNT(DISTINCT courier_user_id) c FROM trip_couriers WHERE status IN ('active','awaiting_close')")).c),
        pending_custody_sections: Number(pendingCustody.c),
        evasion_pending: Number(evasionPending.c),
        needs_review: Number((await DB.get('SELECT COUNT(*) c FROM orders WHERE needs_review=1')).c),
        warehouse_pending: Number(warehousePending.c),
        not_found: alerts.not_found || 0,
        custody_conflicts: alerts.custody_conflicts || 0,
        parcel_shortages: alerts.parcel_shortages || 0,
        sync_exceptions_open: Number(exceptionsOpen.c),
        intake_shortages: alerts.intake_shortages
      },
      daily,
      events_enabled: SYNC_ROLE === 'office',
      storage_driver: storage.DRIVER, database: DB.isPg ? 'postgres' : 'sqlite'
    });
  }

  if (p === '/api/trips' && req.method === 'GET') {
    if (user.role === 'warehouse') return err(res, 403, 'أمين المخزن لا يرى الرحلات المالية.');
    const where = [];
    const params = [];
    if (user.role === 'courier') { where.push('id IN (SELECT trip_id FROM trip_couriers WHERE courier_user_id=?)'); params.push(user.id); }
    const statusFilter = url.searchParams.get('status') || '';
    if (statusFilter === 'open') where.push("(status='active' OR EXISTS (SELECT 1 FROM trip_couriers tc WHERE tc.trip_id=trips.id AND tc.status<>'closed'))");
    else if (statusFilter === 'active' || statusFilter === 'closed') { where.push('status=?'); params.push(statusFilter); }
    else if (statusFilter === 'awaiting_close') where.push("EXISTS (SELECT 1 FROM trip_couriers tc WHERE tc.trip_id=trips.id AND tc.status='awaiting_close')");
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const page = await keysetQuery('trips', whereSql, params, url);
    const trips = page.rows;
    let pendingCustody = [];
    if (trips.length) {
      const ids = trips.map(t => t.id);
      const [countsRows, sectionRows] = await Promise.all([
        DB.all("SELECT trip_id, COUNT(*) c FROM trip_orders WHERE COALESCE(result_status,'')<>'transferred_out' AND trip_id IN (" + placeholders(ids.length) + ') GROUP BY trip_id', ids),
        DB.all('SELECT tc.*, u.name courier_name, u.username courier_username, (SELECT COUNT(*) FROM trip_orders t2 WHERE t2.trip_courier_id=tc.id AND COALESCE(t2.result_status,?)<>?) orders_count FROM trip_couriers tc JOIN users u ON u.id=tc.courier_user_id WHERE tc.trip_id IN (' + placeholders(ids.length) + ') ORDER BY tc.id', ['', 'transferred_out', ...ids])
      ]);
      const byTrip = new Map(countsRows.map(r => [r.trip_id, Number(r.c)]));
      const sectionsByTrip = new Map();
      sectionRows.forEach(s => { if (!sectionsByTrip.has(s.trip_id)) sectionsByTrip.set(s.trip_id, []); sectionsByTrip.get(s.trip_id).push(s); });
      for (const t of trips) {
        const allSections = sectionsByTrip.get(t.id) || [];
        const visibleSections = user.role === 'courier' ? allSections.filter(s => s.courier_user_id === user.id) : allSections;
        t.orders_count = byTrip.get(t.id) || 0;
        t.sections = visibleSections;
        t.sections_total = allSections.length;
        t.sections_closed = allSections.filter(s => s.status === 'closed').length;
        t.sections_open = allSections.filter(s => s.status !== 'closed').length;
        t.pending_custody = t.status === 'closed' && t.sections_open > 0;
        t.courier_name = visibleSections.length === 1 ? visibleSections[0].courier_name : (allSections.length ? allSections.length + ' مندوب' : '');
        t.courier_user_id = visibleSections.length === 1 ? visibleSections[0].courier_user_id : null;
        if (user.role !== 'courier') {
          const closing = await closingFor(t.id);
          t.totals = {
            cash_collected: closing.cashCollected,
            courier_due: closing.courierDue,
            company_earned: closing.companyEarned,
            courier_remit_to_office: closing.courierRemitToOffice,
            merchant_net: closing.merchantNet
          };
        }
      }
      if (user.role !== 'courier') {
        pendingCustody = await DB.all(`SELECT tc.*, u.name courier_name, t.trip_code, t.title trip_title, t.trip_date, t.close_exception_reason
          FROM trip_couriers tc JOIN trips t ON t.id=tc.trip_id JOIN users u ON u.id=tc.courier_user_id
          WHERE t.status='closed' AND tc.status<>'closed' ORDER BY tc.id`);
      }
    }
    return send(res, 200, { ok: true, trips, pending_custody: pendingCustody, total: page.total, page_size: page.page_size, has_more: page.has_more, next_cursor: page.next_cursor });
  }

  if (p === '/api/users' && req.method === 'GET') {
    if (!requireRole(res, user, ['manager'])) return;
    const page = await keysetQuery('users', '', [], url);
    return send(res, 200, { ok: true, users: page.rows.map(u => ({ id: u.id, username: u.username, phone: u.phone, name: u.name, role: u.role, active: u.active, created_at: u.created_at })), total: page.total, page_size: page.page_size, has_more: page.has_more, next_cursor: page.next_cursor });
  }

  /* حمولة المندوب: كل رحلاته النشطة/بانتظار التقفيلة (لا أحدث واحدة فقط)،
     وبلا ربح شركة ولا خدمة مكتب ولا صافي راسل. trip/orders للتوافق = أول رحلة نشطة. */
  if (p === '/api/courier/trip' && req.method === 'GET') {
    if (!requireRole(res, user, ['courier'])) return;
    const sectionRows = await DB.all(`SELECT tc.*, t.trip_code, t.title trip_title, t.trip_date, t.status trip_status
      FROM trip_couriers tc JOIN trips t ON t.id=tc.trip_id
      WHERE tc.courier_user_id=? AND tc.status IN ('active','awaiting_close') ORDER BY tc.id`, [user.id]);
    if (!sectionRows.length) return send(res, 200, { ok: true, trips: [], sections: [], trip: null, orders: [], trip_orders: [] });
    const trips = [];
    for (const s of sectionRows) {
      const links = await DB.all("SELECT * FROM trip_orders WHERE trip_courier_id=? AND COALESCE(result_status,'')<>'transferred_out' ORDER BY id", [s.id]);
      const fullOrders = await tripCourierOrders(s.id);
      const trip = { id: s.trip_id, trip_code: s.trip_code || '', title: s.trip_title || '', trip_date: s.trip_date || '', status: s.trip_status, trip_courier_id: s.id, section_status: s.status, courier_user_id: s.courier_user_id };
      trips.push({ trip, trip_courier: s, section: s, orders: fullOrders.map(courierOrderView), trip_orders: links, summary: await courierBreakdownFor(s, fullOrders) });
    }
    const totals = trips.reduce((s, g) => {
      const b = g.summary;
      s.delivery_commissions = C.round2(s.delivery_commissions + b.delivery_commissions);
      s.evasion_commissions = C.round2(s.evasion_commissions + b.evasion_commissions);
      s.pending_evasion_commissions = C.round2(s.pending_evasion_commissions + b.pending_evasion_commissions);
      s.gross_service = C.round2(s.gross_service + b.gross_service);
      s.incident_deductions = C.round2(s.incident_deductions + b.incident_deductions);
      s.cash_collected = C.round2(s.cash_collected + b.cash_collected);
      return s;
    }, { delivery_commissions: 0, evasion_commissions: 0, pending_evasion_commissions: 0, gross_service: 0, incident_deductions: 0, cash_collected: 0 });
    /* رصيد التسويات المفتوح واحد للمندوب لا يتكرر لكل رحلة؛ يُحسب مرة في الإجمالي. */
    const ledgerRows = await DB.all('SELECT id,trip_id,trip_courier_id,amount,reason,order_code,created_by,created_at FROM courier_ledger WHERE courier_user_id=? AND settled_by_trip_courier_id IS NULL ORDER BY id', [user.id]);
    totals.ledger_balance = C.round2(ledgerRows.reduce((s, e) => s + C.num(e.amount), 0));
    totals.ledger_entries = ledgerRows.map(e => ({ id: e.id, trip_id: e.trip_id, trip_courier_id: e.trip_courier_id, amount: C.round2(C.num(e.amount)), reason: e.reason || '', order_code: e.order_code || '', created_by: e.created_by || '', created_at: e.created_at }));
    totals.net_service_due = C.round2(totals.gross_service - totals.incident_deductions - totals.ledger_balance);
    totals.cash_to_remit = C.round2(totals.cash_collected - totals.net_service_due);
    return send(res, 200, { ok: true, trips, sections: trips, summary: totals, trip: trips[0].trip, trip_courier: trips[0].trip_courier, orders: trips[0].orders, trip_orders: trips[0].trip_orders });
  }

  /* لوحة المناديب اليومية: صف حي لكل مندوب مفعّل — خرج اليوم ونتائجه وعهدته
     النقدية وحالة تقفيلته وتنبيهاته، محسوبة خادميًا بتوقيت Africa/Cairo. */
  if (p === '/api/couriers/board' && req.method === 'GET') {
    if (!requireRole(res, user, ['manager', 'office'])) return;
    const bounds = cairoDayBounds();
    const today = bounds.date;
    const couriers = await DB.all("SELECT id,name,phone FROM users WHERE role='courier' AND active=1 ORDER BY id");
    const sections = await DB.all(`SELECT tc.*, t.trip_code, t.title trip_title, t.trip_date, t.status trip_status
      FROM trip_couriers tc JOIN trips t ON t.id=tc.trip_id
      WHERE t.trip_date=? OR tc.status<>'closed' ORDER BY tc.id`, [today]);
    const sectionIds = sections.map(s => s.id);
    const links = sectionIds.length ? await DB.all("SELECT t.*, o.code order_code, o.status order_status, o.actual_collected_amount, o.updated_at order_updated_at, o.custody_status, o.custody_since, o.not_found FROM trip_orders t JOIN orders o ON o.id=t.order_id WHERE COALESCE(t.result_status,'')<>'transferred_out' AND t.trip_courier_id IN (" + placeholders(sectionIds.length) + ')', sectionIds) : [];
    const [conflictRows, shortageRows, pendingTransferRows] = await Promise.all([
      DB.all("SELECT custody_conflict_courier_user_id courier_user_id, code FROM orders WHERE custody_conflict_courier_user_id IS NOT NULL AND custody_conflict_at>=? ORDER BY id", [bounds.startSql]),
      DB.all("SELECT courier_user_id, order_code, order_id FROM parcel_shortages WHERE status='open' ORDER BY id"),
      DB.all("SELECT r.id, r.order_id, r.from_courier_user_id, r.to_courier_user_id, r.requested_at, o.code order_code, tu.name to_courier_name FROM custody_transfer_requests r JOIN orders o ON o.id=r.order_id LEFT JOIN users tu ON tu.id=r.to_courier_user_id WHERE r.status='pending' ORDER BY r.id")
    ]);
    const nowMs = Date.now();
    const parseStamp = s => { const t = Date.parse(String(s || '').replace(' ', 'T') + (String(s || '').includes('T') ? '' : 'Z')); return Number.isFinite(t) ? t : 0; };
    const board = couriers.map(c => {
      const mine = sections.filter(s => s.courier_user_id === c.id);
      const todaySections = mine.filter(s => s.trip_date === today);
      const openSections = mine.filter(s => s.status !== 'closed');
      const todayIds = new Set(todaySections.map(s => s.id));
      const todayLinks = links.filter(l => todayIds.has(l.trip_courier_id));
      const countBy = statuses => todayLinks.filter(l => statuses.includes(l.result_status || l.order_status)).length;
      const out = todayLinks.length;
      const delivered = countBy(['delivered']);
      const partial = countBy(['partial']);
      const postponed = countBy(['postponed']);
      const returned = countBy(['returned', 'cancelled']);
      const finished = todayLinks.filter(l => ['delivered', 'partial', 'postponed', 'returned', 'cancelled', 'evasion', 'lost', 'damaged'].includes(l.result_status || '')).length;
      /* العهدة الحالية: طرود أقسامه غير المقفولة وما زالت عهدتها مع المندوب
         (المؤجل يبقى معه فعليًا حتى استلام المخزن رغم فصل مؤشر القسم الحالي). */
      const openIds = new Set(openSections.map(s => s.id));
      const held = links.filter(l => openIds.has(l.trip_courier_id) && l.custody_status === 'with_courier');
      const withHim = held.length;
      const oldParcels = held.filter(l => l.custody_since && l.custody_since < bounds.startSql).length;
      const expectedCollected = C.round2(todayLinks.filter(l => ['delivered', 'partial'].includes(l.result_status || l.order_status)).reduce((s, l) => s + C.num(l.actual_collected_amount), 0));
      const closedToday = todaySections.filter(s => s.status === 'closed');
      const handedToTreasury = C.round2(closedToday.reduce((s, x) => s + C.num(x.cash_received), 0));
      const variance = C.round2(closedToday.reduce((s, x) => s + (C.num(x.cash_received) - C.num(x.expected_cash)), 0));
      const shortage = variance < 0 ? C.round2(-variance) : 0;
      const surplus = variance > 0 ? variance : 0;
      let lastActivity = '';
      const stamps = [...todayLinks.map(l => l.order_updated_at), ...mine.map(s => s.updated_at || s.created_at)].filter(Boolean).sort();
      if (stamps.length) lastActivity = stamps[stamps.length - 1];
      const awaiting = openSections.find(s => s.status === 'awaiting_close');
      const activeSection = openSections.find(s => s.status === 'active') || awaiting || todaySections[todaySections.length - 1] || null;
      let closingState = 'not_out', closingLabel = 'لم يخرج اليوم';
      if (awaiting) { closingState = 'awaiting_close'; closingLabel = 'رجع — مستني تقفيل'; }
      else if (openSections.length) { closingState = 'out'; closingLabel = 'لسه برة'; }
      else if (closedToday.length) { closingState = 'closed'; closingLabel = 'اتقفل'; }
      const lastClosed = closedToday[closedToday.length - 1] || null;
      const alerts = [];
      if (openSections.some(s => s.status === 'active') && lastActivity && nowMs - parseStamp(lastActivity) > 3 * 3600 * 1000) alerts.push({ code: 'no_activity_3h', label: 'لا نشاط منذ أكثر من 3 ساعات' });
      if (shortage > 0) alerts.push({ code: 'shortage', label: 'عجز كاش ' + shortage + ' جنيه' });
      if (oldParcels > 0) alerts.push({ code: 'old_parcels', label: oldParcels + ' طرد معه من أكثر من يوم' });
      const parcelShortages = shortageRows.filter(s => Number(s.courier_user_id) === Number(c.id));
      if (parcelShortages.length) alerts.push({ code: 'parcel_shortage', label: 'عجز طرد مفتوح: ' + parcelShortages.map(s => s.order_code || s.order_id).join(', ') + ' — لا إسناد جديد حتى يُحل' });
      const conflicts = conflictRows.filter(s => Number(s.courier_user_id) === Number(c.id));
      if (conflicts.length) alerts.push({ code: 'custody_conflict', label: 'أوردر متسجل معاه واتلقى بالمخزن: ' + conflicts.map(s => s.code).join(', ') });
      const notFoundHeld = held.filter(l => Number(l.not_found) === 1);
      if (notFoundHeld.length) alerts.push({ code: 'not_found', label: 'طرد مش لاقيه: ' + notFoundHeld.map(l => l.order_code || l.order_id).join(', ') });
      const pendingTransfers = pendingTransferRows.filter(r => Number(r.from_courier_user_id) === Number(c.id));
      if (pendingTransfers.length) alerts.push({ code: 'pending_transfer', label: 'نقل معلق بانتظار موافقته: ' + pendingTransfers.map(r => r.order_code).join(', ') });
      return {
        courier_user_id: c.id, scan_code: 'C-' + c.id, name: c.name, phone: c.phone || '',
        out_today: out, delivered, partial, postponed, returned,
        with_him: withHim, old_parcels: oldParcels,
        progress_pct: out ? Math.round((finished / out) * 100) : 0,
        last_activity_at: lastActivity,
        expected_collected: expectedCollected, handed_to_treasury: handedToTreasury,
        shortage, surplus,
        closing_state: closingState, closing_label: closingLabel,
        closed_by: lastClosed ? (lastClosed.closed_by || '') : '', closed_at: lastClosed ? (lastClosed.closed_at || '') : '',
        trip_id: activeSection ? activeSection.trip_id : null, trip_courier_id: activeSection ? activeSection.id : null,
        section_status: activeSection ? activeSection.status : '',
        parcel_shortages: parcelShortages.map(s => ({ order_id: s.order_id, code: s.order_code || '' })),
        pending_transfers: pendingTransfers.map(r => ({ request_id: r.id, order_id: r.order_id, code: r.order_code || '', to_courier_user_id: r.to_courier_user_id, to_courier_name: r.to_courier_name || '', requested_at: r.requested_at || '' })),
        alerts
      };
    });
    return send(res, 200, { ok: true, date: today, couriers: board });
  }

  /* إسناد بالاسكان من قسم المناديب: شحنة جاهزة بالمخزن تُسند لقسم المندوب في
     رحلة اليوم النشطة؛ بلا رحلة نشطة اليوم تُفتح رحلة مجمعة بتاريخ اليوم. */
  if (p === '/api/couriers/scan-assign' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    const releaseCustody = await acquireCustodyLock();
    try {
    const courierId = Number(b.courier_user_id || 0);
    const code = String(b.code || '').trim();
    if (!courierId) return err(res, 400, 'اختر المندوب أولًا.');
    /* لا إسناد بلا جلسة نشطة: الجلسة تبدأ بمسح كود المندوب أو اختياره قصدًا من القائمة. */
    if (Number(b.session_courier_user_id || 0) !== courierId) return err(res, 400, 'لا جلسة إسناد نشطة؛ امسح كود المندوب أو اختره من القائمة لبدء جلسة أولًا.');
    if (!code) return err(res, 400, 'امسح أو اكتب كود الشحنة.');
    const courier = await DB.get("SELECT id,name FROM users WHERE id=? AND role='courier' AND active=1", [courierId]);
    if (!courier) return err(res, 400, 'مندوب غير صالح أو معطّل.');
    const shortages = await openParcelShortagesForCourier(courierId);
    if (shortages.length) return err(res, 400, parcelShortageMessage(shortages));
    const order = await findOrderByScannedCode(code);
    if (!order) return err(res, 404, UNKNOWN_SCAN_MESSAGE);
    const pieceIndex = scannedPieceIndex(code, order);
    if (pieceIndex == null) return err(res, 400, 'الشحنة ' + order.code + ' متعددة القطع؛ امسح كل قطعة على حدة (' + order.code + '-1 … ' + order.code + '-' + piecesTotalOf(order) + ').');
    const link = await activeTripLink(order.id);
    if (link) {
      /* مسح بالمخزن لشحنة بعهدة مندوب: تنبيه صريح باسمه، ولا نقل إلا بتأكيد صريح. */
      await noteOrderScanById(order, 'warehouse_scan', user.id);
      const currentName = await courierNameById(link.courier_user_id);
      if (Number(link.courier_user_id) === courierId) {
        return send(res, 200, { ok: true, duplicate: true, custody_conflict: true, code: order.code, current_courier_user_id: link.courier_user_id, current_courier_name: currentName, message: 'الأوردر ده متسجل مع المندوب ' + currentName + ' بالفعل.' });
      }
      if (!b.confirm_transfer) {
        return send(res, 200, { ok: true, custody_conflict: true, requires_transfer_confirmation: true, code: order.code, order_id: order.id, current_courier_user_id: link.courier_user_id, current_courier_name: currentName, trip_id: link.trip_id, trip_courier_id: link.trip_courier_id, message: 'الأوردر ده متسجل مع المندوب ' + currentName + '؛ أكّد نقل العهدة صراحة إن كان الطرد معك فعليًا.' });
      }
      const moved = await transferCustody(user, order.id, courierId, String(b.note || 'نقل بالمخزن بالمسح بعد تأكيد صريح'));
      if (moved.error) return err(res, moved.code || 400, moved.error);
      await audit(user, 'courier.scan_assign_transfer', 'order', order.id, { from_courier_user_id: link.courier_user_id }, { code, to_courier_user_id: courierId, trip_id: moved.trip_id, trip_courier_id: moved.to_trip_courier_id });
      return send(res, 200, { ok: true, transferred: true, code: order.code, trip_id: moved.trip_id, trip_courier_id: moved.to_trip_courier_id, assigned: 1, message: 'نُقلت عهدة ' + order.code + ' من المندوب ' + currentName + ' إلى المندوب ' + courier.name + ' بعد تأكيد النقل.' });
    }
    const rejection = assignRejection(order, false);
    if (rejection) return err(res, 400, rejection);
    /* عدّ القطع: الشحنة لا تُسند ولا تصبح بعهدة المندوب إلا بعد مسح كل قطعها. */
    const progress = await recordPieceScans(order, 'assign', [pieceIndex], user.id);
    if (!progress.complete) {
      return send(res, 200, { ok: true, partial: true, code, base_code: order.code, piece_index: pieceIndex, scanned: progress.count, total: progress.total, message: 'اتمسح ' + progress.count + ' من ' + progress.total + ' — ناقص قطعة؛ لم تُسند الشحنة بعد.' });
    }
    const today = cairoDayBounds().date;
    let trip = await DB.get("SELECT * FROM trips WHERE trip_date=? AND status='active' ORDER BY id DESC LIMIT 1", [today]);
    let createdTrip = false;
    if (trip) {
      const existingSection = await sectionForCourier(trip.id, courierId);
      if (existingSection && existingSection.status === 'closed') trip = null;
    }
    if (!trip) {
      const tid = await DB.insertId('INSERT INTO trips(title,trip_date,status) VALUES(?,?,?)', ['', today, 'active']);
      await DB.run('UPDATE trips SET trip_code=?, title=? WHERE id=?', ['TRIP-' + tid, 'رحلة ' + tid, tid]);
      trip = await DB.get('SELECT * FROM trips WHERE id=?', [tid]);
      createdTrip = true;
    }
    const result = await assignOrdersBatch(trip.id, [order.id], courierId);
    if (!result.assigned) {
      if (createdTrip) { await DB.run('DELETE FROM trip_couriers WHERE trip_id=? AND NOT EXISTS (SELECT 1 FROM trip_orders WHERE trip_id=?)', [trip.id, trip.id]); await DB.run('DELETE FROM trips WHERE id=? AND NOT EXISTS (SELECT 1 FROM trip_orders WHERE trip_id=?)', [trip.id, trip.id]); }
      return err(res, 400, (result.rejected[0] && result.rejected[0].reason) || 'تعذر إسناد الشحنة.');
    }
    await audit(user, 'courier.scan_assign', 'order', order.id, null, { code, courier_user_id: courierId, trip_id: trip.id, trip_courier_id: result.trip_courier_id });
    return send(res, 200, { ok: true, code, trip_id: trip.id, trip_courier_id: result.trip_courier_id, created_trip: createdTrip, assigned: result.assigned });
    } finally { releaseCustody(); }
  }

  /* نقل عهدة بين مناديب بالمسح فقط: المستلم يمسح الطرد من شاشته فيُنشأ طلب نقل،
     والمسلِّم يوافق؛ قبل الموافقة يبقى الطرد على اسم المسلِّم ومسؤوليته. */
  if (p === '/api/courier/transfer-scan' && req.method === 'POST') {
    if (!requireRole(res, user, ['courier'])) return;
    const b = await readBody(req);
    const releaseCustody = await acquireCustodyLock();
    try {
    const code = String(b.code || '').trim();
    if (!code) return err(res, 400, 'امسح أو اكتب كود الطرد المراد استلام عهدته.');
    const order = await findOrderByScannedCode(code);
    if (!order) return err(res, 404, UNKNOWN_SCAN_MESSAGE);
    const pieceIndex = scannedPieceIndex(code, order);
    if (pieceIndex == null) return err(res, 400, 'الشحنة ' + order.code + ' متعددة القطع؛ امسح كل قطعة على حدة (' + order.code + '-1 … ' + order.code + '-' + piecesTotalOf(order) + ').');
    const link = await activeTripLink(order.id);
    if (!link) return err(res, 400, 'الشحنة ليست في عهدة مندوب داخل قسم نشط؛ لا نقل عهدة لها.');
    if (Number(link.courier_user_id) === Number(user.id)) return err(res, 400, 'الشحنة في عهدتك بالفعل.');
    if (link.section_status !== 'active') return err(res, 400, 'قسم المندوب المسلِّم مجمد/مقفول ولا يقبل نقل العهدة.');
    if (!['withCourier', 'postponed', 'returned', 'cancelled', 'evasion'].includes(order.status)) return err(res, 400, 'نقل العهدة لشحنة غير مسلّمة فقط.');
    if (order.custody_status !== 'with_courier' || order.warehouse_received) return err(res, 400, 'الطرد استُلم بالمخزن أو خرج من عهدة المندوب؛ لا نقل عهدة له.');
    const pendingOther = await DB.get("SELECT * FROM custody_transfer_requests WHERE order_id=? AND status='pending' ORDER BY id DESC LIMIT 1", [order.id]);
    if (pendingOther && Number(pendingOther.to_courier_user_id) !== Number(user.id)) return err(res, 409, 'يوجد طلب نقل معلق لهذا الطرد لمندوب آخر؛ لم يتغير شيء.');
    const otherScans = await DB.get("SELECT COUNT(*) c FROM piece_scans WHERE order_id=? AND stage='transfer' AND COALESCE(user_id,0)<>?", [order.id, user.id]);
    if (!pendingOther && Number(otherScans.c) > 0) return err(res, 409, 'قطعة من هذا الطرد ممسوحة لطلب نقل آخر؛ لم يتغير شيء.');
    const progress = await recordPieceScans(order, 'transfer', [pieceIndex], user.id);
    const fromName = await courierNameById(link.courier_user_id);
    if (!progress.complete) return send(res, 200, { ok: true, partial: true, code: order.code, scanned: progress.count, total: progress.total, message: 'اتمسح ' + progress.count + ' من ' + progress.total + ' — ناقص قطعة؛ لم يُطلب النقل بعد والطرد على اسم المندوب ' + fromName + '.' });
    let requestId = pendingOther ? pendingOther.id : null;
    if (!requestId) {
      try {
        requestId = await DB.insertId('INSERT INTO custody_transfer_requests(order_id,from_courier_user_id,to_courier_user_id,from_trip_courier_id,requested_by,note) VALUES(?,?,?,?,?,?)',
          [order.id, link.courier_user_id, user.id, link.trip_courier_id, user.name, String(b.note || '')]);
      } catch (e) {
        if (/unique|duplicate/i.test(String(e && e.message || e))) return err(res, 409, 'يوجد طلب نقل معلق لهذا الطرد لمندوب آخر؛ لم يتغير شيء.');
        throw e;
      }
      await audit(user, 'custody_transfer.requested', 'order', order.id, { from_courier_user_id: link.courier_user_id }, { request_id: requestId, to_courier_user_id: user.id, code: order.code });
    }
    return send(res, 200, { ok: true, pending: true, request_id: requestId, code: order.code, from_courier_user_id: link.courier_user_id, from_courier_name: fromName, message: 'اتمسح الطرد وطلب النقل بانتظار موافقة المندوب ' + fromName + '؛ الطرد لسه على اسمه ومسؤوليته حتى يوافق.' });
    } finally { releaseCustody(); }
  }
  if (p === '/api/courier/transfer-requests' && req.method === 'GET') {
    if (!requireRole(res, user, ['courier'])) return;
    const rows = await DB.all(`SELECT r.*, o.code order_code, o.customer_name, fu.name from_courier_name, tu.name to_courier_name
      FROM custody_transfer_requests r JOIN orders o ON o.id=r.order_id
      LEFT JOIN users fu ON fu.id=r.from_courier_user_id LEFT JOIN users tu ON tu.id=r.to_courier_user_id
      WHERE r.status='pending' AND (r.from_courier_user_id=? OR r.to_courier_user_id=?) ORDER BY r.id`, [user.id, user.id]);
    return send(res, 200, { ok: true, incoming: rows.filter(r => Number(r.from_courier_user_id) === Number(user.id)), outgoing: rows.filter(r => Number(r.to_courier_user_id) === Number(user.id)) });
  }
  const transferDecisionMatch = p.match(/^\/api\/courier\/transfer-requests\/(\d+)\/(approve|reject)$/);
  if (transferDecisionMatch && req.method === 'POST') {
    if (!requireRole(res, user, ['courier'])) return;
    const requestId = Number(transferDecisionMatch[1]);
    const decision = transferDecisionMatch[2];
    const request = await DB.get('SELECT * FROM custody_transfer_requests WHERE id=?', [requestId]);
    if (!request) return err(res, 404, 'طلب نقل غير موجود.');
    if (Number(request.from_courier_user_id) !== Number(user.id)) return err(res, 403, 'موافقة النقل للمندوب المسلِّم صاحب العهدة فقط.');
    const decided = await withCustodyLock(() => decideTransferRequest(user, requestId, decision, 'giver', ''));
    if (decided.error) return err(res, decided.code || 400, decided.error);
    if (decided.duplicate) return send(res, 200, { ok: true, duplicate: true, status: decided.status });
    if (decided.status === 'rejected') return send(res, 200, { ok: true, status: 'rejected', message: 'رُفض طلب النقل؛ الطرد يبقى على اسمك ومسؤوليتك.' });
    return send(res, 200, { ok: true, status: 'approved', approval_type: 'giver', trip_id: decided.moved.trip_id, trip_courier_id: decided.moved.to_trip_courier_id, order: await orderRow(await DB.get('SELECT * FROM orders WHERE id=?', [request.order_id])) });
  }
  /* اعتماد مكتب لنقل معلق: المسلِّم غير متاح عند باب العميل؛ المكتب يعتمد بعد
     مكالمة، وتُسجل الموافقة باسم الموظف وسببها وتظهر «اعتماد مكتب». */
  const officeTransferMatch = p.match(/^\/api\/courier\/transfer-requests\/(\d+)\/office-approve$/);
  if (officeTransferMatch && req.method === 'POST') {
    if (!requireOnlineGate(req, res)) return;
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const requestId = Number(officeTransferMatch[1]);
    const b = await readBody(req);
    const reason = String(b.reason || b.decision_reason || '').trim();
    if (!reason) return err(res, 400, 'سبب اعتماد المكتب مطلوب (مثال: تمت مكالمة المسلِّم ووافق).');
    const request = await DB.get('SELECT * FROM custody_transfer_requests WHERE id=?', [requestId]);
    if (!request) return err(res, 404, 'طلب نقل غير موجود.');
    const decided = await withCustodyLock(() => decideTransferRequest(user, requestId, 'approve', 'office', reason));
    if (decided.error) return err(res, decided.code || 400, decided.error);
    if (decided.duplicate) return send(res, 200, { ok: true, duplicate: true, status: decided.status });
    return send(res, 200, { ok: true, status: 'approved', approval_type: 'office', approval_label: 'اعتماد مكتب', decided_by: user.name, decision_reason: reason, trip_id: decided.moved.trip_id, trip_courier_id: decided.moved.to_trip_courier_id, order: await orderRow(await DB.get('SELECT * FROM orders WHERE id=?', [request.order_id])) });
  }

  if (p === '/api/followup' && req.method === 'GET') {
    if (!requireRole(res, user, ['followup', 'manager'])) return;
    const tab = url.searchParams.get('tab') || 'pending';
    const q = String(url.searchParams.get('q') || '').trim();
    if (tab === 'pending' || tab === 'decisions') {
      const where = tab === 'pending' ? "status='pending'" : "status<>'pending'";
      const page = await keysetQuery('evasion_requests', ' WHERE ' + where, [], url);
      const orderIds = page.rows.map(e => e.order_id);
      const orderMap = new Map();
      if (orderIds.length) {
        const rows = await orderRowsBatch(await DB.all('SELECT * FROM orders WHERE id IN (' + placeholders(orderIds.length) + ')', orderIds));
        rows.forEach(o => orderMap.set(o.id, o));
      }
      const evasions = page.rows.map(e => ({ ...e, photo_path: e.photo_name ? '/api/photos/' + e.photo_name : '', order: orderMap.get(e.order_id) || null }));
      const filtered = q ? evasions.filter(e => e.order && (String(e.order.code).toLowerCase().includes(q.toLowerCase()) || String(e.order.customer_name).toLowerCase().includes(q.toLowerCase()) || String(e.order.phone).includes(q))) : evasions;
      return send(res, 200, { ok: true, tab, evasion_requests: filtered, orders: [], total: page.total, page_size: page.page_size, has_more: page.has_more, next_cursor: page.next_cursor });
    }
    const status = tab === 'cancelled' ? 'cancelled' : tab === 'returned' ? 'returned' : 'postponed';
    const where = ['status=?'];
    const params = [status];
    if (q) { const sc = DB.searchClause(q); if (sc) { where.push(sc.sql); params.push(...sc.params); } }
    const page = await keysetQuery('orders', ' WHERE ' + where.join(' AND '), params, url);
    return send(res, 200, { ok: true, tab, evasion_requests: [], orders: await orderRowsBatch(page.rows), total: page.total, page_size: page.page_size, has_more: page.has_more, next_cursor: page.next_cursor });
  }

  if (p === '/api/dashboard/daily' && req.method === 'GET') {
    if (!requireRole(res, user, ['manager', 'office', 'followup'])) return;
    const dateParam = url.searchParams.get('date') || undefined;
    if (dateParam && !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) return err(res, 400, 'تاريخ اليومية بصيغة YYYY-MM-DD بتوقيت القاهرة.');
    try { return send(res, 200, { ok: true, daily: await dailyDashboard(dateParam) }); }
    catch (e) { return err(res, 400, 'تاريخ يومية غير صالح بتوقيت القاهرة.'); }
  }

  if (p === '/api/orders' && req.method === 'GET') {
    const where = [];
    const params = [];
    const scope = recentScope(url);
    if (user.role === 'warehouse') where.push(WAREHOUSE_SQL);
    if (user.role === 'courier') { where.push("id IN (SELECT t.order_id FROM trip_orders t JOIN trip_couriers tc ON tc.id=t.trip_courier_id WHERE tc.courier_user_id=? AND COALESCE(t.result_status,'')<>'transferred_out')"); params.push(user.id); }
    const status = url.searchParams.get('status');
    if (status) { where.push('status=?'); params.push(status); }
    if (url.searchParams.get('custody_status')) { where.push('custody_status=?'); params.push(url.searchParams.get('custody_status')); }
    if (url.searchParams.get('merchant_id')) { where.push('merchant_id=?'); params.push(Number(url.searchParams.get('merchant_id'))); }
    if (url.searchParams.get('area_id')) { where.push('area_id=?'); params.push(Number(url.searchParams.get('area_id'))); }
    if (url.searchParams.get('settled') === '1') where.push('settled=1');
    if (url.searchParams.get('settled') === '0') where.push('settled=0');
    if (url.searchParams.get('warehouse_pending') === '1') where.push(WAREHOUSE_PENDING_SQL);
    if (url.searchParams.get('needs_review') === '1') where.push('needs_review=1');
    if (url.searchParams.get('not_found') === '1') where.push('not_found=1');
    const stale = url.searchParams.get('stale');
    const sinceExpr = "CASE WHEN custody_since='' OR custody_since IS NULL THEN created_at ELSE custody_since END";
    if (stale === 'yellow') { where.push("custody_status IN ('awaiting_pickup','warehouse_ready','with_courier','warehouse_postponed') AND " + sinceExpr + '<=? AND ' + sinceExpr + '>?'); params.push(custodySqlStamp(24 * 3600000), custodySqlStamp(48 * 3600000)); }
    if (stale === 'red') { where.push("custody_status IN ('awaiting_pickup','warehouse_ready','with_courier','warehouse_postponed') AND " + sinceExpr + '<=?'); params.push(custodySqlStamp(48 * 3600000)); }
    if (stale === 'return') { where.push("custody_status IN ('warehouse_return_final','warehouse_return') AND status<>'postponed' AND " + sinceExpr + '<=?'); params.push(custodySqlStamp(72 * 3600000)); }
    if (url.searchParams.get('created_from')) { where.push('created_at>=?'); params.push(url.searchParams.get('created_from')); }
    else if (!scope.archive && user.role !== 'warehouse' && user.role !== 'courier') { where.push('created_at>=?'); params.push(scope.fromSql); }
    if (url.searchParams.get('created_to')) { where.push('created_at<?'); params.push(url.searchParams.get('created_to')); }
    const q = String(url.searchParams.get('q') || '').trim();
    if (q) { const sc = DB.searchClause(q); if (sc) { where.push(sc.sql); params.push(...sc.params); } }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const page = await keysetQuery('orders', whereSql, params, url);
    let orders = user.role === 'warehouse' ? await warehouseRowsBatch(page.rows) : await orderRowsBatch(page.rows);
    if (user.role === 'courier') orders = orders.map(courierOrderView);
    return send(res, 200, {
      ok: true, orders, total: page.total, page_size: page.page_size,
      page: 1, total_pages: Math.max(1, Math.ceil(page.total / page.page_size)),
      has_more: page.has_more, next_cursor: page.next_cursor,
      scope: { days: scope.days, archive: scope.archive }
    });
  }

  /* أماكن المخزن: إدارة من البيانات الأساسية، وكود الطباعة LOC-<code>. */
  if (p === '/api/warehouse-locations' && req.method === 'GET') {
    if (!requireRole(res, user, ['warehouse', 'office', 'manager'])) return;
    const rows = await DB.all('SELECT * FROM warehouse_locations ORDER BY code');
    return send(res, 200, { ok: true, warehouse_locations: rows.map(locationView) });
  }
  if (p === '/api/warehouse-locations' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    const code = normalizeLocationCode(b.code);
    const name = String(b.name || '').trim();
    const kind = LOCATION_KINDS.includes(b.kind) ? b.kind : 'general';
    if (!code) return err(res, 400, 'كود المكان غير صالح؛ حروف وأرقام وشرطة حتى 24 حرفًا.');
    if (!name) return err(res, 400, 'اسم المكان مطلوب.');
    if (b.postpone_until && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.postpone_until))) return err(res, 400, 'تاريخ رف المؤجل بصيغة YYYY-MM-DD.');
    if (await DB.get('SELECT id FROM warehouse_locations WHERE code=?', [code])) return err(res, 400, 'كود المكان مستخدم بالفعل: LOC-' + code);
    const id = await DB.insertId('INSERT INTO warehouse_locations(code,name,kind,merchant_id,area_id,postpone_until) VALUES(?,?,?,?,?,?)',
      [code, name, kind, b.merchant_id ? Number(b.merchant_id) : null, b.area_id ? Number(b.area_id) : null, String(b.postpone_until || '')]);
    await audit(user, 'warehouse_location.create', 'warehouse_location', id, null, { code, name, kind });
    return send(res, 200, { ok: true, warehouse_location: locationView(await DB.get('SELECT * FROM warehouse_locations WHERE id=?', [id])) });
  }
  const locationMatch = p.match(/^\/api\/warehouse-locations\/(\d+)$/);
  if (locationMatch && (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'POST')) {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const loc = await DB.get('SELECT * FROM warehouse_locations WHERE id=?', [Number(locationMatch[1])]);
    if (!loc) return err(res, 404, 'مكان مخزن غير موجود.');
    const b = await readBody(req);
    const code = b.code !== undefined ? normalizeLocationCode(b.code) : loc.code;
    if (!code) return err(res, 400, 'كود المكان غير صالح.');
    if (code !== loc.code && await DB.get('SELECT id FROM warehouse_locations WHERE code=? AND id<>?', [code, loc.id])) return err(res, 400, 'كود المكان مستخدم بالفعل: LOC-' + code);
    const kind = b.kind !== undefined ? (LOCATION_KINDS.includes(b.kind) ? b.kind : loc.kind) : loc.kind;
    await DB.run('UPDATE warehouse_locations SET code=?, name=?, kind=?, merchant_id=?, area_id=?, postpone_until=?, active=? WHERE id=?',
      [code, b.name !== undefined ? String(b.name).trim() || loc.name : loc.name, kind,
       b.merchant_id !== undefined ? (b.merchant_id ? Number(b.merchant_id) : null) : loc.merchant_id,
       b.area_id !== undefined ? (b.area_id ? Number(b.area_id) : null) : loc.area_id,
       b.postpone_until !== undefined ? String(b.postpone_until || '') : (loc.postpone_until || ''),
       b.active !== undefined ? (b.active ? 1 : 0) : loc.active, loc.id]);
    await audit(user, 'warehouse_location.update', 'warehouse_location', loc.id, { code: loc.code, name: loc.name }, { code, name: b.name || loc.name, kind });
    return send(res, 200, { ok: true, warehouse_location: locationView(await DB.get('SELECT * FROM warehouse_locations WHERE id=?', [loc.id])) });
  }

  /* تقدم جلسة الرجوع: اسم المندوب وعدّاد «رجّع X من Y» وقائمة الناقص حيًا. */
  if (p === '/api/warehouse/return-session-progress' && req.method === 'GET') {
    if (!requireRole(res, user, ['warehouse', 'office', 'manager'])) return;
    const courierId = Number(url.searchParams.get('courier_user_id') || 0);
    if (!courierId) return err(res, 400, 'حدد المندوب أولًا.');
    const progress = await returnSessionProgress(courierId);
    if (!progress) return err(res, 404, 'مندوب غير موجود.');
    return send(res, 200, { ok: true, ...progress });
  }

  /* «دوّر على أوردر»: بحث سريع يعرض العهدة والمكان وآخر مسح فورًا دون تغيير أي
     شيء؛ البحث ليس دليل رؤية فلا يزيل «مش لاقيه» ولا يحدّث آخر مسح. العلامة
     تزول بالمسح الفعلي في مسارات التشغيل أو بحسم مدير بسبب مكتوب. */
  if (p === '/api/warehouse/lookup' && req.method === 'GET') {
    if (!requireRole(res, user, ['warehouse', 'office', 'manager'])) return;
    const q = String(url.searchParams.get('q') || '').trim();
    if (!q) return err(res, 400, 'اكتب كود الأوردر أو الهاتف أو اسم العميل.');
    let rows = [];
    let scanned = false;
    const exact = await findOrderByScannedCode(q);
    if (exact && scannedPieceIndex(q, exact) != null) {
      rows = [await DB.get('SELECT * FROM orders WHERE id=?', [exact.id])];
    } else {
      const sc = DB.searchClause(q);
      rows = sc ? await DB.all('SELECT * FROM orders WHERE ' + sc.sql + ' ORDER BY id DESC LIMIT 20', sc.params) : [];
    }
    const views = await warehouseRowsBatch(rows);
    for (const view of views) {
      const raw = rows.find(r => Number(r.id) === Number(view.id));
      const conflict = raw ? await custodyConflictFor(raw, view.section_status) : null;
      view.custody_conflict = conflict;
      view.custody_conflict_message = conflict ? conflict.message : '';
      view.current_courier_name = conflict ? conflict.courier_name : (view.courier_name || '');
      view.current_courier_user_id = conflict ? conflict.courier_user_id : (view.courier_user_id || null);
    }
    return send(res, 200, { ok: true, q, scanned, orders: views });
  }

  if (p === '/api/warehouse/queue' && req.method === 'GET') {
    if (!requireRole(res, user, ['warehouse', 'manager', 'office'])) return;
    const mode = url.searchParams.get('mode') || 'returns';
    const where = [];
    const params = [];
    if (mode === 'intake') where.push("custody_status='awaiting_pickup'");
    else if (mode === 'ready') where.push("custody_status='warehouse_ready'");
    else if (mode === 'return_handover') where.push("custody_status IN ('warehouse_return_final','warehouse_return') AND status<>'postponed'");
    else if (mode === 'postponed') where.push("custody_status='warehouse_postponed'");
    else if (mode === 'in_warehouse') where.push("custody_status IN ('warehouse_ready','warehouse_postponed','warehouse_return_final','warehouse_return')");
    else where.push(WAREHOUSE_PENDING_SQL);
    if (url.searchParams.get('status')) { where.push('status=?'); params.push(url.searchParams.get('status')); }
    if (url.searchParams.get('merchant_id')) { where.push('merchant_id=?'); params.push(Number(url.searchParams.get('merchant_id'))); }
    const q = String(url.searchParams.get('q') || '').trim();
    if (q) { const sc = DB.searchClause(q); if (sc) { where.push(sc.sql); params.push(...sc.params); } }
    const page = await keysetQuery('orders', ' WHERE ' + where.join(' AND '), params, url);
    const alerts = await custodyAlerts();
    return send(res, 200, {
      ok: true, mode, orders: await warehouseRowsBatch(page.rows),
      total: page.total, page_size: page.page_size, page: 1,
      total_pages: Math.max(1, Math.ceil(page.total / page.page_size)),
      has_more: page.has_more, next_cursor: page.next_cursor,
      alerts
    });
  }

  /* استلام جماعي بطلب واحد: مسح/لصق أكواد، كل كود بنتيجته دون إيقاف الباقي.
     جلسة مكان: كود LOC-<code> أو location_code يثبّت الرف للطرود التالية؛ بلا جلسة
     المكان تلقائي (فرز للعادي، مرتجعات/لاغي للراسل، مؤجل بتاريخه). تعارض العهدة
     الحقيقي يذهب بمسحة واحدة لرف المشاكل ولا يوقف أمين المخزن؛ المكتب يحسم لاحقًا. */
  if (p === '/api/warehouse/receive-bulk' && req.method === 'POST') {
    if (!requireRole(res, user, ['warehouse', 'manager'])) return;
    const b = await readBody(req);
    const releaseCustody = await acquireCustodyLock();
    try {
    const mode = b.mode === 'intake' ? 'intake' : b.mode === 'return' ? 'return' : 'auto';
    const codes = (Array.isArray(b.codes) ? b.codes.join('\n') : String(b.codes || b.code || '')).split(/[\s,;،]+/).map(s => C.normalizeScanInput(s.trim()).trim()).filter(Boolean).slice(0, 2000);
    const ids = Array.isArray(b.order_ids) ? b.order_ids.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    if (!codes.length && !ids.length) return err(res, 400, 'اكتب كود شحنة واحدًا على الأقل أو الصق قائمة أكواد.');
    const locInput = await resolveWarehouseLocationInput(b);
    if (locInput.error) return err(res, 400, locInput.error);
    let sessionLocation = locInput.location || null;
    const returnSession = await resolveReturnSession(b);
    if (returnSession.error) return err(res, 400, returnSession.error);
    const rows = [];
    const scannedByCode = codes.length ? await ordersByScannedCodes(codes) : new Map();
    rows.push(...[...new Map([...scannedByCode.values()].map(r => [r.id, r])).values()]);
    if (ids.length) {
      for (let i = 0; i < ids.length; i += 400) {
        const chunk = ids.slice(i, i + 400);
        rows.push(...await DB.all('SELECT * FROM orders WHERE id IN (' + placeholders(chunk.length) + ')', chunk));
      }
    }
    const byCode = scannedByCode;
    const byId = new Map(rows.map(r => [r.id, r]));
    const sectionByOrder = await warehouseSectionStatuses(rows.map(r => r.id));
    const results = [];
    const intakeIds = [];
    const postponedIds = [];
    const finalIds = [];
    const locationByOrder = new Map();
    const seenKeys = new Set();
    const pieceIndexesByOrder = new Map();
    const resultByOrder = new Map();
    const classify = async (key, o, pieceIndex, viaId) => {
      if (!o) { results.push({ key, result: 'error', message: UNKNOWN_SCAN_MESSAGE }); return; }
      if (o.settled && o.custody_status === 'closed') { results.push({ key, code: o.code, result: 'error', message: 'الشحنة مقفولة ومُسوّاة.' }); return; }
      if (!viaId && pieceIndex == null) {
        const viaExternal = o.external_ref && (key === o.external_ref || String(key).startsWith(o.external_ref + '-'));
        results.push({ key, code: o.code, result: 'error', message: viaExternal ? 'الباركود الخارجي لا يُحتسب لشحنة متعددة القطع؛ امسح ملصق كل قطعة داخليًا (' + o.code + '-1 … ' + o.code + '-' + piecesTotalOf(o) + ').' : 'الشحنة متعددة القطع؛ امسح كل قطعة على حدة (' + o.code + '-1 … ' + o.code + '-' + piecesTotalOf(o) + ').' });
        return;
      }
      const isIntake = o.custody_status === 'awaiting_pickup';
      const sectionInfo = sectionByOrder.get(Number(o.id));
      const isReturn = isWarehousePending(o, sectionInfo && sectionInfo.section_status);
      const stage = isIntake ? 'intake' : 'return';
      /* جلسة الرجوع إجبارية لطرد بعهدة مندوب: بلا جلسة يُطلب مسح كود المندوب،
         وفي الاستلام العام أو جلسة مندوب آخر يذهب رف المشاكل كتعارض. */
      if (hasCourierCustody(o, sectionInfo) && (mode === 'return' || mode === 'auto') && !returnSessionMatches(returnSession, sectionInfo)) {
        const ownerName = sectionInfo.courier_name || await courierNameById(sectionInfo.courier_user_id);
        if (!returnSession.courierId && !returnSession.general) {
          if (!viaId) await noteOrderScanById(o, 'warehouse_scan', user.id);
          results.push({ key, code: o.code, result: 'error', current_courier_user_id: sectionInfo.courier_user_id, current_courier_name: ownerName, message: 'امسح كود المندوب أولًا لفتح جلسة الرجوع؛ الطرد بعهدة المندوب ' + ownerName + '.' });
          return;
        }
        if (!viaId) await noteOrderScanById(o, 'conflict_scan', user.id);
        const conflict = await markCustodyConflict(user, o, sectionInfo);
        results.push({ key, code: o.code, result: 'custody_conflict', custody_conflict: true, current_courier_user_id: sectionInfo.courier_user_id, current_courier_name: conflict.courierName, warehouse_location: locationView(conflict.problem), message: conflict.message });
        return;
      }
      const completePieces = async () => {
        /* الاستلام بالمعرّف لا يخترع مسحات لشحنة متعددة القطع؛ يكتمل فقط إن كانت قطعها ممسوحة. */
        if (viaId) return piecesTotalOf(o) > 1 ? recordPieceScans(o, stage, [], user.id) : recordAllPieceScans(o, stage, user.id);
        const idxs = pieceIndexesByOrder.get(o.id) || [];
        return recordPieceScans(o, stage, idxs, user.id);
      };
      const assignLocation = async custody => {
        const location = await locationForWarehouseReceipt(o, custody, sessionLocation);
        locationByOrder.set(o.id, location ? location.id : null);
        return location;
      };
      if ((mode === 'intake' || mode === 'auto') && isIntake) {
        const progress = await completePieces();
        if (!progress.complete) { results.push({ key, code: o.code, result: 'partial_pieces', scanned: progress.count, total: progress.total, message: pieceProgressMessage(progress) }); return; }
        const location = await assignLocation('warehouse_ready');
        if (!intakeIds.includes(o.id)) intakeIds.push(o.id);
        results.push({ key, code: o.code, result: 'received_intake', warehouse_location: locationView(location), message: 'استُلمت من الراسل وأصبحت جاهزة للتوزيع' + (location ? ' — مكانها ' + locationScanCode(location) + ' ' + location.name : '') + '.' }); return;
      }
      if ((mode === 'return' || mode === 'auto') && isReturn && (o.status === 'withCourier' || o.status === 'new')) {
        if (!viaId) await noteOrderScanById(o, 'warehouse_scan', user.id);
        results.push({ key, code: o.code, result: 'error', message: 'سجّل حالة الشحنة أولًا قبل تأكيد استلامها بالمخزن.' }); return;
      }
      if ((mode === 'return' || mode === 'auto') && isReturn) {
        const progress = await completePieces();
        if (!progress.complete) { results.push({ key, code: o.code, result: 'partial_pieces', scanned: progress.count, total: progress.total, message: pieceProgressMessage(progress) }); return; }
        const custody = o.status === 'postponed' ? 'warehouse_postponed' : 'warehouse_return_final';
        const location = await assignLocation(custody);
        if (o.status === 'postponed') { if (!postponedIds.includes(o.id)) postponedIds.push(o.id); const entry = { key, code: o.code, result: 'received_return', warehouse_location: locationView(location), message: 'استُلم المؤجل بالمخزن لإعادة التوزيع' + (location ? ' — مكانه ' + locationScanCode(location) + ' ' + location.name : '') + '.' }; results.push(entry); resultByOrder.set(o.id, entry); }
        else { if (!finalIds.includes(o.id)) finalIds.push(o.id); const entry = { key, code: o.code, result: 'received_return', warehouse_location: locationView(location), message: 'استُلم المرتجع النهائي بالمخزن بانتظار الراسل' + (location ? ' — مكانه ' + locationScanCode(location) + ' ' + location.name : '') + '.' }; results.push(entry); resultByOrder.set(o.id, entry); }
        return;
      }
      if (o.custody_status === 'warehouse_ready' || o.custody_status === 'warehouse_postponed' || o.custody_status === 'warehouse_return_final' || o.custody_status === 'warehouse_return' || (o.warehouse_received && !isWarehousePending(o, sectionInfo && sectionInfo.section_status))) {
        if (!viaId) {
          await noteOrderScanById(o, 'warehouse_scan', user.id);
          /* مسح مكرر داخل جلسة مكان ينقل الطرد فعليًا للرف الحالي، ويكمل مسح رجوع قديم ناقص. */
          if (WAREHOUSE_CUSTODIES.includes(o.custody_status)) await recordPieceScans(o, o.custody_status === 'warehouse_ready' ? 'intake' : 'return', [pieceIndex], user.id);
          if (sessionLocation && WAREHOUSE_CUSTODIES.includes(o.custody_status)) await DB.run('UPDATE orders SET warehouse_location_id=? WHERE id=?', [sessionLocation.id, o.id]);
        }
        results.push({ key, code: o.code, result: 'duplicate', warehouse_location: locationView(sessionLocation), message: 'مستلمة من قبل؛ لم تتغير العهدة' + (sessionLocation ? ' ومكانها الآن ' + locationScanCode(sessionLocation) : '') + '.' }); return;
      }
      if (!viaId) await noteOrderScanById(o, 'warehouse_scan', user.id);
      results.push({ key, code: o.code, result: 'error', message: 'العهدة الحالية لا تقبل هذا الاستلام: ' + (CUSTODY_LABELS[o.custody_status] || o.custody_status) + '.' });
    };
    for (const code of codes) {
      if (/^LOC-/i.test(code)) {
        const locCode = normalizeLocationCode(code);
        const loc = locCode ? await DB.get('SELECT * FROM warehouse_locations WHERE code=?', [locCode]) : null;
        if (!loc || Number(loc.active) === 0) { results.push({ key: code, result: 'error', message: 'كود مكان غير معروف: ' + code }); continue; }
        sessionLocation = loc;
        results.push({ key: code, result: 'location_session', warehouse_location: locationView(loc), message: 'جلسة مكان: ' + locationScanCode(loc) + ' — ' + loc.name + '؛ الطرود التالية على هذا الرف.' });
        continue;
      }
      if (seenKeys.has('c:' + code)) { results.push({ key: code, result: 'duplicate', message: 'الكود مكرر داخل القائمة.' }); continue; }
      seenKeys.add('c:' + code);
      const o = byCode.get(code);
      const idx = o ? scannedPieceIndex(code, o) : null;
      if (o && idx != null) { if (!pieceIndexesByOrder.has(o.id)) pieceIndexesByOrder.set(o.id, []); pieceIndexesByOrder.get(o.id).push(idx); }
      await classify(code, o, idx, false);
    }
    for (const id of ids) { if (seenKeys.has('i:' + id)) continue; seenKeys.add('i:' + id); await classify(String(id), byId.get(id), null, true); }
    const groupByLocation = list => {
      const groups = new Map();
      list.forEach(oid => { const locId = locationByOrder.get(oid) || null; if (!groups.has(locId)) groups.set(locId, []); groups.get(locId).push(oid); });
      return groups;
    };
    const appliedReturnIds = [];
    await DB.transaction(async () => {
      for (const [locId, list] of groupByLocation(intakeIds)) {
        for (let i = 0; i < list.length; i += 400) {
          const chunk = list.slice(i, i + 400);
          await DB.run("UPDATE orders SET custody_status='warehouse_ready', custody_since=?, received_at=?, warehouse_location_id=?, custody_conflict_courier_user_id=NULL, custody_conflict_at='', custody_conflict_by='', custody_conflict_reason='', version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id IN (" + placeholders(chunk.length) + ") AND custody_status='awaiting_pickup'", [custodySqlStamp(), custodySqlStamp(), locId, ...chunk]);
        }
      }
      /* تحديث رجوع مشروط بقسم العهدة الحالي: نقل متزامن يغيّر القسم فيُرفض
         الاستلام بدل إقفال عهدة المندوب الجديد بجلسة القديم. */
      for (const [list, custody] of [[postponedIds, 'warehouse_postponed'], [finalIds, 'warehouse_return_final']]) {
        for (const oid of list) {
          const snapshot = byId.get(oid) || {};
          const applied = await DB.run("UPDATE orders SET warehouse_received=1, exchange_received=CASE WHEN is_exchange=1 THEN 1 ELSE exchange_received END, custody_status='" + custody + "', custody_since=?, returned_at=?, warehouse_location_id=?, custody_conflict_courier_user_id=NULL, custody_conflict_at='', custody_conflict_by='', custody_conflict_reason='', version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=? AND (custody_status='with_courier' OR (is_exchange=1 AND exchange_received=0 AND custody_status IN ('warehouse_return_final','warehouse_postponed','warehouse_ready'))) AND COALESCE(current_trip_courier_id,0)=?",
            [custodySqlStamp(), custodySqlStamp(), locationByOrder.get(oid) || null, oid, Number(snapshot.current_trip_courier_id) || 0]);
          if (applied.changes === 1) appliedReturnIds.push(oid);
          else {
            const entry = resultByOrder.get(oid);
            if (entry) { entry.result = 'error'; entry.message = 'تغيرت عهدة الشحنة أثناء الاستلام؛ لم تُستلم.'; }
          }
        }
      }
      /* اكتمل الاستلام: مسح الإسناد القادم يبدأ من الصفر. */
      const doneIds = [...intakeIds, ...appliedReturnIds];
      for (let i = 0; i < doneIds.length; i += 400) {
        const chunk = doneIds.slice(i, i + 400);
        await DB.run("DELETE FROM piece_scans WHERE stage='assign' AND order_id IN (" + placeholders(chunk.length) + ')', chunk);
      }
    });
    await rejectPendingTransfersOnWarehouse(appliedReturnIds, user.id);
    for (const oid of appliedReturnIds) await resolveParcelShortagesForOrder(oid, user, 'استُلم الطرد بالمخزن بمسح رجوع');
    await audit(user, 'warehouse.receive_bulk', 'order', '', null, { mode, intake: intakeIds.length, postponed: postponedIds.length, returns: finalIds.length, conflicts: results.filter(r => r.result === 'custody_conflict').length, total: results.length });
    const received = results.filter(r => r.result === 'received_intake' || r.result === 'received_return').length;
    if (received) broadcastLocal('warehouse.received', { received, intake: intakeIds.length, postponed: postponedIds.length, returns: finalIds.length, by: user.name });
    return send(res, 200, { ok: true, mode, received, duplicates: results.filter(r => r.result === 'duplicate').length, errors: results.filter(r => r.result === 'error').length, conflicts: results.filter(r => r.result === 'custody_conflict').length, location_session: locationView(sessionLocation), results });
    } finally { releaseCustody(); }
  }

  /* محضر استلام دفعة تاجر: راسل + عدد معلن + مسح أكواد؛ المستلم يصبح جاهزًا للتوزيع،
     والمحضر سجل رسمي بعدّاد مقابل المعلن وقابل للطباعة والتصدير للراسل. */
  if (p === '/api/warehouse/intake-receipt' && req.method === 'POST') {
    if (!requireRole(res, user, ['warehouse', 'manager'])) return;
    const b = await readBody(req);
    const merchantId = Number(b.merchant_id);
    if (!merchantId) return err(res, 400, 'اختر الراسل أولًا.');
    const merchant = await DB.get('SELECT * FROM merchants WHERE id=?', [merchantId]);
    if (!merchant) return err(res, 404, 'راسل غير موجود.');
    const declared = Math.max(0, Math.floor(C.num(b.declared_count)));
    const codes = parseCodeList(Array.isArray(b.codes) ? b.codes.join('\n') : (b.codes || b.code || ''));
    const ids = Array.isArray(b.order_ids) ? b.order_ids.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    if (!codes.length && !ids.length) return err(res, 400, 'امسح كود شحنة واحدًا على الأقل في محضر الاستلام.');
    const locInput = await resolveWarehouseLocationInput(b);
    if (locInput.error) return err(res, 400, locInput.error);
    let sessionLocation = locInput.location || null;
    const rows = [];
    const scannedByCode = codes.length ? await ordersByScannedCodes(codes) : new Map();
    rows.push(...[...new Map([...scannedByCode.values()].map(r => [r.id, r])).values()]);
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      rows.push(...await DB.all('SELECT * FROM orders WHERE id IN (' + placeholders(chunk.length) + ')', chunk));
    }
    const byCode = scannedByCode;
    const byId = new Map(rows.map(r => [r.id, r]));
    const results = [];
    const receiveIds = [];
    const seen = new Set();
    const receiptPieceIndexes = new Map();
    const receiptLocationByOrder = new Map();
    const classifyReceipt = async (key, o, pieceIndex, viaId) => {
      if (!o) { results.push({ key, result: 'error', message: 'كود غير موجود في النظام.' }); return; }
      if (Number(o.merchant_id || 0) !== merchantId) { results.push({ key, code: o.code, result: 'error', message: 'الشحنة ليست لهذا الراسل.' }); return; }
      if (!viaId && pieceIndex == null) {
        const viaExternal = o.external_ref && (key === o.external_ref || String(key).startsWith(o.external_ref + '-'));
        results.push({ key, code: o.code, result: 'error', message: viaExternal ? 'الباركود الخارجي لا يُحتسب لشحنة متعددة القطع؛ امسح ملصق كل قطعة داخليًا (' + o.code + '-1 … ' + o.code + '-' + piecesTotalOf(o) + ').' : 'الشحنة متعددة القطع؛ امسح كل قطعة على حدة (' + o.code + '-1 … ' + o.code + '-' + piecesTotalOf(o) + ').' });
        return;
      }
      if (o.custody_status === 'awaiting_pickup') {
        const progress = viaId
          ? (piecesTotalOf(o) > 1 ? await recordPieceScans(o, 'intake', [], user.id) : await recordAllPieceScans(o, 'intake', user.id))
          : await recordPieceScans(o, 'intake', receiptPieceIndexes.get(o.id) || [], user.id);
        if (!progress.complete) { results.push({ key, code: o.code, result: 'partial_pieces', scanned: progress.count, total: progress.total, message: pieceProgressMessage(progress) }); return; }
        const location = await locationForWarehouseReceipt(o, 'warehouse_ready', sessionLocation);
        receiptLocationByOrder.set(o.id, location ? location.id : null);
        if (!receiveIds.includes(o.id)) receiveIds.push(o.id);
        results.push({ key, code: o.code, result: 'received', warehouse_location: locationView(location), message: 'استُلمت وأصبحت جاهزة للتوزيع' + (location ? ' — مكانها ' + locationScanCode(location) + ' ' + location.name : '') + '.' }); return;
      }
      if (o.custody_status === 'warehouse_ready') { results.push({ key, code: o.code, result: 'duplicate', message: 'مستلمة من قبل وجاهزة للتوزيع.' }); return; }
      results.push({ key, code: o.code, result: 'error', message: 'العهدة الحالية لا تقبل استلام دفعة: ' + (CUSTODY_LABELS[o.custody_status] || o.custody_status) + '.' });
    };
    for (const code of codes) {
      if (/^LOC-/i.test(code)) {
        const locCode = normalizeLocationCode(code);
        const loc = locCode ? await DB.get('SELECT * FROM warehouse_locations WHERE code=?', [locCode]) : null;
        if (loc && Number(loc.active) !== 0) sessionLocation = loc;
        continue;
      }
      if (seen.has('c:' + code)) { results.push({ key: code, result: 'duplicate', message: 'الكود مكرر داخل المحضر.' }); continue; }
      seen.add('c:' + code);
      const o = byCode.get(code);
      const idx = o ? scannedPieceIndex(code, o) : null;
      if (o && idx != null) { if (!receiptPieceIndexes.has(o.id)) receiptPieceIndexes.set(o.id, []); receiptPieceIndexes.get(o.id).push(idx); }
      await classifyReceipt(code, o, idx, false);
    }
    for (const id of ids) { if (seen.has('i:' + id)) continue; seen.add('i:' + id); await classifyReceipt(String(id), byId.get(id), null, true); }
    const receivedCodes = results.filter(r => r.result === 'received').map(r => r.code);
    const rejected = results.filter(r => r.result !== 'received');
    const shortage = Math.max(0, declared - receivedCodes.length);
    const extra = Math.max(0, receivedCodes.length - declared);
    let receiptId;
    await DB.transaction(async () => {
      const receiptGroups = new Map();
      receiveIds.forEach(oid => { const locId = receiptLocationByOrder.get(oid) || null; if (!receiptGroups.has(locId)) receiptGroups.set(locId, []); receiptGroups.get(locId).push(oid); });
      for (const [locId, list] of receiptGroups) {
        for (let i = 0; i < list.length; i += 400) {
          const chunk = list.slice(i, i + 400);
          await DB.run("UPDATE orders SET custody_status='warehouse_ready', custody_since=?, received_at=?, warehouse_location_id=?, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id IN (" + placeholders(chunk.length) + ") AND custody_status='awaiting_pickup' AND merchant_id=?", [custodySqlStamp(), custodySqlStamp(), locId, ...chunk, merchantId]);
        }
      }
      receiptId = await DB.insertId('INSERT INTO intake_receipts(merchant_id,declared_count,received_count,shortage_count,extra_count,codes_json,rejected_json,created_by) VALUES(?,?,?,?,?,?,?,?)',
        [merchantId, declared, receivedCodes.length, shortage, extra, JSON.stringify(receivedCodes), JSON.stringify(rejected), user.name]);
    });
    await audit(user, 'warehouse.intake_receipt', 'merchant', merchantId, null, { receipt_id: receiptId, declared, received: receivedCodes.length, shortage, extra });
    if (receivedCodes.length) broadcastLocal('warehouse.received', { received: receivedCodes.length, intake: receivedCodes.length, by: user.name });
    const receipt = await DB.get('SELECT * FROM intake_receipts WHERE id=?', [receiptId]);
    return send(res, 200, { ok: true, receipt: { ...receipt, merchant_name: merchant.name, codes: receivedCodes, rejected }, received: receivedCodes.length, duplicates: results.filter(r => r.result === 'duplicate').length, errors: results.filter(r => r.result === 'error').length, results });
  }
  if (p === '/api/warehouse/intake-receipts' && req.method === 'GET') {
    if (!requireRole(res, user, ['warehouse', 'manager', 'office'])) return;
    const where = [];
    const params = [];
    if (url.searchParams.get('merchant_id')) { where.push('r.merchant_id=?'); params.push(Number(url.searchParams.get('merchant_id'))); }
    const rows = await DB.all('SELECT r.*, m.name merchant_name FROM intake_receipts r JOIN merchants m ON m.id=r.merchant_id' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY r.id DESC LIMIT 50', params);
    return send(res, 200, { ok: true, receipts: rows.map(r => ({ ...r, codes: JSON.parse(r.codes_json || '[]'), rejected: JSON.parse(r.rejected_json || '[]') })) });
  }
  const receiptXlsxMatch = p.match(/^\/api\/warehouse\/intake-receipts\/(\d+)\.xlsx$/);
  if (receiptXlsxMatch && req.method === 'GET') {
    if (!requireRole(res, user, ['warehouse', 'manager', 'office'])) return;
    const receipt = await DB.get('SELECT r.*, m.name merchant_name FROM intake_receipts r JOIN merchants m ON m.id=r.merchant_id WHERE r.id=?', [Number(receiptXlsxMatch[1])]);
    if (!receipt) return err(res, 404, 'محضر استلام غير موجود.');
    const codes = JSON.parse(receipt.codes_json || '[]');
    const rejected = JSON.parse(receipt.rejected_json || '[]');
    const buf = buildXlsx([
      { name: 'محضر الاستلام', rows: [['محضر استلام دفعة', receipt.merchant_name], ['رقم المحضر', receipt.id], ['تاريخ الاستلام', String(receipt.created_at || '').slice(0, 10)], ['العدد المعلن', receipt.declared_count], ['العدد المستلم', receipt.received_count], ['الناقص عن المعلن', receipt.shortage_count], ['الزائد عن المعلن', receipt.extra_count], ['استلم بواسطة', receipt.created_by || '']] },
      { name: 'الأكواد المستلمة', rows: [['الكود']].concat(codes.map(c => [c])) },
      { name: 'الأكواد المرفوضة', rows: [['الكود', 'النتيجة', 'السبب']].concat(rejected.map(r => [r.code || r.key || '', r.result || '', r.message || ''])) }
    ]);
    res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="intake-receipt-' + receipt.id + '.xlsx"', 'Content-Length': buf.length });
    return res.end(buf);
  }

  /* إذن تسليم مرتجعات للراسل: يغلق عهدة الطرود الراجعة مجمعة مع سجل قابل للطباعة والتصدير. */
  if (p === '/api/warehouse/return-handover' && req.method === 'POST') {
    if (!requireOnlineGate(req, res)) return;
    if (!requireRole(res, user, ['warehouse', 'manager'])) return;
    const b = await readBody(req);
    const merchantId = Number(b.merchant_id);
    if (!merchantId) return err(res, 400, 'اختر الراسل أولًا.');
    const merchant = await DB.get('SELECT * FROM merchants WHERE id=?', [merchantId]);
    if (!merchant) return err(res, 404, 'راسل غير موجود.');
    const codes = parseCodeList(b.codes || '');
    const ids = Array.isArray(b.order_ids) ? b.order_ids.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    /* إذن التسليم للمرتجعات النهائية فقط؛ المؤجلة لإعادة التوزيع لا تدخله أبدًا.
       عدّ القطع بمرحلة handover: الناقصة القطع لا تدخل الإذن وتظهر سببًا واضحًا. */
    const scannedByCode = codes.length ? await ordersByScannedCodes(codes) : new Map();
    const handoverPiecesByOrder = new Map();
    for (const code of codes) {
      const o = scannedByCode.get(code);
      if (!o) continue;
      const idx = scannedPieceIndex(code, o);
      if (idx != null) { if (!handoverPiecesByOrder.has(o.id)) handoverPiecesByOrder.set(o.id, []); handoverPiecesByOrder.get(o.id).push(idx); }
    }
    const where = ["merchant_id=?", "custody_status IN ('warehouse_return_final','warehouse_return')", "status<>'postponed'"];
    const params = [merchantId];
    const candidateIds = [...new Set([...ids, ...[...scannedByCode.values()].map(r => r.id)])];
    if (codes.length || ids.length) { where.push('id IN (' + placeholders(Math.max(1, candidateIds.length)) + ')'); params.push(...(candidateIds.length ? candidateIds : [-1])); }
    const candidates = await DB.all('SELECT * FROM orders WHERE ' + where.join(' AND ') + ' ORDER BY id', params);
    const rows = [];
    const excluded = [];
    for (const o of candidates) {
      if (piecesTotalOf(o) <= 1) { await recordAllPieceScans(o, 'handover', user.id); rows.push(o); continue; }
      const scannedIdx = handoverPiecesByOrder.get(o.id) || [];
      let progress;
      if (scannedIdx.length) progress = await recordPieceScans(o, 'handover', scannedIdx, user.id);
      else {
        const returnScanned = await pieceScanIndexes(o.id, 'return');
        progress = returnScanned.length >= piecesTotalOf(o)
          ? await recordAllPieceScans(o, 'handover', user.id)
          : { count: returnScanned.length, total: piecesTotalOf(o), complete: false };
      }
      if (progress.complete) rows.push(o);
      else excluded.push({ code: o.code, reason: 'قطع ناقصة: اتستلم ' + progress.count + ' من ' + progress.total + ' — ناقص قطعة؛ الشحنة لا تدخل إذن التسليم.' });
    }
    if (!rows.length) return err(res, 400, excluded.length ? 'لا شحنات كاملة القطع للتسليم: ' + excluded.map(x => x.code + ' (' + x.reason + ')').join('؛ ') : 'لا توجد مرتجعات بالمخزن لهذا الراسل لتسليمها.');
    let handoverId;
    await DB.transaction(async () => {
      handoverId = await DB.insertId('INSERT INTO return_handovers(merchant_id,order_count,codes_json,created_by) VALUES(?,?,?,?)',
        [merchantId, rows.length, JSON.stringify(rows.map(r => r.code)), user.name]);
      const rowIds = rows.map(r => r.id);
      for (let i = 0; i < rowIds.length; i += 400) {
        const chunk = rowIds.slice(i, i + 400);
        await DB.run("UPDATE orders SET custody_status='closed', custody_since=?, handover_id=?, handed_to_sender_at=?, warehouse_location_id=NULL, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id IN (" + placeholders(chunk.length) + ") AND custody_status IN ('warehouse_return_final','warehouse_return') AND status<>'postponed'", [custodySqlStamp(), handoverId, custodySqlStamp(), ...chunk]);
      }
    });
    await audit(user, 'warehouse.return_handover', 'merchant', merchantId, null, { handover_id: handoverId, count: rows.length, excluded: excluded.length });
    broadcastLocal('warehouse.handover', { merchant_id: merchantId, count: rows.length, by: user.name });
    return send(res, 200, { ok: true, handover_id: handoverId, merchant, count: rows.length, codes: rows.map(r => r.code), excluded, orders: await warehouseRowsBatch(rows) });
  }

  if (p === '/api/audit' && req.method === 'GET') {
    if (!requireRole(res, user, ['manager', 'office'])) return;
    const pg = parsePagination(url);
    const where = [];
    const params = [];
    if (url.searchParams.get('entity')) { where.push('entity=?'); params.push(url.searchParams.get('entity')); }
    if (url.searchParams.get('entity_id')) { where.push('entity_id=?'); params.push(url.searchParams.get('entity_id')); }
    if (url.searchParams.get('action')) { where.push('action=?'); params.push(url.searchParams.get('action')); }
    if (url.searchParams.get('user_id')) { where.push('user_id=?'); params.push(Number(url.searchParams.get('user_id'))); }
    if (url.searchParams.get('created_from')) { where.push('created_at>=?'); params.push(url.searchParams.get('created_from')); }
    if (url.searchParams.get('created_to')) { where.push('created_at<?'); params.push(url.searchParams.get('created_to')); }
    const q = String(url.searchParams.get('q') || '').trim();
    if (q) { where.push('(' + likeClause('action') + ' OR ' + likeClause('user_name') + ' OR ' + likeClause('reason') + ')'); params.push(likePattern(q), likePattern(q), likePattern(q)); }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    /* إثراء آخر الحركات بمرجع مفهوم: كود الشحنة أو كود الرحلة بدل رقم داخلي مجرد. */
    const enrichAudit = async rows => {
      const orderIds = [...new Set(rows.filter(r => r.entity === 'order' && Number(r.entity_id)).map(r => Number(r.entity_id)))];
      const tripIds = [...new Set(rows.filter(r => r.entity === 'trip' && Number(r.entity_id)).map(r => Number(r.entity_id)))];
      const sectionIds = [...new Set(rows.filter(r => r.entity === 'trip_courier' && Number(r.entity_id)).map(r => Number(r.entity_id)))];
      const orderMap = new Map();
      const tripMap = new Map();
      const sectionMap = new Map();
      if (orderIds.length) (await DB.all('SELECT id,code FROM orders WHERE id IN (' + placeholders(orderIds.length) + ')', orderIds)).forEach(r => orderMap.set(Number(r.id), r.code));
      if (tripIds.length) (await DB.all('SELECT id,trip_code FROM trips WHERE id IN (' + placeholders(tripIds.length) + ')', tripIds)).forEach(r => tripMap.set(Number(r.id), r.trip_code || ('رحلة ' + r.id)));
      if (sectionIds.length) (await DB.all('SELECT tc.id, t.trip_code, u.name courier_name FROM trip_couriers tc JOIN trips t ON t.id=tc.trip_id JOIN users u ON u.id=tc.courier_user_id WHERE tc.id IN (' + placeholders(sectionIds.length) + ')', sectionIds)).forEach(r => sectionMap.set(Number(r.id), (r.trip_code || '') + ' — ' + r.courier_name));
      return rows.map(r => {
        let after = {};
        try { after = JSON.parse(r.after_json || '{}'); } catch (e) {}
        const reference = r.entity === 'order' ? (orderMap.get(Number(r.entity_id)) || after.code || '')
          : r.entity === 'trip' ? (tripMap.get(Number(r.entity_id)) || '')
          : r.entity === 'trip_courier' ? (sectionMap.get(Number(r.entity_id)) || '')
          : (after.code || '');
        return { ...r, reference };
      });
    };
    if (url.searchParams.get('cursor') != null || !url.searchParams.get('page')) {
      const page = await keysetQuery('audit_logs', whereSql, params, url);
      return send(res, 200, { ok: true, audit: await enrichAudit(page.rows), total: page.total, page_size: page.page_size, page: 1, total_pages: Math.max(1, Math.ceil(page.total / page.page_size)), has_more: page.has_more, next_cursor: page.next_cursor });
    }
    const total = (await DB.get('SELECT COUNT(*) c FROM audit_logs' + whereSql, params)).c;
    const audit = await enrichAudit(await DB.all('SELECT * FROM audit_logs' + whereSql + ' ORDER BY id DESC LIMIT ? OFFSET ?', [...params, pg.pageSize, pg.offset]));
    return send(res, 200, { ok: true, audit, ...pageMeta(total, pg) });
  }

  if (p === '/api/sync/exceptions' && req.method === 'GET') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const page = await keysetQuery('sync_exceptions', " WHERE status='open'", [], url);
    return send(res, 200, { ok: true, sync_exceptions: page.rows, total: page.total, page_size: page.page_size, has_more: page.has_more, next_cursor: page.next_cursor });
  }
  if (p === '/api/sync/batch' && req.method === 'POST') {
    const b = await readBody(req);
    const ops = Array.isArray(b.operations) ? b.operations.slice(0, 200) : [];
    ops.sort((a, b2) => String(a.client_created_at || '').localeCompare(String(b2.client_created_at || '')));
    const results = [];
    await withCustodyLock(() => DB.transaction(async () => { for (const op of ops) results.push(await applySyncOperation(user, op)); }));
    if (SYNC_ROLE === 'cloud' && user.role === 'courier') {
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        const orderId = op.order_id != null ? Number(op.order_id) : (op.payload && op.payload.order_id != null ? Number(op.payload.order_id) : null);
        const tripId = op.trip_id != null ? Number(op.trip_id) : (op.payload && op.payload.trip_id != null ? Number(op.payload.trip_id) : null);
        const ord = orderId ? await DB.get('SELECT external_ref,sync_ref,current_trip_id,current_trip_courier_id FROM orders WHERE id=?', [orderId]) : null;
        const sectionId = op.trip_courier_id != null ? Number(op.trip_courier_id) : (op.payload && op.payload.trip_courier_id != null ? Number(op.payload.trip_courier_id) : (ord ? ord.current_trip_courier_id : null));
        const sec = sectionId ? await DB.get('SELECT external_ref,trip_id FROM trip_couriers WHERE id=?', [sectionId]) : null;
        const tr = tripId ? await DB.get('SELECT external_ref FROM trips WHERE id=?', [tripId]) : (sec ? await DB.get('SELECT external_ref FROM trips WHERE id=?', [sec.trip_id]) : null);
        try {
          await DB.run('INSERT INTO cloud_events(event_id,type,external_ref,courier_username,payload_json) VALUES(?,?,?,?,?)',
            [String(op.event_id || op.client_op_id || ''), String(op.action || op.kind || ''), ord ? (ord.sync_ref || (/^ord-\d+$/.test(ord.external_ref || '') ? ord.external_ref : '')) : '', user.username,
             JSON.stringify({ ...(op.payload || {}), base_version: op.base_version != null ? Number(op.base_version) : null, trip_external_ref: tr ? tr.external_ref : '', trip_courier_external_ref: sec ? sec.external_ref : '', outcome: results[i] ? results[i].status : '' })]);
        } catch { /* حدث مكرر: مسجل من قبل */ }
      }
    }
    return send(res, 200, { ok: true, results });
  }
  const exceptionMatch = p.match(/^\/api\/sync\/exceptions\/(\d+)\/resolve$/);
  if (exceptionMatch && req.method === 'POST') {
    if (!requireOnlineGate(req, res)) return;
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    const ex = await DB.get('SELECT * FROM sync_exceptions WHERE id=?', [Number(exceptionMatch[1])]);
    if (!ex || ex.status !== 'open') return err(res, 400, 'استثناء غير مفتوح.');
    const resolution = String(b.resolution || 'dismiss');
    if (resolution === 'accept_server_price' && ex.order_id) {
      const ord = await DB.get('SELECT * FROM orders WHERE id=?', [ex.order_id]);
      if (ord && ord.status === 'delivered') await DB.run('UPDATE orders SET actual_collected_amount=cod_amount, version=version+1 WHERE id=?', [ex.order_id]);
    }
    await DB.run("UPDATE sync_exceptions SET status='resolved', resolution=?, resolved_by=?, resolved_at=CURRENT_TIMESTAMP WHERE id=?", [resolution, user.name, ex.id]);
    await audit(user, 'sync.exception_resolve', 'sync_exception', ex.id, null, { resolution });
    return send(res, 200, { ok: true });
  }

  if (p === '/api/users' && req.method === 'POST') {
    if (!requireRole(res, user, ['manager'])) return;
    const b = await readBody(req);
    const username = String(b.username || '').trim();
    const role = String(b.role || '');
    if (!username || !String(b.name || '').trim() || !['manager', 'office', 'followup', 'courier', 'warehouse'].includes(role)) return err(res, 400, 'اسم المستخدم والاسم والدور مطلوبة.');
    if (String(b.password || '').length < 8) return err(res, 400, 'كلمة المرور 8 أحرف على الأقل.');
    if (await DB.get('SELECT id FROM users WHERE username=?', [username])) return err(res, 400, 'اسم المستخدم موجود.');
    const id = await DB.insertId('INSERT INTO users(username,phone,name,role,password_hash) VALUES(?,?,?,?,?)', [username, C.normalizePhone(b.phone || ''), b.name, role, hashPw(b.password)]);
    await audit(user, 'user.create', 'user', id, null, { username, role });
    return send(res, 200, { ok: true, id });
  }
  const userMatch = p.match(/^\/api\/users\/(\d+)\/(active|reset-password)$/);
  if (userMatch && req.method === 'POST') {
    if (!requireRole(res, user, ['manager'])) return;
    const targetId = Number(userMatch[1]);
    const target = await DB.get('SELECT * FROM users WHERE id=?', [targetId]);
    if (!target) return err(res, 404, 'مستخدم غير موجود.');
    const b = await readBody(req);
    if (userMatch[2] === 'active') {
      const active = b.active ? 1 : 0;
      if (!active && targetId === user.id) return err(res, 400, 'لا يمكنك تعطيل حسابك الحالي.');
      await DB.run('UPDATE users SET active=? WHERE id=?', [active, targetId]);
      if (!active) await DB.run('DELETE FROM sessions WHERE user_id=?', [targetId]);
      await audit(user, active ? 'user.activate' : 'user.deactivate', 'user', targetId, null, { active });
      return send(res, 200, { ok: true });
    }
    if (String(b.password || '').length < 8) return err(res, 400, 'كلمة المرور 8 أحرف على الأقل.');
    await DB.run('UPDATE users SET password_hash=? WHERE id=?', [hashPw(b.password), targetId]);
    await DB.run('DELETE FROM sessions WHERE user_id=?', [targetId]);
    await audit(user, 'user.reset_password', 'user', targetId, null, { sessions_terminated: true });
    return send(res, 200, { ok: true });
  }

  if (p === '/api/settings' && req.method === 'PUT') {
    if (!requireRole(res, user, ['manager'])) return;
    const b = await readBody(req);
    if (b.evasion_fee_mode !== undefined && !['full', 'half', 'none'].includes(String(b.evasion_fee_mode))) return err(res, 400, 'رسوم الشحنة عند تهرب العميل: كاملة أو نصف أو بدون.');
    for (const k of ['evasion_fee_mode', 'return_charge', 'postponed_policy', 'cash_shortage_policy', 'company_name', 'hotline', 'license_no', 'commercial_register']) {
      if (b[k] !== undefined) await DB.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [k, String(b[k])]);
    }
    await audit(user, 'settings.update', 'settings', '', null, b);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/merchants' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req); if (!String(b.name || '').trim()) return err(res, 400, 'اسم الراسل مطلوب.');
    const mode = ['free', 'charged'].includes(b.return_charge_mode) ? b.return_charge_mode : 'inherit';
    const maxAttempts = b.max_attempts === '' || b.max_attempts == null ? null : Math.max(1, Math.floor(C.num(b.max_attempts)) || 0) || null;
    const compensationCap = b.compensation_cap === '' || b.compensation_cap == null ? null : C.round2(C.num(b.compensation_cap));
    if (compensationCap !== null && !(compensationCap >= 0)) return err(res, 400, 'سقف التعويض غير صالح.');
    const id = await DB.insertId('INSERT INTO merchants(name,phone,display_name,hide_sender_name,return_charge_mode,max_attempts,compensation_cap) VALUES(?,?,?,?,?,?,?)',
      [b.name, b.phone || '', String(b.display_name || '').trim(), b.hide_sender_name ? 1 : 0, mode, maxAttempts, compensationCap]);
    await audit(user, 'merchant.create', 'merchant', id, null, { name: b.name, return_charge_mode: mode });
    return send(res, 200, { ok: true, id });
  }
  const merchantMatch = p.match(/^\/api\/merchants\/(\d+)$/);
  if (merchantMatch && (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'POST')) {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const merchant = await DB.get('SELECT * FROM merchants WHERE id=?', [Number(merchantMatch[1])]);
    if (!merchant) return err(res, 404, 'راسل غير موجود.');
    const b = await readBody(req);
    const mode = b.return_charge_mode !== undefined ? (['free', 'charged'].includes(b.return_charge_mode) ? b.return_charge_mode : 'inherit') : (merchant.return_charge_mode || 'inherit');
    const maxAttempts = b.max_attempts !== undefined ? (b.max_attempts === '' || b.max_attempts == null ? null : Math.max(1, Math.floor(C.num(b.max_attempts)) || 0) || null) : merchant.max_attempts;
    const compensationCap = b.compensation_cap !== undefined ? (b.compensation_cap === '' || b.compensation_cap == null ? null : C.round2(C.num(b.compensation_cap))) : merchant.compensation_cap;
    if (compensationCap !== null && !(compensationCap >= 0)) return err(res, 400, 'سقف التعويض غير صالح.');
    await DB.run('UPDATE merchants SET name=?, phone=?, display_name=?, hide_sender_name=?, return_charge_mode=?, max_attempts=?, compensation_cap=? WHERE id=?',
      [String(b.name || merchant.name), b.phone !== undefined ? String(b.phone || '') : merchant.phone,
       b.display_name !== undefined ? String(b.display_name || '').trim() : (merchant.display_name || ''),
       b.hide_sender_name !== undefined ? (b.hide_sender_name ? 1 : 0) : (merchant.hide_sender_name || 0), mode, maxAttempts, compensationCap, merchant.id]);
    await audit(user, 'merchant.update', 'merchant', merchant.id, merchant, b);
    return send(res, 200, { ok: true, merchant: await DB.get('SELECT * FROM merchants WHERE id=?', [merchant.id]) });
  }
  if (p === '/api/areas' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req); if (!String(b.name || '').trim()) return err(res, 400, 'اسم المنطقة مطلوب.');
    const id = await DB.insertId('INSERT INTO areas(name,courier_fee_base,company_profit_base,default_cod_amount,sort_code,governorate) VALUES(?,?,?,?,?,?)', [b.name, C.num(b.courier_fee_base), C.num(b.company_profit_base), C.num(b.default_cod_amount ?? b.default_price ?? b.default_cod), String(b.sort_code || '').trim(), String(b.governorate || '').trim()]);
    /* كود فرز قصير يُولّد تلقائيًا عند الإنشاء وقابل للتعديل لاحقًا. */
    if (!String(b.sort_code || '').trim()) await DB.run('UPDATE areas SET sort_code=? WHERE id=?', ['A-' + String(id).padStart(2, '0'), id]);
    return send(res, 200, { ok: true, id, area: await DB.get('SELECT * FROM areas WHERE id=?', [id]) });
  }
  const areaMatch = p.match(/^\/api\/areas\/(\d+)$/);
  if (areaMatch && (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'POST')) {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const area = await DB.get('SELECT * FROM areas WHERE id=?', [Number(areaMatch[1])]);
    if (!area) return err(res, 404, 'منطقة غير موجودة.');
    const b = await readBody(req);
    await DB.run('UPDATE areas SET name=?, courier_fee_base=?, company_profit_base=?, default_cod_amount=?, sort_code=?, governorate=? WHERE id=?',
      [String(b.name || area.name), b.courier_fee_base != null ? C.num(b.courier_fee_base) : area.courier_fee_base,
       b.company_profit_base != null ? C.num(b.company_profit_base) : area.company_profit_base,
       (b.default_cod_amount ?? b.default_price ?? b.default_cod) != null ? C.num(b.default_cod_amount ?? b.default_price ?? b.default_cod) : (area.default_cod_amount || 0),
       b.sort_code !== undefined ? (String(b.sort_code || '').trim() || ('A-' + String(area.id).padStart(2, '0'))) : (area.sort_code || ('A-' + String(area.id).padStart(2, '0'))),
       b.governorate !== undefined ? String(b.governorate || '').trim() : (area.governorate || ''), area.id]);
    await audit(user, 'area.update', 'area', area.id, area, b);
    return send(res, 200, { ok: true, area: await DB.get('SELECT * FROM areas WHERE id=?', [area.id]) });
  }
  /* تسعير راسل×منطقة: خدمة مكتب خاصة وعمولة مندوب اختيارية؛ يتفوق على أسعار المنطقة
     العامة لحظة تجميد الشحنة (إنشاء/استيراد/تعديل) ولا يمس الشحنات المجمدة القائمة. */
  if (p === '/api/merchant-area-prices' && req.method === 'GET') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const rows = await DB.all('SELECT mp.*, m.name merchant_name, a.name area_name FROM merchant_area_prices mp JOIN merchants m ON m.id=mp.merchant_id JOIN areas a ON a.id=mp.area_id ORDER BY m.name, a.name');
    return send(res, 200, { ok: true, prices: rows });
  }
  if (p === '/api/merchant-area-prices' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    const merchantId = Number(b.merchant_id); const areaId = Number(b.area_id);
    if (!merchantId || !(await DB.get('SELECT id FROM merchants WHERE id=?', [merchantId]))) return err(res, 400, 'اختر راسلًا صحيحًا.');
    if (!areaId || !(await DB.get('SELECT id FROM areas WHERE id=?', [areaId]))) return err(res, 400, 'اختر منطقة صحيحة.');
    const officeService = C.num(b.office_service);
    if (!(officeService > 0)) return err(res, 400, 'خدمة المكتب الخاصة يجب أن تكون أكبر من صفر.');
    const courierFee = (b.courier_fee === null || b.courier_fee === undefined || String(b.courier_fee).trim() === '') ? null : C.num(b.courier_fee);
    if (courierFee !== null && !(courierFee >= 0)) return err(res, 400, 'عمولة المندوب الخاصة غير صحيحة.');
    const existing = await DB.get('SELECT * FROM merchant_area_prices WHERE merchant_id=? AND area_id=?', [merchantId, areaId]);
    let id;
    if (existing) { await DB.run('UPDATE merchant_area_prices SET office_service=?, courier_fee=? WHERE id=?', [officeService, courierFee, existing.id]); id = existing.id; }
    else id = await DB.insertId('INSERT INTO merchant_area_prices(merchant_id,area_id,office_service,courier_fee) VALUES(?,?,?,?)', [merchantId, areaId, officeService, courierFee]);
    await audit(user, 'merchant_area_price.upsert', 'merchant_area_price', id, existing || null, { merchant_id: merchantId, area_id: areaId, office_service: officeService, courier_fee: courierFee });
    return send(res, 200, { ok: true, id, updated: !!existing });
  }
  const priceMatch = p.match(/^\/api\/merchant-area-prices\/(\d+)$/);
  if (priceMatch && req.method === 'DELETE') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const row = await DB.get('SELECT * FROM merchant_area_prices WHERE id=?', [Number(priceMatch[1])]);
    if (!row) return err(res, 404, 'سعر مخصص غير موجود.');
    await DB.run('DELETE FROM merchant_area_prices WHERE id=?', [row.id]);
    await audit(user, 'merchant_area_price.delete', 'merchant_area_price', row.id, row, null);
    return send(res, 200, { ok: true });
  }
  /* بيانات بوليصات الشحن لدفعة (محضر استلام أو قائمة شحنات): تُرجع حقول الطباعة فقط. */
  if (p === '/api/labels' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager', 'warehouse'])) return;
    const b = await readBody(req);
    const ids = Array.isArray(b.order_ids) ? b.order_ids.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    const codes = Array.isArray(b.codes) ? b.codes.map(c => String(c).trim()).filter(Boolean) : parseCodeList(b.codes || '');
    if (!ids.length && !codes.length) return err(res, 400, 'اختر شحنات لطباعة بوليصاتها.');
    if (ids.length + codes.length > 500) return err(res, 400, 'دفعة البوليصات بحد أقصى 500 شحنة.');
    let rows = [];
    if (ids.length) rows = rows.concat(await DB.all('SELECT o.*, m.name merchant_name, m.display_name merchant_display_name, m.hide_sender_name, a.name area_name, a.sort_code area_sort_code, a.governorate area_governorate FROM orders o LEFT JOIN merchants m ON m.id=o.merchant_id LEFT JOIN areas a ON a.id=o.area_id WHERE o.id IN (' + placeholders(ids.length) + ')', ids));
    if (codes.length) rows = rows.concat(await DB.all('SELECT o.*, m.name merchant_name, m.display_name merchant_display_name, m.hide_sender_name, a.name area_name, a.sort_code area_sort_code, a.governorate area_governorate FROM orders o LEFT JOIN merchants m ON m.id=o.merchant_id LEFT JOIN areas a ON a.id=o.area_id WHERE o.code IN (' + placeholders(codes.length) + ')', codes));
    const byId = new Map(rows.map(r => [r.id, r]));
    const orderedAll = ids.length ? ids.map(id => byId.get(id)).filter(Boolean) : codes.map(c => rows.find(r => r.code === c)).filter(Boolean);
    /* شحنة محتاجة مراجعة مبلغ التحصيل لا تُطبع بوليصتها حتى يحسم المكتب مبلغها. */
    const reviewBlocked = orderedAll.filter(o => o.needs_review);
    const ordered = orderedAll.filter(o => !o.needs_review);
    if (!ordered.length && reviewBlocked.length) return err(res, 400, 'الشحنات المختارة محتاجة مراجعة مبلغ التحصيل قبل طباعة البوليصة: ' + reviewBlocked.map(o => o.code).join('، '));
    /* حمولة البوليصة حقول طباعة فقط: لا هاتف/عنوان راسل ولا اسم مندوب ولا أسعار داخلية.
       اسم العرض التجاري للراسل يظهر «من:» ويُخفى تمامًا عند hide_sender_name.
       بوليصة لكل قطعة: الباركود يحمل code-i ونقاط المسح تطبّع اللاحقة للأساسي. */
    const labels = [];
    for (const o of ordered) {
      const pieces = Math.max(1, Number(o.pieces_count) || 1);
      for (let i = 1; i <= pieces; i++) {
        labels.push({
          id: o.id, code: pieces > 1 ? o.code + '-' + i : o.code, base_code: o.code,
          piece_index: i, piece_total: pieces,
          from_name: o.hide_sender_name ? '' : (String(o.merchant_display_name || '').trim() || o.merchant_name || ''),
          customer_name: o.customer_name || '',
          phone: o.phone || '', phone2: o.phone2 || '', area_name: o.area_name || '', address: o.address || '',
          sort_code: o.area_sort_code || '', governorate: o.area_governorate || '',
          /* مبلغ التحصيل على القطعة الأولى فقط حتى لا يُحصَّل مرتين؛ باقي القطع تابعة. */
          cod_amount: C.num(o.cod_amount), show_cod: i === 1, prepaid: !!o.prepaid, pieces_count: pieces,
          sender_order_ref: o.sender_order_ref || '', content_desc: o.content_desc || '',
          is_exchange: !!o.is_exchange, allow_open: !!o.allow_open, notes: o.notes || ''
        });
      }
    }
    if (labels.length) {
      const printedIds = [...new Set(labels.map(l => l.id))];
      await DB.run('UPDATE orders SET labels_printed_at=CURRENT_TIMESTAMP WHERE id IN (' + placeholders(printedIds.length) + ')', printedIds);
      await audit(user, 'order.labels_print', 'order', '', null, { count: labels.length, codes: labels.map(l => l.code) });
    }
    const companySettings = await settingsMap();
    return send(res, 200, { ok: true, company_name: companySettings.company_name || 'شركة شحن', hotline: companySettings.hotline || '', license_no: companySettings.license_no || '', format: b.format === 'a4' ? 'a4' : 'thermal', labels, skipped_review: reviewBlocked.map(o => o.code) });
  }
  /* إرسال حالة الشحنة واتساب بضغطة زر: يُبنى الرابط والرسالة خادميًا، ويُختم
     الإبلاغ على الشحنة ويُسجل في التدقيق؛ الإرسال الفعلي يتم في واتساب نفسه. */
  const whatsappMatch = p.match(/^\/api\/orders\/(\d+)\/whatsapp-notify$/);
  if (whatsappMatch && req.method === 'POST') {
    if (!requireOnlineGate(req, res)) return;
    if (!requireRole(res, user, ['followup', 'office', 'manager'])) return;
    const oid = Number(whatsappMatch[1]);
    const b = await readBody(req);
    const target = b.target === 'customer' ? 'customer' : 'sender';
    const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
    if (!raw) return err(res, 404, 'شحنة غير موجودة.');
    const merchant = raw.merchant_id ? await DB.get('SELECT * FROM merchants WHERE id=?', [raw.merchant_id]) : null;
    const area = raw.area_id ? await DB.get('SELECT * FROM areas WHERE id=?', [raw.area_id]) : null;
    const phoneRaw = target === 'customer' ? raw.phone : (merchant ? merchant.phone : '');
    const intl = egyptWhatsAppNumber(phoneRaw);
    if (!intl) return err(res, 400, target === 'customer' ? 'لا يوجد رقم هاتف مصري صالح للعميل لإرسال واتساب.' : 'لا يوجد رقم هاتف مصري صالح للراسل لإرسال واتساب؛ حدّث رقم الراسل أولًا.');
    const evasion = await DB.get('SELECT * FROM evasion_requests WHERE order_id=? ORDER BY id DESC LIMIT 1', [oid]);
    const statusTime = cairoDateTimeText(raw.status_reason_at || raw.updated_at || raw.created_at);
    const reason = raw.status_reason_code ? ('السبب: ' + (C.statusReasonLabel(raw.status_reason_code) || raw.status_reason_code) + (raw.status_reason_note ? ' — ' + raw.status_reason_note : '')) : '';
    const shortAddress = String(raw.address || '').slice(0, 80);
    const companyName = (await settingsMap()).company_name || 'شركة شحن';
    const attemptsRow = await DB.get('SELECT COUNT(*) c FROM trip_orders WHERE order_id=?', [oid]);
    const attemptsCount = Number(attemptsRow && attemptsRow.c) || 0;
    const maxAttempts = merchant && merchant.max_attempts != null ? Number(merchant.max_attempts) : null;
    const lines = [
      companyName,
      'حالة شحنة ' + raw.code + (raw.sender_order_ref ? ' — رقم أوردر الراسل: ' + raw.sender_order_ref : ''),
      'العميل: ' + (raw.customer_name || '—'),
      'الحالة: ' + whatsappStatusText(raw, evasion),
      ...(reason ? [reason] : []),
      ...(attemptsCount > 0 ? ['المحاولة: ' + attemptsCount + (maxAttempts ? ' من ' + maxAttempts : '')] : []),
      'المنطقة: ' + (area ? area.name : '—') + (shortAddress ? ' — العنوان: ' + shortAddress : ''),
      'مبلغ التحصيل: ' + (raw.prepaid ? 'مدفوع مسبقًا' : C.round2(C.num(raw.cod_amount)) + ' جنيه'),
      ...(statusTime ? ['وقت الحالة: ' + statusTime + ' بتوقيت القاهرة'] : []),
      ...(raw.status === 'postponed' && raw.postpone_until ? ['مؤجلة حتى: ' + raw.postpone_until] : []),
      ...(target === 'sender' && !['delivered', 'partial'].includes(raw.status) ? ['رد بـ 1 لإعادة التوصيل، 2 للإرجاع، 3 لتعديل العنوان'] : [])
    ];
    const message = lines.join('\n');
    const waUrl = 'https://wa.me/' + intl + '?text=' + encodeURIComponent(message);
    const stamp = custodySqlStamp();
    if (target === 'customer') await DB.run('UPDATE orders SET whatsapp_customer_notified_at=?, whatsapp_customer_notified_by=? WHERE id=?', [stamp, user.name, oid]);
    else await DB.run('UPDATE orders SET whatsapp_sender_notified_at=?, whatsapp_sender_notified_by=? WHERE id=?', [stamp, user.name, oid]);
    await audit(user, 'order.whatsapp_status_sent', 'order', oid, null, { target, status: raw.status, code: raw.code });
    return send(res, 200, { ok: true, target, wa_url: waUrl, message, notified_at: stamp, notified_by: user.name });
  }
  /* ربط باركود الشركة الخارجي بالشحنة: فريد داخل الشركة، ويعمل بعدها في
     الاستلام والإسناد والرجوع والبحث ككود الشحنة نفسه. */
  const externalRefMatch = p.match(/^\/api\/orders\/(\d+)\/external-ref$/);
  if (externalRefMatch && req.method === 'POST') {
    if (!requireOnlineGate(req, res)) return;
    if (!requireRole(res, user, ['warehouse', 'office', 'manager'])) return;
    const oid = Number(externalRefMatch[1]);
    const b = await readBody(req);
    const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
    if (!raw) return err(res, 404, 'شحنة غير موجودة.');
    const externalRef = normalizeExternalBarcode(b.external_ref);
    const barcodeError = await externalBarcodeError(externalRef, oid);
    if (barcodeError) return err(res, 400, barcodeError);
    await DB.run('UPDATE orders SET external_ref=?, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', [externalRef, oid]);
    await audit(user, 'order.external_ref_link', 'order', oid, { external_ref: raw.external_ref || '' }, { external_ref: externalRef, code: raw.code });
    return send(res, 200, { ok: true, external_ref: externalRef, order: await orderRow(await DB.get('SELECT * FROM orders WHERE id=?', [oid])) });
  }
  if (p === '/api/orders' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    if (b.client_op_id) {
      const r = await applySyncOperation(user, { client_op_id: b.client_op_id, kind: 'office.order_create', payload: b, client_created_at: b.client_created_at || nowIso() });
      if (r.status === 'conflict' || r.status === 'error') return err(res, 400, r.reason || 'تعارض إنشاء.');
      return send(res, 200, { ok: true, ...(r.result || {}), sync_status: r.status });
    }
    const phoneCheck = validateEgyptianPhone(b.phone || '');
    if (!phoneCheck.ok) return err(res, 400, PHONE_ERROR);
    /* مبلغ التحصيل يُكتب صراحة أو تُعلَّم الشحنة «مدفوع مسبقًا»؛ لا تعويض من سعر المنطقة. */
    const codParsed = parseCodInput(b);
    if (codParsed.state === 'missing') return err(res, 400, 'مبلغ التحصيل مطلوب صراحة؛ اكتب المبلغ أو علّم «مدفوع مسبقًا».');
    if (codParsed.state === 'invalid') return err(res, 400, codParsed.error);
    const phone2Check = b.phone2 ? validateEgyptianPhone(b.phone2) : { ok: true, phone: '' };
    if (!phone2Check.ok) return err(res, 400, 'رقم الهاتف الثاني غير صحيح.');
    const code = String(b.code || '').trim() || ('S' + Date.now().toString(36).toUpperCase());
    if (await DB.get('SELECT id FROM orders WHERE code=?', [code])) return err(res, 400, 'كود الشحنة مكرر: ' + code);
    const externalRef = normalizeExternalBarcode(b.external_ref);
    if (externalRef && externalRef === code) return err(res, 400, 'باركود الشركة يطابق كود الشحنة؛ استخدم ملصقًا مختلفًا.');
    const barcodeError = await externalBarcodeError(externalRef, 0, Math.max(1, Math.floor(C.num(b.pieces_count)) || 1));
    if (barcodeError) return err(res, 400, barcodeError);
    const area = b.area_id ? await DB.get('SELECT * FROM areas WHERE id=?', [b.area_id]) : null;
    const multiplier = C.num(b.multiplier) || 1;
    const extraBearer = b.extra_bearer === 'company' ? 'company' : 'sender';
    const frozen = C.freezeFromArea({ multiplier, extraBearer }, await resolvePricing(b.merchant_id || null, area));
    let photoName = '';
    try { photoName = await resolveOrderPhoto(user, b); } catch (e) { return err(res, 400, e.message); }
    const id = await DB.insertId('INSERT INTO orders(code,merchant_id,customer_name,phone,address,area_id,cod_amount,multiplier,extra_bearer,frozen_courier_fee_base,frozen_company_profit_base,frozen_courier_fee,frozen_office_service,frozen_company_profit,is_exchange,allow_open,custody_status,custody_since,notes,order_photo_name,pieces_count,sender_order_ref,phone2,content_desc,prepaid,needs_review,external_ref) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [code, b.merchant_id || null, b.customer_name || '', phoneCheck.phone, b.address || '', b.area_id || null, codParsed.cod, multiplier, extraBearer, frozen.frozen_courier_fee_base, frozen.frozen_company_profit_base, frozen.frozen_courier_fee, frozen.frozen_office_service, frozen.frozen_company_profit, b.is_exchange ? 1 : 0, b.allow_open ? 1 : 0, 'awaiting_pickup', custodySqlStamp(), String(b.notes || ''), photoName, Math.max(1, Math.floor(C.num(b.pieces_count)) || 1), String(b.sender_order_ref || '').trim(), phone2Check.phone, String(b.content_desc || '').trim(), codParsed.prepaid, 0, externalRef]);
    await audit(user, 'order.create', 'order', id, null, { code, order_photo: !!photoName });
    return send(res, 200, { ok: true, id, code });
  }
  if (p === '/api/orders/import' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    const rows = Array.isArray(b.rows) ? b.rows : [];
    if (b.preview || b.mode === 'preview') return send(res, 200, { ok: true, preview: true, ...(await validateImportRows(rows)) });
    const result = await importMappedRows(user, rows);
    return send(res, 200, { ok: true, ...result });
  }
  if (p === '/api/import/preview' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    let mapped;
    if (Array.isArray(b.headers)) {
      const headers = b.headers.map(h => String(h || ''));
      let mapping = b.mapping && typeof b.mapping === 'object' ? b.mapping : null;
      if (b.template_id) {
        const template = await DB.get('SELECT * FROM import_templates WHERE id=?', [Number(b.template_id)]);
        if (template) mapping = JSON.parse(template.mapping_json);
      }
      if (!mapping) mapping = autoMapping(headers);
      mapped = (Array.isArray(b.rows) ? b.rows.slice(0, MAX_IMPORT_ROWS) : []).map(cells => mapRow(headers, Array.isArray(cells) ? cells : [], mapping));
      return send(res, 200, { ok: true, preview: true, headers, mapping, ...(await validateImportRows(mapped)) });
    }
    mapped = Array.isArray(b.rows) ? b.rows : [];
    return send(res, 200, { ok: true, preview: true, ...(await validateImportRows(mapped)) });
  }
  if (p === '/api/import/xlsx' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    if (!b.file_base64) return err(res, 400, 'ملف XLSX مطلوب.');
    const parsed = parseXlsx(Buffer.from(String(b.file_base64), 'base64'));
    const sheet = parsed.sheets.find(s => s.name === b.sheet_name) || parsed.sheets[0];
    let mapping = b.mapping && typeof b.mapping === 'object' ? b.mapping : null;
    let template = null;
    if (b.template_id) {
      template = await DB.get('SELECT * FROM import_templates WHERE id=?', [Number(b.template_id)]);
      if (template) mapping = JSON.parse(template.mapping_json);
    }
    if (!mapping) mapping = autoMapping(sheet.headers);
    const preview = !!(b.preview || b.mode === 'preview');
    if (b.save_template_name && !preview) {
      const merchantName = String(b.template_merchant_name || '');
      const existing = await DB.get('SELECT id FROM import_templates WHERE name=? AND merchant_name=?', [String(b.save_template_name), merchantName]);
      if (existing) await DB.run('UPDATE import_templates SET mapping_json=?, created_by=? WHERE id=?', [JSON.stringify(mapping), user.name, existing.id]);
      else await DB.insertId('INSERT INTO import_templates(name,merchant_name,mapping_json,created_by) VALUES(?,?,?,?)', [String(b.save_template_name), merchantName, JSON.stringify(mapping), user.name]);
    }
    const mapped = sheet.rows.map(cells => mapRow(sheet.headers, cells, mapping));
    if (preview) return send(res, 200, { ok: true, preview: true, sheet: sheet.name, headers: sheet.headers, mapping, ...(await validateImportRows(mapped)) });
    const result = await importMappedRows(user, mapped);
    return send(res, 200, { ok: true, sheet: sheet.name, headers: sheet.headers, mapping, ...result });
  }
  if (p === '/api/import/rows' && req.method === 'POST') {
    // مسار قراءة XLSX في المتصفح: تصل الصفوف مفككة JSON بدل ملف Base64، فيقل حجم الرفع وحمل السيرفر.
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    const headers = Array.isArray(b.headers) ? b.headers.map(h => String(h || '')) : [];
    const rows = Array.isArray(b.rows) ? b.rows.slice(0, MAX_IMPORT_ROWS) : [];
    if (!headers.length) return err(res, 400, 'عناوين الأعمدة مطلوبة.');
    let mapping = b.mapping && typeof b.mapping === 'object' ? b.mapping : null;
    if (b.template_id) {
      const template = await DB.get('SELECT * FROM import_templates WHERE id=?', [Number(b.template_id)]);
      if (template) mapping = JSON.parse(template.mapping_json);
    }
    if (!mapping) mapping = autoMapping(headers);
    const preview = !!(b.preview || b.mode === 'preview');
    if (b.save_template_name && !preview) {
      const merchantName = String(b.template_merchant_name || '');
      const existing = await DB.get('SELECT id FROM import_templates WHERE name=? AND merchant_name=?', [String(b.save_template_name), merchantName]);
      if (existing) await DB.run('UPDATE import_templates SET mapping_json=?, created_by=? WHERE id=?', [JSON.stringify(mapping), user.name, existing.id]);
      else await DB.insertId('INSERT INTO import_templates(name,merchant_name,mapping_json,created_by) VALUES(?,?,?,?)', [String(b.save_template_name), merchantName, JSON.stringify(mapping), user.name]);
    }
    const mapped = rows.map(cells => mapRow(headers, Array.isArray(cells) ? cells : [], mapping));
    if (preview) return send(res, 200, { ok: true, preview: true, headers, mapping, ...(await validateImportRows(mapped)) });
    const result = await importMappedRows(user, mapped);
    return send(res, 200, { ok: true, headers, mapping, ...result });
  }
  if (p === '/api/import/templates' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    if (!String(b.name || '').trim() || !b.mapping) return err(res, 400, 'اسم القالب والمطابقة مطلوبان.');
    const id = await DB.insertId('INSERT INTO import_templates(name,merchant_name,mapping_json,created_by) VALUES(?,?,?,?)', [String(b.name), String(b.merchant_name || ''), JSON.stringify(b.mapping), user.name]);
    return send(res, 200, { ok: true, id });
  }

  /* حسم مراجعة مبلغ التحصيل: المكتب/المدير يكتب المبلغ أو يعلّم مدفوعًا مسبقًا
     فتخرج الشحنة من المراجعة وتصبح قابلة للطباعة والإسناد. */
  const reviewCodMatch = p.match(/^\/api\/orders\/(\d+)\/review-cod$/);
  if (reviewCodMatch && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const oid = Number(reviewCodMatch[1]);
    const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
    if (!raw) return err(res, 404, 'شحنة غير موجودة.');
    if (!raw.needs_review) return err(res, 400, 'الشحنة ليست في حالة مراجعة مبلغ تحصيل.');
    const b = await readBody(req);
    const parsed = parseCodInput(b);
    if (parsed.state === 'missing') return err(res, 400, 'اكتب مبلغ التحصيل أو علّم «مدفوع مسبقًا».');
    if (parsed.state === 'invalid') return err(res, 400, parsed.error);
    await DB.run('UPDATE orders SET cod_amount=?, prepaid=?, needs_review=0, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=? AND needs_review=1', [parsed.cod, parsed.prepaid, oid]);
    await audit(user, 'order.review_cod', 'order', oid, { cod_amount: raw.cod_amount, needs_review: 1 }, { cod_amount: parsed.cod, prepaid: parsed.prepaid });
    return send(res, 200, { ok: true, order: await orderRow(await DB.get('SELECT * FROM orders WHERE id=?', [oid])) });
  }
  /* «مش لاقيه»: علامة فعلية فقط (وقت + من علّم) بلا أي تغيير مالي أو عهدة؛
     أي مسح لاحق يزيلها تلقائيًا مع سجل تدقيق. */
  const notFoundMatch = p.match(/^\/api\/orders\/(\d+)\/not-found$/);
  if (notFoundMatch && req.method === 'POST') {
    if (!requireRole(res, user, ['warehouse', 'office', 'manager'])) return;
    const oid = Number(notFoundMatch[1]);
    const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
    if (!raw) return err(res, 404, 'شحنة غير موجودة.');
    if (raw.not_found) return send(res, 200, { ok: true, duplicate: true, order: await orderRow(raw) });
    await DB.run('UPDATE orders SET not_found=1, not_found_at=?, not_found_by=? WHERE id=?', [custodySqlStamp(), user.name, oid]);
    await audit(user, 'order.not_found', 'order', oid, { not_found: 0 }, { not_found: 1, code: raw.code, custody_status: raw.custody_status });
    return send(res, 200, { ok: true, order: await orderRow(await DB.get('SELECT * FROM orders WHERE id=?', [oid])) });
  }
  /* حسم المدير لعلامة «مش لاقيه» بسبب مكتوب (مثل تسليم يدوي للراسل)؛ المسار
     اليدوي الوحيد لإزالتها بلا مسح فعلي، مع سجل تدقيق كامل. */
  const notFoundClearMatch = p.match(/^\/api\/orders\/(\d+)\/not-found-clear$/);
  if (notFoundClearMatch && req.method === 'POST') {
    if (!requireRole(res, user, ['manager'])) return;
    const oid = Number(notFoundClearMatch[1]);
    const b = await readBody(req);
    const reason = String(b.reason || b.note || '').trim();
    if (!reason) return err(res, 400, 'سبب حسم علامة «مش لاقيه» إلزامي.');
    const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
    if (!raw) return err(res, 404, 'شحنة غير موجودة.');
    if (!raw.not_found) return err(res, 400, 'الشحنة غير معلّمة «مش لاقيه» أصلًا.');
    await DB.run("UPDATE orders SET not_found=0, not_found_at='', not_found_by='' WHERE id=?", [oid]);
    await audit(user, 'order.not_found_cleared', 'order', oid, { not_found: 1, not_found_by: raw.not_found_by || '', not_found_at: raw.not_found_at || '' }, { not_found: 0, stage: 'manager_resolution', reason });
    return send(res, 200, { ok: true, order: await orderRow(await DB.get('SELECT * FROM orders WHERE id=?', [oid])) });
  }
  /* حسم المكتب لتعارض عهدة: الطرد وُجد فعليًا بالمخزن وهو متسجل على مندوب.
     سبب إلزامي وسجل تدقيق؛ العهدة تعود للمخزن دون مساس بحسابات الشحنة. */
  const registerMatch = p.match(/^\/api\/orders\/(\d+)\/register-in-warehouse$/);
  if (registerMatch && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const oid = Number(registerMatch[1]);
    const b = await readBody(req);
    const reason = String(b.reason || b.note || '').trim();
    if (!reason) return err(res, 400, 'سبب تسجيل وجود الطرد بالمخزن إلزامي.');
    const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
    if (!raw) return err(res, 404, 'شحنة غير موجودة.');
    if (raw.settled || raw.statement_id) return err(res, 400, 'الشحنة مُسوّاة ماليًا ولا تُسجل عهدتها من جديد.');
    const link = await activeTripLink(oid);
    if (raw.custody_status !== 'with_courier' || !link) return err(res, 400, 'تسجيل الوجود بالمخزن لطرد بعهدة مندوب في قسم نشط فقط؛ العهدة الحالية: ' + (CUSTODY_LABELS[raw.custody_status] || raw.custody_status) + '.');
    if (raw.status === 'delivered' && !raw.is_exchange) return err(res, 400, 'الشحنة مسجلة مسلّمة للعميل؛ وجودها بالمخزن يعني خطأ حالة يحتاج تصحيحًا موثقًا لا تسجيل عهدة.');
    const locInput = await resolveWarehouseLocationInput(b);
    if (locInput.error) return err(res, 400, locInput.error);
    if (piecesTotalOf(raw) > 1) {
      const code = String(b.code || '').trim();
      let progress;
      if (code) {
        const pieceIndex = scannedPieceIndex(code, raw);
        if (pieceIndex == null) return err(res, 400, 'امسح كل قطعة على حدة (' + raw.code + '-1 … ' + raw.code + '-' + piecesTotalOf(raw) + ').');
        progress = await recordPieceScans(raw, 'return', [pieceIndex], user.id);
      } else {
        progress = await recordPieceScans(raw, 'return', [], user.id);
      }
      if (!progress.complete) return err(res, 400, pieceProgressMessage(progress) + ' أكمل مسح كل القطع قبل تسجيل الوجود بالمخزن.');
    }
    const fromCourierName = await courierNameById(link.courier_user_id);
    const before = { status: raw.status, custody_status: raw.custody_status, courier_user_id: link.courier_user_id, courier_name: fromCourierName, trip_courier_id: link.trip_courier_id };
    let custody;
    let status = raw.status;
    if (['withCourier', 'new'].includes(raw.status)) {
      /* لم يخرج فعليًا مع المندوب: يُفك الإسناد غير المنفذ ويعود جاهزًا/مؤجلًا بالمخزن. */
      const backToPostponed = Number(raw.postpone_count) > 0;
      status = backToPostponed ? 'postponed' : 'new';
      custody = backToPostponed ? 'warehouse_postponed' : 'warehouse_ready';
      const location = await locationForWarehouseReceipt({ ...raw, status }, custody, locInput.location);
      await recordAllPieceScans(raw, 'intake', user.id);
      await clearPieceScans(oid, ['assign']);
      await DB.run('DELETE FROM trip_orders WHERE id=?', [link.trip_order_id]);
      await DB.run('UPDATE orders SET status=?, custody_status=?, custody_since=?, current_trip_id=NULL, current_trip_courier_id=NULL, warehouse_location_id=?, custody_conflict_courier_user_id=?, custody_conflict_at=?, custody_conflict_by=?, custody_conflict_reason=?, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
        [status, custody, custodySqlStamp(), location ? location.id : null, link.courier_user_id, custodySqlStamp(), user.name, reason, oid]);
    } else {
      custody = returnedCustodyFor(raw);
      const location = await locationForWarehouseReceipt(raw, custody, locInput.location);
      await recordAllPieceScans(raw, 'return', user.id);
      await clearPieceScans(oid, ['assign']);
      await DB.run('UPDATE orders SET warehouse_received=1, exchange_received=CASE WHEN is_exchange=1 THEN 1 ELSE exchange_received END, custody_status=?, custody_since=?, returned_at=?, warehouse_location_id=?, custody_conflict_courier_user_id=?, custody_conflict_at=?, custody_conflict_by=?, custody_conflict_reason=?, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
        [custody, custodySqlStamp(), custodySqlStamp(), location ? location.id : null, link.courier_user_id, custodySqlStamp(), user.name, reason, oid]);
    }
    await noteOrderScanById(raw, 'register', user.id);
    await resolveParcelShortagesForOrder(oid, user, 'سُجل وجود الطرد بالمخزن: ' + reason);
    await audit(user, 'order.register_in_warehouse', 'order', oid, before, { status, custody_status: custody }, reason);
    broadcastLocal('warehouse.received', { received: 1, by: user.name, code: raw.code });
    return send(res, 200, { ok: true, order: await orderRow(await DB.get('SELECT * FROM orders WHERE id=?', [oid])) });
  }
  const shortageResolveMatch = p.match(/^\/api\/parcel-shortages\/(\d+)\/resolve$/);
  if (shortageResolveMatch && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    const resolution = String(b.resolution || b.reason || '').trim();
    if (!resolution) return err(res, 400, 'سبب حسم عجز الطرد إلزامي.');
    const shortage = await DB.get('SELECT * FROM parcel_shortages WHERE id=?', [Number(shortageResolveMatch[1])]);
    if (!shortage) return err(res, 404, 'عجز طرد غير موجود.');
    if (shortage.status !== 'open') return send(res, 200, { ok: true, duplicate: true, status: shortage.status });
    await DB.run("UPDATE parcel_shortages SET status='resolved', resolved_by=?, resolved_at=?, resolution=? WHERE id=? AND status='open'", [user.name, custodySqlStamp(), resolution, shortage.id]);
    await audit(user, 'parcel_shortage.resolved', 'order', shortage.order_id, { shortage_id: shortage.id, status: 'open' }, { status: 'resolved', resolution }, resolution);
    return send(res, 200, { ok: true, status: 'resolved' });
  }
  const orderMatch = p.match(/^\/api\/orders\/(\d+)\/(status|warehouse|cod|partial|edit|incident|transfer-custody|return-to-sender)$/);
  if (orderMatch && req.method === 'POST') {
    const oid = Number(orderMatch[1]); const kind = orderMatch[2]; const b = await readBody(req);
    const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]); if (!raw) return err(res, 404, 'شحنة غير موجودة.');
    const o = await orderRow(raw);
    if (o.settled) return err(res, 400, 'الشحنة مُسوّاة (SETTLED) ولا تُعدّل.');
    /* حادثة مخزنية: استثناء وحيد من قفل الرحلة المقفولة — طرد بعهدة المخزن فُقد/تلف
       بعد تقفيلة رحلته؛ يسجلها المدير وحده ما لم تُدرج الشحنة في كشف راسل مقفول. */
    const warehouseIncident = kind === 'incident' && b.scope === 'warehouse';
    /* تحويل المؤجل لمرتجع نهائي استثناء عهدة مخزن كالحادثة المخزنية: يعمل بعد
       تقفيلة قسم المندوب دون مساس بسطور الرحلة أو كاش القسم. */
    const returnConversion = kind === 'return-to-sender';
    /* منع التعديل الصامت داخل رحلة مقفولة: التصحيح بمسار المدير الموثق فقط (edit-closed). */
    if (kind !== 'warehouse' && !warehouseIncident && !returnConversion) {
      const closedTrip = await closedTripOf(oid);
      if (closedTrip) return err(res, 403, 'الشحنة داخل قسم مندوب مقفول في رحلة رقم ' + closedTrip.trip_id + '؛ التعديل المباشر ممنوع. التصحيح بمسار تعديل القسم المقفول للمدير فقط مع سبب وقيد تسوية.');
    }
    if (kind === 'warehouse') {
      if (!requireRole(res, user, ['warehouse', 'manager'])) return;
      const releaseCustody = await acquireCustodyLock();
      try {
      const sectionInfo = (await warehouseSectionStatuses([oid])).get(oid);
      if (!isWarehousePending(raw, sectionInfo && sectionInfo.section_status)) return send(res, 200, { ok: true, duplicate: true, warehouse_received: !!raw.warehouse_received, exchange_received: !!raw.exchange_received });
      const returnSession = await resolveReturnSession(b);
      if (returnSession.error) return err(res, 400, returnSession.error);
      if (hasCourierCustody(raw, sectionInfo) && !returnSessionMatches(returnSession, sectionInfo)) {
        const ownerName = sectionInfo.courier_name || await courierNameById(sectionInfo.courier_user_id);
        if (!returnSession.courierId && !returnSession.general) return err(res, 409, 'امسح كود المندوب أولًا لفتح جلسة الرجوع؛ الطرد بعهدة المندوب ' + ownerName + '.');
        const conflict = await markCustodyConflict(user, raw, sectionInfo);
        return err(res, 409, conflict.message);
      }
      if (raw.status === 'withCourier' || raw.status === 'new') return err(res, 400, 'سجّل حالة الشحنة أولًا قبل تأكيد استلامها بالمخزن.');
      /* شحنة متعددة القطع: زر الاستلام لا يتجاوز عدّ القطع؛ تُمسح كل قطعة أولًا. */
      if (piecesTotalOf(raw) > 1) {
        const progress = await recordPieceScans(raw, 'return', [], user.id);
        if (!progress.complete) return err(res, 400, pieceProgressMessage(progress) + ' امسح كل قطعة من شاشة المخزن.');
      } else {
        await recordAllPieceScans(raw, 'return', user.id);
      }
      await clearPieceScans(oid, ['assign']);
      const custody = returnedCustodyFor(raw);
      const locInput = await resolveWarehouseLocationInput(b);
      if (locInput.error) return err(res, 400, locInput.error);
      const location = await locationForWarehouseReceipt(raw, custody, locInput.location);
      const applied = await DB.run('UPDATE orders SET warehouse_received=1, exchange_received=CASE WHEN ? THEN 1 ELSE exchange_received END, custody_status=?, custody_since=?, returned_at=?, warehouse_location_id=?, custody_conflict_courier_user_id=NULL, custody_conflict_at=\'\', custody_conflict_by=\'\', custody_conflict_reason=\'\', version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=? AND (custody_status=\'with_courier\' OR (is_exchange=1 AND exchange_received=0)) AND COALESCE(current_trip_courier_id,0)=?', [b.exchange || (raw.is_exchange && ['delivered', 'partial'].includes(raw.status)) ? 1 : 0, custody, custodySqlStamp(), custodySqlStamp(), location ? location.id : null, oid, Number(raw.current_trip_courier_id) || 0]);
      if (applied.changes !== 1) return err(res, 409, 'تغيرت عهدة الشحنة أثناء الاستلام؛ لم يُستلم الطرد.');
      await rejectPendingTransfersOnWarehouse([oid], user.id);
      await resolveParcelShortagesForOrder(oid, user, 'استُلم الطرد بالمخزن بمسح رجوع');
      await audit(user, 'order.warehouse_receive', 'order', oid, null, { ...b, warehouse_location_id: location ? location.id : null });
      return send(res, 200, { ok: true });
      } finally { releaseCustody(); }
    }
    if (kind === 'return-to-sender') {
      if (!requireOnlineGate(req, res)) return;
      if (!requireRole(res, user, ['followup', 'office', 'manager'])) return;
      const r = await convertPostponedToReturn(user, raw, b.status_reason_code || b.reason_code || '', b.status_reason_note || b.reason_note || b.note || '');
      if (r.error) return err(res, r.code || 400, r.error);
      return send(res, 200, { ok: true, return_snapshot: r.snapshot, office_charged: r.office_charged, order: r.order });
    }
    if (kind === 'transfer-custody') {
      if (!requireRole(res, user, ['office', 'manager', 'followup'])) return;
      const toCourier = Number(b.to_courier_user_id || b.courier_user_id || 0);
      if (!toCourier) return err(res, 400, 'اختر المندوب المستلم للعهدة.');
      const r = await transferCustody(user, oid, toCourier, String(b.note || ''));
      if (r.error) return err(res, r.code || 400, r.error);
      return send(res, 200, { ok: true, ...r, order: await orderRow(await DB.get('SELECT * FROM orders WHERE id=?', [oid])) });
    }
    if (kind === 'incident' && warehouseIncident) {
      if (!requireOnlineGate(req, res)) return;
      if (!requireRole(res, user, ['manager'])) return;
      const type = String(b.incident_type || b.type || '');
      const bearer = String(b.incident_bearer || b.bearer || 'company');
      if (!['lost', 'damaged'].includes(type)) return err(res, 400, 'اختر نوع الحادثة المخزنية: مفقود أو تالف.');
      if (!['company', 'source'].includes(bearer)) return err(res, 400, 'الحادثة المخزنية تتحملها الشركة (أو المصدر عند تلف من الراسل)؛ لا تُحمّل على المندوب.');
      if (bearer === 'source' && type !== 'damaged') return err(res, 400, 'تحمل المصدر للتلف فقط؛ المفقود بالمخزن تتحمله الشركة.');
      const note = String(b.incident_note || b.note || '').trim();
      if (!note) return err(res, 400, 'ملاحظة الحادثة المخزنية مطلوبة لتوثيق المفقود/التالف.');
      if (raw.statement_id) return err(res, 400, 'الشحنة مُدرجة في كشف راسل مقفول؛ الحادثة المخزنية لا تُسجل بعد إقفال الكشف.');
      if (!['warehouse_ready', 'warehouse_postponed', 'warehouse_return_final', 'warehouse_return'].includes(raw.custody_status)) return err(res, 400, 'الحادثة المخزنية للطرود بعهدة المخزن فقط؛ العهدة الحالية: ' + (CUSTODY_LABELS[raw.custody_status] || raw.custody_status) + '.');
      if (raw.incident_type) {
        if (raw.incident_scope === 'warehouse' && raw.incident_type === type && raw.incident_bearer === bearer) return send(res, 200, { ok: true, duplicate: true, order: o });
        return err(res, 400, 'الحادثة مسجلة بالفعل على هذه الشحنة (' + raw.incident_type + ') ولا تُستبدل صامتًا.');
      }
      const amount = bearer === 'source' ? 0 : (b.incident_amount == null || b.incident_amount === '' ? C.round2(C.num(raw.cod_amount)) : C.round2(C.num(b.incident_amount)));
      if (bearer !== 'source' && !(amount > 0)) return err(res, 400, 'مبلغ التعويض يجب أن يكون أكبر من صفر.');
      const capMerchant = raw.merchant_id ? await DB.get('SELECT compensation_cap FROM merchants WHERE id=?', [raw.merchant_id]) : null;
      if (capMerchant && capMerchant.compensation_cap != null && amount > C.num(capMerchant.compensation_cap)) return err(res, 400, 'التعويض (' + amount + ' جنيه) يتجاوز سقف تعويض الراسل (' + C.num(capMerchant.compensation_cap) + ' جنيه).');
      /* لا تغيير لحالة الشحنة ولا لقيد المندوب: تقفيلة الرحلة السابقة تبقى كما هي،
         والتعويض يظهر في كشف الراسل من حقول الحادثة المخزنية وحدها. */
      const incidentLocation = type === 'lost' ? null : await defaultWarehouseLocation({ ...raw, status: 'returned' }, 'warehouse_return_final');
      await DB.run('UPDATE orders SET custody_status=?, custody_since=?, warehouse_location_id=?, not_found=0, not_found_at=\'\', not_found_by=\'\', incident_type=?, incident_bearer=?, incident_amount=?, incident_note=?, incident_by=?, incident_at=?, incident_scope=?, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
        [type === 'lost' ? 'closed' : 'warehouse_return_final', custodySqlStamp(), incidentLocation ? incidentLocation.id : null, type, bearer, amount, note, user.name, custodySqlStamp(), 'warehouse', oid]);
      await resolveParcelShortagesForOrder(oid, user, 'حُسم الطرد بحادثة مخزنية رسمية');
      await audit(user, 'order.warehouse_incident', 'order', oid, { status: raw.status, custody_status: raw.custody_status }, { incident_type: type, incident_bearer: bearer, incident_amount: amount, incident_note: note });
      return send(res, 200, { ok: true, warehouse_incident: true, order: await orderRow(await DB.get('SELECT * FROM orders WHERE id=?', [oid])) });
    }
    if (kind === 'incident') {
      if (!requireOnlineGate(req, res)) return;
      if (!requireRole(res, user, ['office', 'manager'])) return;
      const type = String(b.incident_type || b.type || '');
      const bearer = String(b.incident_bearer || b.bearer || '');
      if (!['lost', 'damaged'].includes(type)) return err(res, 400, 'اختر نوع الحادثة: مفقود أو تالف.');
      if (!['company', 'courier', 'source'].includes(bearer)) return err(res, 400, 'اختر متحمل التكلفة: الشركة أو المندوب أو المصدر.');
      if (bearer === 'source' && type !== 'damaged') return err(res, 400, 'تحمل المصدر للتلف فقط؛ المفقود تتحمله الشركة أو المندوب.');
      const note = String(b.incident_note || b.note || '').trim();
      if (!note) return err(res, 400, 'ملاحظة الحادثة مطلوبة لتوثيق المفقود/التالف.');
      if (['delivered', 'partial'].includes(raw.status)) return err(res, 400, 'الشحنة مسلمة بالفعل ولا تُسجل مفقودة/تالفة.');
      if (raw.status === 'evasion') return err(res, 400, 'يوجد طلب تهرب قائم؛ احسمه من المتابعة أولًا ثم سجل الحادثة إن لزم.');
      if (raw.incident_type) {
        if (raw.incident_type === type && raw.incident_bearer === bearer) return send(res, 200, { ok: true, duplicate: true, order: o });
        return err(res, 400, 'الحادثة مسجلة بالفعل على هذه الشحنة (' + raw.incident_type + ') ولا تُستبدل صامتًا.');
      }
      const amount = bearer === 'source' ? 0 : (b.incident_amount == null || b.incident_amount === '' ? C.round2(C.num(raw.cod_amount)) : C.round2(C.num(b.incident_amount)));
      if (bearer !== 'source' && !(amount > 0)) return err(res, 400, 'مبلغ التعويض يجب أن يكون أكبر من صفر.');
      const capMerchant2 = raw.merchant_id ? await DB.get('SELECT compensation_cap FROM merchants WHERE id=?', [raw.merchant_id]) : null;
      if (capMerchant2 && capMerchant2.compensation_cap != null && amount > C.num(capMerchant2.compensation_cap)) return err(res, 400, 'التعويض (' + amount + ' جنيه) يتجاوز سقف تعويض الراسل (' + C.num(capMerchant2.compensation_cap) + ' جنيه).');
      const link = await activeTripLink(oid);
      let courierId = null;
      if (bearer === 'courier') {
        courierId = link ? link.courier_user_id : (b.courier_user_id ? Number(b.courier_user_id) : null);
        if (!courierId) {
          const last = await latestTripLink(oid);
          courierId = last ? last.courier_user_id : null;
        }
        const courier = courierId ? await DB.get("SELECT id FROM users WHERE id=? AND role='courier'", [courierId]) : null;
        if (!courier) return err(res, 400, 'تحمل المندوب يحتاج مندوبًا مسؤولًا عن الشحنة (رحلة حالية أو سابقة).');
      }
      let ledgerId = null;
      await DB.transaction(async () => {
        if (bearer === 'courier') {
          ledgerId = await DB.insertId('INSERT INTO courier_ledger(courier_user_id,trip_id,trip_courier_id,amount,reason,order_code,created_by,settled_by_trip_id,settled_by_trip_courier_id) VALUES(?,?,?,?,?,?,?,?,?)',
            [courierId, link ? link.trip_id : null, link ? link.trip_courier_id : null, amount, (type === 'lost' ? 'تعويض شحنة مفقودة' : 'تعويض شحنة تالفة') + ' — ' + note, raw.code, user.name, link ? link.trip_id : null, link ? link.trip_courier_id : null]);
        }
        const incidentLocation = type === 'damaged' ? await defaultWarehouseLocation({ ...raw, status: 'returned' }, 'warehouse_return_final') : null;
        await DB.run('UPDATE orders SET status=?, actual_collected_amount=0, warehouse_received=?, custody_status=?, custody_since=?, warehouse_location_id=?, not_found=0, not_found_at=\'\', not_found_by=\'\', returned_at=CASE WHEN ? THEN ? ELSE returned_at END, incident_type=?, incident_bearer=?, incident_amount=?, incident_note=?, incident_by=?, incident_at=?, incident_scope=?, incident_trip_id=?, incident_trip_courier_id=?, incident_courier_user_id=?, incident_ledger_id=?, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
          [type, type === 'damaged' ? 1 : 0, type === 'damaged' ? 'warehouse_return_final' : 'closed', custodySqlStamp(), incidentLocation ? incidentLocation.id : null, type === 'damaged' ? 1 : 0, custodySqlStamp(), type, bearer, amount, note, user.name, custodySqlStamp(), 'courier', link ? link.trip_id : null, link ? link.trip_courier_id : null, courierId, ledgerId, oid]);
        if (link) await DB.run('UPDATE trip_orders SET result_status=? WHERE id=?', [type, link.trip_order_id]);
      });
      await resolveParcelShortagesForOrder(oid, user, 'حُسم الطرد بحادثة رسمية');
      await audit(user, 'order.incident', 'order', oid, { status: raw.status }, { incident_type: type, incident_bearer: bearer, incident_amount: amount, incident_note: note, ledger_id: ledgerId, courier_user_id: courierId });
      return send(res, 200, { ok: true, ledger_id: ledgerId, order: await orderRow(await DB.get('SELECT * FROM orders WHERE id=?', [oid])) });
    }
    if (kind === 'edit') {
      if (!requireRole(res, user, ['office', 'manager'])) return;
      let editCod = raw.cod_amount; let editPrepaid = raw.prepaid ? 1 : 0; let editClearsReview = false;
      if (b.cod_amount !== undefined || b.prepaid !== undefined) {
        const parsed = parseCodInput({ cod_amount: b.cod_amount !== undefined ? b.cod_amount : (truthyFlag(b.prepaid) ? '' : raw.cod_amount), prepaid: b.prepaid !== undefined ? b.prepaid : raw.prepaid });
        if (parsed.state !== 'ok') return err(res, 400, parsed.error || 'مبلغ التحصيل مطلوب صراحة؛ اكتب المبلغ أو علّم «مدفوع مسبقًا».');
        editCod = parsed.cod; editPrepaid = parsed.prepaid; editClearsReview = !!raw.needs_review;
      }
      const codGuard = await codEditGuard(user, raw, editCod, b.reason || b.cod_reason);
      if (codGuard) return err(res, codGuard.code, codGuard.error);
      let phone = raw.phone;
      if (b.phone !== undefined) {
        const phoneCheck = validateEgyptianPhone(b.phone || '');
        if (!phoneCheck.ok) return err(res, 400, PHONE_ERROR);
        phone = phoneCheck.phone;
      }
      const newAreaId = b.area_id !== undefined ? (b.area_id || null) : raw.area_id;
      const newMerchantId = b.merchant_id !== undefined ? (b.merchant_id || null) : raw.merchant_id;
      const newMultiplier = b.multiplier !== undefined ? (C.num(b.multiplier) || 1) : raw.multiplier;
      const newBearer = b.extra_bearer !== undefined ? (b.extra_bearer === 'company' ? 'company' : 'sender') : raw.extra_bearer;
      /* تعديل الراسل/المنطقة/المعامل/متحمل الزيادة يعيد تجميد الأسعار لحظة التعديل
         (السعر المخصص للراسل في المنطقة يتفوق على العام)؛ أي تعديل آخر لا يمس القيم المجمدة. */
      const moneyTouched = Number(newAreaId || 0) !== Number(raw.area_id || 0) || Number(newMerchantId || 0) !== Number(raw.merchant_id || 0) || Number(newMultiplier) !== Number(raw.multiplier) || newBearer !== raw.extra_bearer;
      const frozen = moneyTouched
        ? C.freezeFromArea({ multiplier: newMultiplier, extraBearer: newBearer }, await resolvePricing(newMerchantId, newAreaId ? await DB.get('SELECT * FROM areas WHERE id=?', [newAreaId]) : null))
        : { frozen_courier_fee_base: raw.frozen_courier_fee_base, frozen_company_profit_base: raw.frozen_company_profit_base, frozen_courier_fee: raw.frozen_courier_fee, frozen_office_service: raw.frozen_office_service, frozen_company_profit: raw.frozen_company_profit };
      const newExternalRef = b.external_ref !== undefined ? normalizeExternalBarcode(b.external_ref) : (raw.external_ref || '');
      const newPiecesCount = b.pieces_count !== undefined ? Math.max(1, Math.floor(C.num(b.pieces_count)) || 1) : Math.max(1, Number(raw.pieces_count) || 1);
      if (newExternalRef && (b.external_ref !== undefined || b.pieces_count !== undefined)) {
        const barcodeError = await externalBarcodeError(newExternalRef, oid, newPiecesCount);
        if (barcodeError) return err(res, 400, barcodeError);
      }
      const beforeEdit = { merchant_id: raw.merchant_id, customer_name: raw.customer_name, phone: raw.phone, address: raw.address, notes: raw.notes || '', area_id: raw.area_id, cod_amount: raw.cod_amount, multiplier: raw.multiplier, extra_bearer: raw.extra_bearer, external_ref: raw.external_ref || '', version: raw.version };
      await DB.run('UPDATE orders SET merchant_id=?, customer_name=?, phone=?, address=?, notes=?, area_id=?, cod_amount=?, prepaid=?, needs_review=CASE WHEN ? THEN 0 ELSE needs_review END, actual_collected_amount=CASE WHEN status=? AND ?<>0 THEN ? ELSE actual_collected_amount END, multiplier=?, extra_bearer=?, frozen_courier_fee_base=?, frozen_company_profit_base=?, frozen_courier_fee=?, frozen_office_service=?, frozen_company_profit=?, is_exchange=?, allow_open=?, pieces_count=?, sender_order_ref=?, phone2=?, content_desc=?, external_ref=?, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
        [newMerchantId,
         b.customer_name !== undefined ? String(b.customer_name) : raw.customer_name,
         phone,
         b.address !== undefined ? String(b.address) : raw.address,
         b.notes !== undefined ? String(b.notes) : (raw.notes || ''),
         newAreaId,
         editCod, editPrepaid, editClearsReview ? 1 : 0,
         'delivered', b.cod_amount !== undefined ? 1 : 0, editCod,
         newMultiplier, newBearer,
         frozen.frozen_courier_fee_base, frozen.frozen_company_profit_base, frozen.frozen_courier_fee, frozen.frozen_office_service, frozen.frozen_company_profit,
         b.is_exchange !== undefined ? (b.is_exchange ? 1 : 0) : raw.is_exchange,
         b.allow_open !== undefined ? (b.allow_open ? 1 : 0) : (raw.allow_open || 0),
         b.pieces_count !== undefined ? Math.max(1, Math.floor(C.num(b.pieces_count)) || 1) : Math.max(1, Number(raw.pieces_count) || 1),
         b.sender_order_ref !== undefined ? String(b.sender_order_ref || '').trim() : (raw.sender_order_ref || ''),
         b.phone2 !== undefined ? String(b.phone2 || '').trim() : (raw.phone2 || ''),
         b.content_desc !== undefined ? String(b.content_desc || '').trim() : (raw.content_desc || ''), newExternalRef, oid]);
      await audit(user, 'order.edit', 'order', oid, beforeEdit, { ...b, refrozen: moneyTouched, version: (raw.version || 1) + 1 }, b.reason || '');
      return send(res, 200, { ok: true, refrozen: moneyTouched, order: await orderRow(await DB.get('SELECT * FROM orders WHERE id=?', [oid])) });
    }
    if (kind === 'cod') {
      if (!requireRole(res, user, ['office', 'manager'])) return;
      const parsed = parseCodInput({ cod_amount: b.cod_amount !== undefined ? b.cod_amount : (truthyFlag(b.prepaid) ? '' : raw.cod_amount), prepaid: b.prepaid !== undefined ? b.prepaid : raw.prepaid });
      if (parsed.state !== 'ok') return err(res, 400, parsed.error || 'مبلغ التحصيل مطلوب صراحة؛ اكتب المبلغ أو علّم «مدفوع مسبقًا».');
      const codGuard = await codEditGuard(user, raw, parsed.cod, b.reason || b.cod_reason);
      if (codGuard) return err(res, codGuard.code, codGuard.error);
      const before = o.cod_amount;
      await DB.run('UPDATE orders SET cod_amount=?, prepaid=?, needs_review=CASE WHEN ? THEN 0 ELSE needs_review END, actual_collected_amount=CASE WHEN status=? THEN ? ELSE actual_collected_amount END, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', [parsed.cod, parsed.prepaid, raw.needs_review ? 1 : 0, 'delivered', parsed.cod, oid]);
      await audit(user, 'order.cod_edit', 'order', oid, { cod_amount: before, prepaid: raw.prepaid ? 1 : 0 }, { cod_amount: parsed.cod, prepaid: parsed.prepaid }, b.reason || '');
      return send(res, 200, { ok: true });
    }
    if (kind === 'partial') {
      if (!requireRole(res, user, ['office', 'manager', 'courier'])) return;
      if (raw.needs_review) return err(res, 400, 'الشحنة محتاجة مراجعة مبلغ التحصيل قبل أي تسليم؛ اكتب المبلغ أو علّمها مدفوعًا مسبقًا من شاشة الشحنات.');
      const link = await activeTripLink(oid);
      if (user.role === 'courier' && (!link || link.courier_user_id !== user.id || link.status !== 'active')) return err(res, 403, 'الرحلة مجمدة أو ليست رحلتك.');
      const tmp = { ...o }; const r = C.applyPartial(tmp, b); if (!r.ok) return err(res, 400, r.error);
      await DB.run('UPDATE orders SET status=?, actual_collected_amount=?, partial_desc=?, partial_photo=?, warehouse_received=0, custody_status=?, custody_since=?, warehouse_location_id=NULL, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', ['partial', tmp.actual_collected_amount, tmp.partialReturnedDesc, tmp.partialReturnedPhoto, 'with_courier', custodySqlStamp(), oid]);
      if (link) await DB.run('UPDATE trip_orders SET result_status=? WHERE id=?', ['partial', link.trip_order_id]);
      await audit(user, 'order.partial', 'order', oid, null, b);
      return send(res, 200, { ok: true });
    }
    if (!requireRole(res, user, ['courier', 'office', 'manager'])) return;
    const link = await activeTripLink(oid);
    if (user.role === 'courier') {
      if (!link || link.courier_user_id !== user.id) return err(res, 403, 'الشحنة ليست في رحلتك النشطة.');
      if (link.status !== 'active') return err(res, 403, 'الرحلة مجمدة بعد طلب التقفيلة.');
    }
    const st = String(b.status || '');
    if (!['delivered', 'postponed', 'returned', 'cancelled', 'evasion', 'withCourier'].includes(st)) return err(res, 400, 'حالة غير صالحة.');
    const reasonCheck = reasonFieldsOf({ ...b, status: st }, user);
    if (!reasonCheck.ok) return err(res, 400, reasonCheck.error);
    if (raw.needs_review && st === 'delivered') return err(res, 400, 'الشحنة محتاجة مراجعة مبلغ التحصيل قبل التسليم؛ اكتب المبلغ أو علّمها مدفوعًا مسبقًا من شاشة الشحنات.');
    if (st === 'evasion') {
      if (!String(b.location_text || '').trim() && b.lat == null) return err(res, 400, 'موقع التهرب مطلوب.');
      let photoName = storage.safeName(b.photo_name || '') || '';
      if (b.data_url) photoName = await storePhotoFromDataUrl(b.data_url);
      await DB.run('UPDATE orders SET status=?, warehouse_received=0, custody_status=?, custody_since=?, warehouse_location_id=NULL, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', ['evasion', 'with_courier', custodySqlStamp(), oid]);
      const evId = await DB.insertId('INSERT INTO evasion_requests(order_id,trip_id,trip_courier_id,courier_user_id,location_text,lat,lng,gps,photo_path,photo_name) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [oid, link ? link.trip_id : null, link ? link.trip_courier_id : null, user.id, b.location_text || '', b.lat ?? null, b.lng ?? null, b.gps ? 1 : 0, photoName ? '/api/photos/' + photoName : '', photoName]);
      if (link) await DB.run('UPDATE trip_orders SET result_status=? WHERE id=?', ['evasion', link.trip_order_id]);
      await audit(user, 'evasion.create', 'order', oid, null, { evasionId: evId, gps: !!b.gps });
      return send(res, 200, { ok: true, evasion_id: evId });
    }
    /* تسليم مكتبي: العميل استلم من المكتب. يشترط وجود الطرد بالمخزن وعدم وجود رحلة نشطة،
       ويدخل كشف الراسل كتحصيل مكتبي بلا عمولة مندوب. */
    if (st === 'delivered' && user.role !== 'courier') {
      if (link) return err(res, 400, 'الشحنة مع مندوب في رحلة نشطة؛ التسليم المكتبي للشحنات الموجودة بالمخزن فقط. اسحب الإسناد أولًا إن لزم.');
      if (!['warehouse_ready', 'warehouse_postponed'].includes(raw.custody_status)) return err(res, 400, 'التسليم المكتبي يشترط وجود الطرد بالمخزن (جاهز للتوزيع أو مؤجل بالمخزن)؛ العهدة الحالية: ' + (CUSTODY_LABELS[raw.custody_status] || raw.custody_status) + '.');
      if (raw.status === 'delivered') return send(res, 200, { ok: true, duplicate: true, delivery_channel: raw.delivery_channel });
      await DB.run("UPDATE orders SET status='delivered', delivery_channel='office', actual_collected_amount=?, exchange_received=CASE WHEN is_exchange=1 THEN 1 ELSE exchange_received END, custody_status='closed', custody_since=?, current_trip_id=NULL, current_trip_courier_id=NULL, warehouse_location_id=NULL, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?",
        [raw.cod_amount, custodySqlStamp(), oid]);
      await audit(user, 'order.office_delivery', 'order', oid, { status: o.status }, { status: 'delivered', delivery_channel: 'office', collected: raw.cod_amount });
      return send(res, 200, { ok: true, delivery_channel: 'office', collected: C.round2(C.num(raw.cod_amount)), prepaid: !!raw.prepaid, code: raw.code, customer_name: raw.customer_name || '' });
    }
    const collected = st === 'delivered' ? raw.cod_amount : 0;
    const custody = st === 'delivered' && !raw.is_exchange ? 'closed' : (link ? 'with_courier' : raw.custody_status);
    const postponeUntil = st === 'postponed' ? String(b.postpone_until || '').trim() : '';
    if (postponeUntil && !/^\d{4}-\d{2}-\d{2}$/.test(postponeUntil)) return err(res, 400, 'تاريخ التأجيل بصيغة YYYY-MM-DD.');
    await DB.run('UPDATE orders SET status=?, actual_collected_amount=?, delivery_channel=CASE WHEN ?=? THEN ? ELSE delivery_channel END, warehouse_received=CASE WHEN ? IN (?,?) THEN 0 ELSE warehouse_received END, postpone_count=postpone_count+CASE WHEN ?=? THEN 1 ELSE 0 END, current_trip_id=CASE WHEN ?=? THEN NULL ELSE current_trip_id END, current_trip_courier_id=CASE WHEN ?=? THEN NULL ELSE current_trip_courier_id END, custody_status=?, custody_since=?, warehouse_location_id=CASE WHEN ? IN (?,?) THEN NULL ELSE warehouse_location_id END, status_reason_code=?, status_reason_note=?, status_reason_at=?, status_reason_by=?, postpone_until=?, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
      [st, collected, st, 'delivered', 'courier', st, 'postponed', 'returned', (st === 'postponed' && raw.status !== 'postponed') ? 1 : 0, 1, st, 'postponed', st, 'postponed', custody, custodySqlStamp(), custody, 'closed', 'with_courier', reasonCheck.code, reasonCheck.note, reasonCheck.at, reasonCheck.by, postponeUntil, oid]);
    if (link) await DB.run('UPDATE trip_orders SET result_status=? WHERE id=?', [st, link.trip_order_id]);
    await audit(user, 'order.status', 'order', oid, { status: o.status }, { status: st, status_reason_code: reasonCheck.code, status_reason_note: reasonCheck.note });
    return send(res, 200, { ok: true });
  }
  const evMatch = p.match(/^\/api\/evasion\/(\d+)\/decision$/);
  if (evMatch && req.method === 'POST') {
    if (!requireOnlineGate(req, res)) return;
    if (!requireRole(res, user, ['followup', 'manager'])) return;
    const b = await readBody(req); const ev = await DB.get('SELECT * FROM evasion_requests WHERE id=?', [Number(evMatch[1])]);
    if (!ev) return err(res, 404, 'طلب تهرب غير موجود.');
    const scope = 'evasion.decision:' + ev.id;
    const idemKey = idempotencyKeyOf(req, b);
    const hash = requestHash({ decision: b.decision || '', reject_target: b.reject_target || '' });
    if (await replayIdempotent(res, scope, idemKey, hash)) return;
    const requested = b.decision === 'approve' ? 'approved' : 'rejected';
    if (ev.status !== 'pending') {
      // حالة منتهية: نفس القرار يعيد النتيجة دون تنفيذ مزدوج، وقرار مخالف يُرفض مع إظهار المحسوم.
      if (ev.status === requested) return send(res, 200, { ok: true, duplicate: true, status: ev.status, decision: b.decision, reviewed_by: ev.reviewed_by });
      return send(res, 409, { ok: false, duplicate: true, status: ev.status, error: 'طلب التهرب محسوم بالفعل (' + ev.status + ')؛ لم يُنفَّذ قرار جديد.' });
    }
    /* اعتماد التهرب يشترط صورة إثبات مكتملة؛ بلا صورة يبقى الطلب معلقًا حتى تصل. */
    if (b.decision === 'approve' && !String(ev.photo_name || '').trim()) return err(res, 422, 'لا يمكن اعتماد التهرب دون صورة إثبات؛ الصورة مطلوبة قبل الاعتماد. انتظر اكتمال مزامنة الصورة أو ارفض الطلب.');
    let applied = false;
    if (b.decision === 'approve') {
      const upd = await DB.run("UPDATE evasion_requests SET status='approved', reviewed_by=?, reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'", [user.name, ev.id]);
      applied = upd.changes === 1;
      if (applied) await DB.run('UPDATE orders SET version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', [ev.order_id]);
    } else {
      const target = b.reject_target === 'returned' ? 'returned' : 'postponed';
      const reasonCheck = (b.status_reason_code || b.reason_code)
        ? reasonFieldsOf({ ...b, status: target }, user)
        : { ok: true, code: 'other', note: 'رفض طلب التهرب من المتابعة', at: custodySqlStamp(), by: user.name };
      if (!reasonCheck.ok) return err(res, 400, reasonCheck.error);
      const upd = await DB.run("UPDATE evasion_requests SET status='rejected', reviewed_by=?, reviewed_at=CURRENT_TIMESTAMP, reject_target=? WHERE id=? AND status='pending'", [user.name, target, ev.id]);
      applied = upd.changes === 1;
      if (applied) await DB.run('UPDATE orders SET status=?, postpone_count=postpone_count+CASE WHEN ?=? THEN 1 ELSE 0 END, custody_status=?, custody_since=?, status_reason_code=?, status_reason_note=?, status_reason_at=?, status_reason_by=?, version=version+1 WHERE id=?', [target, target, 'postponed', 'with_courier', custodySqlStamp(), reasonCheck.code, reasonCheck.note, reasonCheck.at, reasonCheck.by, ev.order_id]);
    }
    if (!applied) {
      const fresh = await DB.get('SELECT * FROM evasion_requests WHERE id=?', [ev.id]);
      return send(res, 200, { ok: true, duplicate: true, status: fresh.status, reviewed_by: fresh.reviewed_by });
    }
    const response = { ok: true, status: requested, decision: b.decision };
    await storeIdempotent(scope, idemKey, user, hash, response);
    await audit(user, 'evasion.decision', 'evasion', ev.id, null, b);
    return send(res, 200, response);
  }
  /* تحويل جماعي لمؤجلات بالمخزن إلى مرتجع نهائي: محدد صريح أو مؤجلات راسل،
     بنتيجة مستقلة لكل شحنة حتى لا يبتلع فشل واحدة نجاح الباقي. */
  if (p === '/api/orders/return-to-sender-bulk' && req.method === 'POST') {
    if (!requireOnlineGate(req, res)) return;
    if (!requireRole(res, user, ['followup', 'office', 'manager'])) return;
    const b = await readBody(req);
    const v = C.validateReturnConversionReason(b.status_reason_code || b.reason_code || '', b.status_reason_note || b.reason_note || b.note || '');
    if (!v.ok) return err(res, 400, v.error);
    let ids = Array.isArray(b.order_ids) ? b.order_ids.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    const merchantId = Number(b.merchant_id) || 0;
    if (!ids.length && merchantId) {
      ids = (await DB.all("SELECT id FROM orders WHERE merchant_id=? AND status='postponed' AND custody_status='warehouse_postponed' ORDER BY id LIMIT 2000", [merchantId])).map(r => r.id);
    }
    ids = [...new Set(ids)].slice(0, 2000);
    if (!ids.length) return err(res, 400, 'اختر شحنة مؤجلة واحدة على الأقل أو راسلًا له مؤجلات بالمخزن.');
    const results = [];
    for (const id of ids) {
      const raw = await DB.get('SELECT * FROM orders WHERE id=?', [id]);
      if (!raw) { results.push({ id, code: '', ok: false, error: 'شحنة غير موجودة.' }); continue; }
      const r = await convertPostponedToReturn(user, raw, v.code, v.note);
      results.push(r.error ? { id, code: raw.code, ok: false, error: r.error } : { id, code: raw.code, ok: true, return_snapshot: r.snapshot, office_charged: r.office_charged });
    }
    return send(res, 200, { ok: true, converted: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length, results });
  }
  /* إسناد جماعي بطلب واحد: تحديد متعدد أو أكواد ملصوقة، لرحلة قائمة أو رحلة جديدة. */
  if (p === '/api/orders/bulk-assign' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    let ids = Array.isArray(b.order_ids) ? b.order_ids.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    const codes = parseCodeList(b.codes || '');
    const missingCodes = [];
    if (codes.length) {
      const found = await ordersByScannedCodes(codes);
      codes.forEach(c => { if (found.has(c)) ids.push(found.get(c).id); else missingCodes.push(c); });
    }
    ids = [...new Set(ids)];
    if (!ids.length) return err(res, 400, 'اختر شحنة واحدة على الأقل أو الصق أكوادًا صحيحة.');
    let tid = Number(b.trip_id) || 0;
    let createdTrip = false;
    if (tid) {
      const trip = await DB.get('SELECT * FROM trips WHERE id=?', [tid]);
      if (!trip) return err(res, 404, 'رحلة غير موجودة.');
      if (trip.status !== 'active') return err(res, 400, 'الإسناد لرحلة مجمعة نشطة فقط؛ الموجة الثانية رحلة جديدة.');
    } else {
      const courier = await DB.get("SELECT id FROM users WHERE id=? AND role='courier' AND active=1", [b.courier_user_id]);
      if (!courier) return err(res, 400, 'مندوب غير صالح.');
      tid = await DB.insertId('INSERT INTO trips(title,trip_date,status) VALUES(?,?,?)', [String(b.title || ''), String(b.trip_date || cairoDayBounds().date), 'active']);
      await DB.run('UPDATE trips SET trip_code=? WHERE id=?', ['TRIP-' + tid, tid]);
      createdTrip = true;
    }
    const result = await assignOrdersBatch(tid, ids, b.courier_user_id ? Number(b.courier_user_id) : null);
    /* إسناد مرفوض كليًا لا يترك رحلة فارغة خلفه. */
    if (createdTrip && result.assigned === 0) {
      await DB.run('DELETE FROM trip_couriers WHERE trip_id=? AND NOT EXISTS (SELECT 1 FROM trip_orders WHERE trip_id=?)', [tid, tid]);
      await DB.run('DELETE FROM trips WHERE id=? AND NOT EXISTS (SELECT 1 FROM trip_orders WHERE trip_id=?)', [tid, tid]);
      tid = null;
    }
    await audit(user, 'trip.assign', 'trip', tid, null, { assigned: result.assigned, requested: ids.length, trip_courier_id: result.trip_courier_id || null, missing_codes: missingCodes.length, rejected: result.rejected.length });
    return send(res, 200, { ok: true, trip_id: tid, trip_courier_id: result.trip_courier_id || null, assigned: result.assigned, requested: ids.length, skipped: ids.length - result.assigned, rejected: result.rejected, missing_codes: missingCodes });
  }
  if (p === '/api/trips' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    const orderIds = Array.isArray(b.order_ids) ? b.order_ids : [];
    if (orderIds.length && !b.courier_user_id) return err(res, 400, 'اختر المندوب الذي ستسند إليه الشحنات داخل الرحلة المجمعة.');
    if (b.courier_user_id) {
      const courier = await DB.get("SELECT id FROM users WHERE id=? AND role='courier' AND active=1", [b.courier_user_id]);
      if (!courier) return err(res, 400, 'مندوب غير صالح.');
    }
    const tid = await DB.insertId('INSERT INTO trips(title,trip_date,status) VALUES(?,?,?)', [String(b.title || ''), String(b.trip_date || cairoDayBounds().date), 'active']);
    await DB.run('UPDATE trips SET trip_code=?, title=CASE WHEN title=? THEN ? ELSE title END WHERE id=?', ['TRIP-' + tid, '', 'رحلة ' + tid, tid]);
    let result = { assigned: 0, rejected: [], trip_courier_id: null };
    if (b.courier_user_id) {
      const ensured = await ensureTripCourier(tid, Number(b.courier_user_id));
      if (ensured.error) { await DB.run('DELETE FROM trips WHERE id=?', [tid]); return err(res, 400, ensured.error); }
      result.trip_courier_id = ensured.section.id;
      if (orderIds.length) result = await assignOrdersBatch(tid, orderIds, Number(b.courier_user_id));
    }
    await audit(user, 'trip.create', 'trip', tid, null, { ...b, assigned: result.assigned, trip_courier_id: result.trip_courier_id || null, rejected: result.rejected.length });
    return send(res, 200, { ok: true, id: tid, trip_id: tid, trip_courier_id: result.trip_courier_id || null, assigned: result.assigned, rejected: result.rejected });
  }
  const tripMatch = p.match(/^\/api\/trips\/(\d+)\/(assign|unassign|orders|request-close|cancel-close-request|confirm-close|close|edit-closed|closing-preview)$/);
  if (tripMatch) {
    const tid = Number(tripMatch[1]); const kind = tripMatch[2];
    const trip = await DB.get('SELECT * FROM trips WHERE id=?', [tid]); if (!trip) return err(res, 404, 'رحلة غير موجودة.');
    const queryBody = { trip_courier_id: url.searchParams.get('trip_courier_id') ? Number(url.searchParams.get('trip_courier_id')) : undefined, courier_user_id: url.searchParams.get('courier_user_id') ? Number(url.searchParams.get('courier_user_id')) : undefined };
    if (kind === 'closing-preview' && req.method === 'GET') {
      if (user.role === 'warehouse') return err(res, 403, 'أمين المخزن لا يرى تقفيلات مالية.');
      let preview;
      let blockers;
      if (queryBody.trip_courier_id || queryBody.courier_user_id || user.role === 'courier') {
        const resolved = await resolveTripCourier(trip, queryBody, user, {});
        if (resolved.error) return err(res, 400, resolved.error);
        if (user.role === 'courier' && resolved.section.courier_user_id !== user.id) return err(res, 403, 'ليست تقفيلتك.');
        preview = await closingForSection(resolved.section.id);
        blockers = await tripCourierCloseBlockers(resolved.section.id);
      } else {
        preview = await closingFor(tid);
        blockers = await tripCloseBlockers(tid);
      }
      if (user.role === 'courier') { preview.orders = preview.orders.map(courierOrderView); delete preview.bySender; delete preview.companyEarned; }
      return send(res, 200, { ok: true, preview, trip, sections: await tripSections(tid), blockers });
    }
    if (kind === 'orders' && req.method === 'GET') {
      if (user.role === 'warehouse') return err(res, 403, 'أمين المخزن لا يرى رحلات مالية.');
      let orders;
      let links;
      if (queryBody.trip_courier_id || queryBody.courier_user_id || user.role === 'courier') {
        const resolved = await resolveTripCourier(trip, queryBody, user, {});
        if (resolved.error) return err(res, 400, resolved.error);
        if (user.role === 'courier' && resolved.section.courier_user_id !== user.id) return err(res, 403, 'ليست رحلتك.');
        links = await DB.all("SELECT * FROM trip_orders WHERE trip_courier_id=? AND COALESCE(result_status,'')<>'transferred_out' ORDER BY id", [resolved.section.id]);
        orders = await tripCourierOrders(resolved.section.id, { courierView: user.role === 'courier' });
      } else {
        links = await DB.all("SELECT * FROM trip_orders WHERE trip_id=? AND COALESCE(result_status,'')<>'transferred_out' ORDER BY id", [tid]);
        orders = await tripOrders(tid);
      }
      return send(res, 200, { ok: true, trip, sections: await tripSections(tid), orders, trip_orders: links });
    }
    const b = req.method === 'POST' ? await readBody(req) : {};
    if (kind === 'assign') {
      /* إضافة الشحنات من إدارة الرحلة تصحيح للمدير فقط؛ الإسناد اليومي بالاسكان من قسم المناديب. */
      if (!requireRole(res, user, ['manager'])) return;
      if (trip.status !== 'active') return err(res, 400, 'الإسناد لرحلة مجمعة نشطة فقط؛ الموجة الثانية رحلة جديدة.');
      const result = await assignOrdersBatch(tid, b.order_ids || [], b.courier_user_id ? Number(b.courier_user_id) : null);
      await audit(user, 'trip.assign', 'trip', tid, null, { assigned: result.assigned, trip_courier_id: result.trip_courier_id || null, rejected: result.rejected.length });
      return send(res, 200, { ok: true, trip_courier_id: result.trip_courier_id || null, assigned: result.assigned, rejected: result.rejected });
    }
    if (kind === 'unassign') {
      if (!requireRole(res, user, ['office', 'manager'])) return;
      const result = await unassignOrdersBatch(tid, b.order_ids || [], b);
      await audit(user, 'trip.unassign', 'trip', tid, null, { unassigned: result.unassigned, rejected: result.rejected.length });
      return send(res, 200, { ok: true, unassigned: result.unassigned, rejected: result.rejected });
    }
    if (kind === 'request-close') {
      if (!['courier', 'office', 'manager'].includes(user.role)) return err(res, 403, 'صلاحية غير كافية.');
      const resolved = await resolveTripCourier(trip, b, user, {});
      if (resolved.error) return err(res, 400, resolved.error);
      const section = resolved.section;
      if (user.role === 'courier' && section.courier_user_id !== user.id) return err(res, 403, 'ليست تقفيلتك.');
      if (SYNC_ROLE === 'cloud' && (section.status === 'closed' || section.locked_at)) return send(res, 200, { ok: true, archived_late: true, trip_status: section.status, trip_courier_id: section.id });
      if (section.status !== 'active') return err(res, 400, 'قسم المندوب ليس نشطًا.');
      await DB.run("UPDATE trip_couriers SET status='awaiting_close', close_requested_by=?, close_requested_at=CURRENT_TIMESTAMP, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?", [user.name, section.id]);
      await audit(user, 'trip.request_close', 'trip_courier', section.id, null, { trip_id: tid });
      if (SYNC_ROLE === 'cloud' && user.role === 'courier') {
        try { await DB.run('INSERT INTO cloud_events(event_id,type,external_ref,courier_username,payload_json) VALUES(?,?,?,?,?)', [crypto.randomUUID(), 'trip.request_close', '', user.username, JSON.stringify({ trip_external_ref: trip.external_ref || '', trip_courier_external_ref: section.external_ref || '' })]); } catch {}
      }
      return send(res, 200, { ok: true, trip_courier_id: section.id, preview: await closingForSection(section.id) });
    }
    if (kind === 'cancel-close-request') {
      if (!requireRole(res, user, ['office', 'manager'])) return;
      const resolved = await resolveTripCourier(trip, b, user, {});
      if (resolved.error) return err(res, 400, resolved.error);
      const section = resolved.section;
      if (section.status !== 'awaiting_close') return err(res, 400, 'قسم المندوب ليس بانتظار التقفيلة.');
      await DB.run("UPDATE trip_couriers SET status='active', close_requested_by='', close_requested_at='', version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?", [section.id]);
      await audit(user, 'trip.cancel_close_request', 'trip_courier', section.id, null, { trip_id: tid });
      return send(res, 200, { ok: true, trip_courier_id: section.id });
    }
    if (kind === 'close') {
      if (!requireOnlineGate(req, res)) return;
      if (!requireRole(res, user, ['office', 'manager'])) return;
      if (trip.status === 'closed') return send(res, 200, { ok: true, duplicate: true, already_closed: true, summary: await closingFor(tid) });
      const openSections = await DB.all("SELECT tc.*, u.name courier_name FROM trip_couriers tc JOIN users u ON u.id=tc.courier_user_id WHERE tc.trip_id=? AND tc.status<>'closed' ORDER BY tc.id", [tid]);
      if (openSections.length) {
        const reason = String(b.exception_reason || b.reason || '').trim();
        if (user.role !== 'manager') return err(res, 400, 'إغلاق الرحلة المجمعة ممنوع حتى تُقفل كل أقسام المناديب؛ الإغلاق الاستثنائي للمدير فقط مع سبب.');
        if (!reason) return err(res, 400, 'إغلاق الرحلة المجمعة قبل تقفيلة كل المناديب يحتاج سببًا استثنائيًا من المدير.');
        await DB.run("UPDATE trips SET status='closed', closed_by=?, closed_at=CURRENT_TIMESTAMP, close_exception_reason=? WHERE id=?", [user.name, reason, tid]);
        await audit(user, 'trip.exception_close', 'trip', tid, null, { open_sections: openSections.map(s => s.id), reason });
        return send(res, 200, { ok: true, exceptional: true, pending_custody: openSections, summary: await closingFor(tid) });
      }
      await DB.run("UPDATE trips SET status='closed', closed_by=?, closed_at=CASE WHEN closed_at='' OR closed_at IS NULL THEN CURRENT_TIMESTAMP ELSE closed_at END WHERE id=?", [user.name, tid]);
      await audit(user, 'trip.close', 'trip', tid, null, null);
      return send(res, 200, { ok: true, summary: await closingFor(tid) });
    }
    if (kind === 'confirm-close') {
      if (!requireOnlineGate(req, res)) return;
      if (!requireRole(res, user, ['office', 'manager'])) return;
      const resolved = await resolveTripCourier(trip, b, user, {});
      if (resolved.error) return err(res, 400, resolved.error);
      const section = resolved.section;
      const scope = 'trip.confirm_close:' + tid + ':' + section.id;
      const idemKey = idempotencyKeyOf(req, b);
      const hash = requestHash({ cash_received: b.cash_received ?? null, trip_courier_id: section.id });
      if (await replayIdempotent(res, scope, idemKey, hash)) return;
      if (section.status === 'closed') {
        const response = { ok: true, duplicate: true, already_closed: true, trip_courier_id: section.id, summary: await closingForSection(section.id), aggregate: await closingFor(tid), cash_received: section.cash_received, cash_shortage: section.cash_shortage };
        await storeIdempotent(scope, idemKey, user, hash, response);
        return send(res, 200, response);
      }
      const sectionOrderCount = (await DB.get("SELECT COUNT(*) c FROM trip_orders WHERE trip_courier_id=? AND COALESCE(result_status,'')<>'transferred_out'", [section.id])).c;
      const emptyActive = section.status === 'active' && Number(sectionOrderCount) === 0;
      if (section.status !== 'awaiting_close' && !emptyActive) return err(res, 400, 'قسم المندوب ليس بانتظار التقفيلة.');
      let hybridGate = 'not_configured';
      if (hybridConfigured()) {
        try { await hybridCloseGateSection(section); hybridGate = 'pulled_and_locked'; }
        catch (e) {
          if (b.emergency_offline) hybridGate = 'emergency_offline';
          else return err(res, 502, 'تعذر سحب آخر حركات المندوب من السحابة وقفل قسمه: ' + e.message + ' — أعد المحاولة بعد عودة الإنترنت، أو نفّذ تقفيلة اضطرارية أوفلاين وستتحول الحركات المتأخرة إلى استثناءات مزامنة.');
        }
      }
      const blockers = await tripCourierCloseBlockers(section.id);
      if (blockers.length) {
        /* محاولة إغلاق بطرد غير ممسوح رجوعًا تسجل «عجز طرد» باسم المندوب فورًا؛
           لا تتغير حسابات الشحنة المالية، ويُمنع إسناد جديد له حتى يُحل العجز. */
        const unscanned = await unscannedReturnParcels(section.id);
        const shortages = unscanned.length ? await recordParcelShortages(section, unscanned, user) : [];
        return err(res, 400, 'إغلاق قسم المندوب ممنوع: ' + blockers.join('؛ ') + (shortages.length ? ' — سُجل عجز طرد باسم المندوب: ' + shortages.map(s => s.order_code || s.order_id).join(', ') : ''));
      }
      const r = await closingForSection(section.id);
      if (r.pendingEvasions.length) return err(res, 400, 'يوجد ' + r.pendingEvasions.length + ' طلب تهرب بانتظار قرار المتابعة (' + r.pendingEvasions.join(', ') + '). إغلاق القسم ممنوع حتى تُحسم كل طلبات التهرب.');
      if (r.parcelsMissing.length) return err(res, 400, 'طرود غير مسجلة بالمخزن: ' + r.parcelsMissing.join(', '));
      /* الكاش المستلم يُدخل يدويًا بعد العدّ؛ لا افتراض صامت للمطلوب توريده. */
      if (b.cash_received == null || String(b.cash_received).trim() === '') return err(res, 400, 'اكتب الكاش المستلم فعليًا من المندوب قبل الإغلاق النهائي؛ لا يُفترض المبلغ المطلوب.');
      const cashReceived = C.round2(C.num(b.cash_received));
      const shortage = C.round2(r.courierRemitToOffice - cashReceived);
      if (shortage > 0 && await setting('cash_shortage_policy') === 'reject') return err(res, 400, 'عجز كاش ' + shortage + ' والإعداد يرفض الإغلاق مع العجز.');
      let applied = false;
      await DB.transaction(async () => {
        const upd = await DB.run("UPDATE trip_couriers SET status='closed', closed_by=?, closed_at=CURRENT_TIMESTAMP, cash_received=?, cash_shortage=?, expected_cash=?, courier_net_fee=?, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status IN ('awaiting_close','active')", [user.name, cashReceived, Math.max(shortage, 0), r.courierRemitToOffice, r.courier_breakdown.net_service_due, section.id]);
        applied = upd.changes === 1;
        if (!applied) return;
        await DB.run("UPDATE trip_orders SET closed_at=CURRENT_TIMESTAMP WHERE trip_courier_id=? AND COALESCE(result_status,'')<>'transferred_out'", [section.id]);
        await DB.run('UPDATE orders SET settled_in_trip_id=?, settled_in_trip_courier_id=?, current_trip_id=NULL, current_trip_courier_id=NULL, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id IN (SELECT order_id FROM trip_orders WHERE trip_courier_id=? AND COALESCE(result_status,?)<>?)', [tid, section.id, section.id, '', 'transferred_out']);
        await DB.run('UPDATE courier_ledger SET settled_by_trip_id=?, settled_by_trip_courier_id=? WHERE courier_user_id=? AND settled_by_trip_courier_id IS NULL AND (trip_courier_id IS NULL OR trip_courier_id<>?)', [tid, section.id, section.courier_user_id, section.id]);
        if (shortage !== 0) await DB.run('INSERT INTO courier_ledger(courier_user_id,trip_id,trip_courier_id,amount,reason,created_by) VALUES(?,?,?,?,?,?)', [section.courier_user_id, tid, section.id, shortage, shortage > 0 ? 'عجز كاش عند تقفيلة المندوب' : 'زيادة كاش عند تقفيلة المندوب', user.name]);
        await maybeCloseAggregateTrip(tid, user.name);
      });
      if (!applied) {
        const fresh = await getTripCourier(section.id);
        return send(res, 200, { ok: true, duplicate: true, already_closed: true, trip_courier_id: section.id, summary: await closingForSection(section.id), aggregate: await closingFor(tid), cash_received: fresh.cash_received, cash_shortage: fresh.cash_shortage });
      }
      const closedSection = await getTripCourier(section.id);
      const response = { ok: true, trip_courier_id: section.id, summary: await closingForSection(section.id), aggregate: await closingFor(tid), cash_shortage: Math.max(shortage, 0), hybrid_gate: hybridGate };
      await storeIdempotent(scope, idemKey, user, hash, response);
      await audit(user, 'trip.confirm_close', 'trip_courier', section.id, null, { trip_id: tid, cashReceived, shortage, hybrid_gate: hybridGate });
      await hybridQueueArchiveSection(closedSection);
      return send(res, 200, response);
    }
    if (kind === 'edit-closed') {
      if (!requireOnlineGate(req, res)) return;
      if (!requireRole(res, user, ['manager'])) return;
      if (!String(b.reason || '').trim()) return err(res, 400, 'سبب التعديل إلزامي.');
      const raw = await DB.get('SELECT * FROM orders WHERE id=?', [Number(b.order_id)]); if (!raw) return err(res, 404, 'شحنة غير موجودة.');
      const member = await DB.get("SELECT t.*, tc.status section_status, tc.courier_user_id FROM trip_orders t JOIN trip_couriers tc ON tc.id=t.trip_courier_id WHERE t.trip_id=? AND t.order_id=? AND COALESCE(t.result_status,'')<>'transferred_out' ORDER BY t.id DESC LIMIT 1", [tid, raw.id]);
      if (!member) return err(res, 400, 'الشحنة ليست ضمن هذه الرحلة؛ التصحيح لشحنات الرحلة فقط.');
      if (member.section_status !== 'closed') return err(res, 400, 'قسم المندوب ليس مقفولًا؛ عدّل الشحنة من مسار التعديل العادي قبل التقفيلة.');
      if (b.trip_courier_id && Number(b.trip_courier_id) !== Number(member.trip_courier_id)) return err(res, 400, 'الشحنة تخص قسم مندوب آخر داخل الرحلة.');
      if (raw.settled_in_trip_courier_id && Number(raw.settled_in_trip_courier_id) !== Number(member.trip_courier_id)) return err(res, 400, 'الشحنة سُوّيت في قسم لاحق؛ تصحيحها يكون على قسمها الأخير فقط.');
      if (await activeTripLink(raw.id)) return err(res, 400, 'الشحنة في قسم نشط حاليًا؛ لا تُصحح من قسم سابق.');
      const o = await orderRow(raw); if (o.settled) return err(res, 400, 'الشحنة مُسوّاة في كشف راسل (SETTLED) ولا تُعدّل.');
      const before = (await closingForSection(member.trip_courier_id)).courierRemitToOffice;
      const newMultiplier = b.multiplier != null ? (C.num(b.multiplier) || 1) : raw.multiplier;
      const newBearer = b.extra_bearer ? (b.extra_bearer === 'company' ? 'company' : 'sender') : raw.extra_bearer;
      const frozen = C.freezeFromArea({ multiplier: newMultiplier, extraBearer: newBearer }, { courier_fee_base: raw.frozen_courier_fee_base, company_profit_base: raw.frozen_company_profit_base });
      let editCod = raw.cod_amount; let editPrepaid = raw.prepaid ? 1 : 0; const codTouched = b.cod_amount !== undefined || b.prepaid !== undefined;
      if (codTouched) {
        const parsed = parseCodInput({ cod_amount: b.cod_amount !== undefined ? b.cod_amount : (truthyFlag(b.prepaid) ? '' : raw.cod_amount), prepaid: b.prepaid !== undefined ? b.prepaid : raw.prepaid });
        if (parsed.state !== 'ok') return err(res, 400, parsed.error || 'مبلغ التحصيل مطلوب صراحة؛ اكتب المبلغ أو علّم «مدفوع مسبقًا».');
        editCod = parsed.cod; editPrepaid = parsed.prepaid;
      }
      await DB.run('UPDATE orders SET multiplier=?, extra_bearer=?, frozen_courier_fee=?, frozen_office_service=?, frozen_company_profit=?, cod_amount=?, prepaid=?, actual_collected_amount=CASE WHEN status=? AND ?<>0 THEN ? ELSE actual_collected_amount END, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
        [newMultiplier, newBearer, frozen.frozen_courier_fee, frozen.frozen_office_service, frozen.frozen_company_profit,
         editCod, editPrepaid, 'delivered', codTouched ? 1 : 0, editCod, raw.id]);
      const after = (await closingForSection(member.trip_courier_id)).courierRemitToOffice;
      const diff = C.round2(after - before);
      await DB.run('UPDATE trip_couriers SET edited_after_close=1, edit_count=edit_count+1, last_edited_by=?, last_edited_at=CURRENT_TIMESTAMP, last_edit_reason=?, treasury_diff_total=treasury_diff_total+?, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', [user.name, b.reason, diff, member.trip_courier_id]);
      if (diff !== 0) await DB.run('INSERT INTO courier_ledger(courier_user_id,trip_id,trip_courier_id,amount,reason,order_code,created_by) VALUES(?,?,?,?,?,?,?)', [member.courier_user_id, tid, member.trip_courier_id, diff, b.reason, raw.code, user.name]);
      await audit(user, 'trip.edit_closed', 'trip_courier', member.trip_courier_id, { remit: before }, { remit: after, diff, order: raw.code, trip_id: tid }, b.reason);
      return send(res, 200, { ok: true, trip_courier_id: member.trip_courier_id, treasury_diff: diff });
    }
  }
  /* كشف راسل XLSX حقيقي بورقتين: ملخص تسوية بمعادلات جمع حية + تفاصيل بأعمدة شيت الراسل. */
  const stmtXlsxMatch = p.match(/^\/api\/merchants\/(\d+)\/statement\.xlsx$/);
  if (stmtXlsxMatch && req.method === 'GET') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const mid = Number(stmtXlsxMatch[1]);
    const merchant = await DB.get('SELECT * FROM merchants WHERE id=?', [mid]);
    if (!merchant) return err(res, 404, 'راسل غير موجود.');
    const statementId = Number(url.searchParams.get('statement_id')) || 0;
    let opening = merchant.opening_balance;
    let statementDocNo = '';
    let rowsRaw;
    if (statementId) {
      const st = await DB.get('SELECT * FROM merchant_statements WHERE id=? AND merchant_id=?', [statementId, mid]);
      if (!st) return err(res, 404, 'كشف غير موجود لهذا الراسل.');
      opening = st.opening_balance;
      statementDocNo = st.doc_no || ('SET-' + String(statementId).padStart(6, '0'));
      rowsRaw = await orderRowsBatch(await DB.all('SELECT * FROM orders WHERE merchant_id=? AND statement_id=? ORDER BY id', [mid, statementId]));
    } else {
      rowsRaw = await orderRowsBatch(await DB.all("SELECT * FROM orders WHERE merchant_id=? AND ((settled_in_trip_id IS NOT NULL OR settled_in_trip_courier_id IS NOT NULL) OR delivery_channel='office' OR (incident_scope='warehouse' AND incident_type<>'') OR COALESCE(return_snapshot,'')<>'') AND statement_id IS NULL AND (status IN ('delivered','partial','evasion','returned','cancelled','lost','damaged') OR (incident_scope='warehouse' AND incident_type<>'')) ORDER BY id", [mid]));
    }
    const STATUS_AR = { delivered: 'تم', postponed: 'مؤجل', cancelled: 'لاغي', partial: 'تسليم جزئي', returned: 'مرتجع', evasion: 'تهرب عميل', lost: 'مفقود', damaged: 'تالف', new: 'جديد', withCourier: 'مع المندوب' };
    const detailRows = [['الكود', 'تاريخ الدخول', 'الراسل', 'السعر', 'خدمة مكتب', 'إجمالي', 'الحالة', 'ملاحظات']];
    let collectedTotal = 0;
    rowsRaw.forEach(o => {
      collectedTotal = C.round2(collectedTotal + o.money.actual_collected_amount);
      detailRows.push([
        o.code,
        String(o.created_at || '').slice(0, 10),
        merchant.name,
        o.money.cod_amount,
        o.money.office_charged,
        o.money.merchant_net,
        STATUS_AR[statementDisplayStatus(o)] || statementDisplayStatus(o),
        orderNotesText(o)
      ]);
    });
    const n = rowsRaw.length;
    const lastRow = n + 1;
    const officeTotal = C.round2(rowsRaw.reduce((s, o) => s + o.money.office_charged, 0));
    const netTotal = C.round2(rowsRaw.reduce((s, o) => s + o.money.merchant_net, 0));
    const closing = C.round2(opening + netTotal);
    const det = "'تفاصيل الشحنات'";
    const summaryRows = [
      ['كشف حساب راسل', merchant.name],
      ['رقم المستند', statementId ? statementDocNo : 'مسودة — لم تُسوَّ بعد'],
      ['تاريخ الإصدار', new Date().toISOString().slice(0, 10)],
      ['عدد الشحنات', n],
      ['إجمالي المحصل', collectedTotal],
      ['إجمالي خدمة مكتب', n ? { formula: 'SUM(' + det + '!E2:E' + lastRow + ')', value: officeTotal } : 0],
      ['صافي الشحنات', n ? { formula: 'SUM(' + det + '!F2:F' + lastRow + ')', value: netTotal } : 0],
      ['رصيد مرحل من فترة سابقة', opening],
      ['صافي المستحق للراسل', { formula: 'B7+B8', value: closing }]
    ];
    if (statementId) {
      const stRow = await DB.get('SELECT payout_to_sender FROM merchant_statements WHERE id=?', [statementId]);
      const paid = C.round2(Number(stRow && stRow.payout_to_sender) || 0);
      if (paid > 0) {
        summaryRows.push(['مصروف للراسل', paid]);
        summaryRows.push(['المتبقي بعد الصرف', { formula: 'B9-B10', value: C.round2(closing - paid) }]);
      }
    }
    const buf = buildXlsx([
      { name: 'ملخص التسوية', rows: summaryRows },
      { name: 'تفاصيل الشحنات', rows: detailRows }
    ]);
    await audit(user, 'merchant.statement_xlsx', 'merchant', mid, null, { statement_id: statementId || null, rows: n });
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="statement-' + mid + '-' + new Date().toISOString().slice(0, 10) + '.xlsx"',
      'Content-Length': buf.length
    });
    return res.end(buf);
  }
  const stmtMatch = p.match(/^\/api\/merchants\/(\d+)\/(statement|close-statement)$/);
  if (stmtMatch) {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const mid = Number(stmtMatch[1]); const merchant = await DB.get('SELECT * FROM merchants WHERE id=?', [mid]); if (!merchant) return err(res, 404, 'راسل غير موجود.');
    // الكشف يسوّي الحالات المالية المنتهية فقط؛ المؤجلة تبقى قابلة لإعادة الإرسال ولا تُختم SETTLED.
    // التسليم المكتبي يدخل الكشف كتحصيل مكتبي دون رحلة مندوب.
    const rowsRaw = await orderRowsBatch(await DB.all("SELECT * FROM orders WHERE merchant_id=? AND ((settled_in_trip_id IS NOT NULL OR settled_in_trip_courier_id IS NOT NULL) OR delivery_channel='office' OR (incident_scope='warehouse' AND incident_type<>'') OR COALESCE(return_snapshot,'')<>'') AND statement_id IS NULL AND (status IN ('delivered','partial','evasion','returned','cancelled','lost','damaged') OR (incident_scope='warehouse' AND incident_type<>'')) ORDER BY id", [mid]));
    const mapStatementRows = list => list.map(o => ({ code: o.code, status: o.status, display_status: statementDisplayStatus(o), delivery_channel: o.delivery_channel || 'courier', created_at: o.created_at, cod_amount: o.money.cod_amount, actual_collected_amount: o.money.actual_collected_amount, office_service_fee: o.money.office_charged, multiplier: o.money.multiplier, merchant_net: o.money.merchant_net, status_reason_code: o.status_reason_code || '', status_reason_label: o.status_reason_label || '', status_reason_note: o.status_reason_note || '', notes: orderNotesText(o), incident_type: o.incident_type || '', incident_bearer: o.incident_bearer || '', incident_scope: o.incident_scope || '', compensation: o.money.compensation || 0 }));
    let rows = mapStatementRows(rowsRaw);
    let periodNet = C.round2(rows.reduce((s, r) => s + r.merchant_net, 0));
    let closing = C.round2(merchant.opening_balance + periodNet);
    if (stmtMatch[2] === 'statement') {
      const payouts = await DB.all('SELECT * FROM merchant_payouts WHERE merchant_id=? ORDER BY id DESC LIMIT 20', [mid]);
      const returnsReady = await DB.get("SELECT COUNT(*) c FROM orders WHERE merchant_id=? AND custody_status IN ('warehouse_return_final','warehouse_return') AND status<>'postponed'", [mid]);
      return send(res, 200, { ok: true, merchant, rows, opening_balance: merchant.opening_balance, period_net: periodNet, closing_balance: closing, available_payout: Math.max(C.round2(merchant.opening_balance), 0), returns_ready_count: Number(returnsReady.c), payouts });
    }
    if (!requireOnlineGate(req, res)) return;
    const b = await readBody(req);
    const scope = 'merchant.close_statement:' + mid;
    const idemKey = idempotencyKeyOf(req, b);
    const hash = requestHash({ negative_action: b.negative_action || '', positive_action: b.positive_action || '' });
    if (await replayIdempotent(res, scope, idemKey, hash)) return;
    if (!rowsRaw.length) {
      // لا شحنات جديدة: تكرار إغلاق سابق يعيد آخر كشف دون إنشاء كشف فارغ مكرر.
      const last = await DB.get('SELECT * FROM merchant_statements WHERE merchant_id=? ORDER BY id DESC LIMIT 1', [mid]);
      if (last) return send(res, 200, { ok: true, duplicate: true, statement_id: last.id, doc_no: last.doc_no || ('SET-' + String(last.id).padStart(6, '0')), closing_balance: last.closing_balance, next_opening_balance: last.next_opening_balance, collection_from_sender: last.collection_from_sender, payout_to_sender: last.payout_to_sender || 0, rows: [] });
      return err(res, 400, 'لا توجد شحنات مُسوّاة بانتظار إنشاء كشف لهذا الراسل.');
    }
    let nextOpening = closing, collection = 0, payout = 0;
    if (closing < 0 && b.negative_action === 'collect') { collection = C.round2(-closing); nextOpening = 0; }
    /* صرف الرصيد الموجب حركة مسجلة تخصم من رصيد الراسل، لا ترحيل صامت. */
    if (closing > 0 && b.positive_action === 'payout') { payout = closing; nextOpening = 0; }
    let sid, payoutId = null, docNo = '';
    try {
      await DB.transaction(async () => {
        const fresh = await DB.get(DB.isPg ? 'SELECT * FROM merchants WHERE id=? FOR UPDATE' : 'SELECT * FROM merchants WHERE id=?', [mid]);
        const txRowsRaw = await orderRowsBatch(await DB.all("SELECT * FROM orders WHERE merchant_id=? AND ((settled_in_trip_id IS NOT NULL OR settled_in_trip_courier_id IS NOT NULL) OR delivery_channel='office' OR (incident_scope='warehouse' AND incident_type<>'') OR COALESCE(return_snapshot,'')<>'') AND statement_id IS NULL AND (status IN ('delivered','partial','evasion','returned','cancelled','lost','damaged') OR (incident_scope='warehouse' AND incident_type<>'')) ORDER BY id", [mid]));
        if (!txRowsRaw.length) throw new Error('CLOSE_NOTHING');
        rows = mapStatementRows(txRowsRaw);
        periodNet = C.round2(rows.reduce((s, r) => s + r.merchant_net, 0));
        closing = C.round2(fresh.opening_balance + periodNet);
        nextOpening = closing; collection = 0; payout = 0;
        if (closing < 0 && b.negative_action === 'collect') { collection = C.round2(-closing); nextOpening = 0; }
        if (closing > 0 && b.positive_action === 'payout') { payout = closing; nextOpening = 0; }
        sid = await DB.insertId('INSERT INTO merchant_statements(merchant_id,opening_balance,period_net,closing_balance,next_opening_balance,collection_from_sender,payout_to_sender,closed_by) VALUES(?,?,?,?,?,?,?,?)', [mid, fresh.opening_balance, periodNet, closing, nextOpening, collection, payout, user.name]);
        docNo = 'SET-' + String(sid).padStart(6, '0');
        await DB.run('UPDATE merchant_statements SET doc_no=? WHERE id=?', [docNo, sid]);
        let settledCount = 0;
        for (const o of txRowsRaw) {
          const upd = await DB.run('UPDATE orders SET settled=1, statement_id=?, version=version+1 WHERE id=? AND statement_id IS NULL', [sid, o.id]);
          settledCount += upd.changes;
        }
        if (settledCount !== txRowsRaw.length) throw new Error('كشف متزامن سوّى بعض الشحنات؛ أُجهض الإنشاء المكرر.');
        if (payout > 0) payoutId = await DB.insertId('INSERT INTO merchant_payouts(merchant_id,amount,statement_id,method,note,created_by) VALUES(?,?,?,?,?,?)', [mid, payout, sid, String(b.payout_method || 'cash'), String(b.payout_note || 'صرف صافي كشف'), user.name]);
        await DB.run('UPDATE merchants SET opening_balance=? WHERE id=?', [nextOpening, mid]);
      });
    } catch (e) {
      if (e.message === 'CLOSE_NOTHING' || String(e.message || '').includes('كشف متزامن')) {
        const last = await DB.get('SELECT * FROM merchant_statements WHERE merchant_id=? ORDER BY id DESC LIMIT 1', [mid]);
        if (last) return send(res, 200, { ok: true, duplicate: true, statement_id: last.id, doc_no: last.doc_no || ('SET-' + String(last.id).padStart(6, '0')), closing_balance: last.closing_balance, next_opening_balance: last.next_opening_balance, collection_from_sender: last.collection_from_sender, payout_to_sender: last.payout_to_sender || 0, rows: [] });
        if (e.message === 'CLOSE_NOTHING') return err(res, 400, 'لا توجد شحنات مُسوّاة بانتظار إنشاء كشف لهذا الراسل.');
      }
      throw e;
    }
    const response = { ok: true, statement_id: sid, doc_no: docNo, closing_balance: closing, next_opening_balance: nextOpening, collection_from_sender: collection, payout_to_sender: payout, payout_id: payoutId, rows };
    await storeIdempotent(scope, idemKey, user, hash, response);
    await audit(user, 'merchant.close_statement', 'merchant', mid, null, { statement_id: sid, closing });
    return send(res, 200, response);
  }
  /* صرف رصيد راسل موجب كحركة مسجلة: يخصم من الرصيد المرحل ويظهر في سجل الصرف. */
  const payoutMatch = p.match(/^\/api\/merchants\/(\d+)\/payout$/);
  if (payoutMatch && req.method === 'POST') {
    if (!requireOnlineGate(req, res)) return;
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const mid = Number(payoutMatch[1]);
    const merchant = await DB.get('SELECT * FROM merchants WHERE id=?', [mid]);
    if (!merchant) return err(res, 404, 'راسل غير موجود.');
    const b = await readBody(req);
    const available = C.round2(merchant.opening_balance);
    if (!(available > 0)) return err(res, 400, 'لا يوجد رصيد موجب متاح للصرف لهذا الراسل (الرصيد الحالي ' + available + ').');
    const amount = b.amount == null || b.amount === '' ? available : C.round2(C.num(b.amount));
    if (!(amount > 0) || amount > available) return err(res, 400, 'مبلغ الصرف يجب أن يكون أكبر من صفر ولا يتجاوز الرصيد المتاح ' + available + '.');
    const scope = 'merchant.payout:' + mid;
    const idemKey = idempotencyKeyOf(req, b);
    const hash = requestHash({ amount, method: b.method || 'cash' });
    if (await replayIdempotent(res, scope, idemKey, hash)) return;
    let payoutId;
    await DB.transaction(async () => {
      const fresh = await DB.get('SELECT opening_balance FROM merchants WHERE id=?', [mid]);
      if (C.round2(fresh.opening_balance) < amount) throw new Error('تغيّر رصيد الراسل أثناء الصرف؛ أعد المحاولة.');
      payoutId = await DB.insertId('INSERT INTO merchant_payouts(merchant_id,amount,statement_id,method,reference,note,created_by) VALUES(?,?,?,?,?,?,?)', [mid, amount, b.statement_id ? Number(b.statement_id) : null, String(b.method || b.payment_method || 'cash'), String(b.reference || b.payment_reference || ''), String(b.note || ''), user.name]);
      await DB.run('UPDATE merchants SET opening_balance=? WHERE id=?', [C.round2(fresh.opening_balance - amount), mid]);
    });
    const response = { ok: true, payout_id: payoutId, amount, opening_balance: C.round2(available - amount) };
    await storeIdempotent(scope, idemKey, user, hash, response);
    await audit(user, 'merchant.payout', 'merchant', mid, { opening_balance: available }, { amount, payout_id: payoutId });
    return send(res, 200, response);
  }
  /* تسوية راسل بزر واحد: الخادم يقرر المسار من إشارة الرصيد (موجب يُصرف،
     سالب يُحصَّل، صفر يُرحَّل) ويحفظ طريقة الدفع ورقم مرجع التحويل على الحركة. */
  const settleMatch = p.match(/^\/api\/merchants\/(\d+)\/settle$/);
  if (settleMatch && req.method === 'POST') {
    if (!requireOnlineGate(req, res)) return;
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const mid = Number(settleMatch[1]);
    const merchant = await DB.get('SELECT * FROM merchants WHERE id=?', [mid]);
    if (!merchant) return err(res, 404, 'راسل غير موجود.');
    const b = await readBody(req);
    const methodMap = { instapay: 'instapay', 'إنستاباي': 'instapay', vodafone_cash: 'vodafone_cash', 'فودافون كاش': 'vodafone_cash', bank: 'bank', 'بنك': 'bank', cash: 'cash', 'نقدي': 'cash' };
    const method = methodMap[String(b.payment_method || b.method || 'cash').trim()] || '';
    if (!method) return err(res, 400, 'طريقة دفع غير صالحة: إنستاباي أو فودافون كاش أو بنك أو نقدي.');
    const reference = String(b.payment_reference || b.reference || '').trim();
    const scope = 'merchant.settle:' + mid;
    const idemKey = idempotencyKeyOf(req, b);
    const hash = requestHash({ method, reference });
    if (await replayIdempotent(res, scope, idemKey, hash)) return;
    /* حماية تزامن: قفل صف الراسل واختيار الشحنات داخل المعاملة نفسها،
       فتسويتان متزامنتان تنتجان تسوية واحدة والثانية ترجع مكررة. */
    let sid = null, payoutId = null, collection = 0, payout = 0, closing = 0, action = 'carry', periodNet = 0, docNo = '';
    try {
      await DB.transaction(async () => {
        const fresh = await DB.get(DB.isPg ? 'SELECT * FROM merchants WHERE id=? FOR UPDATE' : 'SELECT * FROM merchants WHERE id=?', [mid]);
        const rowsRaw = await orderRowsBatch(await DB.all("SELECT * FROM orders WHERE merchant_id=? AND ((settled_in_trip_id IS NOT NULL OR settled_in_trip_courier_id IS NOT NULL) OR delivery_channel='office' OR (incident_scope='warehouse' AND incident_type<>'') OR COALESCE(return_snapshot,'')<>'') AND statement_id IS NULL AND (status IN ('delivered','partial','evasion','returned','cancelled','lost','damaged') OR (incident_scope='warehouse' AND incident_type<>'')) ORDER BY id", [mid]));
        periodNet = C.round2(rowsRaw.reduce((s, o) => s + o.money.merchant_net, 0));
        closing = C.round2(fresh.opening_balance + periodNet);
        action = closing > 0 ? 'payout' : closing < 0 ? 'collect' : 'carry';
        if (action === 'carry' && !rowsRaw.length) throw new Error('SETTLE_NOTHING');
        if (action === 'payout') payout = closing;
        if (action === 'collect') collection = C.round2(-closing);
        sid = await DB.insertId('INSERT INTO merchant_statements(merchant_id,opening_balance,period_net,closing_balance,next_opening_balance,collection_from_sender,payout_to_sender,payment_method,payment_reference,closed_by) VALUES(?,?,?,?,?,?,?,?,?,?)',
          [mid, fresh.opening_balance, periodNet, closing, 0, collection, payout, method, reference, user.name]);
        docNo = 'SET-' + String(sid).padStart(6, '0');
        await DB.run('UPDATE merchant_statements SET doc_no=? WHERE id=?', [docNo, sid]);
        let settledCount = 0;
        for (const o of rowsRaw) {
          const upd = await DB.run('UPDATE orders SET settled=1, statement_id=?, version=version+1 WHERE id=? AND statement_id IS NULL', [sid, o.id]);
          settledCount += upd.changes;
        }
        if (settledCount !== rowsRaw.length) throw new Error('تسوية متزامنة سوّت بعض الشحنات؛ أُجهضت التسوية المكررة.');
        if (payout > 0) payoutId = await DB.insertId('INSERT INTO merchant_payouts(merchant_id,amount,statement_id,method,reference,note,created_by) VALUES(?,?,?,?,?,?,?)', [mid, payout, sid, method, reference, 'تسوية كشف راسل', user.name]);
        await DB.run('UPDATE merchants SET opening_balance=0 WHERE id=?', [mid]);
      });
    } catch (e) {
      if (e.message === 'SETTLE_NOTHING') return err(res, 400, 'الرصيد صفر ولا توجد شحنات للتسوية.');
      const last = await DB.get('SELECT * FROM merchant_statements WHERE merchant_id=? ORDER BY id DESC LIMIT 1', [mid]);
      if (last) return send(res, 200, { ok: true, duplicate: true, statement_id: last.id, doc_no: last.doc_no || ('SET-' + String(last.id).padStart(6, '0')), closing_balance: last.closing_balance, next_opening_balance: last.next_opening_balance, collection_from_sender: last.collection_from_sender, payout_to_sender: last.payout_to_sender || 0 });
      throw e;
    }
    const response = { ok: true, action, amount: action === 'payout' ? payout : collection, statement_id: sid, doc_no: docNo, payout_id: payoutId, closing_balance: closing, next_opening_balance: 0, collection_from_sender: collection, payout_to_sender: payout, payment_method: method, payment_reference: reference };
    await storeIdempotent(scope, idemKey, user, hash, response);
    await audit(user, 'merchant.settle', 'merchant', mid, { opening_balance: merchant.opening_balance }, { action, closing, method, reference, statement_id: sid });
    return send(res, 200, response);
  }
  if (p === '/api/sync/photos' && req.method === 'POST') {
    if (!requireRole(res, user, ['courier', 'office', 'manager'])) return;
    const b = await readBody(req);
    if (!isUuid(b.client_photo_id)) return err(res, 400, 'client_photo_id يجب أن يكون UUID.');
    const prior = await DB.get('SELECT * FROM sync_photos WHERE user_id=? AND client_photo_id=?', [user.id, b.client_photo_id]);
    if (prior) return send(res, 200, { ok: true, photo_name: prior.photo_name, photo_path: '/api/photos/' + prior.photo_name, duplicate: true });
    const photoName = await storePhotoFromDataUrl(b.data_url);
    if (!photoName) return err(res, 400, 'صورة غير صالحة.');
    await DB.run('INSERT INTO sync_photos(user_id,client_photo_id,photo_name) VALUES(?,?,?)', [user.id, b.client_photo_id, photoName]);
    return send(res, 200, { ok: true, photo_name: photoName, photo_path: '/api/photos/' + photoName });
  }
  if (p === '/api/uploads/evasion-photo' && req.method === 'POST') {
    if (!requireRole(res, user, ['courier', 'office', 'manager'])) return;
    const b = await readBody(req);
    const photoName = await storePhotoFromDataUrl(b.data_url);
    if (!photoName) return err(res, 400, 'صورة غير صالحة.');
    return send(res, 200, { ok: true, photo_path: '/api/photos/' + photoName, photo_name: photoName });
  }
  if (p === '/api/backup' && req.method === 'POST') {
    if (!requireRole(res, user, ['manager'])) return;
    const result = await DB.backupLocal();
    if (result.dir) await storage.copyUploadsTo(result.dir);
    await audit(user, 'backup.create', 'backup', '', null, { provider: result.provider });
    return send(res, 200, { ok: true, ...result });
  }
  if (p === '/api/backup/download' && req.method === 'GET') {
    if (!requireRole(res, user, ['manager'])) return;
    const tables = {};
    for (const [name] of DB.TABLES) {
      if (name === 'sessions' || name === 'login_attempts') continue;
      tables[name] = name === 'users'
        ? await DB.all('SELECT id,username,phone,name,role,active,created_at FROM users ORDER BY id')
        : await DB.all('SELECT * FROM ' + name + ' ORDER BY 1');
    }
    const payload = JSON.stringify({ exported_at: nowIso(), database: DB.isPg ? 'postgres' : 'sqlite', tables });
    const gz = require('node:zlib').gzipSync(Buffer.from(payload, 'utf8'));
    await audit(user, 'backup.download', 'backup', '', null, { bytes: gz.length });
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="shipping-backup-' + new Date().toISOString().slice(0, 10) + '.json.gz"', 'Content-Length': gz.length });
    return res.end(gz);
  }
  return err(res, 404, 'مسار غير موجود.');
}

function requireOnlineGate(req, res) {
  if (String(req.headers['x-client-online'] || '') !== '1') { err(res, 409, 'هذا الإجراء بوابة مالية أونلاين فقط؛ الاتصال مطلوب ولا يُحفظ في صندوق الصادر.'); return false; }
  return true;
}
/* جرد عهدة التقفيلة: كل طرد لم يُسلَّم للعميل يجب أن يُمسح رجوعًا بالمخزن بكل
   قطعه (مرتجع/مؤجل/لاغي/باقي جزئي/بديل/متبقٍّ بلا نتيجة). المفقود/التالف الرسمي
   محسوم بحادثته فلا طرد له يُمسح. */
async function unscannedReturnParcels(sectionId) {
  const orders = await tripCourierOrders(sectionId);
  const out = [];
  for (const o of orders) {
    if ((o.status === 'lost' || o.status === 'damaged') && o.incident_type) continue;
    let needsScan = false;
    if (o.status === 'delivered') needsScan = !!o.is_exchange;
    else needsScan = true;
    if (!needsScan) continue;
    const scanned = await pieceScanIndexes(o.id, 'return');
    const missingPieces = missingPieceIndexes(o, scanned);
    const received = o.status === 'delivered' ? !!o.exchange_received : !!o.warehouse_received;
    const exchangeMissing = !!o.is_exchange && ['delivered', 'partial'].includes(o.status) && !o.exchange_received;
    if (!received || missingPieces.length || exchangeMissing) {
      out.push({ order: o, code: o.code || String(o.id), scanned: scanned.length, total: piecesTotalOf(o), missing_pieces: missingPieces });
    }
  }
  return out;
}
async function recordParcelShortages(section, unscanned, user) {
  const recorded = [];
  for (const item of unscanned || []) {
    const existing = await DB.get('SELECT * FROM parcel_shortages WHERE trip_courier_id=? AND order_id=?', [section.id, item.order.id]);
    if (existing && existing.status === 'open') { recorded.push(existing); continue; }
    if (existing) {
      await DB.run("UPDATE parcel_shortages SET status='open', courier_user_id=?, trip_id=?, order_code=?, recorded_by=?, recorded_at=?, resolved_by='', resolved_at='', resolution='' WHERE id=?",
        [section.courier_user_id, section.trip_id, item.code, user ? user.name : '', custodySqlStamp(), existing.id]);
      recorded.push(await DB.get('SELECT * FROM parcel_shortages WHERE id=?', [existing.id]));
    } else {
      const id = await DB.insertId('INSERT INTO parcel_shortages(courier_user_id,trip_id,trip_courier_id,order_id,order_code,recorded_by) VALUES(?,?,?,?,?,?)',
        [section.courier_user_id, section.trip_id, section.id, item.order.id, item.code, user ? user.name : '']);
      recorded.push(await DB.get('SELECT * FROM parcel_shortages WHERE id=?', [id]));
    }
    await audit(user, 'parcel_shortage.recorded', 'order', item.order.id, null, { trip_id: section.trip_id, trip_courier_id: section.id, courier_user_id: section.courier_user_id, code: item.code });
  }
  return recorded;
}
async function tripCourierCloseBlockers(sectionId) {
  const blockers = [];
  const ex = await DB.all("SELECT * FROM sync_exceptions WHERE status='open' AND trip_courier_id=? ORDER BY id", [sectionId]);
  ex.forEach(e => blockers.push('استثناء مزامنة غير محسوم: ' + e.reason));
  const incompletePhotos = await DB.all("SELECT e.id FROM evasion_requests e WHERE e.trip_courier_id=? AND e.status='pending' AND (e.photo_name='' OR e.photo_name IS NULL)", [sectionId]);
  if (incompletePhotos.length) blockers.push('طلبات تهرب بصور غير مكتملة المزامنة: ' + incompletePhotos.length);
  const orders = await tripCourierOrders(sectionId);
  const unscanned = await unscannedReturnParcels(sectionId);
  if (unscanned.length) {
    blockers.push('طرود لم تُمسح رجوعًا بالمخزن (جرد عهدة): ' + unscanned.map(x => x.code + (x.total > 1 ? ' (اتمسح ' + x.scanned + ' من ' + x.total + ' — قطعة الرجوع ' + x.missing_pieces.join('، ') + ' ناقصة)' : '')).join(', '));
  }
  const pending = C.pendingEvasionCodes(orders);
  if (pending.length) blockers.push('طلبات تهرب بانتظار قرار المتابعة: ' + pending.join(', '));
  return blockers;
}
async function tripCloseBlockers(tripId) {
  const blockers = [];
  const sections = await tripSections(tripId);
  const open = sections.filter(s => s.status !== 'closed');
  if (open.length) blockers.push('أقسام مناديب لم تُقفل بعد: ' + open.map(s => s.courier_name || s.courier_user_id).join(', '));
  for (const s of sections) {
    const sectionBlockers = await tripCourierCloseBlockers(s.id);
    sectionBlockers.forEach(x => blockers.push((s.courier_name || 'مندوب') + ': ' + x));
  }
  return blockers;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml' };
async function handler(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname.startsWith('/uploads/')) { res.writeHead(404); return res.end('not found'); }
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '');
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) { console.error(e); if (!res.headersSent) err(res, 500, 'خطأ خادم: ' + e.message); }
}
const server = http.createServer(handler);
if (require.main === module) server.listen(PORT, () => console.log('Shipping system: http://localhost:' + PORT + ' DB: ' + (DB.isPg ? 'Postgres/Neon' : DB.DB_PATH)));
module.exports = { server, handler, cairoDayBounds, validateEgyptianPhone, dailyDashboard, validateImportRows };
