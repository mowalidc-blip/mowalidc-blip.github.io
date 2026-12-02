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

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 4173);
const LOGIN_MAX_FAILURES = 5;
const LOGIN_BLOCK_MINUTES = 15;

function hashPw(pw) { const salt = crypto.randomBytes(16).toString('hex'); const h = crypto.scryptSync(String(pw), salt, 64).toString('hex'); return salt + ':' + h; }
function verifyPw(pw, stored) { const [salt, h] = String(stored || '').split(':'); if (!salt || !h) return false; const c = crypto.scryptSync(String(pw), salt, 64); const hb = Buffer.from(h, 'hex'); return hb.length === c.length && crypto.timingSafeEqual(hb, c); }
function nowIso() { return new Date().toISOString(); }
function clientIp(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim(); }

let seeded = null;
async function ensureSeed() {
  if (seeded) return seeded;
  seeded = (async () => {
    await DB.init();
    const n = await DB.get('SELECT COUNT(*) c FROM users');
    if (!Number(n.c)) {
      const ins = 'INSERT INTO users(username,phone,name,role,password_hash) VALUES(?,?,?,?,?)';
      await DB.run(ins, ['manager', '01000000001', 'المدير', 'manager', hashPw(process.env.SEED_MANAGER_PASSWORD || 'manager123')]);
      await DB.run(ins, ['office', '01000000002', 'المحاسب', 'office', hashPw('office123')]);
      await DB.run(ins, ['followup', '01000000003', 'المتابعة', 'followup', hashPw('followup123')]);
      await DB.run(ins, ['courier', '01000000004', 'المندوب التجريبي', 'courier', hashPw('courier123')]);
      await DB.run(ins, ['courier2', '01000000005', 'مندوب ثانٍ', 'courier', hashPw('courier123')]);
    }
    if (!Number((await DB.get('SELECT COUNT(*) c FROM areas')).c)) {
      const a = 'INSERT INTO areas(name,courier_fee_base,company_profit_base) VALUES(?,?,?)';
      await DB.run(a, ['القاهرة', 40, 25]); await DB.run(a, ['الجيزة', 45, 25]); await DB.run(a, ['الشرقية', 55, 30]); await DB.run(a, ['البحيرة', 60, 30]);
    }
    if (!Number((await DB.get('SELECT COUNT(*) c FROM merchants')).c)) {
      await DB.run('INSERT INTO merchants(name,phone) VALUES(?,?)', ['راسل تجريبي أ', '01111111111']);
      await DB.run('INSERT INTO merchants(name,phone) VALUES(?,?)', ['راسل تجريبي ب', '01222222222']);
    }
    for (const [k, v] of [['evasion_fee_mode', 'full'], ['return_charge', 'free'], ['postponed_policy', 'warehouse'], ['cash_shortage_policy', 'record']]) {
      await DB.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING', [k, v]);
    }
    await cleanupSessions();
  })();
  return seeded;
}
async function cleanupSessions() { await DB.run('DELETE FROM sessions WHERE expires_at<=?', [nowIso()]); }
setInterval(() => { cleanupSessions().catch(() => {}); }, 30 * 60 * 1000).unref?.();

