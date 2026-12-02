'use strict';
/* واجهة سيستم الشحن — ApiClient موحد + IndexedDB لصور التهرب المعلقة */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('ar-EG');
const STATUSES = { new: 'جديد', withCourier: 'مع المندوب', delivered: 'تم التسليم', partial: 'تسليم جزئي', postponed: 'مؤجل', cancelled: 'لاغي', returned: 'مرتجع', evasion: 'تهرب عميل' };
let S = null;

function toast(msg, bad) { const t = $('#toast'); t.textContent = msg; t.className = 'toast show' + (bad ? ' bad' : ''); setTimeout(() => t.classList.remove('show'), 4000); }

const ApiClient = {
  async call(path, opts) {
    opts = opts || {};
    const method = opts.method || 'GET';
    // إعادة المحاولة آمنة للقراءة وللمزامنة Idempotent فقط؛ لا تُعاد العمليات المالية غير المكررة.
    const retryable = method === 'GET' || path.startsWith('/api/sync/');
    let lastErr = null;
    for (let attempt = 0; attempt < (retryable ? 2 : 1); attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      try {
        const res = await fetch(path, { method, signal: ctrl.signal, headers: { 'Content-Type': 'application/json', 'X-Client-Online': navigator.onLine ? '1' : '0' }, credentials: 'same-origin', body: opts.body ? JSON.stringify(opts.body) : undefined });
        clearTimeout(timer);
        let data = {}; try { data = await res.json(); } catch (e) {}
        if (res.ok && data.ok !== false) return data;
        const err = new Error(data.error || ('خطأ ' + res.status));
        err.status = res.status;
        if (retryable && [502, 503, 504].includes(res.status) && attempt === 0) { lastErr = err; await new Promise(r => setTimeout(r, 800)); continue; }
        throw err;
      } catch (e) {
        clearTimeout(timer);
        lastErr = e.name === 'AbortError' ? new Error('انتهت مهلة الاتصال (20 ثانية).') : e;
        if (retryable && attempt === 0 && !e.status) { await new Promise(r => setTimeout(r, 800)); continue; }
        throw lastErr;
      }
    }
    throw lastErr;
  },
  get(p) { return this.call(p); },
  post(p, body) { return this.call(p, { method: 'POST', body: body || {} }); },
  put(p, body) { return this.call(p, { method: 'PUT', body: body || {} }); }
};

const IDB = {
  db: null,
  open() {
    return new Promise((resolve, reject) => {
      if (this.db) return resolve(this.db);
      const r = indexedDB.open('shipping-offline', 2);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'event_id' });
        if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'client_photo_id' });
        if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue', { keyPath: 'id', autoIncrement: true });
      };
      r.onsuccess = () => { this.db = r.result; resolve(this.db); };
      r.onerror = () => reject(r.error);
    });
  },
  async put(store, item) { const db = await this.open(); return new Promise((res, rej) => { const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).put(item); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); },
  async get(store, key) { const db = await this.open(); return new Promise((res, rej) => { const rq = db.transaction(store).objectStore(store).get(key); rq.onsuccess = () => res(rq.result || null); rq.onerror = () => rej(rq.error); }); },
  async all(store) { const db = await this.open(); return new Promise((res, rej) => { const rq = db.transaction(store).objectStore(store).getAll(); rq.onsuccess = () => res(rq.result || []); rq.onerror = () => rej(rq.error); }); },
  async remove(store, key) { const db = await this.open(); return new Promise((res, rej) => { const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).delete(key); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); },
  async add(item) { return this.put('outbox', item); }
};

function newEvent(action, order, payload, tripId) {
  return {
    event_id: crypto.randomUUID(), action,
    order_id: order ? order.id : null,
    trip_id: tripId || (order ? (tripOf(order.id) || {}).id || null : null),
    base_version: order ? (order.version || 1) : null,
    payload: payload || {}, client_created_at: new Date().toISOString()
  };
}
async function queueEvent(ev) {
  await IDB.put('outbox', ev);
  updateSyncBadge((await IDB.all('outbox')).length + (await IDB.all('photos')).length);
  if (navigator.onLine) await syncQueue(true);
}
async function saveMirror() { if (S) await IDB.put('cache', { key: 'bootstrap', data: S, saved_at: new Date().toISOString() }).catch(() => {}); }

function compressImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 800 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/jpeg', 0.7));
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

async function syncQueue(silent) {
  let photos = [], events = [];
  try { photos = await IDB.all('photos'); events = await IDB.all('outbox'); } catch (e) {}
  updateSyncBadge(photos.length + events.length);
  if (!photos.length && !events.length) { if (!silent) toast('لا عناصر معلقة للمزامنة.'); return; }
  if (!navigator.onLine) { if (!silent) toast('غير متصل — العناصر محفوظة على الجهاز.', true); return; }
  try {
    // مرحلة الصور أولًا، ثم الأحداث النصية التي تشير إليها.
    for (const ph of photos) {
      const up = await ApiClient.post('/api/sync/photos', { client_photo_id: ph.client_photo_id, data_url: ph.data_url });
      ph.photo_name = up.photo_name;
      await IDB.remove('photos', ph.client_photo_id);
      for (const ev of events) if (ev.payload && ev.payload.client_photo_id === ph.client_photo_id) { ev.payload.photo_name = up.photo_name; await IDB.put('outbox', ev); }
    }
    events = await IDB.all('outbox');
    events.sort((a, b) => String(a.client_created_at).localeCompare(String(b.client_created_at)));
    let done = 0, exceptions = 0;
    if (events.length) {
      const r = await ApiClient.post('/api/sync/batch', { operations: events });
      for (const result of r.results || []) {
        if (result.status === 'applied' || result.status === 'duplicate') { await IDB.remove('outbox', result.event_id); done++; }
        else if (result.status === 'exception') { await IDB.remove('outbox', result.event_id); exceptions++; }
      }
    }
    updateSyncBadge((await IDB.all('outbox')).length + (await IDB.all('photos')).length);
    if (done || exceptions) { toast('مزامنة: ' + done + ' حدث' + (exceptions ? ' و' + exceptions + ' استثناء للمكتب' : '') + '.'); await load(); }
    else if (!silent) toast('تعذرت المزامنة — العناصر محفوظة على الجهاز.', true);
  } catch (e) { if (!silent) toast('تعذرت المزامنة — العناصر محفوظة: ' + e.message, true); }
}
function updateSyncBadge(pending) {
  const b = $('#syncBadge'); if (!b) return;
  b.textContent = navigator.onLine ? ('متصل' + (pending ? ' — ' + pending + ' عنصر بانتظار المزامنة' : ' — لا عناصر معلقة')) : ('غير متصل' + (pending ? ' — ' + pending + ' محفوظ على الجهاز' : ''));
  b.className = 'sync-badge' + (pending ? ' pending' : '');
}
window.addEventListener('online', () => syncQueue(true));
window.addEventListener('offline', () => { refreshFinancialLocks(); IDB.all('outbox').then(i => updateSyncBadge(i.length)).catch(() => {}); });

async function load() {
  try { S = await ApiClient.get('/api/bootstrap'); await saveMirror(); }
  catch (e) {
    const cached = await IDB.get('cache', 'bootstrap').catch(() => null);
    if (!cached) throw e;
    S = cached.data; toast('وضع أوفلاين: بيانات محلية من آخر مزامنة.', true);
  }
  render();
}
function refreshFinancialLocks() {
  const off = !navigator.onLine;
  ['closeTrip', 'closeStatementCarry', 'closeStatementCollect'].forEach(id => { const el = document.getElementById(id); if (el) { el.disabled = off; el.title = off ? 'بوابة مالية أونلاين فقط' : ''; } });
  document.querySelectorAll('[data-ev-approve],[data-ev-reject],[data-editclosed],[data-resolve-ex]').forEach(b => { b.disabled = off; });
}
function merchantName(id) { const m = (S.merchants || []).find(x => x.id === id); return m ? m.name : '—'; }
function areaName(o) { return o.area ? o.area.name : '—'; }
function tripOf(orderId) { const link = (S.trip_orders || []).filter(t => t.order_id === orderId).slice(-1)[0]; return link ? (S.trips || []).find(t => t.id === link.trip_id) : null; }
function courierName(id) { const c = (S.couriers || []).find(x => x.id === id); return c ? c.name : '—'; }

function render() {
  const u = S.user;
  $('#userLine').textContent = u.name + ' — ' + ({ manager: 'مدير', office: 'محاسب/أمين مخزن', followup: 'متابعة', courier: 'مندوب' }[u.role] || u.role);
  $('#tabOffice').hidden = u.role === 'courier' || u.role === 'followup';
  $('#tabFollowup').hidden = !(u.role === 'followup' || u.role === 'manager');
  $('#tabCourier').hidden = u.role !== 'courier';
  $('#settingsCard').hidden = u.role !== 'manager';
  if (u.role === 'courier') showView('courier'); else if (u.role === 'followup') showView('followup'); else showView('office');
  renderOffice(); renderFollowup(); renderCourier();
  IDB.all('outbox').then(i => updateSyncBadge(i.length)).catch(() => {}); refreshFinancialLocks();
}
function showView(v) {
  $('#officeView').hidden = v !== 'office'; $('#followupView').hidden = v !== 'followup'; $('#courierView').hidden = v !== 'courier';
  ['Office', 'Followup', 'Courier'].forEach(n => $('#tab' + n).classList.toggle('active', n.toLowerCase() === v));
}