async function setting(key) { const r = await DB.get('SELECT value FROM settings WHERE key=?', [key]); return r ? r.value : ''; }
async function audit(user, action, entity, entityId, before, after, reason) {
  await DB.run('INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,before_json,after_json,reason) VALUES(?,?,?,?,?,?,?,?)',
    [user ? user.id : null, user ? user.name : '', action, entity || '', String(entityId || ''), before ? JSON.stringify(before) : '', after ? JSON.stringify(after) : '', reason || '']);
}
async function moneyFor(o) {
  const m = C.computeOrderMoney(o, o.area);
  if (o.status === 'evasion' && o.evasionApproved && await setting('evasion_fee_mode') === 'half') m.courier_due = C.round2(m.courier_fee / 2);
  if (o.status === 'returned' && await setting('return_charge') === 'charged') {
    m.courier_due = m.courier_fee; m.office_charged = m.office_service_fee; m.company_earned = m.company_profit; m.merchant_net = C.round2(0 - m.office_charged);
  }
  return m;
}
async function orderRow(o) {
  if (!o) return null;
  const area = o.area_id ? await DB.get('SELECT * FROM areas WHERE id=?', [o.area_id]) : null;
  const ev = await DB.get('SELECT * FROM evasion_requests WHERE order_id=? ORDER BY id DESC LIMIT 1', [o.id]);
  const base = {
    id: o.id, code: o.code, merchant_id: o.merchant_id, senderId: o.merchant_id, customer_name: o.customer_name,
    phone: o.phone, address: o.address, area_id: o.area_id, cod_amount: o.cod_amount, actual_collected_amount: o.actual_collected_amount,
    status: o.status, multiplier: o.multiplier, extraBearer: o.extra_bearer, is_exchange: !!o.is_exchange,
    exchange_received: !!o.exchange_received, warehouse_received: !!o.warehouse_received, postpone_count: o.postpone_count,
    partial_desc: o.partial_desc, partial_photo: o.partial_photo, settled: !!o.settled, settled_in_trip_id: o.settled_in_trip_id,
    statement_id: o.statement_id, version: o.version || 1, area: area ? { id: area.id, name: area.name, courier_fee_base: area.courier_fee_base, company_profit_base: area.company_profit_base } : null,
    evasionApproved: ev ? ev.status === 'approved' : false, evasionRejected: ev ? ev.status === 'rejected' : false,
    evasion: ev ? { ...ev, photo_path: ev.photo_name ? '/api/photos/' + ev.photo_name : '' } : null, created_at: o.created_at
  };
  base.money = await moneyFor(base);
  return base;
}
async function tripOrders(tripId) {
  const rows = await DB.all('SELECT o.* FROM trip_orders t JOIN orders o ON o.id=t.order_id WHERE t.trip_id=? ORDER BY t.id', [tripId]);
  const out = [];
  for (const r of rows) out.push(await orderRow(r));
  return out;
}
async function closingFor(tripId) {
  const trip = await DB.get('SELECT * FROM trips WHERE id=?', [tripId]);
  const orders = await tripOrders(tripId);
  const open = await DB.get('SELECT COALESCE(SUM(amount),0) s FROM courier_ledger WHERE courier_user_id=? AND settled_by_trip_id IS NULL', [trip.courier_user_id]);
  const r = C.tripClosing(orders, { openingCourierBalance: C.round2(Number(open.s)) });
  let cash = 0, due = 0, pending = 0, earned = 0;
  orders.forEach(o => { const m = o.money; cash += m.actual_collected_amount; due += m.courier_due; pending += m.courier_pending; earned += m.company_earned; });
  r.cashCollected = C.round2(cash); r.courierDue = C.round2(due); r.courierPending = C.round2(pending); r.companyEarned = C.round2(earned);
  r.courierRemitBeforeBalance = C.round2(cash - due); r.courierRemitToOffice = C.round2(r.courierRemitBeforeBalance + r.openingCourierBalance);
  r.orders = orders;
  return r;
}
function send(res, code, obj) { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b) }); res.end(b); }
function err(res, code, msg) { send(res, code, { ok: false, error: msg }); }
function readBody(req) { return new Promise((resolve, reject) => { let d = ''; req.on('data', c => { d += c; if (d.length > 12e6) reject(new Error('too large')); }); req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } }); }); }
async function sessionUser(req) {
  const m = String(req.headers.cookie || '').match(/sid=([a-f0-9]+)/); if (!m) return null;
  const hash = crypto.createHash('sha256').update(m[1]).digest('hex');
  const s = await DB.get('SELECT * FROM sessions WHERE token_hash=? AND expires_at>?', [hash, nowIso()]);
  if (!s) return null;
  return await DB.get('SELECT id,username,phone,name,role FROM users WHERE id=? AND active=1', [s.user_id]);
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

async function activeTripLink(orderId) {
  return await DB.get("SELECT tr.* FROM trip_orders t JOIN trips tr ON tr.id=t.trip_id WHERE t.order_id=? AND tr.status IN ('active','awaiting_close') ORDER BY t.id DESC LIMIT 1", [orderId]);
}
async function assignOrder(tid, oid) {
  const active = await DB.get("SELECT t.id FROM trip_orders t JOIN trips tr ON tr.id=t.trip_id WHERE t.order_id=? AND tr.status IN ('active','awaiting_close')", [oid]);
  if (active) return false;
  const attempt = Number((await DB.get('SELECT COUNT(*) c FROM trip_orders WHERE order_id=?', [oid])).c) + 1;
  await DB.run('INSERT INTO trip_orders(trip_id,order_id,attempt_no) VALUES(?,?,?)', [tid, oid, attempt]);
  await DB.run("UPDATE orders SET status='withCourier', warehouse_received=0, version=version+1 WHERE id=? AND settled=0", [oid]);
  return true;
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
  if (event && event.trip_id && Number(event.trip_id) !== link.id) return { status: 'exception', reason: 'قفل ملكية الإسناد: الحدث من رحلة سابقة لا تطابق الإسناد الحالي.', trip_id: link.id };
  if (link.status !== 'active') return { status: 'exception', reason: 'الرحلة مجمدة/مقفولة على السيرفر؛ التقفيلة مرجع نهائي.', trip_id: link.id };
  const st = String(payload.status || '');
  if (!['delivered', 'postponed', 'returned', 'cancelled', 'withCourier'].includes(st)) return { status: 'exception', reason: 'حالة غير صالحة.', trip_id: link.id };
  if (raw.status === st) return { status: 'applied', result: { order_id: oid, status: st, noop: true, version: raw.version } };
  if (['delivered', 'partial'].includes(raw.status)) return { status: 'exception', reason: 'الشحنة مسجلة منجزة على السيرفر (' + raw.status + ')؛ تعارض يحتاج مراجعة مكتب.', trip_id: link.id };
  // المكتب يملك السعر، والميدان يملك التسليم الفعلي ما دامت الرحلة نشطة:
  // اختلاف السعر المرئي للمندوب عن سعر السيرفر يُطبق التسليم ويُنشأ استثناء للمحاسب، ويمنع الإغلاق حتى الحسم.
  let priceConflict = false;
  let collected = st === 'delivered' ? raw.cod_amount : 0;
  if (st === 'delivered' && payload.cod_amount_seen != null && C.num(payload.cod_amount_seen) !== C.num(raw.cod_amount)) {
    priceConflict = true;
    collected = C.num(payload.cod_amount_seen);
  }
  await DB.run('UPDATE orders SET status=?, actual_collected_amount=?, warehouse_received=CASE WHEN ? IN (?,?) THEN 0 ELSE warehouse_received END, postpone_count=postpone_count+CASE WHEN ?=? THEN 1 ELSE 0 END, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
    [st, collected, st, 'postponed', 'returned', st, 'postponed', oid]);
  await DB.run('UPDATE trip_orders SET result_status=? WHERE trip_id=? AND order_id=?', [st, link.id, oid]);
  await audit(user, 'sync.order_status', 'order', oid, { status: raw.status, version: raw.version }, { status: st, collected, price_conflict: priceConflict });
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
  const o = await orderRow(raw);
  const tmp = { ...o };
  const r = C.applyPartial(tmp, payload);
  if (!r.ok) return { status: 'exception', reason: r.error, trip_id: link.id };
  await DB.run('UPDATE orders SET status=?, actual_collected_amount=?, partial_desc=?, partial_photo=?, warehouse_received=0, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
    ['partial', tmp.actual_collected_amount, tmp.partialReturnedDesc, tmp.partialReturnedPhoto, oid]);
  await DB.run('UPDATE trip_orders SET result_status=? WHERE trip_id=? AND order_id=?', ['partial', link.id, oid]);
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

async function applyCourierEvasion(user, payload, event) {
  const oid = Number((event && event.order_id) || payload.order_id);
  const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
  if (!raw) return { status: 'exception', reason: 'شحنة غير موجودة على السيرفر.' };
  if (raw.settled) return { status: 'exception', reason: 'الشحنة مُسوّاة ماليًا على السيرفر.', trip_id: raw.settled_in_trip_id };
  const link = await activeTripLink(oid);
  if (!link || link.courier_user_id !== user.id || link.status !== 'active') return { status: 'exception', reason: 'قفل ملكية الإسناد/الرحلة ليست نشطة لهذا المندوب على السيرفر.', trip_id: link ? link.id : null };
  const existing = await DB.get("SELECT id FROM evasion_requests WHERE order_id=? AND status IN ('pending','approved') ORDER BY id DESC LIMIT 1", [oid]);
  if (existing) return { status: 'exception', reason: 'يوجد طلب تهرب قائم/معتمد لهذه الشحنة على السيرفر؛ لم يُنشأ طلب مكرر.', trip_id: link.id };
  if (!String(payload.location_text || '').trim() && payload.lat == null) return { status: 'exception', reason: 'موقع التهرب مطلوب.', trip_id: link.id };
  let photoName = '';
  if (payload.client_photo_id) {
    const ph = await DB.get('SELECT * FROM sync_photos WHERE user_id=? AND client_photo_id=?', [user.id, payload.client_photo_id]);
    if (!ph) return { status: 'exception', reason: 'صورة التهرب غير مكتملة المزامنة؛ ارفع الصورة أولًا ثم أعد الحدث.', trip_id: link.id };
    photoName = ph.photo_name;
  } else if (payload.data_url) photoName = await storePhotoFromDataUrl(payload.data_url);
  else if (payload.photo_name && storage.safeName(payload.photo_name)) photoName = payload.photo_name;
  await DB.run('UPDATE orders SET status=?, warehouse_received=0, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', ['evasion', oid]);
  const evId = await DB.insertId('INSERT INTO evasion_requests(order_id,trip_id,courier_user_id,location_text,lat,lng,gps,photo_path,photo_name) VALUES(?,?,?,?,?,?,?,?,?)',
    [oid, link.id, user.id, payload.location_text || '', payload.lat ?? null, payload.lng ?? null, payload.gps ? 1 : 0, photoName ? '/api/photos/' + photoName : '', photoName]);
  await DB.run('UPDATE trip_orders SET result_status=? WHERE trip_id=? AND order_id=?', ['evasion', link.id, oid]);
  await audit(user, 'sync.evasion_create', 'order', oid, null, { evasionId: evId, gps: !!payload.gps });
  return { status: 'applied', result: { order_id: oid, evasion_id: evId, photo_name: photoName } };
}

async function applyOfficeOrderCreate(user, payload) {
  const code = String(payload.code || '').trim();
  if (!code) return { status: 'conflict', reason: 'كود الشحنة مطلوب للمزامنة دون تكرار.' };
  const exists = await DB.get('SELECT id FROM orders WHERE code=?', [code]);
  if (exists) return { status: 'applied', result: { id: exists.id, code, duplicate_code: true } };
  const id = await DB.insertId('INSERT INTO orders(code,merchant_id,customer_name,phone,address,area_id,cod_amount,multiplier,extra_bearer,is_exchange) VALUES(?,?,?,?,?,?,?,?,?,?)',
    [code, payload.merchant_id || null, payload.customer_name || '', C.normalizePhone(payload.phone || ''), payload.address || '', payload.area_id || null, C.num(payload.cod_amount), C.num(payload.multiplier) || 1, payload.extra_bearer === 'company' ? 'company' : 'sender', payload.is_exchange ? 1 : 0]);
  await audit(user, 'sync.order_create', 'order', id, null, { code });
  return { status: 'applied', result: { id, code } };
}

async function applyOfficeWarehouse(user, payload) {
  const oid = Number(payload.order_id);
  const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]);
  if (!raw) return { status: 'conflict', reason: 'شحنة غير موجودة على السيرفر.' };
  if (raw.settled) return { status: 'conflict', reason: 'الشحنة مُسوّاة ماليًا على السيرفر.' };
  await DB.run('UPDATE orders SET warehouse_received=1, exchange_received=CASE WHEN ? THEN 1 ELSE exchange_received END, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', [payload.exchange ? 1 : 0, oid]);
  await audit(user, 'sync.warehouse_receive', 'order', oid, null, { exchange: !!payload.exchange });
  return { status: 'applied', result: { order_id: oid } };
}