function renderOffice() {
  if (!S || S.user.role === 'courier') return;
  $('#summaryChips').innerHTML = [
    ['أوردرات', S.orders.length], ['رحلات نشطة', S.trips.filter(t => t.status === 'active').length],
    ['بانتظار تقفيلة', S.trips.filter(t => t.status === 'awaiting_close').length],
    ['تهرب معلق', S.evasion_requests.filter(e => e.status === 'pending').length]
  ].map(x => '<span class="chip">' + esc(x[0]) + ': <b>' + esc(x[1]) + '</b></span>').join('');
  $('#sendersList').innerHTML = S.merchants.map(m => '<li>' + esc(m.name) + ' — رصيد افتتاحي ' + money(m.opening_balance) + '</li>').join('') || '<li>لا رواسل</li>';
  $('#couriersList').innerHTML = S.couriers.map(c => '<li>' + esc(c.name) + '</li>').join('') || '<li>لا مناديب</li>';
  $('#areasList').innerHTML = S.areas.map(a => '<li>' + esc(a.name) + ' — مندوب ' + money(a.courier_fee_base) + ' / شركة ' + money(a.company_profit_base) + '</li>').join('') || '<li>لا مناطق</li>';
  const mo = S.merchants.map(m => '<option value="' + m.id + '">' + esc(m.name) + '</option>').join('');
  const ao = S.areas.map(a => '<option value="' + a.id + '">' + esc(a.name) + '</option>').join('');
  document.querySelector('#orderForm [name=merchant_id]').innerHTML = mo;
  document.querySelector('#orderForm [name=area_id]').innerHTML = ao;
  $('#statementSender').innerHTML = mo;
  $('#bulkCourier').innerHTML = S.couriers.map(c => '<option value="' + c.id + '">' + esc(c.name) + '</option>').join('');
  $('#tripSelect').innerHTML = S.trips.map(t => '<option value="' + t.id + '">رحلة ' + t.id + ' — ' + esc(courierName(t.courier_user_id)) + ' — ' + esc(t.status) + (t.edited_after_close ? ' (معدّلة ×' + t.edit_count + ')' : '') + '</option>').join('');
  const sf = $('#settingsForm'); if (sf) Object.keys(S.settings || {}).forEach(k => { if (sf.elements[k]) sf.elements[k].value = S.settings[k]; });
  $('#importTemplate').innerHTML = '<option value="">مطابقة تلقائية</option>' + (S.import_templates || []).map(t => '<option value="' + t.id + '">' + esc(t.name) + (t.merchant_name ? ' — ' + esc(t.merchant_name) : '') + '</option>').join('');
  $('#usersCard').hidden = S.user.role !== 'manager';
  $('#usersList').innerHTML = (S.users || []).map(u => '<div class="audit-row">' + esc(u.name) + ' (' + esc(u.username) + ') — ' + esc(u.role) + ' — ' + (u.active ? 'مفعّل' : 'معطّل') + ' <button data-user-active="' + u.id + '" data-active="' + (u.active ? 0 : 1) + '">' + (u.active ? 'تعطيل' : 'تفعيل') + '</button> <button data-user-reset="' + u.id + '">إعادة تعيين كلمة المرور</button></div>').join('') || '<p class="muted">لا مستخدمين.</p>';
  document.querySelectorAll('[data-user-active]').forEach(b => b.onclick = async () => { try { await ApiClient.post('/api/users/' + b.dataset.userActive + '/active', { active: b.dataset.active === '1' }); await load(); } catch (e) { toast(e.message, true); } });
  document.querySelectorAll('[data-user-reset]').forEach(b => b.onclick = async () => { const pw = prompt('كلمة المرور الجديدة (8+):'); if (!pw) return; try { await ApiClient.post('/api/users/' + b.dataset.userReset + '/reset-password', { password: pw }); toast('أُعيد تعيين كلمة المرور وأُنهيت جلسات المستخدم.'); await load(); } catch (e) { toast(e.message, true); } });
  $('#syncExceptions').innerHTML = (S.sync_exceptions || []).length ? S.sync_exceptions.map(e => '<div class="audit-row warn">' + esc(e.reason) + ' <button data-resolve-ex="' + e.id + '">حسم: سعر المكتب</button> <button data-resolve-ex-courier="' + e.id + '">حسم: مبلغ المندوب</button></div>').join('') : '<p class="muted">لا استثناءات مفتوحة.</p>';
  document.querySelectorAll('[data-resolve-ex]').forEach(b => b.onclick = () => resolveException(b.dataset.resolveEx, 'accept_server_price'));
  document.querySelectorAll('[data-resolve-ex-courier]').forEach(b => b.onclick = () => resolveException(b.dataset.resolveExCourier, 'accept_courier_amount'));
  renderOrders();
  $('#auditBox').innerHTML = (S.audit || []).slice(0, 30).map(a => '<div class="audit-row">' + esc(a.created_at) + ' — ' + esc(a.user_name) + ' — ' + esc(a.action) + (a.reason ? ' | السبب: ' + esc(a.reason) : '') + '</div>').join('') || '<p class="muted">لا حركات بعد.</p>';
}

function renderOrders() {
  const q = ($('#orderSearch').value || '').trim(); const f = $('#statusFilter').value;
  const list = S.orders.filter(o => (!f || o.status === f) && (!q || JSON.stringify(o).includes(q)));
  $('#ordersCount').textContent = list.length + ' أوردر';
  const head = '<tr><th></th><th>الكود</th><th>الراسل</th><th>العميل</th><th>المنطقة</th><th>COD</th><th>الحالة</th><th>محاولات</th><th>صافي الراسل</th><th>إجراءات</th></tr>';
  $('#ordersTable').innerHTML = head + list.map(o => {
    const attempts = (S.trip_orders || []).filter(t => t.order_id === o.id).length;
    const trip = tripOf(o.id);
    const needWh = (['returned', 'postponed', 'evasion', 'cancelled', 'partial'].includes(o.status) && !o.warehouse_received) || (o.is_exchange && o.status === 'delivered' && !o.exchange_received);
    return '<tr><td><input type="checkbox" class="ordCheck" value="' + o.id + '"></td><td>' + esc(o.code) + (o.settled ? ' <span class="badge">SETTLED</span>' : '') + '</td><td>' + esc(merchantName(o.merchant_id)) + '</td><td>' + esc(o.customer_name) + '<br><small>' + esc(o.phone) + '</small></td><td>' + esc(areaName(o)) + '</td><td>' + money(o.cod_amount) + '</td><td>' + esc(STATUSES[o.status] || o.status) + (o.postpone_count ? ' (تأجيل ×' + o.postpone_count + ')' : '') + '</td><td>' + attempts + (trip ? '<br><small>رحلة ' + trip.id + ' ' + esc(trip.status) + '</small>' : '') + '</td><td class="' + (o.money.merchant_net < 0 ? 'neg' : '') + '">' + money(o.money.merchant_net) + '</td><td>' +
      (needWh ? '<button data-wh="' + o.id + '" data-ex="' + (o.is_exchange && o.status === 'delivered' ? 1 : 0) + '">استلام بالمخزن</button>' : '') +
      (S.user.role === 'manager' && trip && trip.status === 'closed' && !o.settled ? '<button data-editclosed="' + o.id + '" data-trip="' + trip.id + '">تعديل مقفولة</button>' : '') +
      '</td></tr>';
  }).join('');
  document.querySelectorAll('[data-wh]').forEach(b => b.onclick = async () => { const o = S.orders.find(x => x.id === Number(b.dataset.wh)); await queueEvent(newEvent('order.warehouse', o, { exchange: b.dataset.ex === '1' })); if (o) { o.warehouse_received = true; o.version = (o.version || 1) + 1; } await saveMirror(); renderOrders(); toast(navigator.onLine ? 'تم الاستلام بالمخزن.' : 'حُفظ استلام المخزن أوفلاين.'); });
  document.querySelectorAll('[data-editclosed]').forEach(b => b.onclick = async () => {
    const reason = prompt('سبب تعديل الرحلة المقفولة (إلزامي):'); if (!reason) return;
    const mult = prompt('المعامل الجديد (1/1.5/2/3):', '1'); if (mult == null) return;
    try { const r = await ApiClient.post('/api/trips/' + b.dataset.trip + '/edit-closed', { order_id: Number(b.dataset.editclosed), multiplier: Number(mult), reason }); toast('تم التعديل. فرق الخزنة: ' + money(r.treasury_diff)); await load(); } catch (e) { toast(e.message, true); }
  });
}

async function showClosing() {
  const tid = Number($('#tripSelect').value); if (!tid) return;
  try {
    const r = await ApiClient.get('/api/trips/' + tid + '/closing-preview');
    const p = r.preview;
    $('#cashReceived').value = p.courierRemitToOffice;
    $('#tripReport').innerHTML = '<div class="report-grid">' +
      '<div>المحصل من العملاء<b>' + money(p.cashCollected) + '</b></div><div>عمولات المندوب<b>' + money(p.courierDue) + '</b></div>' +
      '<div>رصيد سابق<b>' + money(p.openingCourierBalance) + '</b></div><div>المطلوب توريده<b>' + money(p.courierRemitToOffice) + '</b></div>' +
      '<div>مكسب الشركة<b>' + money(p.companyEarned) + '</b></div><div>طرود ناقصة بالمخزن<b>' + (p.parcelsMissing.join(', ') || 'لا شيء') + '</b></div>' +
      '<div>تهرب معلق<b>' + (p.pendingEvasions.join(', ') || 'لا شيء') + '</b></div></div>' +
      (r.trip.edited_after_close ? '<p class="warn">عُدّلت بعد الإغلاق ×' + r.trip.edit_count + ' — آخر تعديل بواسطة ' + esc(r.trip.last_edited_by) + ' | السبب: ' + esc(r.trip.last_edit_reason) + '</p>' : '');
    window._lastPreview = r;
  } catch (e) { toast(e.message, true); }
}

function renderFollowup() {
  if (!S) return;
  const pend = S.evasion_requests.filter(e => e.status === 'pending');
  $('#followupList').innerHTML = pend.length ? pend.map(e => {
    const o = S.orders.find(x => x.id === e.order_id) || {};
    return '<article class="card evasion-card"><h3>' + esc(o.code || e.order_id) + ' — ' + esc(o.customer_name || '') + '</h3>' +
      '<p>الهاتف: ' + esc(o.phone || '') + ' | الموقع: ' + esc(e.location_text || '') + (e.lat != null ? ' (' + e.lat + ', ' + e.lng + ')' : '') + '</p>' +
      (!e.gps ? '<p class="badge-red">موقع يدوي — بدون GPS</p>' : '<p class="badge-ok">موقع GPS</p>') +
      (e.photo_path ? '<p><a href="' + esc(e.photo_path) + '" target="_blank">صورة إثبات التهرب</a></p>' : '<p class="warn">لا صورة مرفوعة بعد</p>') +
      '<p class="muted">' + esc(e.created_at) + '</p>' +
      '<button data-ev-approve="' + e.id + '" class="primary">اعتماد التهرب</button> <button data-ev-reject="' + e.id + '">رفض (مؤجل)</button></article>';
  }).join('') : '<p class="muted">لا طلبات تهرب معلقة.</p>';
  document.querySelectorAll('[data-ev-approve]').forEach(b => b.onclick = () => evDecision(b.dataset.evApprove, 'approve'));
  document.querySelectorAll('[data-ev-reject]').forEach(b => b.onclick = () => evDecision(b.dataset.evReject, 'reject'));
}
async function evDecision(id, decision) { if (!navigator.onLine) return toast('اعتماد التهرب بوابة مالية أونلاين فقط.', true); try { await ApiClient.post('/api/evasion/' + id + '/decision', { decision }); toast('تم تسجيل القرار.'); await load(); } catch (e) { toast(e.message, true); } }
async function resolveException(id, resolution) { if (!navigator.onLine) return toast('حسم الاستثناءات أونلاين فقط.', true); try { await ApiClient.post('/api/sync/exceptions/' + id + '/resolve', { resolution }); toast('حُسم الاستثناء.'); await load(); } catch (e) { toast(e.message, true); } }