async function applyCourierRequestClose(user, payload, event) {
  const tid = Number((event && event.trip_id) || payload.trip_id);
  const trip = await DB.get('SELECT * FROM trips WHERE id=?', [tid]);
  if (!trip || trip.courier_user_id !== user.id) return { status: 'exception', reason: 'طلب تقفيلة لرحلة ليست لهذا المندوب.', trip_id: tid || null };
  if (trip.status === 'awaiting_close') return { status: 'applied', result: { trip_id: tid, status: 'awaiting_close', noop: true } };
  if (trip.status !== 'active') return { status: 'exception', reason: 'الرحلة ليست نشطة على السيرفر.', trip_id: tid };
  await DB.run("UPDATE trips SET status='awaiting_close', close_requested_by=?, close_requested_at=CURRENT_TIMESTAMP WHERE id=?", [user.name, tid]);
  await audit(user, 'sync.trip_request_close', 'trip', tid, null, null);
  return { status: 'applied', result: { trip_id: tid, status: 'awaiting_close' } };
}

async function applySyncOperation(user, op) {
  const eventId = String(op.event_id || op.client_op_id || '');
  const action = String(op.action || op.kind || '');
  const payload = op.payload || {};
  const orderId = op.order_id != null ? Number(op.order_id) : (payload.order_id != null ? Number(payload.order_id) : null);
  const tripId = op.trip_id != null ? Number(op.trip_id) : (payload.trip_id != null ? Number(payload.trip_id) : null);
  const baseVersion = op.base_version != null ? Number(op.base_version) : null;
  if (!isUuid(eventId)) return { event_id: eventId, client_op_id: eventId, status: 'error', reason: 'event_id يجب أن يكون UUID من المتصفح.' };
  const prior = await DB.get('SELECT * FROM sync_operations WHERE user_id=? AND client_op_id=?', [user.id, eventId]);
  if (prior) return { event_id: eventId, client_op_id: eventId, status: 'duplicate', result: prior.result_json ? JSON.parse(prior.result_json) : null };
  let outcome;
  const event = { event_id: eventId, action, order_id: orderId, trip_id: tripId, base_version: baseVersion };
  try {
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
    } else if (action === 'office.warehouse' || action === 'order.warehouse') {
      outcome = !['office', 'manager'].includes(user.role) ? { status: 'exception', reason: 'استلام المخزن صلاحية مكتب/مدير.' } : await applyOfficeWarehouse(user, { ...payload, order_id: orderId });
    } else {
      outcome = { status: 'exception', reason: 'إجراء غير مدعوم في صندوق الصادر؛ البوابات المالية (إغلاق نهائي/اعتماد تهرب/كشف راسل/تعديل مقفولة) أونلاين فقط على السيرفر.', trip_id: tripId };
    }
  } catch (e) {
    outcome = { status: 'error', reason: e.message, trip_id: tripId };
  }
  const finalTripId = outcome.trip_id != null ? outcome.trip_id : tripId;
  await DB.run('INSERT INTO sync_operations(client_op_id,event_id,user_id,kind,action,order_id,trip_id,base_version,status,result_json,client_created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    [eventId, eventId, user.id, action, action, orderId, finalTripId, baseVersion, outcome.status, JSON.stringify(outcome.result || { reason: outcome.reason || '' }), String(op.client_created_at || '')]);
  if (outcome.status === 'exception' || outcome.status === 'conflict') {
    await DB.run('INSERT INTO sync_exceptions(event_id,user_id,action,order_id,trip_id,reason,payload_json) VALUES(?,?,?,?,?,?,?)',
      [eventId, user.id, action, orderId, finalTripId, outcome.reason || 'استثناء مزامنة', JSON.stringify(payload).slice(0, 4000)]);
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
  is_exchange: ['is_exchange', 'طرد مقابل طرد', 'تبديل', 'exchange']
};
function normHeader(h) { return String(h || '').trim().replace(/\s+/g, ' '); }
function autoMapping(headers) {
  const mapping = {};
  headers.forEach(h => {
    const n = normHeader(h);
    for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
      if (aliases.some(a => normHeader(a) === n || n.includes(normHeader(a)))) { if (!mapping[field]) mapping[field] = h; break; }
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
  return out;
}
async function importMappedRows(user, mappedRows) {
  let created = 0, skipped = 0;
  const warnings = [];
  for (const row of mappedRows) {
    const code = String(row.code || '').trim();
    if (!code) { skipped++; continue; }
    if (await DB.get('SELECT id FROM orders WHERE code=?', [code])) { skipped++; warnings.push('مكرر: ' + code); continue; }
    let merchantId = row.merchant_id || null;
    if (!merchantId && row.merchant_name) {
      const ex = await DB.get('SELECT id FROM merchants WHERE name=?', [row.merchant_name]);
      merchantId = ex ? ex.id : await DB.insertId('INSERT INTO merchants(name) VALUES(?)', [row.merchant_name]);
    }
    let areaId = row.area_id || null;
    if (!areaId && row.area_name) {
      const ex = await DB.get('SELECT id FROM areas WHERE name=?', [row.area_name]);
      areaId = ex ? ex.id : await DB.insertId('INSERT INTO areas(name,courier_fee_base,company_profit_base) VALUES(?,40,25)', [row.area_name]);
    }
    await DB.run('INSERT INTO orders(code,merchant_id,customer_name,phone,address,area_id,cod_amount,is_exchange) VALUES(?,?,?,?,?,?,?,?)',
      [code, merchantId, row.customer_name || '', C.normalizePhone(row.phone || ''), row.address || '', areaId, C.num(row.cod_amount), row.is_exchange ? 1 : 0]);
    created++;
  }
  await audit(user, 'order.import', 'order', '', null, { created, skipped });
  return { created, skipped, warnings };
}

async function api(req, res, url) {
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
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': 'sid=' + token + '; HttpOnly; Path=/; SameSite=Lax' });
    return res.end(JSON.stringify({ ok: true, user: { id: u.id, username: u.username, name: u.name, role: u.role }, expires_at: expires }));
  }
  const user = await sessionUser(req);
  if (p === '/api/logout' && req.method === 'POST') {
    const m = String(req.headers.cookie || '').match(/sid=([a-f0-9]+)/);
    if (m) await DB.run('DELETE FROM sessions WHERE token_hash=?', [crypto.createHash('sha256').update(m[1]).digest('hex')]);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/me') { if (!user) return err(res, 401, 'غير مسجل.'); return send(res, 200, { ok: true, user }); }

  const photoMatch = p.match(/^\/api\/photos\/([0-9a-f-]{36}\.(?:jpg|png))$/i);
  if (photoMatch && req.method === 'GET') {
    if (!user) return err(res, 401, 'سجل الدخول أولًا.');
    const name = photoMatch[1];
    const ev = await DB.get('SELECT * FROM evasion_requests WHERE photo_name=? ORDER BY id DESC LIMIT 1', [name]);
    if (!ev) return err(res, 404, 'صورة غير موجودة.');
    if (user.role === 'courier' && ev.courier_user_id !== user.id) return err(res, 403, 'الصورة ليست من رحلاتك.');
    const buf = await storage.getPhoto(name);
    if (!buf) return err(res, 404, 'صورة غير موجودة في التخزين.');
    res.writeHead(200, { 'Content-Type': name.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'private, no-store' });
    return res.end(buf);
  }
  if (!user) return err(res, 401, 'سجل الدخول أولًا.');

  if (p === '/api/bootstrap' && req.method === 'GET') {
    let orderRows = await DB.all('SELECT * FROM orders ORDER BY id DESC');
    let orders = [];
    for (const r of orderRows) orders.push(await orderRow(r));
    let trips = await DB.all('SELECT * FROM trips ORDER BY id DESC');
    if (user.role === 'courier') {
      trips = trips.filter(t => t.courier_user_id === user.id);
      const ids = new Set((await DB.all('SELECT order_id FROM trip_orders t JOIN trips tr ON tr.id=t.trip_id WHERE tr.courier_user_id=?', [user.id])).map(r => r.order_id));
      orders = orders.filter(o => ids.has(o.id));
    }
    const settingsRows = await DB.all('SELECT key,value FROM settings');
    return send(res, 200, {
      ok: true, user,
      merchants: await DB.all('SELECT * FROM merchants ORDER BY id'),
      areas: await DB.all('SELECT * FROM areas ORDER BY id'),
      couriers: await DB.all("SELECT id,username,name,phone FROM users WHERE role='courier' AND active=1 ORDER BY id"),
      users: user.role === 'manager' ? await DB.all('SELECT id,username,phone,name,role,active,created_at FROM users ORDER BY id') : [],
      orders, trips,
      trip_orders: await DB.all('SELECT * FROM trip_orders ORDER BY id'),
      evasion_requests: (await DB.all('SELECT * FROM evasion_requests ORDER BY id DESC')).map(e => ({ ...e, photo_path: e.photo_name ? '/api/photos/' + e.photo_name : '' })),
      ledger: await DB.all('SELECT * FROM courier_ledger ORDER BY id DESC'),
      statements: await DB.all('SELECT * FROM merchant_statements ORDER BY id DESC'),
      audit: ['manager', 'office'].includes(user.role) ? await DB.all('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100') : [],
      import_templates: await DB.all('SELECT * FROM import_templates ORDER BY id DESC'),
      sync_exceptions: ['manager', 'office'].includes(user.role) ? await DB.all("SELECT * FROM sync_exceptions WHERE status='open' ORDER BY id DESC LIMIT 100") : [],
      sync_conflicts: ['manager', 'office'].includes(user.role) ? await DB.all("SELECT * FROM sync_exceptions WHERE status='open' ORDER BY id DESC LIMIT 100") : [],
      settings: Object.fromEntries(settingsRows.map(r => [r.key, r.value])),
      storage_driver: storage.DRIVER, database: DB.isPg ? 'postgres' : 'sqlite'
    });
  }

  if (p === '/api/sync/batch' && req.method === 'POST') {
    const b = await readBody(req);
    const ops = Array.isArray(b.operations) ? b.operations.slice(0, 200) : [];
    ops.sort((a, b2) => String(a.client_created_at || '').localeCompare(String(b2.client_created_at || '')));
    const results = [];
    await DB.transaction(async () => { for (const op of ops) results.push(await applySyncOperation(user, op)); });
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
    if (!username || !String(b.name || '').trim() || !['manager', 'office', 'followup', 'courier'].includes(role)) return err(res, 400, 'اسم المستخدم والاسم والدور مطلوبة.');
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
    for (const k of ['evasion_fee_mode', 'return_charge', 'postponed_policy', 'cash_shortage_policy']) {
      if (b[k] !== undefined) await DB.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [k, String(b[k])]);
    }
    await audit(user, 'settings.update', 'settings', '', null, b);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/merchants' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req); if (!String(b.name || '').trim()) return err(res, 400, 'اسم الراسل مطلوب.');
    const id = await DB.insertId('INSERT INTO merchants(name,phone) VALUES(?,?)', [b.name, b.phone || '']);
    return send(res, 200, { ok: true, id });
  }
  if (p === '/api/areas' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req); if (!String(b.name || '').trim()) return err(res, 400, 'اسم المنطقة مطلوب.');
    const id = await DB.insertId('INSERT INTO areas(name,courier_fee_base,company_profit_base) VALUES(?,?,?)', [b.name, C.num(b.courier_fee_base), C.num(b.company_profit_base)]);
    return send(res, 200, { ok: true, id });
  }
  if (p === '/api/orders' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    if (b.client_op_id) {
      const r = await applySyncOperation(user, { client_op_id: b.client_op_id, kind: 'office.order_create', payload: b, client_created_at: b.client_created_at || nowIso() });
      if (r.status === 'conflict' || r.status === 'error') return err(res, 400, r.reason || 'تعارض إنشاء.');
      return send(res, 200, { ok: true, ...(r.result || {}), sync_status: r.status });
    }
    const code = String(b.code || '').trim() || ('S' + Date.now().toString(36).toUpperCase());
    if (await DB.get('SELECT id FROM orders WHERE code=?', [code])) return err(res, 400, 'كود الشحنة مكرر: ' + code);
    const id = await DB.insertId('INSERT INTO orders(code,merchant_id,customer_name,phone,address,area_id,cod_amount,multiplier,extra_bearer,is_exchange) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [code, b.merchant_id || null, b.customer_name || '', C.normalizePhone(b.phone || ''), b.address || '', b.area_id || null, C.num(b.cod_amount), C.num(b.multiplier) || 1, b.extra_bearer === 'company' ? 'company' : 'sender', b.is_exchange ? 1 : 0]);
    await audit(user, 'order.create', 'order', id, null, { code });
    return send(res, 200, { ok: true, id, code });
  }
  if (p === '/api/orders/import' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    const rows = Array.isArray(b.rows) ? b.rows : [];
    const result = await importMappedRows(user, rows);
    return send(res, 200, { ok: true, ...result });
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
    if (b.save_template_name) {
      const merchantName = String(b.template_merchant_name || '');
      const existing = await DB.get('SELECT id FROM import_templates WHERE name=? AND merchant_name=?', [String(b.save_template_name), merchantName]);
      if (existing) await DB.run('UPDATE import_templates SET mapping_json=?, created_by=? WHERE id=?', [JSON.stringify(mapping), user.name, existing.id]);
      else await DB.insertId('INSERT INTO import_templates(name,merchant_name,mapping_json,created_by) VALUES(?,?,?,?)', [String(b.save_template_name), merchantName, JSON.stringify(mapping), user.name]);
    }
    const mapped = sheet.rows.map(cells => mapRow(sheet.headers, cells, mapping));
    const result = await importMappedRows(user, mapped);
    return send(res, 200, { ok: true, sheet: sheet.name, headers: sheet.headers, mapping, ...result });
  }
  if (p === '/api/import/rows' && req.method === 'POST') {
    // مسار قراءة XLSX في المتصفح: تصل الصفوف مفككة JSON بدل ملف Base64، فيقل حجم الرفع وحمل السيرفر.
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    const headers = Array.isArray(b.headers) ? b.headers.map(h => String(h || '')) : [];
    const rows = Array.isArray(b.rows) ? b.rows.slice(0, 2000) : [];
    if (!headers.length) return err(res, 400, 'عناوين الأعمدة مطلوبة.');
    let mapping = b.mapping && typeof b.mapping === 'object' ? b.mapping : null;
    if (b.template_id) {
      const template = await DB.get('SELECT * FROM import_templates WHERE id=?', [Number(b.template_id)]);
      if (template) mapping = JSON.parse(template.mapping_json);
    }
    if (!mapping) mapping = autoMapping(headers);
    if (b.save_template_name) {
      const merchantName = String(b.template_merchant_name || '');
      const existing = await DB.get('SELECT id FROM import_templates WHERE name=? AND merchant_name=?', [String(b.save_template_name), merchantName]);
      if (existing) await DB.run('UPDATE import_templates SET mapping_json=?, created_by=? WHERE id=?', [JSON.stringify(mapping), user.name, existing.id]);
      else await DB.insertId('INSERT INTO import_templates(name,merchant_name,mapping_json,created_by) VALUES(?,?,?,?)', [String(b.save_template_name), merchantName, JSON.stringify(mapping), user.name]);
    }
    const mapped = rows.map(cells => mapRow(headers, Array.isArray(cells) ? cells : [], mapping));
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

  const orderMatch = p.match(/^\/api\/orders\/(\d+)\/(status|warehouse|cod|partial)$/);
  if (orderMatch && req.method === 'POST') {
    const oid = Number(orderMatch[1]); const kind = orderMatch[2]; const b = await readBody(req);
    const raw = await DB.get('SELECT * FROM orders WHERE id=?', [oid]); if (!raw) return err(res, 404, 'شحنة غير موجودة.');
    const o = await orderRow(raw);
    if (o.settled) return err(res, 400, 'الشحنة مُسوّاة (SETTLED) ولا تُعدّل.');
    if (kind === 'warehouse') {
      if (!requireRole(res, user, ['office', 'manager'])) return;
      await DB.run('UPDATE orders SET warehouse_received=1, exchange_received=CASE WHEN ? THEN 1 ELSE exchange_received END, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', [b.exchange ? 1 : 0, oid]);
      await audit(user, 'order.warehouse_receive', 'order', oid, null, b);
      return send(res, 200, { ok: true });
    }
    if (kind === 'cod') {
      if (!requireRole(res, user, ['office', 'manager'])) return;
      const before = o.cod_amount;
      await DB.run('UPDATE orders SET cod_amount=?, actual_collected_amount=CASE WHEN status=? THEN ? ELSE actual_collected_amount END, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', [C.num(b.cod_amount), 'delivered', C.num(b.cod_amount), oid]);
      await audit(user, 'order.cod_edit', 'order', oid, { cod_amount: before }, { cod_amount: C.num(b.cod_amount) }, b.reason || '');
      return send(res, 200, { ok: true });
    }
    if (kind === 'partial') {
      if (!requireRole(res, user, ['office', 'manager', 'courier'])) return;
      const link = await activeTripLink(oid);
      if (user.role === 'courier' && (!link || link.courier_user_id !== user.id || link.status !== 'active')) return err(res, 403, 'الرحلة مجمدة أو ليست رحلتك.');
      const tmp = { ...o }; const r = C.applyPartial(tmp, b); if (!r.ok) return err(res, 400, r.error);
      await DB.run('UPDATE orders SET status=?, actual_collected_amount=?, partial_desc=?, partial_photo=?, warehouse_received=0, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', ['partial', tmp.actual_collected_amount, tmp.partialReturnedDesc, tmp.partialReturnedPhoto, oid]);
      if (link) await DB.run('UPDATE trip_orders SET result_status=? WHERE trip_id=? AND order_id=?', ['partial', link.id, oid]);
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
    if (st === 'evasion') {
      if (!String(b.location_text || '').trim() && b.lat == null) return err(res, 400, 'موقع التهرب مطلوب.');
      let photoName = storage.safeName(b.photo_name || '') || '';
      if (b.data_url) photoName = await storePhotoFromDataUrl(b.data_url);
      await DB.run('UPDATE orders SET status=?, warehouse_received=0, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?', ['evasion', oid]);
      const evId = await DB.insertId('INSERT INTO evasion_requests(order_id,trip_id,courier_user_id,location_text,lat,lng,gps,photo_path,photo_name) VALUES(?,?,?,?,?,?,?,?,?)',
        [oid, link ? link.id : null, user.id, b.location_text || '', b.lat ?? null, b.lng ?? null, b.gps ? 1 : 0, photoName ? '/api/photos/' + photoName : '', photoName]);
      if (link) await DB.run('UPDATE trip_orders SET result_status=? WHERE trip_id=? AND order_id=?', ['evasion', link.id, oid]);
      await audit(user, 'evasion.create', 'order', oid, null, { evasionId: evId, gps: !!b.gps });
      return send(res, 200, { ok: true, evasion_id: evId });
    }
    const collected = st === 'delivered' ? raw.cod_amount : 0;
    await DB.run('UPDATE orders SET status=?, actual_collected_amount=?, warehouse_received=CASE WHEN ? IN (?,?) THEN 0 ELSE warehouse_received END, postpone_count=postpone_count+CASE WHEN ?=? THEN 1 ELSE 0 END, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?',
      [st, collected, st, 'postponed', 'returned', st, 'postponed', oid]);
    if (link) await DB.run('UPDATE trip_orders SET result_status=? WHERE trip_id=? AND order_id=?', [st, link.id, oid]);
    await audit(user, 'order.status', 'order', oid, { status: o.status }, { status: st });
    return send(res, 200, { ok: true });
  }
  const evMatch = p.match(/^\/api\/evasion\/(\d+)\/decision$/);
  if (evMatch && req.method === 'POST') {
    if (!requireOnlineGate(req, res)) return;
    if (!requireRole(res, user, ['followup', 'manager'])) return;
    const b = await readBody(req); const ev = await DB.get('SELECT * FROM evasion_requests WHERE id=?', [Number(evMatch[1])]);
    if (!ev || ev.status !== 'pending') return err(res, 400, 'طلب تهرب غير معلق.');
    if (b.decision === 'approve') {
      await DB.run("UPDATE evasion_requests SET status='approved', reviewed_by=?, reviewed_at=CURRENT_TIMESTAMP WHERE id=?", [user.name, ev.id]);
    } else {
      const target = b.reject_target === 'returned' ? 'returned' : 'postponed';
      await DB.run("UPDATE evasion_requests SET status='rejected', reviewed_by=?, reviewed_at=CURRENT_TIMESTAMP, reject_target=? WHERE id=?", [user.name, target, ev.id]);
      await DB.run('UPDATE orders SET status=?, postpone_count=postpone_count+CASE WHEN ?=? THEN 1 ELSE 0 END, version=version+1 WHERE id=?', [target, target, 'postponed', ev.order_id]);
    }
    await audit(user, 'evasion.decision', 'evasion', ev.id, null, b);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/trips' && req.method === 'POST') {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const b = await readBody(req);
    const courier = await DB.get("SELECT id FROM users WHERE id=? AND role='courier' AND active=1", [b.courier_user_id]);
    if (!courier) return err(res, 400, 'مندوب غير صالح.');
    const tid = await DB.insertId('INSERT INTO trips(courier_user_id) VALUES(?)', [b.courier_user_id]);
    for (const oid of b.order_ids || []) await assignOrder(tid, Number(oid));
    await audit(user, 'trip.create', 'trip', tid, null, b);
    return send(res, 200, { ok: true, id: tid });
  }
  const tripMatch = p.match(/^\/api\/trips\/(\d+)\/(assign|request-close|cancel-close-request|confirm-close|edit-closed|closing-preview)$/);
  if (tripMatch) {
    const tid = Number(tripMatch[1]); const kind = tripMatch[2];
    const trip = await DB.get('SELECT * FROM trips WHERE id=?', [tid]); if (!trip) return err(res, 404, 'رحلة غير موجودة.');
    if (kind === 'closing-preview' && req.method === 'GET') {
      if (user.role === 'courier' && trip.courier_user_id !== user.id) return err(res, 403, 'ليست رحلتك.');
      return send(res, 200, { ok: true, preview: await closingFor(tid), trip, blockers: await tripCloseBlockers(tid) });
    }
    const b = req.method === 'POST' ? await readBody(req) : {};
    if (kind === 'assign') {
      if (!requireRole(res, user, ['office', 'manager'])) return;
      if (trip.status !== 'active') return err(res, 400, 'الإسناد لرحلة نشطة فقط.');
      let n = 0; for (const oid of b.order_ids || []) if (await assignOrder(tid, Number(oid))) n++;
      await audit(user, 'trip.assign', 'trip', tid, null, { assigned: n });
      return send(res, 200, { ok: true, assigned: n });
    }
    if (kind === 'request-close') {
      if (user.role === 'courier' && trip.courier_user_id !== user.id) return err(res, 403, 'ليست رحلتك.');
      if (!['courier', 'office', 'manager'].includes(user.role)) return err(res, 403, 'صلاحية غير كافية.');
      if (trip.status !== 'active') return err(res, 400, 'الرحلة ليست نشطة.');
      await DB.run("UPDATE trips SET status='awaiting_close', close_requested_by=?, close_requested_at=CURRENT_TIMESTAMP WHERE id=?", [user.name, tid]);
      await audit(user, 'trip.request_close', 'trip', tid, null, null);
      return send(res, 200, { ok: true, preview: await closingFor(tid) });
    }
    if (kind === 'cancel-close-request') {
      if (!requireRole(res, user, ['office', 'manager'])) return;
      if (trip.status !== 'awaiting_close') return err(res, 400, 'الرحلة ليست بانتظار التقفيلة.');
      await DB.run("UPDATE trips SET status='active', close_requested_by='', close_requested_at='' WHERE id=?", [tid]);
      await audit(user, 'trip.cancel_close_request', 'trip', tid, null, null);
      return send(res, 200, { ok: true });
    }
    if (kind === 'confirm-close') {
      if (!requireOnlineGate(req, res)) return;
      if (!requireRole(res, user, ['office', 'manager'])) return;
      if (trip.status !== 'awaiting_close') return err(res, 400, 'الرحلة ليست بانتظار التقفيلة.');
      const blockers = await tripCloseBlockers(tid);
      if (blockers.length) return err(res, 400, 'الإغلاق النهائي ممنوع: ' + blockers.join('؛ '));
      const r = await closingFor(tid);
      if (r.pendingEvasions.length) return err(res, 400, 'يوجد ' + r.pendingEvasions.length + ' طلب تهرب بانتظار قرار المتابعة (' + r.pendingEvasions.join(', ') + '). الإغلاق النهائي ممنوع حتى تُحسم كل طلبات التهرب.');
      if (r.parcelsMissing.length) return err(res, 400, 'طرود غير مسجلة بالمخزن: ' + r.parcelsMissing.join(', '));
      const cashReceived = b.cash_received == null ? r.courierRemitToOffice : C.num(b.cash_received);
      const shortage = C.round2(r.courierRemitToOffice - cashReceived);
      if (shortage > 0 && await setting('cash_shortage_policy') === 'reject') return err(res, 400, 'عجز كاش ' + shortage + ' والإعداد يرفض الإغلاق مع العجز.');
      await DB.transaction(async () => {
        await DB.run("UPDATE trips SET status='closed', closed_by=?, closed_at=CURRENT_TIMESTAMP, cash_received=?, cash_shortage=? WHERE id=?", [user.name, cashReceived, Math.max(shortage, 0), tid]);
        await DB.run('UPDATE trip_orders SET closed_at=CURRENT_TIMESTAMP WHERE trip_id=?', [tid]);
        await DB.run('UPDATE orders SET settled_in_trip_id=? WHERE id IN (SELECT order_id FROM trip_orders WHERE trip_id=?)', [tid, tid]);
        await DB.run('UPDATE courier_ledger SET settled_by_trip_id=? WHERE courier_user_id=? AND settled_by_trip_id IS NULL', [tid, trip.courier_user_id]);
        if (shortage !== 0) await DB.run('INSERT INTO courier_ledger(courier_user_id,trip_id,amount,reason,created_by,settled_by_trip_id) VALUES(?,?,?,?,?,NULL)', [trip.courier_user_id, tid, shortage, shortage > 0 ? 'عجز كاش عند تقفيلة الرحلة' : 'زيادة كاش عند تقفيلة الرحلة', user.name]);
      });
      await audit(user, 'trip.confirm_close', 'trip', tid, null, { cashReceived, shortage });
      return send(res, 200, { ok: true, summary: await closingFor(tid), cash_shortage: Math.max(shortage, 0) });
    }
    if (kind === 'edit-closed') {
      if (!requireOnlineGate(req, res)) return;
      if (!requireRole(res, user, ['manager'])) return;
      if (trip.status !== 'closed') return err(res, 400, 'الرحلة ليست مقفولة.');
      if (!String(b.reason || '').trim()) return err(res, 400, 'سبب التعديل إلزامي.');
      const raw = await DB.get('SELECT * FROM orders WHERE id=?', [Number(b.order_id)]); if (!raw) return err(res, 404, 'شحنة غير موجودة.');
      const o = await orderRow(raw); if (o.settled) return err(res, 400, 'الشحنة مُسوّاة في كشف راسل (SETTLED) ولا تُعدّل.');
      const before = (await closingFor(tid)).courierRemitToOffice;
      if (b.multiplier != null) await DB.run('UPDATE orders SET multiplier=?, version=version+1 WHERE id=?', [C.num(b.multiplier) || 1, raw.id]);
      if (b.extra_bearer) await DB.run('UPDATE orders SET extra_bearer=?, version=version+1 WHERE id=?', [b.extra_bearer === 'company' ? 'company' : 'sender', raw.id]);
      if (b.cod_amount != null) await DB.run('UPDATE orders SET cod_amount=?, actual_collected_amount=CASE WHEN status=? THEN ? ELSE actual_collected_amount END, version=version+1 WHERE id=?', [C.num(b.cod_amount), 'delivered', C.num(b.cod_amount), raw.id]);
      const diff = C.round2((await closingFor(tid)).courierRemitToOffice - before);
      await DB.run('UPDATE trips SET edited_after_close=1, edit_count=edit_count+1, last_edited_by=?, last_edited_at=CURRENT_TIMESTAMP, last_edit_reason=?, treasury_diff_total=treasury_diff_total+? WHERE id=?', [user.name, b.reason, diff, tid]);
      if (diff !== 0) await DB.run('INSERT INTO courier_ledger(courier_user_id,trip_id,amount,reason,order_code,created_by) VALUES(?,?,?,?,?,?)', [trip.courier_user_id, tid, diff, b.reason, raw.code, user.name]);
      await audit(user, 'trip.edit_closed', 'trip', tid, { remit: before }, { remit: (await closingFor(tid)).courierRemitToOffice, diff, order: raw.code }, b.reason);
      return send(res, 200, { ok: true, treasury_diff: diff });
    }
  }
  const stmtMatch = p.match(/^\/api\/merchants\/(\d+)\/(statement|close-statement)$/);
  if (stmtMatch) {
    if (!requireRole(res, user, ['office', 'manager'])) return;
    const mid = Number(stmtMatch[1]); const merchant = await DB.get('SELECT * FROM merchants WHERE id=?', [mid]); if (!merchant) return err(res, 404, 'راسل غير موجود.');
    const rowsRaw = [];
    for (const r of await DB.all('SELECT * FROM orders WHERE merchant_id=? AND settled_in_trip_id IS NOT NULL AND statement_id IS NULL ORDER BY id', [mid])) rowsRaw.push(await orderRow(r));
    const rows = rowsRaw.map(o => ({ code: o.code, status: o.status, cod_amount: o.money.cod_amount, actual_collected_amount: o.money.actual_collected_amount, office_service_fee: o.money.office_charged, multiplier: o.money.multiplier, merchant_net: o.money.merchant_net }));
    const periodNet = C.round2(rows.reduce((s, r) => s + r.merchant_net, 0));
    const closing = C.round2(merchant.opening_balance + periodNet);
    if (stmtMatch[2] === 'statement') return send(res, 200, { ok: true, merchant, rows, opening_balance: merchant.opening_balance, period_net: periodNet, closing_balance: closing });
    if (!requireOnlineGate(req, res)) return;
    const b = await readBody(req);
    let nextOpening = closing, collection = 0;
    if (closing < 0 && b.negative_action === 'collect') { collection = C.round2(-closing); nextOpening = 0; }
    let sid;
    await DB.transaction(async () => {
      sid = await DB.insertId('INSERT INTO merchant_statements(merchant_id,opening_balance,period_net,closing_balance,next_opening_balance,collection_from_sender,closed_by) VALUES(?,?,?,?,?,?,?)', [mid, merchant.opening_balance, periodNet, closing, nextOpening, collection, user.name]);
      for (const o of rowsRaw) await DB.run('UPDATE orders SET settled=1, statement_id=?, version=version+1 WHERE id=?', [sid, o.id]);
      await DB.run('UPDATE merchants SET opening_balance=? WHERE id=?', [nextOpening, mid]);
    });
    await audit(user, 'merchant.close_statement', 'merchant', mid, null, { statement_id: sid, closing });
    return send(res, 200, { ok: true, statement_id: sid, closing_balance: closing, next_opening_balance: nextOpening, collection_from_sender: collection, rows });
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
async function tripCloseBlockers(tripId) {
  const blockers = [];
  const ex = await DB.all("SELECT * FROM sync_exceptions WHERE status='open' AND trip_id=? ORDER BY id", [tripId]);
  ex.forEach(e => blockers.push('استثناء مزامنة غير محسوم: ' + e.reason));
  const incompletePhotos = await DB.all("SELECT e.id FROM evasion_requests e WHERE e.trip_id=? AND e.status='pending' AND (e.photo_name='' OR e.photo_name IS NULL)", [tripId]);
  if (incompletePhotos.length) blockers.push('طلبات تهرب بصور غير مكتملة المزامنة: ' + incompletePhotos.length);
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
module.exports = { server, handler };