function renderCourier() {
  if (!S || S.user.role !== 'courier') return;
  const trip = S.trips.find(t => t.status === 'active' || t.status === 'awaiting_close') || S.trips[0];
  const orders = trip ? S.orders.filter(o => (S.trip_orders || []).some(t => t.trip_id === trip.id && t.order_id === o.id)) : [];
  const done = orders.filter(o => ['delivered', 'partial', 'returned', 'cancelled'].includes(o.status) || (o.status === 'evasion' && o.evasionApproved)).length;
  const pct = orders.length ? Math.round(done / orders.length * 100) : 0;
  $('#courierProgress').style.width = pct + '%';
  $('#courierProgressText').textContent = 'أنجزت ' + done + ' من ' + orders.length + ' (' + pct + '%)';
  $('#requestClose').disabled = !trip || trip.status !== 'active';
  $('#requestClose').dataset.trip = trip ? trip.id : '';
  const filter = $('#courierFilter').value || 'remaining';
  const visible = orders.filter(o => filter === 'all' ? true : filter === 'done' ? ['delivered', 'partial', 'returned', 'cancelled'].includes(o.status) : !['delivered', 'partial', 'returned', 'cancelled'].includes(o.status));
  $('#courierSummary').innerHTML = trip ? ('رحلة ' + trip.id + ' — الحالة: ' + esc(trip.status) + (trip.status !== 'active' ? ' (مجمدة بانتظار المكتب)' : '')) : 'لا رحلة مسندة.';
  $('#courierOrders').innerHTML = visible.map(o => '<article class="card courier-card"><h3>' + esc(o.code) + ' — ' + esc(o.customer_name) + '</h3>' +
    '<p>' + esc(o.address) + ' | ' + esc(o.phone) + ' | COD: <b>' + money(o.cod_amount) + '</b> | ' + esc(STATUSES[o.status] || o.status) + '</p>' +
    (trip && trip.status === 'active' ? '<div class="courier-actions">' +
      '<button data-st="delivered" data-id="' + o.id + '" class="primary big">تم التسليم</button>' +
      '<button data-st="partial" data-id="' + o.id + '" class="big">تسليم جزئي</button>' +
      '<button data-st="postponed" data-id="' + o.id + '" class="big">مؤجل</button>' +
      '<button data-st="returned" data-id="' + o.id + '" class="big">مرتجع</button>' +
      '<button data-ev="' + o.id + '" class="big danger">تهرب عميل</button></div>' +
      '<div class="evasion-form" id="evf-' + o.id + '" hidden><label>الموقع <input id="evloc-' + o.id + '" placeholder="وصف المكان"></label><button type="button" data-gps="' + o.id + '">استخدام GPS</button><span id="evgps-' + o.id + '" class="muted"></span><label>صورة المكان <input type="file" accept="image/*" capture="environment" id="evphoto-' + o.id + '"></label><button type="button" data-evsend="' + o.id + '" class="primary">إرسال طلب التهرب</button></div>' : '') +
    '</article>').join('') || '<p class="muted">لا أوردرات في هذا الفلتر.</p>';
  document.querySelectorAll('[data-st]').forEach(b => b.onclick = async () => {
    const id = Number(b.dataset.id);
    const o = S.orders.find(x => x.id === id);
    try {
      if (b.dataset.st === 'partial') {
        const amt = prompt('المحصل فعليًا:'); if (amt == null) return;
        const desc = prompt('وصف الجزء المرتجع:'); if (!desc) return;
        await queueEvent(newEvent('order.partial', o, { actual_collected_amount: Number(amt), returnedPartDesc: desc, cod_amount_seen: o.cod_amount }));
        o.status = 'partial'; o.actual_collected_amount = Number(amt);
      } else {
        await queueEvent(newEvent('order.status', o, { status: b.dataset.st, cod_amount_seen: o.cod_amount }));
        o.status = b.dataset.st; if (b.dataset.st === 'delivered') o.actual_collected_amount = o.cod_amount;
      }
      o.version = (o.version || 1) + 1; await saveMirror(); renderCourier(); toast(navigator.onLine ? 'تم الحفظ/المزامنة.' : 'حُفظ أوفلاين في صندوق الصادر.');
    } catch (e) { toast(e.message, true); }
  });
  document.querySelectorAll('[data-ev]').forEach(b => b.onclick = () => { $('#evf-' + b.dataset.ev).hidden = false; });
  document.querySelectorAll('[data-gps]').forEach(b => b.onclick = () => {
    const id = b.dataset.gps;
    navigator.geolocation.getCurrentPosition(p => { $('#evgps-' + id).textContent = 'GPS: ' + p.coords.latitude.toFixed(5) + ', ' + p.coords.longitude.toFixed(5); $('#evgps-' + id).dataset.lat = p.coords.latitude; $('#evgps-' + id).dataset.lng = p.coords.longitude; }, () => toast('تعذر GPS — سيُسجل كموقع يدوي.', true));
  });
  document.querySelectorAll('[data-evsend]').forEach(b => b.onclick = async () => {
    const id = Number(b.dataset.evsend);
    const o = S.orders.find(x => x.id === id);
    const gpsEl = $('#evgps-' + id);
    const payload = { location_text: $('#evloc-' + id).value, lat: gpsEl.dataset.lat ? Number(gpsEl.dataset.lat) : null, lng: gpsEl.dataset.lng ? Number(gpsEl.dataset.lng) : null, gps: !!gpsEl.dataset.lat };
    const f = $('#evphoto-' + id).files[0];
    if (f) {
      const clientPhotoId = crypto.randomUUID();
      await IDB.put('photos', { client_photo_id: clientPhotoId, data_url: await compressImage(f), photo_name: f.name, created_at: new Date().toISOString() });
      payload.client_photo_id = clientPhotoId;
    }
    await queueEvent(newEvent('order.evasion', o, payload));
    o.status = 'evasion'; o.version = (o.version || 1) + 1; await saveMirror(); renderCourier();
    toast(navigator.onLine ? 'أُرسل طلب التهرب للمتابعة.' : 'حُفظ طلب التهرب والصورة أوفلاين للمزامنة.');
  });
}

$('#loginForm').onsubmit = async e => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try { await ApiClient.post('/api/login', { username: fd.get('username'), password: fd.get('password') }); $('#loginView').hidden = true; $('#appView').hidden = false; await load(); syncQueue(true); }
  catch (err) { toast(err.message, true); }
};
$('#logoutBtn').onclick = async () => { await ApiClient.post('/api/logout').catch(() => {}); location.reload(); };
$('#syncNow').onclick = () => syncQueue(false);
$('#tabOffice').onclick = () => showView('office'); $('#tabFollowup').onclick = () => showView('followup'); $('#tabCourier').onclick = () => showView('courier');
$('#senderForm').onsubmit = async e => { e.preventDefault(); const fd = new FormData(e.target); try { await ApiClient.post('/api/merchants', { name: fd.get('name'), phone: fd.get('phone') }); e.target.reset(); await load(); } catch (err) { toast(err.message, true); } };
$('#areaForm').onsubmit = async e => { e.preventDefault(); const fd = new FormData(e.target); try { await ApiClient.post('/api/areas', { name: fd.get('name'), courier_fee_base: fd.get('courier_fee_base'), company_profit_base: fd.get('company_profit_base') }); e.target.reset(); await load(); } catch (err) { toast(err.message, true); } };
$('#orderForm').onsubmit = async e => {
  e.preventDefault(); const fd = new FormData(e.target);
  const payload = { code: fd.get('code') || ('S' + Date.now().toString(36).toUpperCase()), merchant_id: Number(fd.get('merchant_id')), customer_name: fd.get('customer_name'), phone: fd.get('phone'), address: fd.get('address'), area_id: Number(fd.get('area_id')), cod_amount: fd.get('cod_amount'), multiplier: fd.get('multiplier'), extra_bearer: fd.get('extra_bearer'), is_exchange: !!fd.get('is_exchange') };
  if (!navigator.onLine) { await queueEvent(newEvent('order.create', null, payload)); e.target.reset(); toast('حُفظ الأوردر أوفلاين في صندوق الصادر.'); return; }
  try { await ApiClient.post('/api/orders', { ...payload, client_op_id: crypto.randomUUID() }); e.target.reset(); toast('حُفظ الأوردر.'); await load(); }
  catch (err) { await queueEvent(newEvent('order.create', null, payload)); e.target.reset(); toast('تعذر الاتصال — حُفظ الأوردر للمزامنة.', true); }
};
$('#orderSearch').oninput = renderOrders; $('#statusFilter').onchange = renderOrders;
$('#assignBulk').onclick = async () => {
  const ids = Array.from(document.querySelectorAll('.ordCheck:checked')).map(x => Number(x.value));
  if (!ids.length) return toast('اختر أوردرات أولًا.', true);
  try { await ApiClient.post('/api/trips', { courier_user_id: Number($('#bulkCourier').value), order_ids: ids }); toast('أُنشئت الرحلة وأُسندت الأوردرات.'); await load(); } catch (e) { toast(e.message, true); }
};
$('#showClosing').onclick = showClosing;
$('#cancelClose').onclick = async () => { try { await ApiClient.post('/api/trips/' + $('#tripSelect').value + '/cancel-close-request'); toast('أُلغي طلب التقفيلة دون أي تسوية.'); await load(); } catch (e) { toast(e.message, true); } };
$('#closeTrip').onclick = async () => { if (!navigator.onLine) return toast('الإغلاق النهائي بوابة مالية أونلاين فقط.', true); try { const r = await ApiClient.post('/api/trips/' + $('#tripSelect').value + '/confirm-close', { cash_received: Number($('#cashReceived').value) }); toast('أُغلقت الرحلة.' + (r.cash_shortage ? ' عجز كاش مسجل: ' + money(r.cash_shortage) : '')); await load(); } catch (e) { toast(e.message, true); } };
$('#requestClose').onclick = async e => { const tid = Number(e.target.dataset.trip); if (!tid) return; const trip = S.trips.find(t => t.id === tid); await queueEvent(newEvent('trip.request_close', null, { trip_id: tid }, tid)); if (trip) trip.status = 'awaiting_close'; await saveMirror(); renderCourier(); toast('طُلبت التقفيلة وتجمدت واجهة الرحلة.'); };
$('#courierFilter').onchange = renderCourier;
/* قراءة XLSX في المتصفح (DecompressionStream) لتقليل حجم الرفع وحمل السيرفر؛
   عند غياب الدعم يعود المسار لرفع الملف Base64 للسيرفر. */
async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function parseXlsxInBrowser(file) {
  if (typeof DecompressionStream === 'undefined') return null;
  const buf = new Uint8Array(await file.arrayBuffer());
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) { if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) return null;
  const count = dv.getUint16(eocd + 10, true);
  let offset = dv.getUint32(eocd + 16, true);
  const entries = {};
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(offset, true) !== 0x02014b50) break;
    const method = dv.getUint16(offset + 10, true);
    const compSize = dv.getUint32(offset + 20, true);
    const nameLen = dv.getUint16(offset + 28, true);
    const extraLen = dv.getUint16(offset + 30, true);
    const commentLen = dv.getUint16(offset + 32, true);
    const localOffset = dv.getUint32(offset + 42, true);
    const name = dec.decode(buf.subarray(offset + 46, offset + 46 + nameLen));
    const dataStart = localOffset + 30 + dv.getUint16(localOffset + 26, true) + dv.getUint16(localOffset + 28, true);
    const comp = buf.subarray(dataStart, dataStart + compSize);
    entries[name] = method === 8 ? await inflateRaw(comp) : comp;
    offset += 46 + nameLen + extraLen + commentLen;
  }
  const text = b => dec.decode(b || new Uint8Array());
  const decodeXml = s => String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, '&');
  const textOf = frag => { const clean = String(frag || '').replace(/<rPh[\s\S]*?<\/rPh>/g, ''); const parts = []; const re = /<t[^>]*>([\s\S]*?)<\/t>/g; let m; while ((m = re.exec(clean))) parts.push(decodeXml(m[1])); return parts.join(''); };
  const shared = [];
  if (entries['xl/sharedStrings.xml']) { const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g; let m; const xml = text(entries['xl/sharedStrings.xml']); while ((m = re.exec(xml))) shared.push(textOf(m[1])); }
  const sheetXml = text(entries['xl/worksheets/sheet1.xml']);
  if (!sheetXml) return null;
  const colIdx = ref => { const L = String(ref || '').match(/^[A-Z]+/i); if (!L) return 0; let n = 0; for (const ch of L[0].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
  const numericText = v => { const s = String(v || '').trim(); if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return s; const n = Number(s); return Number.isFinite(n) && Math.abs(n - Math.round(n)) < 1e-9 && Math.abs(n) < 1e15 ? String(Math.round(n)) : s; };
  const rows = [];
  const rowRe = /<row\b([^>]*)(?:\/>|>([\s\S]*?)<\/row>)/g; let rm;
  while ((rm = rowRe.exec(sheetXml))) {
    const cells = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g; let cm;
    while ((cm = cellRe.exec(rm[2] || ''))) {
      const attrs = cm[1] || ''; const inner = cm[2] || '';
      const ref = (attrs.match(/r="([^"]+)"/) || [])[1] || '';
      const type = (attrs.match(/t="([^"]+)"/) || [])[1] || '';
      let value = '';
      if (type === 's') value = shared[Number((inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1])] ?? '';
      else if (type === 'inlineStr') value = textOf(inner);
      else if (type === 'b') value = ((inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1] === '1') ? 'true' : 'false';
      else if (type === 'e') value = '';
      else value = numericText(decodeXml((inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1] || ''));
      cells[colIdx(ref)] = value;
    }
    for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = '';
    rows.push(cells);
  }
  const headers = (rows[0] || []).map(h => String(h || '').trim());
  return { headers, rows: rows.slice(1).filter(r => r.some(c => String(c || '').trim() !== '')) };
}

$('#runImport').onclick = async () => {
  const f = $('#importFile').files[0]; if (!f) return toast('اختر ملف CSV أو XLSX.', true);
  try {
    if (f.name.toLowerCase().endsWith('.xlsx')) {
      const parsed = await parseXlsxInBrowser(f).catch(() => null);
      let r;
      if (parsed && parsed.headers.length) {
        r = await ApiClient.post('/api/import/rows', { headers: parsed.headers, rows: parsed.rows, template_id: $('#importTemplate').value ? Number($('#importTemplate').value) : null, save_template_name: $('#importTemplateName').value || '' });
      } else {
        const buf = new Uint8Array(await f.arrayBuffer());
        let bin = ''; buf.forEach(x => bin += String.fromCharCode(x));
        r = await ApiClient.post('/api/import/xlsx', { file_base64: btoa(bin), template_id: $('#importTemplate').value ? Number($('#importTemplate').value) : null, save_template_name: $('#importTemplateName').value || '' });
      }
      $('#importMsg').textContent = 'XLSX: أُنشئ ' + r.created + ' وتخطي ' + r.skipped + (r.warnings.length ? ' | ' + r.warnings.join('، ') : '');
    } else {
      const text = await f.text(); const lines = text.trim().split(/\r?\n/); const head = lines[0].split(',').map(h => h.trim());
      const rows = lines.slice(1).filter(l => l.trim()).map(l => { const cells = l.split(','); const o = {}; head.forEach((h, i) => o[h] = (cells[i] || '').trim()); o.is_exchange = ['1', 'true', 'نعم'].includes(String(o.is_exchange || '').toLowerCase()); return o; });
      const r = await ApiClient.post('/api/orders/import', { rows });
      $('#importMsg').textContent = 'أُنشئ ' + r.created + ' وتخطي ' + r.skipped + (r.warnings.length ? ' | ' + r.warnings.join('، ') : '');
    }
    await load();
  } catch (e) { toast(e.message, true); }
};
$('#userForm').onsubmit = async e => { e.preventDefault(); const fd = new FormData(e.target); try { await ApiClient.post('/api/users', Object.fromEntries(fd.entries())); e.target.reset(); toast('أُضيف المستخدم.'); await load(); } catch (err) { toast(err.message, true); } };
async function statement(action) {
  if (action && !navigator.onLine) return toast('إغلاق كشف الراسل بوابة مالية أونلاين فقط.', true);
  const mid = $('#statementSender').value; if (!mid) return;
  try {
    const r = action ? await ApiClient.post('/api/merchants/' + mid + '/close-statement', { negative_action: action }) : await ApiClient.get('/api/merchants/' + mid + '/statement');
    const rows = r.rows || [];
    $('#statementBox').innerHTML = '<p>صافي الفترة: ' + money(r.period_net) + ' | الإغلاق: <b class="' + (r.closing_balance < 0 ? 'neg' : '') + '">' + money(r.closing_balance) + '</b>' + (r.collection_from_sender ? ' | تحصيل من الراسل: ' + money(r.collection_from_sender) : '') + '</p>' +
      '<div class="table-wrap"><table><tr><th>الكود</th><th>الحالة</th><th>COD</th><th>المحصل</th><th>خدمة مكتب</th><th>صافي الراسل</th></tr>' + rows.map(x => '<tr><td>' + esc(x.code) + '</td><td>' + esc(x.status) + '</td><td>' + money(x.cod_amount) + '</td><td>' + money(x.actual_collected_amount) + '</td><td>' + money(x.office_service_fee) + '</td><td class="' + (x.merchant_net < 0 ? 'neg' : '') + '">' + money(x.merchant_net) + '</td></tr>').join('') + '</table></div>';
    window._lastStatement = r;
    if (action) { toast('أُغلق الكشف.'); await load(); }
  } catch (e) { toast(e.message, true); }
}
$('#showStatement').onclick = () => statement(null);
$('#closeStatementCarry').onclick = () => statement('carry');
$('#closeStatementCollect').onclick = () => statement('collect');
$('#settingsForm').onsubmit = async e => { e.preventDefault(); const fd = new FormData(e.target); try { await ApiClient.put('/api/settings', Object.fromEntries(fd.entries())); toast('حُفظت الإعدادات.'); await load(); } catch (err) { toast(err.message, true); } };
function printHtml(title, body) {
  $('#printArea').innerHTML = '<div class="print-doc"><header><h1>شركة شحن</h1><h2>' + esc(title) + '</h2><p>' + new Date().toLocaleString('ar-EG') + '</p></header>' + body + '<footer><p>توقيع المحاسب: __________________</p><p>توقيع المندوب/الراسل: __________________</p></footer></div>';
  window.print();
}
$('#printTrip').onclick = async () => { await showClosing(); const r = window._lastPreview; if (!r) return; const p = r.preview; printHtml('إيصال تقفيلة رحلة ' + r.trip.id, '<p>المندوب: ' + esc(courierName(r.trip.courier_user_id)) + '</p><p>المحصل: ' + money(p.cashCollected) + ' | عمولات: ' + money(p.courierDue) + ' | المطلوب توريده: ' + money(p.courierRemitToOffice) + ' | المستلم فعليًا: ' + money(Number($('#cashReceived').value)) + '</p>'); };
$('#printStatement').onclick = () => { const r = window._lastStatement; if (!r) return toast('اعرض الكشف أولًا.', true); printHtml('كشف حساب راسل', $('#statementBox').innerHTML); };

$('#downloadBackup').onclick = async () => {
  try {
    const res = await fetch('/api/backup/download', { credentials: 'same-origin' });
    if (!res.ok) { let d = {}; try { d = await res.json(); } catch (e) {} throw new Error(d.error || ('خطأ ' + res.status)); }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'shipping-backup-' + new Date().toISOString().slice(0, 10) + '.json.gz';
    a.click();
    URL.revokeObjectURL(a.href);
    toast('نُزّلت النسخة الاحتياطية الشاملة.');
  } catch (e) { toast(e.message, true); }
};

// لا Polling دوري: الجلب عند الفتح وعند عودة التبويب للظهور وعند المزامنة فقط (اقتصاد Neon/Vercel).
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S && navigator.onLine) { load().then(() => syncQueue(true)).catch(() => {}); }
});

if ('serviceWorker' in navigator) {
  let swReloaded = false;
  navigator.serviceWorker.addEventListener('message', e => {
    if (e.data && e.data.type === 'sw-updated' && !swReloaded) {
      swReloaded = true;
      toast('يتوفر تحديث جديد للبرنامج — سيُعاد تحميل الصفحة الآن.');
      setTimeout(() => location.reload(), 1500);
    }
  });
  navigator.serviceWorker.register('/sw.js').then(reg => {
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) worker.postMessage({ type: 'SKIP_WAITING' });
      });
    });
  }).catch(() => {});
}
(async () => {
  try { await ApiClient.get('/api/me'); $('#loginView').hidden = true; $('#appView').hidden = false; await load(); syncQueue(true); }
  catch (e) { $('#loginView').hidden = false; }
})();
