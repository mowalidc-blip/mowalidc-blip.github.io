'use strict';
/* واجهة سيستم الشحن — تنقل واضح، قفل مالي، مزامنة أوفلاين، ومصطلحات مصرية مهنية */
const $ = s => document.querySelector(s);
const $$ = (s, root) => Array.from((root || document).querySelectorAll(s));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PAGE_SIZE = 25;
const STATUSES = { new: 'جديد', withCourier: 'مع المندوب', delivered: 'تم التسليم', partial: 'تسليم جزئي', postponed: 'مؤجل', cancelled: 'لاغي', returned: 'مرتجع', evasion: 'تهرب عميل', lost: 'مفقود', damaged: 'تالف' };
const STATUS_REASONS = { no_answer: 'لا يرد', phone_off: 'هاتف مغلق', customer_postpone: 'تأجيل بطلب العميل', refused: 'رفض استلام', unclear_address: 'عنوان غير واضح', sender_request: 'بطلب من الراسل', customer_cancelled_followup: 'العميل ألغى أثناء المتابعة', attempts_exhausted: 'استنفاد محاولات التوصيل', other: 'أخرى' };
const RETURN_CONVERSION_REASONS = { sender_request: 'بطلب من الراسل', customer_cancelled_followup: 'العميل ألغى أثناء المتابعة', attempts_exhausted: 'استنفاد محاولات التوصيل', other: 'أخرى' };
const INCIDENT_BEARERS = { company: 'الشركة', courier: 'المندوب', source: 'المصدر' };
function reasonLabel(code) { return STATUS_REASONS[code] || ''; }
function reasonText(o) {
  if (!o || !o.status_reason_code) return '';
  return 'السبب: ' + reasonLabel(o.status_reason_code) + (o.status_reason_note ? ' — ' + o.status_reason_note : '');
}
const TRIP_STATUSES = { active: 'نشطة', awaiting_close: 'بانتظار التقفيلة', closed: 'مقفولة' };
const EVASION_STATUSES = { pending: 'بانتظار القرار', approved: 'معتمد', rejected: 'مرفوض' };
const ROLES = { manager: 'مدير', office: 'محاسب مكتب', warehouse: 'أمين مخزن', followup: 'متابعة', courier: 'مندوب' };
const ACTION_LABELS = {
  'user.create': 'إنشاء مستخدم', 'user.activate': 'تفعيل مستخدم', 'user.deactivate': 'تعطيل مستخدم', 'user.reset_password': 'إعادة تعيين كلمة المرور',
  'settings.update': 'تحديث الإعدادات', 'area.update': 'تحديث منطقة', 'order.create': 'إنشاء شحنة', 'order.import': 'استيراد شحنات', 'order.warehouse_receive': 'استلام طرد بالمخزن',
  'order.cod_edit': 'تعديل قيمة التحصيل', 'order.edit': 'تعديل شحنة', 'order.partial': 'تسجيل تسليم جزئي', 'order.status': 'تغيير حالة شحنة',
  'evasion.create': 'إنشاء طلب تهرب', 'evasion.decision': 'قرار تهرب', 'trip.create': 'إنشاء رحلة', 'trip.assign': 'إسناد شحنات لرحلة',
  'trip.request_close': 'طلب تقفيلة رحلة', 'trip.cancel_close_request': 'إلغاء طلب تقفيلة', 'trip.confirm_close': 'إغلاق رحلة نهائي',
  'trip.edit_closed': 'تعديل رحلة مقفولة', 'merchant.close_statement': 'إغلاق كشف راسل',
  'order.labels_print': 'طباعة بوليصات شحن', 'courier.scan_assign': 'إسناد بالاسكان لمندوب',
  'merchant.create': 'إنشاء راسل', 'merchant.update': 'تعديل بيانات راسل', 'merchant.settle': 'تسوية حساب راسل', 'merchant.payout': 'صرف مستحقات راسل',
  'sync.order_status': 'مزامنة حالة شحنة', 'sync.order_partial': 'مزامنة تسليم جزئي', 'sync.evasion_create': 'مزامنة طلب تهرب',
  'sync.order_create': 'مزامنة إنشاء شحنة', 'sync.warehouse_receive': 'مزامنة استلام مخزن', 'sync.trip_request_close': 'مزامنة طلب تقفيلة',
  'sync.exception_resolve': 'حسم استثناء مزامنة', 'backup.create': 'إنشاء نسخة احتياطية', 'backup.download': 'تنزيل نسخة احتياطية',
  'order.not_found': 'تعليم طرد غير موجود فعليًا', 'order.not_found_cleared': 'إلغاء علامة غير موجود بالمسح', 'order.custody_conflict': 'تعارض عهدة بالمخزن',
  'order.register_in_warehouse': 'تسجيل وجود طرد بالمخزن', 'parcel_shortage.recorded': 'تسجيل عجز طرد', 'parcel_shortage.resolved': 'حسم عجز طرد',
  'custody_transfer.requested': 'طلب نقل عهدة بالمسح', 'custody_transfer.approved': 'موافقة نقل عهدة', 'custody_transfer.rejected': 'رفض نقل عهدة',
  'warehouse_location.create': 'إضافة مكان مخزن', 'warehouse_location.update': 'تعديل مكان مخزن', 'courier.scan_assign_transfer': 'نقل عهدة بإسناد بالاسكان',
  'order.whatsapp_status_sent': 'فتح رسالة واتساب للإرسال', 'order.external_ref_link': 'ربط باركود شركة'
};
const ENTITY_LABELS = { order: 'شحنة', trip: 'رحلة', user: 'مستخدم', merchant: 'راسل', area: 'منطقة', evasion: 'طلب تهرب', settings: 'إعدادات', sync_exception: 'استثناء مزامنة', backup: 'نسخة احتياطية' };
const ROUTES = {
  dashboard: { title: 'لوحة اليوم', help: 'أهم أرقام اليوم والمهام التي تحتاج متابعة.', roles: ['manager', 'office'] },
  entry: { title: 'إدخال واستيراد', help: 'إضافة شحنة أو استيراد شيت بعد المعاينة.', roles: ['manager', 'office'], nav: false },
  orders: { title: 'الشحنات', help: 'البحث وسجل الحركات وطباعة البوليصات.', roles: ['manager', 'office'] },
  trips: { title: 'الرحلات', help: 'فتح رحلة مجمعة، إضافة الشحنات الجاهزة بالمخزن، سحب الإسناد، والتقفيلة التفصيلية.', roles: ['manager', 'office'], nav: false },
  couriers: { title: 'المناديب', help: 'لوحة متابعة يومية: عهدة كل مندوب وحالة تقفيلته وإسناد بالاسكان.', roles: ['manager', 'office'] },
  senders: { title: 'حسابات الرواسل', help: 'عرض كشف الحساب وتسويته وطباعته.', roles: ['manager', 'office'] },
  warehouse: { title: 'الفرز والمخزن', help: 'استلام الطرود الراجعة والمؤجلة وباقي الجزئي والبدائل.', roles: ['manager', 'office', 'warehouse'] },
  followup: { title: 'المتابعة', help: 'قرارات التهرب ومتابعة المؤجل والملغي.', roles: ['manager', 'followup'] },
  courier: { title: 'رحلتي', help: 'شحنات الرحلة الحالية وحالات التسليم.', roles: ['courier'] },
  settings: { title: 'الإعدادات والمستخدمون', help: 'البيانات الأساسية وإعدادات التشغيل وإدارة حسابات الفريق.', roles: ['manager', 'office'] }
};

let S = null;
let sessionActive = false;
let sessionExpired = false;
let currentRoute = 'dashboard';
let navStack = [];
let indexes = { merchants: new Map(), areas: new Map(), couriers: new Map(), trips: new Map(), orders: new Map(), tripByOrder: new Map(), attempts: new Map() };
let orderPage = 1;
let orderCursorStack = [null];
let orderNextCursor = null;
let orderTotal = 0;
let orderHasMore = false;
let whReturns = [];
let whIntake = [];
let whStored = [];
let whAlerts = null;
let warehouseSessionLocation = null;
let warehouseSessionLocationAt = 0;
let returnSessionCourierId = null;
let returnSessionGeneral = false;
let returnSessionAt = 0;
const WAREHOUSE_SESSION_IDLE_MS = 10 * 60 * 1000;
function activeWarehouseSessionLocation() {
  if (warehouseSessionLocation && Date.now() - warehouseSessionLocationAt > WAREHOUSE_SESSION_IDLE_MS) {
    warehouseSessionLocation = null;
    warehouseSessionLocationAt = 0;
    renderWarehouseLocationControls();
  }
  return warehouseSessionLocation;
}
function activeReturnSession() {
  if (returnSessionCourierId && Date.now() - returnSessionAt > WAREHOUSE_SESSION_IDLE_MS) {
    returnSessionCourierId = null;
    returnSessionAt = 0;
    renderWarehouseLocationControls();
    toast('انتهت جلسة الرجوع بعد 10 دقائق بلا نشاط؛ امسح كود المندوب من جديد.', true);
  }
  return { courierId: returnSessionCourierId, general: returnSessionGeneral };
}
let warehouseLookupResults = [];
let whReturnsCursor = null;
let whIntakeCursor = null;
let whReturnsTotal = 0;
let whIntakeTotal = 0;
let visibleRefreshPromise = null;
let followupData = null;
let hybridStatus = null;
let auditPage = 1;
let selectedOrders = new Set();
let lastPreview = null;
let lastStatement = null;
let importState = null;
let importPreviewSeq = 0;
let auditFetchSeq = 0;
let managedTripId = null;
let managedTripOrders = [];
let managedTripSections = [];
let readyOrders = [];
let readySelected = new Set();
let usersLoaded = false;
let usersFetching = false;
let usersLoadFailed = false;
let followupTab = 'pending';
let warehouseFilter = 'all';
let courierRouteOrder = {};
let pendingSyncCount = 0;
let toastTimer = null;
let renderQueued = false;

try { courierRouteOrder = JSON.parse(localStorage.getItem('shippingCourierRouteOrder') || '{}') || {}; } catch (e) { courierRouteOrder = {}; }

function arabizeText(text) {
  const replacements = { SETTLED: 'مُسوّاة', withCourier: 'مع المندوب', awaiting_close: 'بانتظار التقفيلة', delivered: 'تم التسليم', partial: 'تسليم جزئي', postponed: 'مؤجل', returned: 'مرتجع', cancelled: 'لاغي', evasion: 'تهرب عميل', active: 'نشطة', closed: 'مقفولة', pending: 'بانتظار القرار', approved: 'معتمد', rejected: 'مرفوض', manager: 'مدير', office: 'محاسب مكتب', warehouse: 'أمين مخزن', followup: 'متابعة', courier: 'مندوب' };
  return String(text || '').replace(/\b(SETTLED|withCourier|awaiting_close|delivered|partial|postponed|returned|cancelled|evasion|active|closed|pending|approved|rejected|manager|office|warehouse|followup|courier)\b/g, m => replacements[m] || m);
}
function toast(msg, bad) {
  const t = $('#toast');
  if (!t) return;
  t.textContent = arabizeText(msg);
  t.className = 'toast show' + (bad ? ' bad' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 4200);
}
function numVal(v) { return window.ShippingCalc ? ShippingCalc.num(v) : Number(v) || 0; }
function moneyText(n) {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return new Intl.NumberFormat('ar-EG-u-nu-latn', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v) + ' جنيه';
}
function moneyHtml(n) {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return '<span class="amount" dir="ltr">' + esc(new Intl.NumberFormat('ar-EG-u-nu-latn', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v)) + '</span> جنيه';
}
function numHtml(n) { return '<span class="num" dir="ltr">' + esc(n) + '</span>'; }
function codeHtml(code) { return '<span class="code-num" dir="ltr">' + esc(code || '—') + '</span>'; }
function phoneHtml(phone) { return phone ? '<span class="phone-num" dir="ltr">' + esc(phone) + '</span>' : '—'; }
function parseDateValue(value) {
  if (!value) return null;
  if (value instanceof Date) return isNaN(value) ? null : value;
  const s = String(value).trim();
  if (!s) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') + 'Z' : s;
  const d = new Date(normalized);
  return isNaN(d) ? null : d;
}
function fmtDate(value) {
  const d = parseDateValue(value);
  if (!d) return '—';
  return new Intl.DateTimeFormat('ar-EG-u-nu-latn', { timeZone: 'Africa/Cairo', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(d);
}
function cairoDateKey(value) {
  const d = parseDateValue(value);
  if (!d) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function todayKey() { return cairoDateKey(new Date()); }
function normalizePhone(raw) { return window.ShippingCalc ? ShippingCalc.normalizePhone(raw) : String(raw || '').replace(/\D/g, ''); }
function isValidEgyptPhone(raw) {
  return /^01[0125]\d{8}$/.test(normalizePhone(raw));
}
function phoneMessage(raw, required) {
  const value = String(raw || '').trim();
  if (!value) return required ? 'رقم الهاتف مطلوب.' : '';
  return isValidEgyptPhone(value) ? 'رقم هاتف صحيح.' : 'اكتب رقم هاتف مصري من 11 رقمًا يبدأ بـ 010 أو 011 أو 012 أو 015.';
}
function statusBadge(status) {
  const label = STATUSES[status] || 'حالة غير معروفة';
  return '<span class="badge badge-' + esc(status || 'neutral') + '">' + esc(label) + '</span>';
}
function tripBadge(status) { return '<span class="badge badge-' + esc(status || 'neutral') + '">' + esc(TRIP_STATUSES[status] || 'حالة رحلة غير معروفة') + '</span>'; }
function evasionBadge(status) { return '<span class="badge badge-' + esc(status || 'neutral') + '">' + esc(EVASION_STATUSES[status] || 'حالة غير معروفة') + '</span>'; }
function roleBadge(role) { return '<span class="badge badge-role">' + esc(ROLES[role] || 'دور غير معروف') + '</span>'; }
function actionLabel(action) {
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  const tokens = { order: 'شحنة', trip: 'رحلة', user: 'مستخدم', merchant: 'راسل', evasion: 'تهرب', sync: 'مزامنة', create: 'إنشاء', update: 'تحديث', status: 'حالة', close: 'إغلاق', warehouse: 'مخزن', receive: 'استلام', decision: 'قرار', backup: 'نسخة احتياطية', download: 'تنزيل' };
  const translated = String(action || '').split(/[._]/).map(x => tokens[x] || '').filter(Boolean).join(' ');
  return translated || 'حركة مسجلة';
}
function entityLabel(entity) { return ENTITY_LABELS[entity] || 'سجل'; }
function emptyState(title, text, actionHtml) {
  return '<div class="empty"><strong>' + esc(title) + '</strong><span>' + esc(text) + '</span>' + (actionHtml ? '<div class="card-actions">' + actionHtml + '</div>' : '') + '</div>';
}
/* حالات القوائم: التحميل ليس فراغًا، والخطأ ليس «لا توجد بيانات». كل قائمة تعلن حالتها. */
const listStates = {};
function setListState(key, status, error) {
  listStates[key] = { status, error: error ? String(error.message || error) : '' };
}
function listState(key) { return listStates[key] || { status: 'ready', error: '' }; }
function loadingState(text) {
  return '<div class="empty" role="status" aria-busy="true"><strong>' + esc(text || 'جاري التحميل…') + '</strong><span>لحظات وتظهر البيانات.</span></div>';
}
function errorState(key, title) {
  const st = listState(key);
  return '<div class="empty" role="alert"><strong>' + esc(title || 'تعذر التحميل') + '</strong><span>' + esc(st.error || 'حدث خطأ أثناء الاتصال بالخادم.') + '</span><div class="card-actions"><button type="button" data-retry-list="' + esc(key) + '">إعادة المحاولة</button></div></div>';
}
function listGuardHtml(key, loadingText, errorTitle) {
  const st = listState(key);
  if (st.status === 'loading') return loadingState(loadingText);
  if (st.status === 'error') return errorState(key, errorTitle);
  return '';
}
document.addEventListener('click', e => {
  const b = e.target.closest && e.target.closest('[data-retry-list]');
  if (!b) return;
  const key = b.dataset.retryList;
  setListState(key, 'loading');
  if (key === 'statement') { statement(null, null); return; }
  renderRouteSections(currentRoute);
  loadRouteData(currentRoute).then(() => renderRouteSections(currentRoute));
});
function internationalPhone(phone) {
  const p = normalizePhone(phone);
  if (/^01[0125]\d{8}$/.test(p)) return '20' + p.slice(1);
  if (/^20\d{10}$/.test(p)) return p;
  return '';
}
function contactLinks(order, opts) {
  opts = opts || {};
  const phone = normalizePhone(order && order.phone);
  const intl = internationalPhone(phone);
  const mapQuery = opts.lat != null && opts.lng != null ? (opts.lat + ',' + opts.lng) : [order && order.address, order && areaName(order), 'مصر'].filter(Boolean).join(' ');
  const mapUrl = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(mapQuery || 'مصر');
  return '<div class="' + (opts.className || 'card-actions') + '">' +
    (phone ? '<a class="linkbtn" href="tel:+' + esc(intl || phone) + '">اتصال</a>' : '<span class="linkbtn" aria-disabled="true">لا هاتف</span>') +
    (intl ? '<a class="linkbtn" target="_blank" rel="noopener" href="https://wa.me/' + esc(intl) + '">واتساب</a>' : '<span class="linkbtn" aria-disabled="true">لا واتساب</span>') +
    '<a class="linkbtn" target="_blank" rel="noopener" href="' + esc(mapUrl) + '">الخريطة</a></div>';
}

let activeRequests = 0;
function updateGlobalProgress() {
  const el = $('#globalProgress');
  if (el) el.classList.toggle('show', activeRequests > 0);
}
const ApiClient = {
  async call(path, opts) {
    opts = opts || {};
    const method = opts.method || 'GET';
    const retryable = method === 'GET' || path.startsWith('/api/sync/');
    let lastErr = null;
    activeRequests++; updateGlobalProgress();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 20000);
        try {
          const res = await fetch(path, { method, signal: ctrl.signal, headers: { 'Content-Type': 'application/json', 'X-Client-Online': navigator.onLine ? '1' : '0' }, credentials: 'same-origin', body: opts.body ? JSON.stringify(opts.body) : undefined });
          clearTimeout(timer);
          let data = {}; try { data = await res.json(); } catch (e) {}
          if (res.ok && data.ok !== false) return data;
          const err = new Error(data.error || ('حدث خطأ أثناء الاتصال بالخادم.'));
          err.status = res.status;
          /* 401 عابر واحد لا يعني انتهاء الجلسة: أعد المحاولة بعد ثانية، ولا تُظهر الدخول إلا إن استمر. */
          if (res.status === 401 && path !== '/api/login') {
            if (attempt === 0) { lastErr = err; await new Promise(r => setTimeout(r, 1000)); continue; }
            /* حالة المزامنة ليست دليلًا على انتهاء جلسة المستخدم؛ لا تُظهر إعادة الدخول بسببها أبدًا. */
            if (sessionActive && path !== '/api/hybrid/status') handleSessionExpired();
          }
          if (retryable && [502, 503, 504].includes(res.status) && attempt === 0) { lastErr = err; await new Promise(r => setTimeout(r, 800)); continue; }
          throw err;
        } catch (e) {
          clearTimeout(timer);
          lastErr = e.name === 'AbortError' ? new Error('انتهت مهلة الاتصال. تحقق من الإنترنت وحاول مرة أخرى.') : e;
          if (retryable && attempt === 0 && !e.status) { await new Promise(r => setTimeout(r, 800)); continue; }
          throw lastErr;
        }
      }
      throw lastErr;
    } finally {
      activeRequests = Math.max(0, activeRequests - 1); updateGlobalProgress();
    }
  },
  get(p) { return this.call(p); },
  post(p, body) { return this.call(p, { method: 'POST', body: body || {} }); },
  put(p, body) { return this.call(p, { method: 'PUT', body: body || {} }); },
  delete(p) { return this.call(p, { method: 'DELETE' }); }
};

async function withButtonLock(btn, fn, opts) {
  opts = opts || {};
  if (!btn || btn.disabled || btn.dataset.locked === '1') return null;
  const original = btn.innerHTML;
  btn.dataset.locked = '1';
  btn.disabled = true;
  btn.classList.add('loading');
  btn.setAttribute('aria-busy', 'true');
  btn.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>' + esc(opts.loadingText || 'جاري التنفيذ…') + '</span>';
  try {
    return await fn();
  } finally {
    /* إعادة التفعيل دائمًا بعد النجاح أو الفشل: زر «جاري التنفيذ» العالق كان يوقف العمل. */
    btn.classList.remove('loading');
    btn.removeAttribute('aria-busy');
    btn.innerHTML = original;
    delete btn.dataset.locked;
    btn.disabled = false;
  }
}
function submitButton(form) { return form ? form.querySelector('button[type="submit"],button:not([type])') : null; }

function showModal(opts) {
  return new Promise(resolve => {
    const root = $('#modalRoot');
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = '<div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="modalTitle">' +
      '<h2 id="modalTitle">' + esc(opts.title || 'تأكيد') + '</h2>' +
      '<div class="modal-body">' + (opts.bodyHtml || '') + '</div>' +
      '<div class="form-error" data-modal-error hidden></div>' +
      '<div class="modal-actions"><button type="button" data-modal-cancel>' + esc(opts.cancelText || 'رجوع') + '</button>' +
      '<button type="button" data-modal-confirm class="' + (opts.danger ? 'danger' : 'primary') + '">' + esc(opts.confirmText || 'تأكيد') + '</button></div></div>';
    root.appendChild(overlay);
    const confirmBtn = overlay.querySelector('[data-modal-confirm]');
    const cancelBtn = overlay.querySelector('[data-modal-cancel]');
    const errorBox = overlay.querySelector('[data-modal-error]');
    const previousFocus = document.activeElement;
    function close(value) {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      if (previousFocus && previousFocus.focus) previousFocus.focus();
      resolve(value);
    }
    function onKey(e) { if (e.key === 'Escape') close(null); }
    document.addEventListener('keydown', onKey);
    cancelBtn.onclick = () => close(null);
    overlay.addEventListener('mousedown', e => { if (e.target === overlay) close(null); });
    confirmBtn.onclick = async () => {
      const values = {};
      $$('input,select,textarea', overlay).forEach(el => {
        if (!el.name) return;
        if (el.type === 'radio' && !el.checked) return;
        values[el.name] = el.type === 'checkbox' ? el.checked : el.value;
      });
      if (opts.validate) {
        const err = opts.validate(values, overlay);
        if (err) { errorBox.textContent = err; errorBox.hidden = false; return; }
      }
      errorBox.hidden = true;
      if (!opts.onConfirm) return close(values);
      try {
        await withButtonLock(confirmBtn, async () => { await opts.onConfirm(values, overlay); }, { loadingText: opts.loadingText || 'جاري التنفيذ…' });
        close(values);
      } catch (e) {
        errorBox.textContent = e.message || 'تعذر تنفيذ الإجراء.';
        errorBox.hidden = false;
      }
    };
    if (opts.confirmDisabled) confirmBtn.disabled = true;
    if (opts.onOpen) opts.onOpen(overlay, confirmBtn);
    const first = overlay.querySelector('input,select,textarea') || cancelBtn;
    setTimeout(() => first.focus(), 30);
  });
}
function confirmAction(title, bodyHtml, confirmText, onConfirm, opts) {
  opts = opts || {};
  return showModal({ title, bodyHtml, confirmText, danger: !!opts.danger, fieldsHtml: opts.fieldsHtml, validate: opts.validate, onConfirm, loadingText: opts.loadingText, onOpen: opts.onOpen, confirmDisabled: opts.confirmDisabled });
}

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
  async remove(store, key) { const db = await this.open(); return new Promise((res, rej) => { const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).delete(key); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); }
};

function newEvent(action, order, payload, tripId, tripCourierId) {
  const link = order ? (order.current_trip || tripOf(order.id) || {}) : {};
  return {
    event_id: crypto.randomUUID(), action,
    order_id: order ? order.id : null,
    trip_id: tripId || link.trip_id || link.id || (payload && payload.trip_id) || null,
    trip_courier_id: tripCourierId || link.trip_courier_id || (payload && payload.trip_courier_id) || null,
    base_version: order ? (order.version || 1) : null,
    payload: payload || {}, client_created_at: new Date().toISOString()
  };
}
async function refreshPendingCount() {
  try { pendingSyncCount = (await IDB.all('outbox')).length + (await IDB.all('photos')).length; } catch (e) { toast('تعذر قراءة حركات المزامنة المحفوظة على الجهاز: ' + e.message, true); }
  updateSyncBadge(pendingSyncCount);
  return pendingSyncCount;
}
async function queueEvent(ev) {
  await IDB.put('outbox', ev);
  await refreshPendingCount();
  if (navigator.onLine && !sessionExpired) await syncQueue(true);
}
let mirrorErrorShown = false;
async function saveMirror() { if (S) await IDB.put('cache', { key: 'bootstrap', data: S, saved_at: new Date().toISOString() }).catch(e => { if (!mirrorErrorShown) { mirrorErrorShown = true; toast('تعذر حفظ نسخة البيانات على الجهاز: ' + e.message, true); } }); }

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

async function syncQueue(silent, opts) {
  opts = opts || {};
  if (sessionExpired) { await refreshPendingCount(); if (!silent) toast('انتهت الجلسة. سجل الدخول لاستئناف المزامنة.', true); return { done: 0, exceptions: 0, pending: pendingSyncCount }; }
  let photos = [], events = [];
  try { photos = await IDB.all('photos'); events = await IDB.all('outbox'); } catch (e) {}
  pendingSyncCount = photos.length + events.length;
  updateSyncBadge(pendingSyncCount);
  if (!photos.length && !events.length) { if (!silent) toast('لا توجد عناصر معلقة للمزامنة.'); return { done: 0, exceptions: 0, pending: 0 }; }
  if (!navigator.onLine) { if (!silent) toast('غير متصل. العناصر محفوظة على الجهاز وستُزامن عند عودة الاتصال.', true); return { done: 0, exceptions: 0, pending: pendingSyncCount }; }
  try {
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
    await refreshPendingCount();
    if (done || exceptions) { toast('اكتملت المزامنة: ' + done + ' حركة' + (exceptions ? '، و' + exceptions + ' استثناء يحتاج مراجعة المكتب' : '') + '.'); if (!opts.skipLoad) await load(); }
    else if (!silent) toast('تعذرت المزامنة. العناصر ما زالت محفوظة على الجهاز.', true);
    return { done, exceptions, pending: pendingSyncCount };
  } catch (e) {
    await refreshPendingCount();
    if (e.status === 401) handleSessionExpired();
    else if (!silent) toast('تعذرت المزامنة. العناصر محفوظة على الجهاز: ' + e.message, true);
    return { done: 0, exceptions: 0, pending: pendingSyncCount };
  }
}
function updateSyncBadge(pending) {
  const b = $('#syncBadge'); if (!b) return;
  pending = Number(pending) || 0;
  if (sessionExpired) b.textContent = pending ? 'انتهت الجلسة — ' + pending + ' حركة محفوظة' : 'انتهت الجلسة — سجل الدخول للمتابعة';
  else b.textContent = navigator.onLine ? ('متصل' + (pending ? ' — ' + pending + ' حركة بانتظار المزامنة' : ' — لا حركات معلقة')) : ('غير متصل' + (pending ? ' — ' + pending + ' حركة محفوظة على الجهاز' : ''));
  b.className = 'sync-badge' + (pending ? ' pending' : '') + (!navigator.onLine ? ' offline' : '');
}
window.addEventListener('online', () => { updateSyncBadge(pendingSyncCount); refreshActionStates(); syncQueue(true).then(() => refreshLiveData('online')); });
window.addEventListener('offline', () => { updateSyncBadge(pendingSyncCount); refreshActionStates(); });

function normalizeBoot(b) {
  return { ...b, orders: [], trips: [], trip_orders: [], courierTrips: [], evasion_requests: [], users: [], audit: [], sync_exceptions: [], awaitingTrips: [] };
}
async function fetchOrdersPage(reset) {
  if (reset) orderCursorStack = [null];
  const cursor = orderCursorStack[orderCursorStack.length - 1];
  const params = new URLSearchParams({ limit: '50' });
  const q = ($('#orderSearch') && $('#orderSearch').value || '').trim();
  if (q) params.set('q', q);
  const f = $('#statusFilter') && $('#statusFilter').value;
  if (f) params.set('status', f);
  const sender = $('#senderFilter') && $('#senderFilter').value;
  if (sender) params.set('merchant_id', sender);
  const area = $('#areaFilter') && $('#areaFilter').value;
  if (area) params.set('area_id', area);
  if ($('#warehousePendingFilter') && $('#warehousePendingFilter').checked) params.set('warehouse_pending', '1');
  if ($('#needsReviewFilter') && $('#needsReviewFilter').checked) params.set('needs_review', '1');
  const custody = $('#custodyFilter') && $('#custodyFilter').value;
  if (custody) params.set('custody_status', custody);
  if ($('#archiveFilter') && $('#archiveFilter').checked) params.set('archive', '1');
  if (cursor) params.set('cursor', cursor);
  const r = await ApiClient.get('/api/orders?' + params.toString());
  S.orders = r.orders || [];
  orderTotal = r.total || 0;
  orderHasMore = !!r.has_more;
  orderNextCursor = r.next_cursor;
  rebuildIndexes();
}
async function fetchTrips() {
  const status = ($('#tripStatusFilter') && $('#tripStatusFilter').value) || '';
  const r = await ApiClient.get('/api/trips?limit=100' + (status ? '&status=' + encodeURIComponent(status) : ''));
  S.trips = r.trips || [];
  S.pending_custody = r.pending_custody || [];
  rebuildIndexes();
}
function routeListKeys(route) {
  const keysByRoute = { dashboard: ['dashboard'], orders: ['orders', 'exceptions', 'audit'], trips: ['trips'], couriers: ['couriers'], warehouse: ['warehouse'], followup: ['followup'], courier: ['courier'], settings: ['users'] };
  return keysByRoute[route] || [];
}
function beginRouteLoad(route) {
  const keys = routeListKeys(route);
  if (navigator.onLine && !sessionExpired) keys.forEach(k => setListState(k, 'loading'));
  if (S && route === currentRoute) renderRouteSections(route);
  return keys;
}
async function loadRouteData(route, opts) {
  opts = opts || {};
  if (!S || !navigator.onLine || sessionExpired) return;
  /* التحديث الهادئ (دوري/SSE): يجلب بيانات قاعدة البيانات دون وميض «جاري التحميل»
     ودون استبدال بيانات سليمة بحالة خطأ عند فشل عابر. */
  const keys = opts.quiet ? routeListKeys(route) : beginRouteLoad(route);
  try {
    await syncQueue(true, { skipLoad: true });
    if (!S || !navigator.onLine || sessionExpired) return;
    if (route === 'dashboard' && ['manager', 'office'].includes(S.user.role)) {
      const [t, a] = await Promise.all([
        ApiClient.get('/api/trips?status=awaiting_close&limit=4'),
        ApiClient.get('/api/audit?limit=6')
      ]);
      S.awaitingTrips = t.trips || [];
      S.audit = a.audit || [];
      loadHybridStatus();
    } else if (route === 'orders' && ['manager', 'office'].includes(S.user.role)) {
      await Promise.all([fetchOrdersPage(!opts.quiet), fetchTrips()]);
      const ex = await ApiClient.get('/api/sync/exceptions?limit=50');
      S.sync_exceptions = ex.sync_exceptions || [];
    } else if (route === 'trips' && ['manager', 'office'].includes(S.user.role)) {
      await fetchTrips();
      if (managedTripId) await fetchManagedTrip(managedTripId);
    } else if (route === 'couriers' && ['manager', 'office'].includes(S.user.role)) {
      const r = await ApiClient.get('/api/couriers/board');
      S.couriersBoard = r.couriers || [];
      S.couriersBoardDate = r.date || '';
    } else if (route === 'warehouse') {
      const [ret, intk, stored] = await Promise.all([
        ApiClient.get('/api/warehouse/queue?mode=returns&limit=50'),
        ApiClient.get('/api/warehouse/queue?mode=intake&limit=50'),
        ApiClient.get('/api/warehouse/queue?mode=in_warehouse&limit=100')
      ]);
      whReturns = ret.orders || []; whReturnsCursor = ret.next_cursor; whReturnsTotal = ret.total || whReturns.length;
      whIntake = intk.orders || []; whIntakeCursor = intk.next_cursor; whIntakeTotal = intk.total || whIntake.length;
      whStored = stored.orders || [];
      whAlerts = ret.alerts || intk.alerts || stored.alerts || null;
      S.orders = whReturns.concat(whIntake, whStored);
      rebuildIndexes();
    } else if (route === 'followup') {
      const r = await ApiClient.get('/api/followup?tab=' + encodeURIComponent(followupTab) + '&limit=50');
      followupData = { ...r, evasions: r.evasion_requests || [], orders: r.orders || [] };
      S.evasion_requests = followupData.evasions;
      S.orders = followupData.orders.length ? followupData.orders : followupData.evasions.map(e => e.order).filter(Boolean);
      rebuildIndexes();
    } else if (route === 'courier') {
      const r = await ApiClient.get('/api/courier/trip');
      S.courierTrips = r.trips || (r.trip ? [{ trip: r.trip, orders: r.orders || [], trip_orders: r.trip_orders || [] }] : []);
      S.courierSummary = r.summary || null;
      S.trips = S.courierTrips.map(t => t.trip);
      S.trip_orders = S.courierTrips.flatMap(t => t.trip_orders || []);
      S.orders = S.courierTrips.flatMap(t => t.orders || []);
      rebuildIndexes();
      await saveMirror();
      try { const tr = await ApiClient.get('/api/courier/transfer-requests'); S.transferRequests = tr; } catch (e) { S.transferRequests = null; }
    } else if (route === 'settings') {
      await fetchUsers();
    }
    keys.forEach(k => setListState(k, 'ready'));
  } catch (e) {
    if (e.status === 401) { keys.forEach(k => setListState(k, 'error', e)); handleSessionExpired(); }
    else if (!opts.quiet) { keys.forEach(k => setListState(k, 'error', e)); toast('تعذر تحميل البيانات: ' + e.message, true); }
    /* في التحديث الهادئ تبقى البيانات المعروضة كما هي؛ المحاولة التالية بعد الفاصل الدوري. */
  }
}
/* تحديث عدّادات البدء بعد عمليات لا تعيد تحميل التطبيق كله (مسح المخزن المتتابع). */
let bootErrorShown = false;
async function refreshBootCounters() {
  try {
    const boot = await ApiClient.get('/api/boot');
    if (S) { S.counts = boot.counts; S.daily = boot.daily; }
    bootErrorShown = false;
  } catch (e) {
    if (e.status === 401) handleSessionExpired();
    else if (!bootErrorShown) { bootErrorShown = true; toast('تعذر تحديث عدّادات الشاشة: ' + e.message, true); }
  }
}
async function loadHybridStatus() {
  try {
    hybridStatus = await ApiClient.get('/api/hybrid/status');
    renderHybridBadge();
  } catch (e) {
    if (e.status === 401) handleSessionExpired();
    hybridStatus = { configured: false, role: 'unknown', error: e.message };
    renderHybridBadge();
  }
}
function renderHybridBadge() {
  const b = $('#hybridBadge');
  const btn = $('#hybridSyncBtn');
  if (!b) return;
  if (S && S.database === 'postgres') { b.textContent = 'تشغيل سحابي — قاعدة مركزية'; if (btn) btn.hidden = true; return; }
  if (hybridStatus && hybridStatus.role === 'unknown') { b.textContent = 'تعذر فحص حالة الربط: ' + (hybridStatus.error || 'خطأ شبكة'); if (btn) btn.hidden = true; return; }
  if (!hybridStatus || !hybridStatus.configured) { b.textContent = 'تشغيل محلي على جهاز المكتب'; if (btn) btn.hidden = true; return; }
  if (btn) btn.hidden = false;
  b.textContent = 'آخر مزامنة: ' + (hybridStatus.last_sync_at ? fmtDate(hybridStatus.last_sync_at) : 'لم تتم بعد') + ' — حركات معلقة: ' + (hybridStatus.pending || 0) + (hybridStatus.last_error ? ' — خطأ: ' + hybridStatus.last_error : '');
}
/* صحة البيانات لا تعتمد على SSE أبدًا: SSE تنبيه بوجود جديد فقط، والبيانات
   تُجلب دائمًا من قاعدة البيانات عبر API. كل شاشة تشغيلية تحصل على احتياطي
   تحديث دوري كل 20 ثانية أثناء ظهورها، وتحديث فوري عند رجوع المستخدم إليها
   (visibility/focus/pageshow في refreshOnVisible). لا توزيع أحداث بين نسخ
   الخادم الآن؛ حدث وقع على عامل آخر يظهر خلال الفاصل الدوري كحد أقصى. */
const LIVE_REFRESH_INTERVAL_MS = 20000;
const LIVE_REFRESH_ROUTES = new Set(['dashboard', 'orders', 'trips', 'couriers', 'warehouse', 'followup', 'courier']);
let liveRefreshTimer = null;
let liveRefreshPromise = null;
let liveRefreshQueued = false;
async function refreshLiveData(source) {
  if (!S || !sessionActive || sessionExpired || !navigator.onLine || document.visibilityState === 'hidden') return null;
  const route = currentRoute;
  if (!LIVE_REFRESH_ROUTES.has(route)) return null;
  if (liveRefreshPromise) { liveRefreshQueued = true; return liveRefreshPromise; }
  /* لا نزاحم عملية جارية (مسح/حفظ): نتخطى هذه الدورة والدورة التالية تحدّث. */
  if (source === 'interval' && activeRequests > 0) return null;
  liveRefreshPromise = (async () => {
    await refreshBootCounters();
    await loadRouteData(route, { quiet: true });
    if (currentRoute !== route || !S || sessionExpired) return;
    if (route === 'courier' && document.querySelector('.evasion-form:not([hidden])')) {
      /* نموذج تهرب مفتوح: حدّث طلبات النقل فقط حتى لا يضيع وصف المكان أو الصورة المختارة. */
      renderCourierTransferRequests();
      refreshActionStates();
      return;
    }
    renderRouteSections(route);
  })().catch(() => {}).finally(() => {
    liveRefreshPromise = null;
    if (liveRefreshQueued) { liveRefreshQueued = false; refreshLiveData('queued'); }
  });
  return liveRefreshPromise;
}
function startLiveRefresh() {
  if (liveRefreshTimer) return;
  liveRefreshTimer = setInterval(() => { refreshLiveData('interval'); }, LIVE_REFRESH_INTERVAL_MS);
}
let localEvents = null;
let localEventsTimer = null;
function startLocalEvents() {
  if (localEvents || !S || !S.events_enabled || typeof EventSource === 'undefined') return;
  if (!['manager', 'office', 'warehouse', 'followup'].includes(S.user.role)) return;
  try {
    localEvents = new EventSource('/api/events');
    localEvents.onopen = () => { localEvents._errShown = false; };
    localEvents.onmessage = e => {
      let msg = {};
      try { msg = JSON.parse(e.data || '{}'); } catch (err) { return; }
      if (!String(msg.type || '').startsWith('warehouse.')) return;
      clearTimeout(localEventsTimer);
      localEventsTimer = setTimeout(() => { refreshLiveData('sse'); }, 250);
    };
    localEvents.onerror = () => { if (!localEvents._errShown) { localEvents._errShown = true; toast('انقطع بث الإشعارات اللحظية؛ التحديث الدوري ما زال يعمل وستظهر البيانات الجديدة خلال ثوانٍ.', true); } };
  } catch (e) { localEvents = null; }
}
async function load() {
  try {
    const boot = await ApiClient.get('/api/boot');
    const prevOrders = S && S.user && S.user.role === 'courier' ? S.orders : null;
    const prevUsers = S && S.users && S.users.length ? S.users : null;
    S = normalizeBoot(boot);
    if (!allowedRoutes().includes(currentRoute)) currentRoute = routeFromHash() && allowedRoutes().includes(routeFromHash()) ? routeFromHash() : homeRoute();
    if (prevOrders) S.orders = prevOrders;
    if (prevUsers) S.users = prevUsers; else usersLoaded = false;
    sessionActive = true;
    await saveMirror();
  } catch (e) {
    if (e.status === 401) { handleSessionExpired(); if (S) { render(); return; } throw e; }
    const cached = await IDB.get('cache', 'bootstrap').catch(() => null);
    if (!cached) throw e;
    S = cached.data;
    if (!S.orders) S = normalizeBoot(S);
    toast('وضع عدم الاتصال: تُعرض بيانات آخر مزامنة محفوظة على الجهاز.', true);
  }
  beginRouteLoad(currentRoute);
  render({ skipFetch: true });
  await loadMerchantAreaPrices();
  await loadRouteData(currentRoute);
  renderRouteSections(currentRoute);
  refreshPendingCount();
  refreshActionStates();
  startLiveRefresh();
  startLocalEvents();
}
function handleSessionExpired() {
  if (!sessionActive) return;
  sessionExpired = true;
  refreshPendingCount().then(n => {
    const el = $('#reauthPending');
    if (el) el.textContent = n ? 'يوجد ' + n + ' حركة محفوظة على الجهاز وستُزامن بعد تسجيل الدخول.' : 'لا توجد حركات معلقة على الجهاز.';
  });
  const overlay = $('#reauthOverlay');
  if (overlay) {
    overlay.hidden = false;
    const userInput = overlay.querySelector('[name=username]');
    if (userInput && S && S.user) userInput.value = S.user.username || S.user.phone || '';
    const pw = overlay.querySelector('[name=password]');
    if (pw) setTimeout(() => pw.focus(), 30);
  }
  updateSyncBadge(pendingSyncCount);
  refreshActionStates();
}
function enterApp() {
  sessionActive = true;
  sessionExpired = false;
  const loginView = $('#loginView');
  const loginForm = $('#loginForm');
  if (loginForm) {
    loginForm.reset();
    $$('input', loginForm).forEach(i => { i.value = ''; });
  }
  if (loginView) loginView.remove();
  $('#appView').hidden = false;
  $('#reauthOverlay').hidden = true;
}
function showLoginError(msg) {
  const el = $('#loginError');
  if (el) { el.textContent = msg; el.hidden = false; }
}
function showReauthError(msg) {
  const el = $('#reauthError');
  if (el) { el.textContent = msg; el.hidden = false; }
}

function rebuildIndexes() {
  indexes = { merchants: new Map(), areas: new Map(), couriers: new Map(), trips: new Map(), orders: new Map(), tripByOrder: new Map(), attempts: new Map() };
  if (!S) return;
  (S.merchants || []).forEach(x => indexes.merchants.set(Number(x.id), x));
  (S.areas || []).forEach(x => indexes.areas.set(Number(x.id), x));
  (S.couriers || []).forEach(x => indexes.couriers.set(Number(x.id), x));
  (S.trips || []).forEach(x => indexes.trips.set(Number(x.id), x));
  (S.orders || []).forEach(x => indexes.orders.set(Number(x.id), x));
  (S.trip_orders || []).forEach(link => {
    if (link.result_status === 'transferred_out') return;
    indexes.attempts.set(Number(link.order_id), (indexes.attempts.get(Number(link.order_id)) || 0) + 1);
    const trip = indexes.trips.get(Number(link.trip_id));
    const section = trip && (trip.sections || []).find(s => Number(s.id) === Number(link.trip_courier_id));
    indexes.tripByOrder.set(Number(link.order_id), {
      id: Number(link.trip_id), trip_id: Number(link.trip_id), trip_courier_id: link.trip_courier_id || null,
      trip_code: trip ? trip.trip_code || '' : '', title: trip ? trip.title || '' : '',
      trip_status: trip ? trip.status : '', status: section ? section.status : (trip ? trip.status : ''),
      section_status: section ? section.status : '', courier_user_id: section ? section.courier_user_id : null,
      courier_name: section ? section.courier_name || '' : ''
    });
  });
}
function merchantName(id) { const m = indexes.merchants.get(Number(id)); return m ? m.name : '—'; }
function areaName(order) { return order && order.area ? order.area.name : '—'; }
function areaById(id) { return indexes.areas.get(Number(id)) || null; }
function tripOf(orderId) { return indexes.tripByOrder.get(Number(orderId)) || null; }
function tripTitle(t) { return t ? ((t.trip_code ? t.trip_code + ' — ' : '') + (t.title || ('رحلة ' + t.id))) : '—'; }
function sectionStatusLabel(s) { return TRIP_STATUSES[s] || s || '—'; }
function tripSectionOf(trip, sectionId) { return trip ? (trip.sections || []).find(s => Number(s.id) === Number(sectionId)) || null : null; }
function courierName(id) { const c = indexes.couriers.get(Number(id)); return c ? c.name : '—'; }
function orderById(id) { return indexes.orders.get(Number(id)) || null; }
function needsWarehouse(order) {
  if (!order || order.settled) return false;
  if (order.status === 'partial') return !order.warehouse_received || (order.is_exchange && !order.exchange_received);
  if (order.is_exchange && order.status === 'delivered') return !order.exchange_received;
  if (order.custody_status !== 'with_courier') return false;
  if (['returned', 'postponed', 'evasion', 'cancelled'].includes(order.status)) return !order.warehouse_received;
  const sectionStatus = order.section_status || (order.current_trip && order.current_trip.section_status) || '';
  return sectionStatus === 'awaiting_close' && !order.warehouse_received;
}
function canReceiveWarehouse() { return !!S && ['warehouse', 'manager'].includes(S.user.role); }
function warehouseCategory(order) {
  if (order.is_exchange && order.status === 'delivered' && !order.exchange_received) return 'exchange';
  if (order.status === 'partial') return 'partial';
  if (order.status === 'returned') return 'returned';
  if (order.status === 'postponed') return 'postponed';
  return 'other';
}
function homeRoute() {
  if (!S || !S.user) return 'dashboard';
  if (S.user.role === 'courier') return 'courier';
  if (S.user.role === 'followup') return 'followup';
  if (S.user.role === 'warehouse') return 'warehouse';
  return 'dashboard';
}
function allowedRoutes() {
  if (!S || !S.user) return [];
  return Object.keys(ROUTES).filter(r => ROUTES[r].roles.includes(S.user.role));
}
function routeFromHash() {
  const h = String(location.hash || '').replace('#', '');
  return ROUTES[h] ? h : '';
}
function renderTabs() {
  const nav = $('#mainTabs');
  if (!nav || !S) return;
  nav.innerHTML = allowedRoutes().filter(r => ROUTES[r].nav !== false).map(r => '<button type="button" class="main-tab' + (r === currentRoute ? ' active' : '') + '" data-route="' + r + '" aria-current="' + (r === currentRoute ? 'page' : 'false') + '">' + esc(ROUTES[r].title) + '</button>').join('');
  $$('[data-route]', nav).forEach(b => b.onclick = () => navigate(b.dataset.route));
}
function navigate(route, opts) {
  opts = opts || {};
  if (!allowedRoutes().includes(route)) route = homeRoute();
  if (route !== currentRoute && !opts.replace) navStack.push(currentRoute);
  currentRoute = route;
  if (location.hash !== '#' + route) history.pushState(null, '', '#' + route);
  showRoute(route);
  if (opts.focus) setTimeout(() => { const el = $(opts.focus); if (el) el.focus(); }, 40);
  if (opts.after) setTimeout(opts.after, 40);
}
function showRoute(route, opts) {
  opts = opts || {};
  currentRoute = route;
  Object.keys(ROUTES).forEach(r => { const el = $('#' + r + 'View'); if (el) el.hidden = r !== route; });
  const meta = ROUTES[route];
  $('#screenTitle').textContent = meta.title;
  $('#screenHelp').textContent = meta.help;
  const home = homeRoute();
  $('#breadcrumb').textContent = route === home ? 'أنت هنا: ' + meta.title : 'أنت هنا: ' + ROUTES[home].title + ' / ' + meta.title;
  $('#backBtn').disabled = route === home && !navStack.length;
  $('#backBtn').textContent = route === home ? 'الصفحة الرئيسية' : 'رجوع';
  renderTabs();
  if (!opts.skipFetch) beginRouteLoad(route);
  renderRouteSections(route);
  if (!opts.skipFetch) loadRouteData(route).then(() => renderRouteSections(route));
  if (!opts.keepScroll) window.scrollTo({ top: 0, behavior: 'smooth' });
}
function renderRouteSections(route) {
  if (!S) return;
  rebuildIndexes();
  renderEntryData();
  if (route === 'dashboard') renderDashboard();
  if (route === 'orders') { renderOrders(); renderExceptions(); renderAudit(); }
  if (route === 'trips') { renderTrips(); renderTripManage(); updateTripControls(); }
  if (route === 'couriers') renderCouriers();
  if (route === 'warehouse') renderWarehouse();
  if (route === 'followup') renderFollowup();
  if (route === 'courier') renderCourier();
  if (route === 'settings') {
    /* البيانات الأساسية للمكتب والمدير؛ إعدادات التشغيل والمستخدمون للمدير فقط. */
    const managerOnly = S.user.role === 'manager';
    const settingsCard = $('#settingsCard'); if (settingsCard) settingsCard.hidden = !managerOnly;
    const usersCard = $('#usersCard'); if (usersCard) usersCard.hidden = !managerOnly;
    renderUsers();
  }
  refreshActionStates();
}
window.addEventListener('hashchange', () => {
  const r = routeFromHash();
  if (r && allowedRoutes().includes(r) && r !== currentRoute) { navStack.push(currentRoute); showRoute(r); }
});
function refreshActionStates() {
  if (!S) return;
  const blocked = !navigator.onLine || sessionExpired;
  updateTripControls();
  updateStatementButtons();
  $$('[data-ev-approve],[data-ev-reject],[data-resolve-ex],[data-resolve-ex-courier],[data-editclosed]').forEach(b => { b.disabled = blocked; b.title = blocked ? 'هذا الإجراء يحتاج اتصالًا وجلسة نشطة.' : ''; });
}

function render(opts) {
  opts = opts || {};
  if (!S) return;
  rebuildIndexes();
  const u = S.user;
  $('#userLine').textContent = u.name + ' — ' + (ROLES[u.role] || 'مستخدم');
  if (!allowedRoutes().includes(currentRoute)) currentRoute = homeRoute();
  if (!opts.skipFetch) beginRouteLoad(currentRoute);
  showRoute(currentRoute, { keepScroll: true, skipFetch: true });
  if (!opts.skipFetch) loadRouteData(currentRoute).then(() => renderRouteSections(currentRoute));
  refreshPendingCount();
  refreshActionStates();
}
function scheduleRenderOrders() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderOrders(); });
}
let auditSearchTimer = null;
function scheduleRenderAudit() {
  clearTimeout(auditSearchTimer);
  auditSearchTimer = setTimeout(renderAudit, 180);
}

function dashboardData() {
  const c = S.counts || {};
  return {
    todayCount: c.orders_today || 0,
    awaitingTrips: S.awaitingTrips || [],
    awaitingCount: c.trips_awaiting_close || 0,
    activeCount: c.couriers_out != null ? c.couriers_out : (c.trips_active || 0),
    pendingCount: c.evasion_pending || 0,
    warehousePendingCount: c.warehouse_pending || 0,
    custody: { awaiting_pickup: c.awaiting_pickup || 0, warehouse_ready: c.warehouse_ready || 0, with_courier: c.with_courier || 0, warehouse_postponed: c.warehouse_postponed || 0, warehouse_return_final: c.warehouse_return_final || c.warehouse_return || 0, warehouse_return: c.warehouse_return_final || c.warehouse_return || 0, closed: c.closed || 0 },
    staleYellow: c.stale_yellow || 0,
    staleRed: c.stale_red || 0,
    needsReviewCount: c.needs_review || 0,
    returnOverdue: c.return_overdue || 0,
    shortages: c.intake_shortages || [],
    exceptionsOpen: c.sync_exceptions_open || 0
  };
}
function renderDashboard() {
  const box = $('#dashMetrics');
  if (!box || !S || !['manager', 'office'].includes(S.user.role)) return;
  const d = dashboardData();
  const metrics = [
    { label: 'شحنات اليوم', value: d.todayCount, note: 'بانتظار الاستلام من الرواسل: ' + (d.custody.awaiting_pickup || 0), route: 'orders', filter: 'new' },
    { label: 'مناديب بانتظار التقفيلة', value: d.awaitingCount, note: 'مناديب برة الآن: ' + d.activeCount, route: 'orders', warn: d.awaitingCount > 0, action: 'awaiting' },
    { label: 'عميل متهرب بانتظار قرار المتابعة', value: d.pendingCount, note: 'لا تُقفل التقفيلة قبل حسم هذه الطلبات', route: 'followup', warn: d.pendingCount > 0 },
    { label: 'طرود تنتظر استلام المخزن', value: d.warehousePendingCount, note: 'متأخرة أكثر من يوم: ' + d.staleYellow + ' — أكثر من يومين: ' + d.staleRed + ' — مرتجعات متأخرة: ' + d.returnOverdue, route: 'warehouse', warn: d.warehousePendingCount > 0 || d.staleRed > 0 || d.returnOverdue > 0 }
  ];
  box.innerHTML = metrics.map(m => '<button type="button" class="metric' + (m.warn ? ' warn-card' : '') + '" data-dash-route="' + m.route + '" data-dash-action="' + esc(m.action || '') + '" data-dash-filter="' + esc(m.filter || '') + '"><span class="metric-value">' + numHtml(m.value) + '</span><span class="metric-label">' + esc(m.label) + '</span><span class="metric-note">' + esc(m.note) + '</span></button>').join('');
  $$('[data-dash-route]', box).forEach(b => b.onclick = () => {
    if (b.dataset.dashAction === 'awaiting') return goAwaitingTrip();
    if (b.dataset.dashFilter) { $('#statusFilter').value = b.dataset.dashFilter; orderPage = 1; }
    navigate(b.dataset.dashRoute);
  });
  /* خطوات مرقمة حسب حركة الطرد: إدخال ← استلام مخزن ← إسناد ← تقفيلة ← كشف راسل. */
  const actions = [
    { step: 1, label: 'شحنة جديدة أو استيراد شيت', note: 'إدخال الشحنات من الرواسل', fn: () => navigate('entry', { focus: '#orderForm [name=customer_name]' }) },
    { step: 2, label: 'استلام بالمخزن', note: d.warehousePendingCount + ' طرد بانتظار الاستلام', fn: () => navigate('warehouse', { focus: '#scanCode' }) },
    { step: 3, label: 'إسناد للمناديب', note: 'بالاسكان من قسم المناديب', fn: () => navigate('couriers', { focus: '#scanAssignCode' }) },
    { step: 4, label: 'تقفيلة المناديب', note: d.awaitingCount + ' مندوب بانتظار المراجعة', fn: goAwaitingTrip },
    { step: 5, label: 'كشف حساب الراسل', note: 'عرض الكشف وتسويته بزر واحد', fn: () => navigate('senders', { focus: '#statementSender' }) }
  ];
  $('#quickActions').innerHTML = actions.map((a, i) => '<button type="button" class="quick-action" data-quick="' + i + '"><span class="step-num" aria-hidden="true">' + a.step + '</span><span>' + esc(a.label) + '<br><small>' + esc(a.note) + '</small></span><span aria-hidden="true">←</span></button>').join('');
  $$('[data-quick]').forEach(b => b.onclick = () => actions[Number(b.dataset.quick)].fn());
  const attention = [];
  d.awaitingTrips.slice(0, 4).forEach(t => attention.push('<div class="attention-row"><span>مندوب بانتظار التقفيلة: ' + esc(courierName(t.courier_user_id)) + '<br><small>منذ ' + esc(fmtDate(t.close_requested_at || t.created_at)) + '</small></span><button type="button" data-att-trip="' + t.id + '">مراجعة</button></div>'));
  attention.push('<div class="attention-row"><span>شحنات محتاجة مراجعة مبلغ: ' + numHtml(d.needsReviewCount || 0) + '<br><small>لا تُطبع ولا تُسند حتى يُكتب مبلغ التحصيل أو تُعلَّم مدفوعة مسبقًا.</small></span><button type="button" data-att-review="1">مراجعة</button></div>');
  if (d.pendingCount) attention.push('<div class="attention-row"><span>طلبات تهرب بانتظار القرار: ' + numHtml(d.pendingCount) + '<br><small>التقفيلة النهائية متوقفة حتى تُحسم.</small></span><button type="button" data-att-ev="1">قرار</button></div>');
  if (d.warehousePendingCount) attention.push('<div class="attention-row"><span>طرود بانتظار استلام المخزن: ' + numHtml(d.warehousePendingCount) + '<br><small>التقفيلة لا تكتمل قبل تسجيل الطرود المطلوبة.</small></span><button type="button" data-att-wh="1">استلام</button></div>');
  d.shortages.slice(0, 3).forEach(s => attention.push('<div class="attention-row"><span>نقص استلام من ' + esc(s.merchant_name) + ': متوقع ' + numHtml(s.expected_count) + ' واستُلم ' + numHtml(s.received_count) + '<br><small>قارن مع الشيت قبل بدء التوزيع.</small></span><button type="button" data-att-wh="1">فرز</button></div>'));
  if (d.staleRed || d.returnOverdue) attention.push('<div class="attention-row"><span>عهدة راكدة: أحمر ' + numHtml(d.staleRed) + ' — مرتجع متأخر عن 72 ساعة: ' + numHtml(d.returnOverdue) + '<br><small>شحنات لم تتحرك من مكانها منذ أكثر من 48 ساعة.</small></span><button type="button" data-att-wh="1">مراجعة</button></div>');
  if (d.exceptionsOpen) attention.push('<div class="attention-row"><span>استثناءات مزامنة مفتوحة: ' + numHtml(d.exceptionsOpen) + '<br><small>تحتاج قرار المكتب.</small></span><button type="button" data-att-ex="1">مراجعة</button></div>');
  const bootCounts = S.counts || {};
  if (bootCounts.not_found) attention.push('<div class="attention-row"><span>طرود معلّمة «مش لاقيه»: ' + numHtml(bootCounts.not_found) + '<br><small>ابحث عنها بالمخزن؛ أي مسح لها يلغي العلامة.</small></span><button type="button" data-att-wh="1">بحث بالمخزن</button></div>');
  if (bootCounts.custody_conflicts) attention.push('<div class="attention-row"><span>تعارضات عهدة على رف المشاكل: ' + numHtml(bootCounts.custody_conflicts) + '<br><small>طرود بالمخزن متسجلة على مناديب وتحتاج حسم المكتب.</small></span><button type="button" data-att-wh="1">حسم</button></div>');
  if (bootCounts.parcel_shortages) attention.push('<div class="attention-row"><span>عجز طرود مفتوح: ' + numHtml(bootCounts.parcel_shortages) + '<br><small>إسناد المناديب أصحاب العجز موقوف حتى الحسم.</small></span><button type="button" data-att-couriers="1">لوحة المناديب</button></div>');
  const dGuard = listGuardHtml('dashboard', 'جاري تحميل مهام اليوم…', 'تعذر تحميل مهام اليوم');
  $('#dashAttention').innerHTML = dGuard ? dGuard : attention.length ? attention.join('') : emptyState('لا توجد مهام عاجلة', 'لا مناديب بانتظار التقفيلة ولا طلبات تهرب معلقة ولا طرود مخزن ناقصة الآن.');
  $$('[data-att-trip]').forEach(b => b.onclick = () => { navigate('trips', { after: () => { $('#tripSelect').value = b.dataset.attTrip; showClosing($('#showClosing')); } }); });
  $$('[data-att-ev]').forEach(b => b.onclick = () => { followupTab = 'pending'; navigate('followup'); });
  $$('[data-att-wh]').forEach(b => b.onclick = () => navigate('warehouse'));
  $$('[data-att-couriers]').forEach(b => b.onclick = () => navigate('couriers'));
  $$('[data-att-review]').forEach(b => b.onclick = () => { const f = $('#needsReviewFilter'); if (f) f.checked = true; orderPage = 1; navigate('orders', { after: () => refetchOrders() }); });
  const audit = (S.audit || []).slice(0, 6);
  $('#recentActivity').innerHTML = dGuard ? dGuard : audit.length ? audit.map(a => '<div class="audit-row"><span>' + esc(actionLabel(a.action)) + (a.reference ? ' — ' + codeHtml(a.reference) : '') + '<br><small>' + esc(a.user_name || 'النظام') + ' — ' + esc(fmtDate(a.created_at)) + ' بتوقيت القاهرة</small></span></div>').join('') : emptyState('لا حركات بعد', 'ستظهر آخر الحركات هنا بعد بدء التشغيل.');
}
/* قسم المناديب: لوحة متابعة يومية من /api/couriers/board — العجز أحمر،
   والأزرار تعمل من نفس الشاشة دون التنقل بين الرحلات. */
function renderCouriers() {
  const table = $('#couriersTable');
  if (!table || !S || !['manager', 'office'].includes(S.user.role)) return;
  const guard = listGuardHtml('couriers', 'جاري تحميل المناديب…', 'تعذر تحميل لوحة المناديب');
  const openOnly = $('#couriersOpenOnly') && $('#couriersOpenOnly').checked;
  let list = S.couriersBoard || [];
  if (openOnly) list = list.filter(c => ['out', 'awaiting_close'].includes(c.closing_state));
  const countEl = $('#couriersCount');
  if (countEl) countEl.textContent = list.length ? 'المعروض ' + list.length + ' مندوب' + (S.couriersBoardDate ? ' — ' + S.couriersBoardDate : '') : '';
  const head = '<thead><tr><th>المندوب</th><th>خرج اليوم</th><th>اتسلم</th><th>مؤجل</th><th>مرتجع</th><th>لسه معاه</th><th>إنجاز</th><th>آخر نشاط</th><th>متوقع تحصيله</th><th>مسلم للخزنة</th><th>عجز/زيادة</th><th>عجز طرود</th><th>نقل معلّق</th><th>حالة التقفيلة</th><th>تنبيهات</th><th>إجراءات</th></tr></thead>';
  const body = list.length ? list.map(c => {
    const variance = c.shortage > 0 ? '<span class="neg">عجز ' + moneyHtml(c.shortage) + '</span>' : c.surplus > 0 ? 'زيادة ' + moneyHtml(c.surplus) : moneyHtml(0);
    const closing = esc(c.closing_label) + (c.closing_state === 'closed' ? '<br><small>بواسطة ' + esc(c.closed_by || '') + ' — ' + esc(fmtDate(c.closed_at)) + '</small>' : '');
    const alerts = (c.alerts || []).length ? c.alerts.map(a => '<span class="badge badge-red">' + esc(a.label) + '</span>').join(' ') : '—';
    const actions = (c.trip_id ? '<button type="button" data-courier-closing="' + c.courier_user_id + '">بدء تقفيلة</button> <button type="button" data-courier-sheet="' + c.courier_user_id + '">شيت خط سير</button> ' : '') + '<button type="button" data-courier-transfer="' + c.courier_user_id + '">نقل طرد</button> <button type="button" data-courier-code="' + c.courier_user_id + '">طباعة كود المسح</button>';
    return '<tr><td data-label="المندوب">' + esc(c.name) + '<br><small>كود المسح: <strong dir="ltr">' + esc(c.scan_code || ('C-' + c.courier_user_id)) + '</strong></small>' + (c.phone ? '<br><small>' + phoneHtml(c.phone) + '</small>' : '') + '</td>' +
      '<td data-label="خرج اليوم">' + numHtml(c.out_today) + '</td><td data-label="اتسلم">' + numHtml(c.delivered) + (c.partial ? '<br><small>جزئي ' + numHtml(c.partial) + '</small>' : '') + '</td>' +
      '<td data-label="مؤجل">' + numHtml(c.postponed) + '</td><td data-label="مرتجع">' + numHtml(c.returned) + '</td>' +
      '<td data-label="لسه معاه">' + numHtml(c.with_him) + (c.old_parcels ? '<br><small class="neg">منها ' + numHtml(c.old_parcels) + ' قديم</small>' : '') + '</td>' +
      '<td data-label="إنجاز">' + numHtml(c.progress_pct) + '%</td><td data-label="آخر نشاط">' + (c.last_activity_at ? esc(fmtDate(c.last_activity_at)) : '—') + '</td>' +
      '<td data-label="متوقع تحصيله">' + moneyHtml(c.expected_collected) + '</td><td data-label="مسلم للخزنة">' + moneyHtml(c.handed_to_treasury) + '</td>' +
      '<td data-label="عجز/زيادة">' + variance + '</td><td data-label="عجز طرود">' + ((c.parcel_shortages || []).length ? '<span class="neg">' + (c.parcel_shortages || []).map(s => codeHtml(s.code)).join('<br>') + '</span>' : '—') + '</td><td data-label="نقل معلّق">' + ((c.pending_transfers || []).length ? (c.pending_transfers || []).map(t => codeHtml(t.code) + ' ← ' + esc(t.to_courier_name) + '<br><button type="button" data-office-transfer="' + t.request_id + '">اعتماد مكتب</button>').join('<br>') : '—') + '</td><td data-label="حالة التقفيلة">' + closing + '</td><td data-label="تنبيهات">' + alerts + '</td>' +
      '<td data-label="إجراءات"><span class="card-actions">' + actions + '</span></td></tr>';
  }).join('') : '<tr><td colspan="16">' + emptyState('لا مناديب للعرض', openOnly ? 'لا مندوب لم يقفل بعد.' : 'لا مناديب مفعّلون بعد؛ أضف مندوبًا من الإعدادات والمستخدمين.') + '</td></tr>';
  const totals = list.reduce((t, c) => ({ expected: t.expected + numVal(c.expected_collected), handed: t.handed + numVal(c.handed_to_treasury), shortage: t.shortage + numVal(c.shortage), surplus: t.surplus + numVal(c.surplus) }), { expected: 0, handed: 0, shortage: 0, surplus: 0 });
  const footVariance = (totals.shortage > 0 ? '<span class="neg">عجز ' + moneyHtml(totals.shortage) + '</span>' : '') + (totals.shortage > 0 && totals.surplus > 0 ? ' — ' : '') + (totals.surplus > 0 ? 'زيادة ' + moneyHtml(totals.surplus) : '') || moneyHtml(0);
  const foot = list.length ? '<tfoot><tr><td data-label="الإجمالي"><strong>الإجمالي</strong></td><td colspan="7"></td><td data-label="متوقع تحصيله"><strong>' + moneyHtml(totals.expected) + '</strong></td><td data-label="مسلم للخزنة"><strong>' + moneyHtml(totals.handed) + '</strong></td><td data-label="عجز/زيادة">' + footVariance + '</td><td colspan="5"></td></tr></tfoot>' : '';
  table.innerHTML = head + '<tbody>' + (guard ? '<tr><td colspan="16">' + guard + '</td></tr>' : body) + '</tbody>' + foot;
  $$('[data-courier-code]', table).forEach(b => b.onclick = () => {
    const c = (S.couriersBoard || []).find(x => x.courier_user_id === Number(b.dataset.courierCode));
    if (!c) return;
    const code = c.scan_code || ('C-' + c.courier_user_id);
    printHtml('كود مسح مندوب — ' + c.name, '<div style="text-align:center">' + ShippingCalc.code128Svg(code, { height: 60 }) + '<h2 dir="ltr">' + esc(code) + '</h2><p>' + esc(c.name) + '</p><p>امسح هذا الكود لبدء جلسة إسناد لهذا المندوب.</p></div>');
  });
  $$('[data-courier-closing]', table).forEach(b => b.onclick = () => {
    const c = (S.couriersBoard || []).find(x => x.courier_user_id === Number(b.dataset.courierClosing));
    if (!c || !c.trip_id) return;
    navigate('trips', { after: async () => { await fetchTrips(); renderTrips(); $('#tripSelect').value = c.trip_id; renderEntryData(); if (c.trip_courier_id) $('#tripCourierSelect').value = c.trip_courier_id; showClosing($('#showClosing')); } });
  });
  $$('[data-courier-sheet]', table).forEach(b => b.onclick = () => courierRouteSheet(Number(b.dataset.courierSheet), b));
  $$('[data-courier-transfer]', table).forEach(b => b.onclick = () => transferParcelFlow(Number(b.dataset.courierTransfer)));
  $$('[data-office-transfer]', table).forEach(b => b.onclick = () => officeApproveTransferFlow(Number(b.dataset.officeTransfer), b));
}
async function officeApproveTransferFlow(requestId, btn) {
  await showModal({ title: 'اعتماد مكتب لنقل معلّق', bodyHtml: '<p>يُعتمد النقل بعد مكالمة مع المندوب المسلِّم، ويُسجل اعتمادك وسببه في سجل التدقيق.</p><label>سبب الاعتماد <input name="reason" required placeholder="مثال: كلمت المندوب ووافق"></label>', confirmText: 'اعتماد النقل', validate: v => !String(v.reason || '').trim() ? 'سبب الاعتماد مطلوب.' : '', onConfirm: async values => {
    await withButtonLock(btn, async () => {
      const r = await ApiClient.post('/api/courier/transfer-requests/' + requestId + '/office-approve', { reason: values.reason });
      toast('اعتمد المكتب نقل الشحنة ' + (r.code || '') + '.');
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري الاعتماد…' });
  } });
}
async function courierRouteSheet(courierId, btn) {
  const c = (S.couriersBoard || []).find(x => x.courier_user_id === courierId);
  if (!c || !c.trip_id) return toast('لا قسم نشط لهذا المندوب اليوم.', true);
  try {
    await withButtonLock(btn, async () => {
      const r = await ApiClient.get('/api/trips/' + c.trip_id + '/orders?trip_courier_id=' + c.trip_courier_id);
      const orders = r.orders || [];
      const rows = orders.map((o, i) => '<tr><td>' + numHtml(i + 1) + '</td><td>' + esc(o.code) + '</td><td>' + esc(o.customer_name) + '</td><td>' + esc(o.phone) + (o.phone2 ? ' / ' + esc(o.phone2) : '') + '</td><td>' + esc(areaName(o)) + '</td><td>' + esc(o.address || '') + '</td><td>' + numHtml(o.pieces_count || 1) + '</td><td>' + moneyHtml(o.cod_amount) + '</td><td>' + esc(STATUSES[o.status] || o.status) + '</td></tr>').join('');
      printHtml('شيت خط سير — ' + c.name, '<p>رحلة ' + numHtml(c.trip_id) + ' — عدد الشحنات: ' + numHtml(orders.length) + '</p><table><thead><tr><th>#</th><th>الكود</th><th>العميل</th><th>الهاتف</th><th>المنطقة</th><th>العنوان</th><th>قطع</th><th>التحصيل</th><th>الحالة</th></tr></thead><tbody>' + rows + '</tbody></table>');
    }, { loadingText: 'جاري تجهيز الشيت…' });
  } catch (e) { toast(e.message, true); }
}
async function transferParcelFlow(fromCourierId) {
  const courierOpts = (S.couriers || []).filter(c => c.id !== fromCourierId).map(c => '<option value="' + c.id + '">' + esc(c.name) + '</option>').join('');
  const body = '<label>كود الشحنة <input name="code" required placeholder="كود الطرد المراد نقله"></label>' +
    '<label>المندوب المستلم <select name="to_courier_user_id">' + courierOpts + '</select></label>' +
    '<label>ملاحظة <input name="note" placeholder="سبب النقل (اختياري)"></label>';
  await showModal({ title: 'نقل طرد بين مناديب', bodyHtml: body, confirmText: 'نقل الطرد', validate: v => !String(v.code || '').trim() ? 'اكتب كود الشحنة.' : (!v.to_courier_user_id ? 'اختر المندوب المستلم.' : ''), onConfirm: async values => {
    const found = await ApiClient.get('/api/orders?q=' + encodeURIComponent(values.code.trim()) + '&archive=1');
    const order = (found.orders || []).find(o => o.code === values.code.trim());
    if (!order) throw new Error('لا شحنة بهذا الكود: ' + values.code);
    await ApiClient.post('/api/orders/' + order.id + '/transfer-custody', { to_courier_user_id: Number(values.to_courier_user_id), note: values.note || '' });
    toast('نُقل الطرد ' + order.code + ' للمندوب المستلم.');
    await load();
  } });
}
function goAwaitingTrip() {
  const t = (S.awaitingTrips || [])[0] || (S.trips || []).find(x => x.status === 'awaiting_close');
  navigate('trips', { after: () => { if (t) { $('#tripSelect').value = t.id; showClosing($('#showClosing')); } } });
}

function preserveSelectValue(select, html) {
  if (!select) return;
  const old = select.value;
  select.innerHTML = html;
  if (old && Array.from(select.options).some(o => o.value === old)) select.value = old;
}
function renderEntryData() {
  if (!S || !['manager', 'office'].includes(S.user.role)) return;
  const returnModeLabel = mode => mode === 'free' ? 'مرتجع مجاني' : mode === 'charged' ? 'مرتجع بشحن' : 'مرتجع حسب العام';
  $('#sendersList').innerHTML = (S.merchants || []).map(m => '<li>' + esc(m.name) + (m.phone ? ' — ' + phoneHtml(m.phone) : '') + (m.opening_balance !== undefined ? '<br><small>رصيد افتتاحي: ' + moneyHtml(m.opening_balance) + '</small>' : '') + '<br><small>' + returnModeLabel(m.return_charge_mode) + (m.display_name ? ' — بوليصة: ' + esc(m.display_name) : '') + (m.hide_sender_name ? ' — الاسم مخفي من البوليصة' : '') + (m.max_attempts ? ' — أقصى محاولات: ' + numHtml(m.max_attempts) : '') + '</small> <button type="button" data-edit-merchant="' + m.id + '">تعديل</button></li>').join('') || '<li>لا رواسل بعد. أضف أول راسل من النموذج.</li>';
  $$('[data-edit-merchant]').forEach(b => b.onclick = () => merchantEditFlow(Number(b.dataset.editMerchant)));
  $('#couriersList').innerHTML = (S.couriers || []).map(c => '<li>' + esc(c.name) + (c.phone ? ' — ' + phoneHtml(c.phone) : '') + '</li>').join('') || '<li>لا مناديب مفعّلون.</li>';
  $('#areasList').innerHTML = (S.areas || []).map(a => '<li>' + esc(a.name) + '<br><small>مندوب: ' + moneyHtml(a.courier_fee_base) + ' — شركة: ' + moneyHtml(a.company_profit_base) + (a.governorate ? ' — المحافظة: ' + esc(a.governorate) : '') + (a.sort_code ? ' — كود الفرز: ' + esc(a.sort_code) : '') + '</small> <button type="button" data-edit-area="' + a.id + '">تعديل</button></li>').join('') || '<li>لا مناطق بعد.</li>';
  $$('[data-edit-area]').forEach(b => b.onclick = () => areaEditFlow(Number(b.dataset.editArea)));
  const merchantOptions = (S.merchants || []).filter(m => Number(m.active === undefined ? 1 : m.active) !== 0).map(m => '<option value="' + m.id + '">' + esc(m.name) + '</option>').join('');
  const areaOptions = (S.areas || []).map(a => '<option value="' + a.id + '">' + esc(a.name) + '</option>').join('');
  preserveSelectValue(document.querySelector('#orderForm [name=merchant_id]'), merchantOptions);
  preserveSelectValue(document.querySelector('#orderForm [name=area_id]'), areaOptions);
  preserveSelectValue(document.querySelector('#priceForm [name=merchant_id]'), merchantOptions);
  preserveSelectValue(document.querySelector('#priceForm [name=area_id]'), areaOptions);
  preserveSelectValue(document.querySelector('#locationForm [name=merchant_id]'), '<option value="">بلا راسل</option>' + merchantOptions);
  preserveSelectValue(document.querySelector('#locationForm [name=area_id]'), '<option value="">بلا منطقة</option>' + areaOptions);
  const locationsList = $('#locationsList');
  if (locationsList) {
    const kindLabels = { general: 'عام', sort: 'رف فرز منطقة', returns: 'رف مرتجعات راسل', cancelled: 'رف لاغي راسل', postponed: 'رف مؤجل بتاريخ', problems: 'رف مشاكل/مراجعة' };
    locationsList.innerHTML = (S.warehouse_locations || []).map(loc => {
      const scanCode = loc.scan_code || ('LOC-' + loc.code);
      const barcode = window.ShippingCalc && ShippingCalc.code128Svg ? ShippingCalc.code128Svg(scanCode, { height: 28 }) : '';
      return '<li><strong dir="ltr">' + esc(scanCode) + '</strong> — ' + esc(loc.name) + '<br><small>' + esc(kindLabels[loc.kind] || loc.kind || '') + (loc.merchant_id ? ' — راسل: ' + esc(merchantName(loc.merchant_id)) : '') + (loc.area_id ? ' — منطقة: ' + esc(areaName({ area_id: loc.area_id })) : '') + (loc.postpone_until ? ' — تاريخ: ' + esc(loc.postpone_until) : '') + '</small>' + (barcode ? '<br>' + barcode : '') + '</li>';
    }).join('') || '<li>لا أماكن مخزن بعد.</li>';
  }
  renderPricesList();
  preserveSelectValue($('#statementSender'), merchantOptions);
  preserveSelectValue($('#senderFilter'), '<option value="">كل الرواسل</option>' + merchantOptions);
  preserveSelectValue($('#areaFilter'), '<option value="">كل المناطق</option>' + areaOptions);
  preserveSelectValue($('#newTripCourier'), (S.couriers || []).map(c => '<option value="' + c.id + '">' + esc(c.name) + '</option>').join(''));
  preserveSelectValue($('#scanAssignCourier'), '<option value="">— اختر مندوب —</option>' + (S.couriers || []).map(c => '<option value="' + c.id + '">' + esc(c.name) + '</option>').join(''));
  const tripDateInput = $('#newTripDate');
  if (tripDateInput && !tripDateInput.value) tripDateInput.value = todayKey();
  preserveSelectValue($('#tripSelect'), (S.trips || []).map(t => '<option value="' + t.id + '">' + esc(tripTitle(t)) + ' — ' + esc(TRIP_STATUSES[t.status] || 'حالة غير معروفة') + ' — مقفول ' + Number(t.sections_closed || 0) + ' من ' + Number(t.sections_total || 0) + (t.pending_custody ? ' — عهد معلقة' : '') + '</option>').join(''));
  const selected = selectedTrip();
  preserveSelectValue($('#tripCourierSelect'), selected ? (selected.sections || []).map(s => '<option value="' + s.id + '">' + esc(s.courier_name || courierName(s.courier_user_id)) + ' — ' + esc(sectionStatusLabel(s.status)) + '</option>').join('') : '');
  const sf = $('#settingsForm');
  if (sf && S.settings) Object.keys(S.settings).forEach(k => { if (sf.elements[k] && document.activeElement !== sf.elements[k]) sf.elements[k].value = S.settings[k]; });
  preserveSelectValue($('#importTemplate'), '<option value="">مطابقة تلقائية</option>' + (S.import_templates || []).map(t => '<option value="' + t.id + '">' + esc(t.name) + (t.merchant_name ? ' — ' + esc(t.merchant_name) : '') + '</option>').join(''));
  preserveSelectValue($('#importMerchant'), '<option value="">راسل الشيت كما هو</option>' + merchantOptions);
  const auditActions = Array.from(new Set(Object.keys(ACTION_LABELS).concat((S.audit || []).map(a => a.action).filter(Boolean))));
  preserveSelectValue($('#auditActionFilter'), '<option value="">كل الحركات</option>' + auditActions.map(a => '<option value="' + esc(a) + '">' + esc(actionLabel(a)) + '</option>').join(''));
  updateOrderFeePreview(false);
  updateTripControls();
  updateStatementButtons();
}
async function merchantEditFlow(id) {
  const m = (S.merchants || []).find(x => x.id === id);
  if (!m) return;
  const body = '<label>اسم الراسل <input name="name" required value="' + esc(m.name) + '"></label>' +
    '<label>هاتف الراسل <input name="phone" inputmode="tel" value="' + esc(m.phone || '') + '"></label>' +
    '<label>اسم العرض على البوليصة <input name="display_name" value="' + esc(m.display_name || '') + '" placeholder="الاسم التجاري (اختياري)"></label>' +
    '<label class="check"><input name="hide_sender_name" type="checkbox"' + (m.hide_sender_name ? ' checked' : '') + '> إخفاء اسم الراسل من البوليصة</label>' +
    '<label>سياسة مرتجع الراسل <select name="return_charge_mode">' + [['inherit', 'حسب إعداد الشركة العام'], ['free', 'مجاني دائمًا'], ['charged', 'بشحن على الراسل دائمًا']].map(([v, l]) => '<option value="' + v + '"' + ((m.return_charge_mode || 'inherit') === v ? ' selected' : '') + '>' + l + '</option>').join('') + '</select></label>' +
    '<label>أقصى محاولات توصيل (اختياري) <input name="max_attempts" type="number" min="1" step="1" value="' + (m.max_attempts ?? '') + '" placeholder="فارغ = بلا حد"></label>' +
    '<label>سقف التعويض (اختياري) <input name="compensation_cap" inputmode="decimal" value="' + (m.compensation_cap ?? '') + '" placeholder="فارغ = بلا سقف"></label>';
  await showModal({ title: 'تعديل بيانات الراسل', bodyHtml: body, confirmText: 'حفظ التعديل', validate: v => !String(v.name || '').trim() ? 'اسم الراسل مطلوب.' : '', onConfirm: async values => {
    await ApiClient.put('/api/merchants/' + id, { name: values.name, phone: normalizePhone(values.phone || ''), display_name: values.display_name || '', hide_sender_name: !!values.hide_sender_name, return_charge_mode: values.return_charge_mode, max_attempts: values.max_attempts === '' ? null : Number(values.max_attempts), compensation_cap: values.compensation_cap === '' ? null : Number(values.compensation_cap) });
    toast('حُفظت بيانات الراسل.');
    await load();
  } });
}
async function areaEditFlow(id) {
  const a = (S.areas || []).find(x => x.id === id);
  if (!a) return;
  const body = '<label>اسم المنطقة <input name="name" required value="' + esc(a.name) + '"></label>' +
    '<label>أجرة المندوب الأساسية <input name="courier_fee_base" inputmode="decimal" value="' + esc(a.courier_fee_base ?? 0) + '"></label>' +
    '<label>ربح الشركة الأساسي <input name="company_profit_base" inputmode="decimal" value="' + esc(a.company_profit_base ?? 0) + '"></label>' +
    '<label>المحافظة <input name="governorate" value="' + esc(a.governorate || '') + '"></label>' +
    '<label>كود الفرز <input name="sort_code" value="' + esc(a.sort_code || '') + '" placeholder="فارغ = توليد تلقائي"></label>';
  await showModal({ title: 'تعديل منطقة', bodyHtml: body, confirmText: 'حفظ التعديل', validate: v => !String(v.name || '').trim() ? 'اسم المنطقة مطلوب.' : '', onConfirm: async values => {
    await ApiClient.post('/api/areas/' + id, { name: values.name, courier_fee_base: values.courier_fee_base, company_profit_base: values.company_profit_base, governorate: values.governorate || '', sort_code: values.sort_code || '' });
    toast('حُفظت بيانات المنطقة.');
    await load();
  } });
}
function selectedArea() {
  const select = document.querySelector('#orderForm [name=area_id]');
  return select ? areaById(select.value) : null;
}
/* أسعار راسل×منطقة الخاصة: تُجلب من الخادم وتُستخدم في معاينة الرسوم كما في التجميد. */
let merchantAreaPrices = [];
async function loadMerchantAreaPrices() {
  if (!S || !['manager', 'office'].includes(S.user.role)) { merchantAreaPrices = []; return; }
  try { merchantAreaPrices = (await ApiClient.get('/api/merchant-area-prices')).prices || []; } catch (e) { merchantAreaPrices = []; }
}
function customPriceFor(merchantId, areaId) {
  return merchantAreaPrices.find(p => Number(p.merchant_id) === Number(merchantId) && Number(p.area_id) === Number(areaId)) || null;
}
function renderPricesList() {
  const box = $('#pricesList');
  if (!box) return;
  box.innerHTML = merchantAreaPrices.length ? merchantAreaPrices.map(p => '<li>' + esc(p.merchant_name) + ' — ' + esc(p.area_name) + '<br><small>خدمة مكتب خاصة: ' + moneyHtml(p.office_service) + (p.courier_fee !== null && p.courier_fee !== undefined ? ' — عمولة مندوب خاصة: ' + moneyHtml(p.courier_fee) : ' — عمولة المنطقة العامة') + '</small> <button type="button" data-delete-price="' + p.id + '">حذف</button></li>').join('') : '<li>لا أسعار خاصة بعد.</li>';
  $$('[data-delete-price]', box).forEach(b => b.onclick = async () => {
    await confirmAction('حذف سعر خاص', '<p>سيُحذف هذا السعر الخاص وتعود الشحنات الجديدة لأسعار المنطقة العامة. الشحنات المجمدة القائمة لا تتغير.</p>', 'حذف', async () => {
      await ApiClient.delete('/api/merchant-area-prices/' + b.dataset.deletePrice);
      await loadMerchantAreaPrices(); renderPricesList(); updateOrderFeePreview(false); toast('تم حذف السعر الخاص.');
    });
  });
}
function updateOrderFeePreview() {
  const form = $('#orderForm');
  if (!form || !S) return;
  const area = selectedArea();
  const codInput = form.elements.cod_amount;
  if (!area) { $('#orderFeePreview').textContent = 'اختر منطقة لحساب خدمة المكتب.'; return; }
  /* مبلغ التحصيل يُكتب صراحة ولا يُملأ من سعر المنطقة؛ المعاينة للرسوم فقط. */
  const entered = String(codInput.value || '').trim();
  const pricing = ShippingCalc.effectiveAreaPricing(area, customPriceFor(form.elements.merchant_id.value, area.id));
  const m = ShippingCalc.computeOrderMoney({ cod_amount: numVal(entered), status: 'delivered', multiplier: form.elements.multiplier.value, extraBearer: form.elements.extra_bearer.value }, pricing);
  $('#orderFeePreview').innerHTML = '<strong>تقديري قبل الحفظ:</strong> ' + (form.elements.prepaid && form.elements.prepaid.checked ? 'مدفوع مسبقًا — لا يُحصَّل من العميل.<br>' : entered === '' ? '<span class="warn">اكتب مبلغ التحصيل صراحة أو علّم «مدفوع مسبقًا».</span><br>' : 'مبلغ التحصيل المكتوب: ' + moneyHtml(numVal(entered)) + '<br>') +
    'أجرة المندوب: ' + moneyHtml(m.courier_fee) + ' — ربح الشركة: ' + moneyHtml(m.company_profit) + ' — خدمة المكتب: ' + moneyHtml(m.office_service_fee) +
    (pricing.is_custom ? '<br><strong>سعر خاص لهذا الراسل في هذه المنطقة.</strong>' : '') + (m.warning ? '<br><span class="warn">' + esc(m.warning) + '</span>' : '') +
    '<br><small>الأرقام النهائية هي أرقام الخادم بعد الحفظ.</small>';
}

function orderSearchText(o) {
  return [o.code, o.external_ref || '', o.customer_name, o.phone, normalizePhone(o.phone), merchantName(o.merchant_id), areaName(o), STATUSES[o.status] || '', o.address].join(' ').toLowerCase();
}
function filteredOrders() {
  const q = ($('#orderSearch').value || '').trim().toLowerCase();
  const f = $('#statusFilter').value;
  const sender = $('#senderFilter').value;
  const area = $('#areaFilter').value;
  const whOnly = $('#warehousePendingFilter').checked;
  return (S.orders || []).filter(o => (!f || o.status === f) && (!sender || String(o.merchant_id) === sender) && (!area || String(o.area_id) === area) && (!whOnly || needsWarehouse(o)) && (!q || orderSearchText(o).includes(q)));
}
function pagerHtml(page, total, target) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  return '<button type="button" data-pager="' + target + '" data-page="' + (page - 1) + '" ' + (page <= 1 ? 'disabled' : '') + '>السابق</button>' +
    '<span class="page-info">صفحة ' + numHtml(page) + ' من ' + numHtml(pages) + '</span>' +
    '<button type="button" data-pager="' + target + '" data-page="' + (page + 1) + '" ' + (page >= pages ? 'disabled' : '') + '>التالي</button>';
}
function whatsappButtonsHtml(o) {
  if (!S || !['followup', 'office', 'manager'].includes(S.user.role)) return '';
  const senderPhone = o.merchant_phone || ((indexes.merchants[o.merchant_id] || {}).phone || '');
  const senderValid = isValidEgyptPhone(senderPhone);
  const customerValid = isValidEgyptPhone(o.phone);
  let html = '<button type="button" data-whatsapp-sender="' + o.id + '"' + (senderValid ? '' : ' disabled title="رقم هاتف الراسل غير صالح أو غير مسجل"') + '>إرسال الحالة واتساب للراسل</button>';
  if (!senderValid) html += '<br><small class="neg">رقم هاتف الراسل غير صالح أو غير مسجل</small>';
  html += ' <button type="button" data-whatsapp-customer="' + o.id + '"' + (customerValid ? '' : ' disabled title="رقم هاتف العميل غير صالح"') + '>واتساب للعميل</button>';
  if (o.whatsapp_sender_notified_at) html += '<br><small>اتفتحت للإرسال للراسل ' + esc(fmtDate(o.whatsapp_sender_notified_at)) + '</small>';
  if (o.whatsapp_customer_notified_at) html += '<br><small>اتفتحت للإرسال للعميل ' + esc(fmtDate(o.whatsapp_customer_notified_at)) + '</small>';
  return html;
}
async function sendWhatsappStatus(orderId, target, btn) {
  const win = window.open('', '_blank');
  try {
    await withButtonLock(btn, async () => {
      const r = await ApiClient.post('/api/orders/' + orderId + '/whatsapp-notify', { target });
      if (win) win.location.href = r.wa_url;
      else window.open(r.wa_url, '_blank');
      toast('فُتح واتساب برسالة الحالة؛ اضغط إرسال هناك لإتمام الإرسال.');
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري تجهيز الرسالة…' });
  } catch (e) {
    if (win) win.close();
    toast(e.message, true);
  }
}
function bindWhatsappButtons(root) {
  $$('[data-whatsapp-sender]', root).forEach(b => b.onclick = () => sendWhatsappStatus(Number(b.dataset.whatsappSender), 'sender', b));
  $$('[data-whatsapp-customer]', root).forEach(b => b.onclick = () => sendWhatsappStatus(Number(b.dataset.whatsappCustomer), 'customer', b));
}
async function linkBarcodeFlow(orderId, btn) {
  const o = orderById(orderId);
  if (!o) return;
  const body = '<p>امسح ملصق باركود الشركة أو اكتبه لربطه بالشحنة ' + codeHtml(o.code) + '. بعد الربط يعمل الملصق في الاستلام والإسناد والرجوع والبحث.</p>' +
    '<label>باركود الشركة <input name="external_ref" required placeholder="امسح الملصق هنا" value="' + esc(o.external_ref || '') + '"></label>';
  await showModal({ title: 'ربط باركود الشركة', bodyHtml: body, confirmText: 'ربط الباركود', validate: v => !String(v.external_ref || '').trim() ? 'امسح أو اكتب باركود الشركة.' : '', onConfirm: async values => {
    await withButtonLock(btn, async () => {
      await ApiClient.post('/api/orders/' + orderId + '/external-ref', { external_ref: ShippingCalc.normalizeScanInput(String(values.external_ref || '').trim()).trim() });
      toast('رُبط باركود الشركة بالشحنة ' + o.code + '.');
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري الربط…' });
  } });
}
function renderOrders() {
  const table = $('#ordersTable');
  if (!table || !S || !['manager', 'office'].includes(S.user.role)) return;
  const pageRows = S.orders || [];
  const archiveOn = $('#archiveFilter') && $('#archiveFilter').checked;
  $('#ordersCount').textContent = orderTotal ? 'المعروض ' + pageRows.length + ' من ' + orderTotal + ' شحنة' + (archiveOn ? ' (بحث الأرشيف: كل الفترات)' : ' (آخر 14 يومًا)') : '';
  $('#selectedCount').textContent = selectedOrders.size ? 'المحدد: ' + selectedOrders.size + ' شحنة' : 'لم تُحدد شحنات.';
  const head = '<thead><tr><th data-label="تحديد"><input type="checkbox" id="selectPageOrders" aria-label="تحديد شحنات الصفحة"></th><th>الكود</th><th>الراسل</th><th>العميل</th><th>المنطقة</th><th>قيمة التحصيل</th><th>الحالة</th><th>المحاولات والرحلة</th><th>صافي الراسل</th><th>إجراءات</th></tr></thead>';
  const body = pageRows.map(o => {
    const attempts = o.attempts_count != null ? o.attempts_count : (indexes.attempts.get(Number(o.id)) || 0);
    const trip = o.current_trip || o.last_trip || tripOf(o.id);
    const needWh = needsWarehouse(o);
    const officeDeliverable = ['warehouse_ready', 'warehouse_postponed'].includes(o.custody_status) && o.status !== 'delivered' && !o.settled;
    return '<tr>' +
      '<td data-label="تحديد"><input type="checkbox" class="ordCheck" value="' + o.id + '" ' + (selectedOrders.has(Number(o.id)) ? 'checked' : '') + ' aria-label="تحديد الشحنة ' + esc(o.code) + '"></td>' +
      '<td data-label="الكود">' + codeHtml(o.code) + (o.settled ? ' <span class="badge badge-settled">مُسوّاة</span>' : '') + (o.needs_review ? ' <span class="badge badge-red">محتاجة مراجعة</span>' : '') + (o.prepaid ? ' <span class="badge badge-ok">مدفوع مسبقًا</span>' : '') + (o.external_ref ? '<br><small>باركود الشركة: <bdi dir="ltr">' + esc(o.external_ref) + '</bdi></small>' : '') + '<br><small>' + esc(fmtDate(o.created_at)) + '</small></td>' +
      '<td data-label="الراسل">' + esc(merchantName(o.merchant_id)) + '</td>' +
      '<td data-label="العميل">' + esc(o.customer_name) + '<br>' + phoneHtml(o.phone) + '</td>' +
      '<td data-label="المنطقة">' + esc(areaName(o)) + '</td>' +
      '<td data-label="قيمة التحصيل">' + moneyHtml(o.cod_amount) + '</td>' +
      '<td data-label="الحالة">' + statusBadge(o.status) + locationBadgeHtml(o) + custodyFlagsHtml(o) + (o.custody_summary ? '<br><small>' + esc(o.custody_summary) + '</small>' : '') + (o.custody_label ? '<br><small>' + esc(o.custody_label) + (o.custody_alert === 'stale_red' ? ' — راكدة أكثر من 48 ساعة' : o.custody_alert === 'stale_yellow' ? ' — راكدة أكثر من 24 ساعة' : o.custody_alert === 'return_overdue' ? ' — مرتجع متأخر عن 72 ساعة' : '') + '</small>' : '') + (o.postpone_count ? '<br><small>تأجيل ' + numHtml(o.postpone_count) + ' مرة</small>' : '') + (needWh ? '<br><small class="warn">بانتظار استلام المخزن</small>' : '') + (reasonText(o) ? '<br><small><strong>' + esc(reasonText(o)) + '</strong></small>' : '') + (o.incident_type ? '<br><small>على حساب: ' + esc(INCIDENT_BEARERS[o.incident_bearer] || o.incident_bearer || '') + (o.money && o.money.compensation ? ' — تعويض ' + moneyHtml(o.money.compensation) : '') + '</small>' : '') + (o.notes ? '<br><small>ملاحظات: ' + esc(o.notes) + '</small>' : '') + (o.order_photo_path ? '<br><a href="' + esc(o.order_photo_path) + '" target="_blank" rel="noopener">صورة الأوردر</a>' : '') + '</td>' +
      '<td data-label="المحاولات والرحلة">' + numHtml(attempts) + (trip ? '<br><small>' + esc(tripTitle(trip)) + (trip.courier_name ? ' — ' + esc(trip.courier_name) : '') + ' — ' + esc(sectionStatusLabel(trip.section_status || trip.status)) + '</small>' : '<br><small>لا رحلة بعد</small>') + (o.delivery_channel === 'office' ? '<br><small>تسليم مكتبي</small>' : '') + '</td>' +
      '<td data-label="صافي الراسل" class="' + (o.money && o.money.merchant_net < 0 ? 'neg' : '') + '">' + moneyHtml(o.money ? o.money.merchant_net : 0) + '</td>' +
      '<td data-label="إجراءات">' +
        /* زر خطوة تالية واحد حسب حالة الشحنة: استلام مخزن، أو إسناد لرحلة بعد الاستلام. */
        (o.needs_review ? '<button type="button" class="primary" data-review-cod="' + o.id + '">إدخال مبلغ التحصيل</button>' : '') +
        (o.custody_status === 'awaiting_pickup' && canReceiveWarehouse() ? '<button type="button" class="primary" data-intake-order="' + esc(o.code) + '">استلام بالمخزن الآن</button>'
          : needWh && canReceiveWarehouse() ? '<button type="button" class="primary" data-wh="' + o.id + '" data-ex="' + (o.is_exchange && ['delivered', 'partial'].includes(o.status) ? 1 : 0) + '">استلام بالمخزن</button>'
          : ['warehouse_ready', 'warehouse_postponed'].includes(o.custody_status) && !o.settled ? '<button type="button" class="primary" data-assign-order="' + o.id + '">إسناد لرحلة</button>' : '') +
        (officeDeliverable ? '<button type="button" data-office-deliver="' + o.id + '">تسليم مكتبي</button>' : '') +
        (S.user.role === 'manager' && trip && (trip.section_status || trip.status) === 'closed' && !o.settled ? '<button type="button" data-editclosed="' + o.id + '" data-trip="' + trip.id + '" data-section="' + (trip.trip_courier_id || '') + '">تعديل قسم مقفول</button>' : '') +
        (!o.settled && !(trip && (trip.section_status || trip.status) === 'closed') ? '<button type="button" data-edit-order="' + o.id + '">تعديل البيانات</button>' : '') +
        (!o.settled && !(trip && (trip.section_status || trip.status) === 'closed') && !['delivered', 'partial', 'lost', 'damaged'].includes(o.status) ? '<button type="button" data-incident-order="' + o.id + '">مفقود / تالف</button>' : '') +
        (S.user.role === 'manager' && !o.settled && !o.statement_id && !o.incident_type && ['warehouse_ready', 'warehouse_postponed', 'warehouse_return_final'].includes(o.custody_status) ? '<button type="button" data-warehouse-incident="' + o.id + '">حادثة مخزنية</button>' : '') +
        (o.status === 'postponed' && o.custody_status === 'warehouse_postponed' && !o.settled && !o.statement_id && !o.incident_type ? '<button type="button" data-return-convert="' + o.id + '">إرجاع للراسل</button>' : '') +
        '<button type="button" data-link-barcode="' + o.id + '">' + (o.external_ref ? 'تغيير باركود الشركة' : 'ربط باركود الشركة') + '</button>' +
        whatsappButtonsHtml(o) +
      '</td></tr>';
  }).join('');
  const ordGuard = listGuardHtml('orders', 'جاري تحميل الشحنات…', 'تعذر تحميل الشحنات');
  table.innerHTML = head + '<tbody>' + (ordGuard ? '<tr><td colspan="10">' + ordGuard + '</td></tr>' : body || '<tr><td colspan="10">' + emptyState('لا توجد شحنات مطابقة', 'غيّر البحث أو الفلاتر، أو فعّل بحث الأرشيف للفترات الأقدم من 14 يومًا.') + '</td></tr>') + '</tbody>';
  $('#ordersPager').innerHTML = (orderCursorStack.length > 1 || orderHasMore)
    ? '<button type="button" id="ordersPrev" ' + (orderCursorStack.length <= 1 ? 'disabled' : '') + '>السابق</button><button type="button" id="ordersNext" ' + (!orderHasMore ? 'disabled' : '') + '>التالي</button>'
    : '';
  const prevBtn = $('#ordersPrev');
  if (prevBtn) prevBtn.onclick = async () => { orderCursorStack.pop(); setListState('orders', 'loading'); renderOrders(); try { await fetchOrdersPage(false); setListState('orders', 'ready'); } catch (e) { setListState('orders', 'error', e); toast('تعذر تحميل الصفحة: ' + e.message, true); } renderOrders(); };
  const nextBtn = $('#ordersNext');
  if (nextBtn) nextBtn.onclick = async () => { if (orderNextCursor) orderCursorStack.push(orderNextCursor); setListState('orders', 'loading'); renderOrders(); try { await fetchOrdersPage(false); setListState('orders', 'ready'); } catch (e) { setListState('orders', 'error', e); toast('تعذر تحميل الصفحة: ' + e.message, true); } renderOrders(); };
  const selectPage = $('#selectPageOrders');
  if (selectPage) selectPage.onchange = () => { pageRows.forEach(o => selectPage.checked ? selectedOrders.add(Number(o.id)) : selectedOrders.delete(Number(o.id))); renderOrders(); };
  $$('.ordCheck', table).forEach(c => c.onchange = () => { c.checked ? selectedOrders.add(Number(c.value)) : selectedOrders.delete(Number(c.value)); $('#selectedCount').textContent = selectedOrders.size ? 'المحدد: ' + selectedOrders.size + ' شحنة' : 'لم تُحدد شحنات.'; });
  $$('[data-wh]', table).forEach(b => b.onclick = () => confirmWarehouseReceipt(Number(b.dataset.wh), b.dataset.ex === '1', b));
  $$('[data-assign-order]', table).forEach(b => b.onclick = () => openTripAssign([Number(b.dataset.assignOrder)]));
  $$('[data-intake-order]', table).forEach(b => b.onclick = async () => { await scanReceive(b.dataset.intakeOrder); await load(); });
  $$('[data-office-deliver]', table).forEach(b => b.onclick = () => officeDeliveryFlow(Number(b.dataset.officeDeliver), b));
  $$('[data-editclosed]', table).forEach(b => b.onclick = () => editClosedTrip(Number(b.dataset.editclosed), Number(b.dataset.trip), b, Number(b.dataset.section) || null));
  $$('[data-edit-order]', table).forEach(b => b.onclick = () => editOrderFlow(Number(b.dataset.editOrder), b));
  $$('[data-incident-order]', table).forEach(b => b.onclick = () => incidentFlow(Number(b.dataset.incidentOrder), b));
  $$('[data-warehouse-incident]', table).forEach(b => b.onclick = () => warehouseIncidentFlow(Number(b.dataset.warehouseIncident), b));
  $$('[data-return-convert]', table).forEach(b => b.onclick = () => returnConversionFlow([Number(b.dataset.returnConvert)], b));
  $$('[data-review-cod]', table).forEach(b => b.onclick = () => reviewCodFlow(Number(b.dataset.reviewCod)));
  $$('[data-link-barcode]', table).forEach(b => b.onclick = () => linkBarcodeFlow(Number(b.dataset.linkBarcode), b));
  bindWhatsappButtons(table);
  refreshActionStates();
}
async function reviewCodFlow(orderId) {
  const o = orderById(orderId);
  if (!o) return;
  const body = '<p>الشحنة ' + codeHtml(o.code) + ' وصلت دون مبلغ تحصيل. اكتب المبلغ أو علّمها مدفوعًا مسبقًا؛ قبل الحسم لا تُطبع بوليصتها ولا تُسند.</p>' +
    '<label>مبلغ التحصيل <input name="cod_amount" inputmode="decimal" placeholder="المبلغ صراحة"></label>' +
    '<label class="check"><input name="prepaid" type="checkbox"> مدفوع مسبقًا — لا يُحصَّل</label>';
  await showModal({ title: 'مراجعة مبلغ التحصيل', bodyHtml: body, confirmText: 'حسم المراجعة', validate: v => (!v.prepaid && String(v.cod_amount || '').trim() === '') ? 'اكتب المبلغ أو علّم مدفوعًا مسبقًا.' : (v.prepaid && numVal(v.cod_amount) > 0 ? 'لا يجتمع مبلغ موجب مع مدفوع مسبقًا.' : ''), onConfirm: async values => {
    await ApiClient.post('/api/orders/' + orderId + '/review-cod', { cod_amount: values.cod_amount, prepaid: !!values.prepaid });
    toast('حُسمت مراجعة الشحنة ' + o.code + '.');
    await load();
  } });
}
async function editOrderFlow(orderId, btn) {
  const o = orderById(orderId);
  if (!o) return;
  const areaOpts = (S.areas || []).map(a => '<option value="' + a.id + '"' + (Number(a.id) === Number(o.area_id) ? ' selected' : '') + '>' + esc(a.name) + '</option>').join('');
  const body = '<p>تعديل بيانات الشحنة ' + codeHtml(o.code) + '. تغيير المنطقة أو المعامل أو متحمل الزيادة يعيد تجميد الأسعار، وكل تعديل يُسجل في التدقيق.</p>' +
    '<label>اسم العميل <input name="customer_name" value="' + esc(o.customer_name || '') + '" required></label>' +
    '<label>الهاتف <input name="phone" value="' + esc(o.phone || '') + '" required></label>' +
    '<label>العنوان <input name="address" value="' + esc(o.address || '') + '"></label>' +
    '<label>المنطقة <select name="area_id">' + areaOpts + '</select></label>' +
    '<label>قيمة التحصيل <input name="cod_amount" inputmode="decimal" value="' + esc(o.cod_amount) + '" placeholder="اكتب المبلغ صراحة"></label>' +
    '<label class="check"><input name="prepaid" type="checkbox"' + (o.prepaid ? ' checked' : '') + '> مدفوع مسبقًا — لا يُحصَّل من العميل</label>' +
    '<label>أجرة المندوب <select name="multiplier">' + [1, 1.5, 2, 3].map(m => '<option value="' + m + '"' + (Number(o.multiplier || 1) === m ? ' selected' : '') + '>' + (m === 1 ? 'أجرة عادية' : m === 1.5 ? 'مرة ونص' : m === 2 ? 'مرتين' : 'ثلاث مرات') + '</option>').join('') + '</select></label>' +
    '<label>زيادة المعامل على <select name="extra_bearer"><option value="sender"' + (o.extra_bearer !== 'company' ? ' selected' : '') + '>الراسل</option><option value="company"' + (o.extra_bearer === 'company' ? ' selected' : '') + '>الشركة</option></select></label>' +
    '<label class="check"><input name="allow_open" type="checkbox"' + (o.allow_open ? ' checked' : '') + '> مسموح للعميل بفتح الطرد</label>' +
    '<label>عدد القطع <input name="pieces_count" type="number" min="1" step="1" value="' + esc(o.pieces_count || 1) + '"></label>' +
    '<label>رقم أوردر الراسل <input name="sender_order_ref" value="' + esc(o.sender_order_ref || '') + '"></label>' +
    '<label>باركود الشركة <input name="external_ref" value="' + esc(o.external_ref || '') + '" placeholder="امسح ملصق باركود الشركة (اختياري)"></label>' +
    '<label>هاتف ثانٍ <input name="phone2" value="' + esc(o.phone2 || '') + '"></label>' +
    '<label>وصف المحتوى <input name="content_desc" value="' + esc(o.content_desc || '') + '"></label>' +
    '<label>ملاحظات <input name="notes" value="' + esc(o.notes || '') + '"></label>' +
    '<label>سبب تعديل مبلغ التحصيل <input name="reason" placeholder="إلزامي للمدير بعد طباعة البوليصة أو الإسناد للمندوب"></label>';
  await showModal({ title: 'تعديل بيانات شحنة', bodyHtml: body, confirmText: 'حفظ التعديل', validate: v => {
    if (!String(v.customer_name || '').trim()) return 'اسم العميل مطلوب.';
    if (!String(v.phone || '').trim()) return 'رقم الهاتف مطلوب.';
    if (!v.prepaid && String(v.cod_amount || '').trim() === '') return 'اكتب مبلغ التحصيل صراحة أو علّم «مدفوع مسبقًا».';
    if (v.prepaid && numVal(v.cod_amount) > 0) return 'لا يجتمع مبلغ تحصيل موجب مع «مدفوع مسبقًا».';
    if (!v.prepaid && !(Number(v.cod_amount) > 0)) return 'مبلغ التحصيل صفر دون علامة «مدفوع مسبقًا».';
    return '';
  }, onConfirm: async values => {
    if (!navigator.onLine || sessionExpired) throw new Error('تعديل بيانات الشحنة يحتاج اتصالًا وجلسة نشطة.');
    await withButtonLock(btn, async () => {
      const r = await ApiClient.post('/api/orders/' + orderId + '/edit', { customer_name: values.customer_name, phone: values.phone, address: values.address, area_id: Number(values.area_id), cod_amount: values.prepaid ? 0 : Number(values.cod_amount), prepaid: !!values.prepaid, multiplier: Number(values.multiplier), extra_bearer: values.extra_bearer, allow_open: !!values.allow_open, notes: values.notes, pieces_count: Number(values.pieces_count) || 1, sender_order_ref: values.sender_order_ref || '', external_ref: ShippingCalc.normalizeScanInput(String(values.external_ref || '').trim()).trim(), phone2: values.phone2 || '', content_desc: values.content_desc || '', reason: values.reason || '' });
      toast(r.refrozen ? 'تم حفظ التعديل وإعادة تجميد الأسعار.' : 'تم حفظ التعديل.');
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري حفظ التعديل…' });
  } });
}
async function incidentFlow(orderId, btn) {
  const o = orderById(orderId);
  if (!o) return;
  const courierOpts = (S.users || []).filter(u => u.role === 'courier').map(u => '<option value="' + u.id + '">' + esc(u.name) + '</option>').join('');
  const body = '<p>تسجيل مفقود أو تالف للشحنة ' + codeHtml(o.code) + ' — قيمة التحصيل: ' + moneyHtml(o.cod_amount) + '. القرار يُسجل في التدقيق ولا يترك الرحلة مسدودة.</p>' +
    '<label>نوع الحادث <select name="incident_type"><option value="lost">مفقود</option><option value="damaged">تالف</option></select></label>' +
    '<label>المتحمل للتكلفة <select name="incident_bearer"><option value="company">الشركة (تعويض للراسل وإسقاط الشحن)</option><option value="courier">المندوب (خصم من تسوياته)</option><option value="source">المصدر (تلف من الراسل — مرتجع تالف بلا تعويض)</option></select></label>' +
    '<label>قيمة التعويض <input name="incident_amount" inputmode="decimal" value="' + esc(o.cod_amount) + '"></label>' +
    (courierOpts ? '<label>المندوب المسؤول (عند تحميل المندوب خارج رحلة نشطة) <select name="courier_user_id"><option value="">مندوب الرحلة الحالية</option>' + courierOpts + '</select></label>' : '') +
    '<label>ملاحظة الحادث <input name="incident_note" required placeholder="سبب وملابسات الفقد أو التلف"></label>';
  await showModal({ title: 'تسجيل مفقود / تالف', bodyHtml: body, confirmText: 'تسجيل الحادث', validate: v => {
    if (!String(v.incident_note || '').trim()) return 'ملاحظة الحادث إلزامية.';
    if (v.incident_type === 'lost' && v.incident_bearer === 'source') return 'تلف المصدر يخص التالف فقط.';
    if (v.incident_bearer !== 'source' && !(Number(v.incident_amount) > 0)) return 'قيمة التعويض يجب أن تكون أكبر من صفر.';
    return '';
  }, onConfirm: async values => {
    if (!navigator.onLine || sessionExpired) throw new Error('تسجيل المفقود/التالف يحتاج اتصالًا وجلسة نشطة.');
    await withButtonLock(btn, async () => {
      await ApiClient.post('/api/orders/' + orderId + '/incident', { incident_type: values.incident_type, incident_bearer: values.incident_bearer, incident_amount: Number(values.incident_amount), incident_note: values.incident_note, courier_user_id: values.courier_user_id ? Number(values.courier_user_id) : undefined });
      toast(values.incident_type === 'lost' ? 'تم تسجيل الشحنة مفقودة.' : 'تم تسجيل الشحنة تالفة.');
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري تسجيل الحادث…' });
  } });
}
async function warehouseIncidentFlow(orderId, btn) {
  const o = orderById(orderId);
  if (!o) return;
  const body = '<p>حادثة مخزنية للشحنة ' + codeHtml(o.code) + ' — الطرد بعهدة المخزن (' + esc(o.custody_label || '') + ') وقيمة التحصيل: ' + moneyHtml(o.cod_amount) + '. التعويض يظهر في كشف الراسل دون أي مساس بتقفيلة المندوب.</p>' +
    '<label>نوع الحادث <select name="incident_type"><option value="lost">مفقود بالمخزن</option><option value="damaged">تالف بالمخزن</option></select></label>' +
    '<label>المتحمل للتكلفة <select name="incident_bearer"><option value="company">الشركة (تعويض للراسل)</option><option value="source">المصدر (تلف من الراسل — بلا تعويض)</option></select></label>' +
    '<label>قيمة التعويض <input name="incident_amount" inputmode="decimal" value="' + esc(o.cod_amount) + '"></label>' +
    '<label>ملاحظة الحادث <input name="incident_note" required placeholder="سبب وملابسات الفقد أو التلف بالمخزن"></label>';
  await showModal({ title: 'تسجيل حادثة مخزنية', bodyHtml: body, confirmText: 'تسجيل الحادثة المخزنية', validate: v => {
    if (!String(v.incident_note || '').trim()) return 'ملاحظة الحادثة إلزامية.';
    if (v.incident_type === 'lost' && v.incident_bearer === 'source') return 'تلف المصدر يخص التالف فقط.';
    if (v.incident_bearer !== 'source' && !(Number(v.incident_amount) > 0)) return 'قيمة التعويض يجب أن تكون أكبر من صفر.';
    return '';
  }, onConfirm: async values => {
    if (!navigator.onLine || sessionExpired) throw new Error('تسجيل الحادثة المخزنية يحتاج اتصالًا وجلسة نشطة.');
    await withButtonLock(btn, async () => {
      await ApiClient.post('/api/orders/' + orderId + '/incident', { scope: 'warehouse', incident_type: values.incident_type, incident_bearer: values.incident_bearer, incident_amount: Number(values.incident_amount), incident_note: values.incident_note });
      toast('تم تسجيل الحادثة المخزنية؛ التعويض سيظهر في كشف الراسل.');
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري تسجيل الحادثة…' });
  } });
}
async function returnConversionFlow(ids, btn, merchantId) {
  const reasonMap = window.ShippingCalc && window.ShippingCalc.RETURN_CONVERSION_REASONS ? window.ShippingCalc.RETURN_CONVERSION_REASONS : RETURN_CONVERSION_REASONS;
  const chips = Object.entries(reasonMap).map(([code, label]) => '<label class="reason-chip"><input type="radio" name="status_reason_code" value="' + code + '"> ' + esc(label) + '</label>').join('');
  const scopeText = merchantId ? 'كل مؤجلات الراسل بالمخزن' : ids.length === 1 ? 'الشحنة ' + codeHtml((orderById(ids[0]) || {}).code || ids[0]) : numHtml(ids.length) + ' شحنات محددة';
  const body = '<p>تحويل ' + scopeText + ' إلى مرتجع نهائي للراسل. اختر سبب الإرجاع صراحة:</p><div class="reason-chips">' + chips + '</div>' +
    '<label>ملاحظة <input name="status_reason_note" placeholder="ملاحظة إضافية (إلزامية عند اختيار أخرى)"></label>' +
    '<p class="muted">المحاسبة تُلقط لحظة التحويل: المرتجع المجاني بلا رسم، وبشحن تبقى خدمة المكتب رسمًا على الراسل بعمولة مندوب صفر دون فتح تقفيلته.</p>';
  await showModal({ title: 'إرجاع مؤجل للراسل', bodyHtml: body, confirmText: 'تأكيد الإرجاع للراسل', confirmDisabled: true, onOpen: (overlay, confirmBtn) => {
    const noteInput = overlay.querySelector('[name="status_reason_note"]');
    const refresh = () => {
      const chosen = overlay.querySelector('input[name="status_reason_code"]:checked');
      confirmBtn.disabled = !chosen || (chosen.value === 'other' && !(noteInput && noteInput.value.trim()));
    };
    overlay.querySelectorAll('input[name="status_reason_code"]').forEach(r => r.addEventListener('change', refresh));
    if (noteInput) noteInput.addEventListener('input', refresh);
    refresh();
  }, validate: v => {
    if (!v.status_reason_code) return 'اختر سبب الإرجاع صراحة قبل الحفظ.';
    if (v.status_reason_code === 'other' && !String(v.status_reason_note || '').trim()) return 'سبب «أخرى» يحتاج ملاحظة.';
    return '';
  }, onConfirm: async values => {
    if (!navigator.onLine || sessionExpired) throw new Error('تحويل المؤجل لمرتجع يحتاج اتصالًا وجلسة نشطة.');
    await withButtonLock(btn, async () => {
      const payload = { status_reason_code: values.status_reason_code, status_reason_note: values.status_reason_note || '' };
      let summary;
      if (merchantId || ids.length !== 1) {
        const r = await ApiClient.post('/api/orders/return-to-sender-bulk', { ...payload, order_ids: ids, merchant_id: merchantId || undefined });
        summary = 'حُوّلت ' + r.converted + ' شحنة لمرتجع نهائي' + (r.failed ? ' وتعذّر ' + r.failed + ': ' + r.results.filter(x => !x.ok).map(x => x.code + ' (' + x.error + ')').join('؛ ') : '') + '.';
      } else {
        await ApiClient.post('/api/orders/' + ids[0] + '/return-to-sender', payload);
        summary = 'حُوّلت الشحنة لمرتجع نهائي للراسل؛ ستظهر في إذن المرتجعات وكشف الراسل.';
      }
      toast(summary);
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري تحويل المؤجل…' });
  } });
}
async function confirmWarehouseReceipt(orderId, exchange, btn) {
  if (!canReceiveWarehouse()) return toast('تأكيد استلام المخزن صلاحية أمين المخزن أو المدير.', true);
  const o = orderById(orderId);
  if (!o) return;
  const sessionLoc = activeWarehouseSessionLocation();
  const retSession = activeReturnSession();
  const ownerId = Number(o.courier_user_id || (o.current_trip || {}).courier_user_id || (o.last_trip || {}).courier_user_id || 0);
  if (o.custody_status === 'with_courier') {
    if (!retSession.courierId) {
      toast('الطرد بعهدة مندوب؛ امسح كود المندوب لفتح جلسة الرجوع من شاشة المخزن أولًا.', true);
      navigate('warehouse', { focus: '#scanCode' });
      return;
    }
    if (ownerId && Number(retSession.courierId) !== ownerId) {
      toast('جلسة الرجوع الحالية ليست لمندوب عهدة هذا الطرد؛ افتح جلسة صاحب العهدة أولًا.', true);
      navigate('warehouse', { focus: '#scanCode' });
      return;
    }
  }
  await confirmAction('تأكيد استلام المخزن', '<p>سيُسجل استلام الطرد الخاص بالشحنة ' + codeHtml(o.code) + ' بالمخزن.</p><p>العميل: ' + esc(o.customer_name) + ' — الحالة: ' + esc(STATUSES[o.status] || '') + (exchange ? ' — طرد بديل' : '') + '</p>', 'تأكيد الاستلام', async () => {
    await withButtonLock(btn, async () => {
      await queueEvent(newEvent('order.warehouse', o, { exchange: !!exchange, session_location_code: sessionLoc ? (sessionLoc.scan_code || ('LOC-' + sessionLoc.code)) : '', return_courier_user_id: retSession.courierId || null, general_intake: retSession.general && o.custody_status !== 'with_courier' }));
      o.warehouse_received = true;
      if (exchange) o.exchange_received = true;
      o.version = (o.version || 1) + 1;
      await saveMirror();
      if (navigator.onLine && !sessionExpired) await load();
      else { renderOrders(); renderWarehouse(); renderDashboard(); }
      toast(navigator.onLine ? 'تم تسجيل استلام الطرد بالمخزن.' : 'حُفظ استلام المخزن على الجهاز للمزامنة.');
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري تسجيل الاستلام…' });
  });
}
async function officeDeliveryFlow(orderId, btn) {
  const o = orderById(orderId);
  if (!o) return;
  await confirmAction('تسليم مكتبي', '<p>سيستلم العميل الشحنة ' + codeHtml(o.code) + ' من المكتب الآن.</p><div class="confirm-amount">المطلوب تحصيله: ' + moneyHtml(o.cod_amount) + '</div><p>يدخل المبلغ كشف الراسل كتحصيل مكتبي بلا عمولة مندوب.</p>', 'تأكيد التسليم المكتبي', async () => {
    await withButtonLock(btn, async () => {
      const r = await ApiClient.post('/api/orders/' + orderId + '/status', { status: 'delivered' });
      toast('تم التسليم المكتبي للشحنة ' + o.code + '.');
      /* إيصال استلام نقدية يطبع بعد التسليم المكتبي بتوقيعي العميل والخزنة. */
      printHtml('إيصال استلام نقدية — تسليم مكتبي', '<p>الشحنة: ' + codeHtml(r.code || o.code) + '</p><p>العميل: ' + esc(r.customer_name || o.customer_name) + '</p><p>المبلغ المستلم: ' + (r.prepaid ? 'مدفوع مسبقًا — لا تحصيل' : moneyHtml(r.collected ?? o.cod_amount)) + '</p>', ['توقيع العميل', 'توقيع الخزنة']);
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري التسليم…' });
  });
}
async function editClosedTrip(orderId, tripId, btn, tripCourierId) {
  const o = orderById(orderId);
  if (!o) return;
  const body = '<p>تعديل الشحنة ' + codeHtml(o.code) + ' داخل قسم مندوب مقفول. سيظهر التعديل في سجل القسم ويُحسب فرق الخزنة.</p>' +
    '<label>سبب التعديل <input name="reason" required placeholder="سبب واضح للتعديل"></label>' +
    '<label>أجرة المندوب <select name="multiplier"><option value="1">أجرة عادية</option><option value="1.5">مرة ونص</option><option value="2">مرتين</option><option value="3">ثلاث مرات</option></select></label>' +
    '<label>زيادة المعامل على <select name="extra_bearer"><option value="sender">الراسل</option><option value="company">الشركة</option></select></label>';
  await showModal({ title: 'تعديل رحلة مقفولة', bodyHtml: body, confirmText: 'حفظ التعديل', validate: v => String(v.reason || '').trim() ? '' : 'سبب التعديل مطلوب.', onConfirm: async values => {
    if (!navigator.onLine || sessionExpired) throw new Error('تعديل الرحلة المقفولة يحتاج اتصالًا وجلسة نشطة.');
    await withButtonLock(btn, async () => {
      const r = await ApiClient.post('/api/trips/' + tripId + '/edit-closed', { order_id: orderId, trip_courier_id: tripCourierId || undefined, multiplier: Number(values.multiplier), extra_bearer: values.extra_bearer, reason: values.reason });
      toast('تم تعديل القسم المقفول. فرق الخزنة: ' + moneyText(r.treasury_diff));
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري حفظ التعديل…' });
  } });
}

function selectedTrip() {
  const id = Number(($('#tripSelect') || {}).value);
  return indexes.trips.get(id) || null;
}
function selectedTripCourier() {
  const trip = selectedTrip();
  const id = Number(($('#tripCourierSelect') || {}).value);
  return trip ? tripSectionOf(trip, id) || (trip.sections || [])[0] || null : null;
}
function cashEntered() {
  const el = $('#cashReceived');
  return !!el && String(el.value).trim() !== '' && numVal(el.value) >= 0;
}
function updateCashDiff() {
  const box = $('#cashDiff');
  if (!box) return;
  const p = lastPreview && lastPreview.preview;
  if (!p) { box.textContent = ''; return; }
  const expected = numVal(p.courierRemitToOffice);
  if (!cashEntered()) { box.textContent = 'المطلوب توريده: ' + moneyText(expected) + ' — اكتب الكاش المستلم بعد العدّ.'; box.className = 'cash-diff'; return; }
  const diff = Math.round((expected - numVal($('#cashReceived').value)) * 100) / 100;
  box.textContent = 'المطلوب توريده: ' + moneyText(expected) + ' — ' + (diff > 0 ? 'الفرق الحالي عجز: ' + moneyText(diff) : diff < 0 ? 'الفرق الحالي زيادة: ' + moneyText(Math.abs(diff)) : 'الكاش مطابق للمطلوب.');
  box.className = 'cash-diff' + (diff > 0 ? ' warn' : '');
}
function updateTripControls() {
  const trip = selectedTrip();
  const section = selectedTripCourier();
  const closeBtn = $('#closeTrip');
  const cancelBtn = $('#cancelClose');
  const showBtn = $('#showClosing');
  const printBtn = $('#printTrip');
  const aggregateBtn = $('#closeAggregateTrip');
  if (!closeBtn) return;
  const blocked = !navigator.onLine || sessionExpired;
  const previewForSection = lastPreview && trip && section && Number(lastPreview.trip.id) === Number(trip.id) && lastPreview.preview.trip_courier && Number(lastPreview.preview.trip_courier.id) === Number(section.id);
  const hasBlockers = previewForSection && ((lastPreview.blockers || []).length || (lastPreview.preview.parcelsMissing || []).length || (lastPreview.preview.pendingEvasions || []).length);
  showBtn.disabled = !trip || !section;
  printBtn.disabled = !previewForSection;
  const receiptBtn = $('#printCashReceipt');
  if (receiptBtn) {
    receiptBtn.disabled = !(previewForSection && section && section.status === 'closed');
    receiptBtn.title = receiptBtn.disabled ? 'إيصال استلام النقدية يطبع بعد إغلاق قسم المندوب.' : '';
  }
  cancelBtn.disabled = !section || section.status !== 'awaiting_close' || blocked;
  const emptySection = previewForSection && !(lastPreview.preview.orders || []).length;
  const hasCash = cashEntered();
  closeBtn.disabled = !section || (section.status !== 'awaiting_close' && !emptySection) || !previewForSection || !!hasBlockers || blocked || !hasCash;
  closeBtn.title = !trip ? 'اختر رحلة أولًا.' : !section ? 'اختر قسم مندوب أولًا.' : section.status === 'closed' ? 'قسم المندوب مقفول نهائيًا.' : section.status !== 'awaiting_close' && !emptySection ? 'الإغلاق النهائي بعد طلب المندوب لتقفيلة قسمه.' : !previewForSection ? 'اعرض معاينة تقفيلة القسم أولًا.' : hasBlockers ? 'توجد موانع قبل إغلاق القسم.' : blocked ? 'الإغلاق النهائي يحتاج اتصالًا وجلسة نشطة.' : !hasCash ? 'اكتب الكاش المستلم فعليًا بعد العدّ قبل الإغلاق.' : '';
  cancelBtn.title = section && section.status === 'closed' ? 'قسم المندوب مقفول نهائيًا.' : '';
  if (aggregateBtn) {
    aggregateBtn.disabled = !trip || trip.status === 'closed' || blocked;
    aggregateBtn.title = !trip ? 'اختر رحلة أولًا.' : trip.status === 'closed' ? 'الرحلة المجمعة مقفولة.' : blocked ? 'إغلاق الرحلة يحتاج اتصالًا وجلسة نشطة.' : '';
  }
}
async function showClosing(btn) {
  const trip = selectedTrip();
  const section = selectedTripCourier();
  if (!trip || !section) return;
  const run = async () => {
    const r = await ApiClient.get('/api/trips/' + trip.id + '/closing-preview?trip_courier_id=' + section.id);
    lastPreview = r;
    const p = r.preview;
    /* الكاش يبدأ فارغًا: يُكتب بعد العدّ الفعلي، والفرق الحي يظهر أثناء الكتابة. */
    $('#cashReceived').value = '';
    updateCashDiff();
    const blockers = (r.blockers || []).concat((p.parcelsMissing || []).length ? ['طرود غير مسجلة بالمخزن: ' + p.parcelsMissing.join('، ')] : []).concat((p.pendingEvasions || []).length ? ['طلبات تهرب بانتظار القرار: ' + p.pendingEvasions.join('، ')] : []);
    $('#tripReport').innerHTML = '<p>' + esc(tripTitle(r.trip)) + ' — المندوب: ' + esc(p.trip_courier.courier_name || courierName(p.trip_courier.courier_user_id)) + ' — حالة القسم: ' + tripBadge(p.trip_courier.status) + ' — حالة الرحلة: ' + tripBadge(r.trip.status) + '</p>' +
      '<div class="report-grid">' +
      '<div>المحصل من العملاء<b>' + moneyHtml(p.cashCollected) + '</b></div>' +
      '<div>عمولات التسليم<b>' + moneyHtml(p.courier_breakdown ? p.courier_breakdown.delivery_commissions : p.courierDue) + '</b></div>' +
      '<div>عمولات التهرب المعتمد<b>' + moneyHtml(p.courier_breakdown ? p.courier_breakdown.evasion_commissions : 0) + '</b></div>' +
      '<div>خصومات مفقود/تالف على المندوب<b>' + moneyHtml(p.courier_breakdown ? p.courier_breakdown.incident_deductions : 0) + '</b></div>' +
      '<div>صافي خدمة المندوب المستحق<b>' + moneyHtml(p.courierDue) + '</b></div>' +
      '<div>رصيد سابق للمندوب<b>' + moneyHtml(p.openingCourierBalance) + '</b></div>' +
      '<div>المطلوب توريده للمكتب<b>' + moneyHtml(p.courierRemitToOffice) + '</b></div>' +
      '<div>مكسب الشركة<b>' + moneyHtml(p.companyEarned) + '</b></div>' +
      '<div>عمولات معلقة<b>' + moneyHtml(p.courierPending || 0) + '</b></div></div>' +
      (blockers.length ? '<p class="warn">موانع الإغلاق: ' + esc(blockers.join('؛ ')) + '</p>' : '<p>لا توجد موانع ظاهرة قبل الإغلاق النهائي.</p>') +
      ((p.orders || []).length ? '<h4>شحنات قسم المندوب (' + numHtml(p.orders.length) + ')</h4><div class="table-wrap"><table class="responsive-table"><thead><tr><th>الكود</th><th>العميل</th><th>الحالة</th><th>قيمة التحصيل</th><th>المحصل</th><th>عمولة المندوب</th><th>صافي الراسل</th></tr></thead><tbody>' +
        p.orders.map(o => '<tr><td data-label="الكود">' + codeHtml(o.code) + '</td><td data-label="العميل">' + esc(o.customer_name) + '</td><td data-label="الحالة">' + statusBadge(o.status) + '</td><td data-label="قيمة التحصيل">' + moneyHtml(o.money ? o.money.cod_amount : o.cod_amount) + '</td><td data-label="المحصل">' + moneyHtml(o.money ? o.money.actual_collected_amount : 0) + '</td><td data-label="عمولة المندوب">' + moneyHtml(o.money ? o.money.courier_due : 0) + '</td><td data-label="صافي الراسل" class="' + (o.money && o.money.merchant_net < 0 ? 'neg' : '') + '">' + moneyHtml(o.money ? o.money.merchant_net : 0) + '</td></tr>').join('') + '</tbody></table></div>' : '<p class="muted">لا شحنات في هذه الرحلة.</p>') +
      (p.trip_courier.edited_after_close ? '<p class="warn">عُدّل قسم هذا المندوب بعد الإغلاق ' + numHtml(p.trip_courier.edit_count || 0) + ' مرة. آخر تعديل بواسطة ' + esc(p.trip_courier.last_edited_by || '') + ' في ' + esc(fmtDate(p.trip_courier.last_edited_at)) + (p.trip_courier.last_edit_reason ? ' — السبب: ' + esc(p.trip_courier.last_edit_reason) : '') + '</p>' : '') +
      (p.trip_courier.status === 'closed' ? '<p>أُغلق القسم بواسطة ' + esc(p.trip_courier.closed_by || '') + ' في ' + esc(fmtDate(p.trip_courier.closed_at)) + ' — المستلم فعليًا: ' + moneyHtml(p.trip_courier.cash_received || 0) + '</p>' : '');
    updateTripControls();
  };
  try { if (btn) await withButtonLock(btn, run, { loadingText: 'جاري تجهيز المعاينة…' }); else await run(); }
  catch (e) { toast(e.message, true); }
}
async function closeTripFlow() {
  const trip = selectedTrip();
  const section = selectedTripCourier();
  const btn = $('#closeTrip');
  if (!trip || !section || !lastPreview || Number(lastPreview.trip.id) !== Number(trip.id) || !lastPreview.preview.trip_courier || Number(lastPreview.preview.trip_courier.id) !== Number(section.id)) return toast('اعرض معاينة تقفيلة قسم المندوب أولًا.', true);
  if (!navigator.onLine || sessionExpired) return toast('الإغلاق النهائي يحتاج اتصالًا وجلسة نشطة.', true);
  const p = lastPreview.preview;
  if (!cashEntered()) { $('#cashReceived').focus(); return toast('اكتب الكاش المستلم فعليًا بعد العدّ قبل الإغلاق النهائي.', true); }
  const cash = numVal($('#cashReceived').value);
  const shortage = Math.round((p.courierRemitToOffice - cash) * 100) / 100;
  const body = '<p>سيُغلق قسم المندوب ' + esc(section.courier_name || courierName(section.courier_user_id)) + ' نهائيًا داخل ' + esc(tripTitle(trip)) + '، دون انتظار بقية المناديب.</p>' +
    '<div class="confirm-amount">المطلوب توريده: ' + moneyHtml(p.courierRemitToOffice) + '</div>' +
    '<p>الكاش المستلم فعليًا: ' + moneyHtml(cash) + '</p>' +
    (shortage > 0 ? '<p class="warn">يوجد عجز كاش: ' + moneyHtml(shortage) + '</p>' : shortage < 0 ? '<p>توجد زيادة كاش: ' + moneyHtml(Math.abs(shortage)) + '</p>' : '<p>الكاش مطابق للمطلوب توريده.</p>');
  await confirmAction('تأكيد الإغلاق النهائي', body, 'إغلاق نهائي', async () => {
    await withButtonLock(btn, async () => {
      try {
        const r = await ApiClient.post('/api/trips/' + trip.id + '/confirm-close', { trip_courier_id: section.id, cash_received: cash });
        toast('أُغلق قسم المندوب نهائيًا.' + (r.cash_shortage ? ' عجز الكاش المسجل: ' + moneyText(r.cash_shortage) : ''));
      } catch (e) {
        if (e.status !== 502) throw e;
        await confirmAction('تقفيلة اضطرارية دون اتصال بالسحابة', '<p>' + esc(e.message) + '</p><p>التقفيلة الاضطرارية تُغلق الرحلة محليًا، وأي حركة مندوب متأخرة تصل بعد عودة الاتصال تتحول إلى استثناء مزامنة لمراجعة المكتب.</p>', 'تنفيذ التقفيلة الاضطرارية', async () => {
          const r2 = await ApiClient.post('/api/trips/' + trip.id + '/confirm-close', { trip_courier_id: section.id, cash_received: cash, emergency_offline: true });
          toast('أُغلق قسم المندوب بتقفيلة اضطرارية.' + (r2.cash_shortage ? ' عجز الكاش المسجل: ' + moneyText(r2.cash_shortage) : ''));
        }, { danger: true });
      }
      await load();
      await showClosing(null);
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري الإغلاق النهائي…' });
  }, { danger: true });
}
async function cancelCloseFlow() {
  const trip = selectedTrip();
  const section = selectedTripCourier();
  const btn = $('#cancelClose');
  if (!trip || !section) return;
  await confirmAction('إلغاء طلب التقفيلة', '<p>سيعود المندوب ' + esc(section.courier_name || courierName(section.courier_user_id)) + ' لتسجيل حالات قسمه في ' + esc(tripTitle(trip)) + '، ولن تُجرى أي تسوية مالية.</p>', 'إلغاء طلب التقفيلة', async () => {
    await withButtonLock(btn, async () => {
      await ApiClient.post('/api/trips/' + trip.id + '/cancel-close-request', { trip_courier_id: section.id });
      toast('أُلغي طلب التقفيلة وعاد قسم المندوب نشطًا.');
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري الإلغاء…' });
  });
}

async function closeAggregateFlow() {
  const trip = selectedTrip();
  const btn = $('#closeAggregateTrip');
  if (!trip) return;
  const open = (trip.sections || []).filter(s => s.status !== 'closed');
  if (!open.length) {
    await confirmAction('إغلاق الرحلة المجمعة', '<p>كل أقسام المناديب في ' + esc(tripTitle(trip)) + ' مقفولة. سيُغلق تجميع الرحلة.</p>', 'إغلاق الرحلة', async () => {
      await withButtonLock(btn, async () => { await ApiClient.post('/api/trips/' + trip.id + '/close', {}); toast('أُغلقت الرحلة المجمعة.'); await load(); }, { keepDisabledOnSuccess: true, loadingText: 'جاري إغلاق الرحلة…' });
    });
    return;
  }
  if (S.user.role !== 'manager') return toast('توجد أقسام مناديب لم تُقفل؛ الإغلاق الاستثنائي للمدير فقط مع سبب.', true);
  await showModal({
    title: 'إغلاق استثنائي للرحلة المجمعة',
    bodyHtml: '<p>توجد عهد مفتوحة للمناديب: ' + esc(open.map(s => s.courier_name || courierName(s.courier_user_id)).join('، ')) + '. ستُغلق الرحلة المجمعة وتبقى أقسامهم في قائمة العهد المعلقة، ويُمنعون من إسناد جديد حتى يقفلوا.</p><label>سبب الإغلاق الاستثنائي <input name="exception_reason" required></label>',
    confirmText: 'إغلاق استثنائي',
    validate: v => String(v.exception_reason || '').trim() ? '' : 'سبب الإغلاق الاستثنائي مطلوب.',
    onConfirm: async values => {
      await withButtonLock(btn, async () => {
        await ApiClient.post('/api/trips/' + trip.id + '/close', { exception_reason: values.exception_reason });
        toast('أُغلقت الرحلة استثنائيًا وبقيت العهد المفتوحة معلقة.');
        await load();
      }, { keepDisabledOnSuccess: true, loadingText: 'جاري الإغلاق الاستثنائي…' });
    }
  });
}

/* ---------- شاشة الرحلات: فتح رحلة، إدارة شحناتها، سحب الإسناد ---------- */
function renderTrips() {
  const table = $('#tripsTable');
  if (!table || !S || !['manager', 'office'].includes(S.user.role)) return;
  const pendingBox = $('#pendingCustodyBox');
  const pending = S.pending_custody || [];
  if (pendingBox) {
    pendingBox.innerHTML = pending.length ? '<div class="warn"><strong>عهد معلقة:</strong> ' + pending.map(s => esc((s.trip_title || ('رحلة ' + s.trip_id)) + ' — ' + (s.courier_name || courierName(s.courier_user_id)))).join('؛ ') + '. هؤلاء المناديب ممنوعون من إسناد جديد حتى يقفلوا أقسامهم.</div>' : '';
  }
  const trips = S.trips || [];
  const head = '<thead><tr><th>الرحلة المجمعة</th><th>أقسام المناديب</th><th>التقدم</th><th>الشحنات</th><th>الإجماليات</th><th>تاريخ الرحلة</th><th>إجراءات</th></tr></thead>';
  const guard = listGuardHtml('trips', 'جاري تحميل الرحلات…', 'تعذر تحميل الرحلات');
  const body = guard ? '<tr><td colspan="7">' + guard + '</td></tr>' : trips.map(t => {
    const sections = t.sections || [];
    const totals = t.totals || {};
    return '<tr>' +
      '<td data-label="الرحلة المجمعة">' + esc(tripTitle(t)) + '<br>' + tripBadge(t.status) + (t.pending_custody ? '<br><small class="warn">بها عهد معلقة</small>' : '') + (t.close_exception_reason ? '<br><small>سبب الإغلاق الاستثنائي: ' + esc(t.close_exception_reason) + '</small>' : '') + '</td>' +
      '<td data-label="أقسام المناديب">' + (sections.length ? sections.map(s => esc(s.courier_name || courierName(s.courier_user_id)) + ' — ' + esc(sectionStatusLabel(s.status)) + (s.edited_after_close ? ' — معدّل بعد الإغلاق' : '')).join('<br>') : '<small>لا أقسام بعد</small>') + '</td>' +
      '<td data-label="التقدم">مقفول ' + numHtml(t.sections_closed || 0) + ' من ' + numHtml(t.sections_total || 0) + '</td>' +
      '<td data-label="الشحنات">' + numHtml(t.orders_count || 0) + '</td>' +
      '<td data-label="الإجماليات">المحصل: ' + moneyHtml(totals.cash_collected || 0) + '<br>المطلوب توريده: ' + moneyHtml(totals.courier_remit_to_office || 0) + '<br>مكسب الشركة: ' + moneyHtml(totals.company_earned || 0) + '</td>' +
      '<td data-label="تاريخ الرحلة">' + esc(t.trip_date || fmtDate(t.created_at)) + '</td>' +
      '<td data-label="إجراءات"><button type="button" data-manage-trip="' + t.id + '">إدارة الشحنات</button> <button type="button" data-preview-trip="' + t.id + '">معاينة تقفيلة قسم</button></td></tr>';
  }).join('');
  table.innerHTML = head + '<tbody>' + (body || '<tr><td colspan="7">' + emptyState('لا توجد رحلات مطابقة', 'افتح أول رحلة مجمعة من البطاقة بالأعلى أو غيّر فلتر العرض.') + '</td></tr>') + '</tbody>';
  $$('[data-manage-trip]', table).forEach(b => b.onclick = () => manageTrip(Number(b.dataset.manageTrip)));
  $$('[data-preview-trip]', table).forEach(b => b.onclick = () => { $('#tripSelect').value = b.dataset.previewTrip; renderEntryData(); lastPreview = null; showClosing($('#showClosing')); });
}
async function fetchManagedTrip(tripId) {
  const [tripRes, readyRes, postponedRes] = await Promise.all([
    ApiClient.get('/api/trips/' + tripId + '/orders'),
    ApiClient.get('/api/orders?custody_status=warehouse_ready&limit=100'),
    ApiClient.get('/api/orders?custody_status=warehouse_postponed&limit=100')
  ]);
  managedTripOrders = tripRes.orders || [];
  managedTripSections = tripRes.sections || [];
  readyOrders = (readyRes.orders || []).concat(postponedRes.orders || []);
}
let managedTripCourierId = null;
function focusTripManage() {
  const card = $('#tripManageCard');
  if (card) card.scrollIntoView({ block: 'start' });
  const courierSel = $('#managedTripCourier');
  if (courierSel) setTimeout(() => courierSel.focus(), 60);
}
/* نقطة الإسناد الوحيدة: فتح إدارة رحلة اليوم النشطة (أو أحدث رحلة نشطة) مع تحديد الشحنات المطلوبة. */
async function openTripAssign(orderIds) {
  const ids = (orderIds || []).map(Number).filter(n => n > 0);
  navigate('trips', { after: async () => {
    const trips = S.trips || [];
    const today = todayKey();
    const target = trips.find(t => t.status === 'active' && t.trip_date === today) || trips.find(t => t.status === 'active');
    if (!target) {
      toast('افتح رحلة مجمعة أولًا من بطاقة «فتح رحلة» ثم أضف الشحنات من إدارة الرحلة.', true);
      const title = $('#newTripTitle'); if (title) title.focus();
      return;
    }
    await manageTrip(target.id, { keepSelection: true });
    ids.forEach(id => readySelected.add(id));
    renderTripManage();
    focusTripManage();
    if (ids.length) toast('حُددت ' + ids.length + ' شحنة في إدارة الرحلة؛ اختر المندوب ثم «إضافة المحدد».');
  } });
}
async function manageTrip(tripId, opts) {
  opts = opts || {};
  managedTripId = tripId;
  if (!opts.keepSelection) readySelected.clear();
  setListState('managedTrip', 'loading');
  renderTripManage();
  try {
    await fetchManagedTrip(tripId);
    setListState('managedTrip', 'ready');
    renderTripManage();
    if (opts.focus !== false) focusTripManage();
  } catch (e) { setListState('managedTrip', 'error', e); renderTripManage(); toast(e.message, true); }
}
function renderTripManage() {
  const box = $('#tripManage');
  if (!box || !S || !['manager', 'office'].includes(S.user.role)) return;
  const trip = managedTripId ? indexes.trips.get(Number(managedTripId)) : null;
  if (!trip) { box.innerHTML = emptyState('اختر رحلة لإدارتها', 'اضغط «إدارة الشحنات» بجانب أي رحلة في جدول الرحلات.'); return; }
  const mGuard = listGuardHtml('managedTrip', 'جاري تحميل شحنات الرحلة…', 'تعذر تحميل شحنات الرحلة');
  if (mGuard) { box.innerHTML = mGuard; return; }
  const active = trip.status === 'active';
  const sections = managedTripSections.length ? managedTripSections : (trip.sections || []);
  const sectionsHtml = '<h4>أقسام المناديب</h4>' + (sections.length ? '<div class="table-wrap"><table class="responsive-table"><thead><tr><th>المندوب</th><th>الحالة</th><th>الشحنات</th><th>تقفيلة مستقلة</th></tr></thead><tbody>' +
    sections.map(s => '<tr><td data-label="المندوب">' + esc(s.courier_name || courierName(s.courier_user_id)) + '</td><td data-label="الحالة">' + tripBadge(s.status) + (s.edited_after_close ? '<br><small class="warn">معدّل بعد الإغلاق</small>' : '') + '</td><td data-label="الشحنات">' + numHtml(managedTripOrders.filter(o => Number(o.current_trip_courier_id || (o.current_trip && o.current_trip.trip_courier_id) || (o.last_trip && o.last_trip.trip_courier_id)) === Number(s.id)).length) + '</td><td data-label="تقفيلة مستقلة"><button type="button" data-preview-section="' + s.id + '">معاينة تقفيلة هذا المندوب</button></td></tr>').join('') + '</tbody></table></div>' : emptyState('لا أقسام مناديب بعد', 'سيُنشأ قسم المندوب تلقائيًا عند إسناد أول شحنة إليه داخل هذه الرحلة.'));
  const ordersHtml = managedTripOrders.length ? '<div class="table-wrap"><table class="responsive-table"><thead><tr><th>الكود</th><th>العميل</th><th>المندوب</th><th>قيمة التحصيل</th><th>الحالة</th><th>إجراء</th></tr></thead><tbody>' +
    managedTripOrders.map(o => {
      const link = o.current_trip || o.last_trip || {};
      const section = sections.find(s => Number(s.id) === Number(o.current_trip_courier_id || link.trip_courier_id));
      const sectionActive = section && section.status === 'active';
      const transferable = active && sectionActive && ['withCourier', 'postponed', 'returned', 'cancelled', 'evasion'].includes(o.status);
      return '<tr><td data-label="الكود">' + codeHtml(o.code) + '</td><td data-label="العميل">' + esc(o.customer_name) + '<br>' + phoneHtml(o.phone) + '</td><td data-label="المندوب">' + esc(link.courier_name || (section ? section.courier_name : '') || '—') + '</td><td data-label="قيمة التحصيل">' + moneyHtml(o.cod_amount) + '</td><td data-label="الحالة">' + statusBadge(o.status) + '</td><td data-label="إجراء">' +
        (active && sectionActive && o.status === 'withCourier' ? '<button type="button" data-unassign="' + o.id + '">سحب الإسناد</button>' : '') +
        (transferable ? '<button type="button" data-transfer="' + o.id + '">نقل عهدة</button>' : '') +
        (!transferable && !(active && sectionActive && o.status === 'withCourier') ? '<small class="muted">' + (active ? 'لا إجراء متاح الآن' : 'الرحلة ليست نشطة') + '</small>' : '') +
        '</td></tr>';
    }).join('') + '</tbody></table></div>'
    : emptyState('الرحلة فارغة', 'أضف شحنات جاهزة بالمخزن من القائمة التالية.');
  const courierOpts = (S.couriers || []).map(c => '<option value="' + c.id + '"' + (Number(managedTripCourierId) === Number(c.id) ? ' selected' : '') + '>' + esc(c.name) + '</option>').join('');
  const readyHtml = S.user.role !== 'manager' ? '<p class="muted">إضافة الشحنات من إدارة الرحلة تصحيح للمدير فقط؛ الإسناد اليومي بالاسكان من قسم «المناديب».</p>' : active ? (readyOrders.length ? '<h4>شحنات جاهزة بالمخزن للإضافة (تصحيح مدير)</h4><label>المندوب المستلم داخل الرحلة <select id="managedTripCourier">' + courierOpts + '</select></label><div class="table-wrap"><table class="responsive-table"><thead><tr><th>تحديد</th><th>الكود</th><th>الراسل</th><th>العميل</th><th>قيمة التحصيل</th><th>العهدة</th></tr></thead><tbody>' +
    readyOrders.map(o => '<tr><td data-label="تحديد"><input type="checkbox" class="readyCheck" value="' + o.id + '" ' + (readySelected.has(Number(o.id)) ? 'checked' : '') + ' aria-label="تحديد الشحنة ' + esc(o.code) + '"></td><td data-label="الكود">' + codeHtml(o.code) + '</td><td data-label="الراسل">' + esc(merchantName(o.merchant_id)) + '</td><td data-label="العميل">' + esc(o.customer_name) + '</td><td data-label="قيمة التحصيل">' + moneyHtml(o.cod_amount) + '</td><td data-label="العهدة">' + esc(o.custody_label || '') + '</td></tr>').join('') + '</tbody></table></div><button type="button" id="addReadyToTrip" class="primary">إضافة المحدد لقسم المندوب</button>'
    : emptyState('لا شحنات جاهزة بالمخزن', 'تظهر الشحنات هنا بعد استلامها بالمخزن من الرواسل.')) : '<p class="muted">إضافة الشحنات وسحب الإسناد ونقل العهدة للرحلات المجمعة النشطة فقط.</p>';
  box.innerHTML = '<p>' + esc(tripTitle(trip)) + ' — ' + tripBadge(trip.status) + ' — شحناتها: ' + numHtml(managedTripOrders.length) + ' — مقفول ' + numHtml(trip.sections_closed || sections.filter(s => s.status === 'closed').length) + ' من ' + numHtml(trip.sections_total || sections.length) + '</p>' + sectionsHtml + ordersHtml + readyHtml;
  $$('[data-unassign]', box).forEach(b => b.onclick = () => unassignFlow(Number(b.dataset.unassign), b));
  $$('[data-transfer]', box).forEach(b => b.onclick = () => transferCustodyFlow(Number(b.dataset.transfer), b));
  $$('[data-preview-section]', box).forEach(b => b.onclick = () => { $('#tripSelect').value = trip.id; renderEntryData(); $('#tripCourierSelect').value = b.dataset.previewSection; lastPreview = null; showClosing($('#showClosing')); });
  $$('.readyCheck', box).forEach(c => c.onchange = () => { c.checked ? readySelected.add(Number(c.value)) : readySelected.delete(Number(c.value)); });
  const courierSel = $('#managedTripCourier');
  if (courierSel) courierSel.onchange = () => { managedTripCourierId = Number(courierSel.value) || null; };
  const addBtn = $('#addReadyToTrip');
  if (addBtn) addBtn.onclick = () => addReadyFlow(addBtn);
}
async function addReadyFlow(btn) {
  if (!managedTripId) return;
  const ids = Array.from(readySelected);
  if (!ids.length) return toast('حدّد شحنة جاهزة واحدة على الأقل.', true);
  try {
    await withButtonLock(btn, async () => {
      const courierId = Number(($('#managedTripCourier') || {}).value) || managedTripCourierId;
      if (!courierId) throw new Error('اختر المندوب المستلم داخل الرحلة.');
      managedTripCourierId = courierId;
      const r = await ApiClient.post('/api/trips/' + managedTripId + '/assign', { order_ids: ids, courier_user_id: courierId });
      readySelected.clear();
      toast('أُضيفت ' + r.assigned + ' شحنة لقسم المندوب.' + rejectedText(r.rejected));
      await load();
      /* السياق محفوظ: نفس الرحلة ونفس المندوب، والتركيز يعود لبطاقة الإدارة. */
      await manageTrip(managedTripId, { keepSelection: true });
    }, { loadingText: 'جاري الإضافة…' });
  } catch (e) { toast(e.message, true); }
}
async function transferCustodyFlow(orderId, btn) {
  const o = managedTripOrders.find(x => Number(x.id) === Number(orderId));
  if (!o) return;
  const currentCourierId = Number(o.current_trip && o.current_trip.courier_user_id || 0);
  const opts = (S.couriers || []).filter(c => Number(c.id) !== currentCourierId).map(c => '<option value="' + c.id + '">' + esc(c.name) + '</option>').join('');
  if (!opts) return toast('لا يوجد مندوب آخر لنقل العهدة إليه.', true);
  await showModal({
    title: 'نقل عهدة شحنة',
    bodyHtml: '<p>ستنتقل عهدة الشحنة ' + codeHtml(o.code) + ' داخل نفس الرحلة المجمعة إلى مندوب آخر، وتصبح مسؤولية الكاش والمرتجع عليه وحده.</p><label>المندوب المستلم <select name="to_courier_user_id">' + opts + '</select></label><label>ملاحظة النقل <input name="note" placeholder="سبب النقل (اختياري)"></label>',
    confirmText: 'نقل العهدة',
    onConfirm: async values => {
      await withButtonLock(btn, async () => {
        await ApiClient.post('/api/orders/' + orderId + '/transfer-custody', { to_courier_user_id: Number(values.to_courier_user_id), note: values.note || '' });
        toast('نُقلت عهدة الشحنة للمندوب المستلم.');
        await load();
        await manageTrip(managedTripId);
      }, { keepDisabledOnSuccess: true, loadingText: 'جاري نقل العهدة…' });
    }
  });
}
async function unassignFlow(orderId, btn) {
  const o = managedTripOrders.find(x => Number(x.id) === Number(orderId));
  await confirmAction('سحب إسناد شحنة', '<p>ستعود الشحنة ' + codeHtml(o ? o.code : orderId) + ' إلى المخزن ولن تظهر للمندوب في هذه الرحلة.</p>', 'سحب الإسناد', async () => {
    await withButtonLock(btn, async () => {
      const r = await ApiClient.post('/api/trips/' + managedTripId + '/unassign', { order_ids: [orderId] });
      toast(r.unassigned ? 'سُحب إسناد الشحنة وعادت للمخزن.' : 'لم يُسحب الإسناد.' + rejectedText(r.rejected), !r.unassigned);
      await load();
      await manageTrip(managedTripId);
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري السحب…' });
  });
}
function rejectedText(rejected) {
  if (!rejected || !rejected.length) return '';
  return ' رُفضت ' + rejected.length + ': ' + rejected.slice(0, 3).map(x => (x.code || x.id) + ' — ' + x.reason).join('؛ ') + (rejected.length > 3 ? '…' : '');
}
async function createTripFlow(btn) {
  const courierId = Number($('#newTripCourier').value) || null;
  try {
    await withButtonLock(btn, async () => {
      const r = await ApiClient.post('/api/trips', { title: ($('#newTripTitle') || {}).value || '', trip_date: ($('#newTripDate') || {}).value || '', courier_user_id: courierId, order_ids: [] });
      toast('فُتحت الرحلة المجمعة ' + r.id + '. أضف الشحنات الجاهزة من إدارة الرحلة مع اختيار المندوب.');
      await load();
      await manageTrip(r.id);
    }, { loadingText: 'جاري فتح الرحلة…' });
  } catch (e) { toast(e.message, true); }
}

function updateStatementButtons() {
  const settleBtn = $('#settleSender');
  const print = $('#printStatement');
  if (!settleBtn) return;
  const blocked = !navigator.onLine || sessionExpired;
  const has = !!lastStatement;
  const closing = has ? numVal(lastStatement.closing_balance) : 0;
  const rows = has ? (lastStatement.rows || []).length : 0;
  const closedAlready = has && !!lastStatement.statement_id;
  const nothingToSettle = rows === 0 && closing === 0;
  settleBtn.disabled = !has || closedAlready || nothingToSettle || blocked;
  print.disabled = !has;
  const hint = $('#statementHint');
  if (hint) hint.textContent = !has ? 'اعرض الكشف الأول لتفعيل التسوية والطباعة.' : (lastStatement.doc_no ? 'رقم المستند: ' + lastStatement.doc_no : 'الكشف معروض؛ التسوية والطباعة متاحتان.');
  settleBtn.title = !has ? 'اعرض الكشف أولًا.' : closedAlready ? 'هذا الكشف مسوّى بالفعل؛ اعرض الكشف من جديد للفترة التالية.' : nothingToSettle ? 'الرصيد صفر ولا شحنات للتسوية.' : blocked ? 'التسوية تحتاج اتصالًا وجلسة نشطة.' : closing > 0 ? 'سيُصرف الرصيد الموجب للراسل.' : closing < 0 ? 'سيُحصَّل الرصيد السالب من الراسل.' : 'سيُرحَّل الصافي صفر بإغلاق الكشف.';
  const handoverBtn = $('#statementHandoverBtn');
  if (handoverBtn) {
    const returnsReady = has ? numVal(lastStatement.returns_ready_count) : 0;
    handoverBtn.textContent = 'إذن تسليم المرتجعات للراسل' + (has ? ' (' + returnsReady + ' طرد)' : '');
    handoverBtn.disabled = !has || returnsReady <= 0 || blocked;
    handoverBtn.title = !has ? 'اعرض الكشف أولًا.' : returnsReady <= 0 ? 'لا مرتجعات نهائية بالمخزن لهذا الراسل.' : blocked ? 'إذن التسليم يحتاج اتصالًا وجلسة نشطة.' : '';
  }
}
function renderStatementBox(r) {
  const rows = r.rows || [];
  $('#statementBox').innerHTML = '<div class="report-grid">' +
    '<div>رصيد افتتاحي<b>' + moneyHtml(r.opening_balance || 0) + '</b></div>' +
    '<div>صافي الفترة<b>' + moneyHtml(r.period_net || 0) + '</b></div>' +
    '<div>رصيد الإغلاق<b class="' + (r.closing_balance < 0 ? 'neg' : '') + '">' + moneyHtml(r.closing_balance || 0) + '</b></div>' +
    (r.collection_from_sender ? '<div>تحصيل من الراسل<b>' + moneyHtml(r.collection_from_sender) + '</b></div>' : '') +
    (r.payout_to_sender ? '<div>مصروف للراسل<b>' + moneyHtml(r.payout_to_sender) + '</b></div>' : '') +
    (r.available_payout ? '<div>متاح للصرف<b>' + moneyHtml(r.available_payout) + '</b></div>' : '') + '</div>' +
    (r.statement_id ? '<p class="muted">كشف مغلق — رقم المستند: <strong dir="ltr">' + esc(r.doc_no || ('SET-' + String(r.statement_id).padStart(6, '0'))) + '</strong> — تنزيل XLSX سيجلب هذا الكشف المغلق نفسه.</p>' : '') +
    (rows.length ? '<div class="table-wrap"><table class="responsive-table"><thead><tr><th>الكود</th><th>الحالة</th><th>قيمة التحصيل</th><th>المحصل</th><th>خدمة مكتب</th><th>صافي الراسل</th><th>ملاحظات</th></tr></thead><tbody>' + rows.map(x => '<tr><td data-label="الكود">' + codeHtml(x.code) + '</td><td data-label="الحالة">' + statusBadge(x.display_status || x.status) + (x.delivery_channel === 'office' ? ' <small>تسليم مكتبي</small>' : '') + '</td><td data-label="قيمة التحصيل">' + moneyHtml(x.cod_amount) + '</td><td data-label="المحصل">' + moneyHtml(x.actual_collected_amount) + '</td><td data-label="خدمة مكتب">' + moneyHtml(x.office_service_fee) + '</td><td data-label="صافي الراسل" class="' + (x.merchant_net < 0 ? 'neg' : '') + '">' + moneyHtml(x.merchant_net) + '</td><td data-label="ملاحظات">' + esc(x.notes || '') + '</td></tr>').join('') + '</tbody></table></div>' : emptyState('لا توجد شحنات في هذا الكشف', 'ستظهر الشحنات بعد إغلاق رحلاتها أو تسليمها مكتبيًا وقبل إدراجها في كشف سابق.')) +
    ((r.payouts || []).length ? '<h4>حركات الصرف الأخيرة</h4>' + r.payouts.map(p => '<div class="audit-row"><span>صرف ' + moneyHtml(p.amount) + (p.note ? ' — ' + esc(p.note) : '') + '<br><small>بواسطة ' + esc(p.created_by || '') + '</small></span><small>' + esc(fmtDate(p.created_at)) + '</small></div>').join('') : '') +
    (numVal(r.closing_balance) === 0 && rows.length ? '<p class="muted">الصافي صفر؛ التسوية ستغلق الكشف وترحّل صفرًا.</p>' : '');
  updateStatementButtons();
}
async function statement(action, btn, opts) {
  opts = opts || {};
  const mid = $('#statementSender').value;
  if (!mid) return toast('اختر راسلًا أولًا.', true);
  if (action && (!navigator.onLine || sessionExpired)) return toast('إغلاق كشف الراسل يحتاج اتصالًا وجلسة نشطة.', true);
  if (!action) { setListState('statement', 'loading'); $('#statementBox').innerHTML = loadingState('جاري تحميل كشف الراسل…'); }
  const run = async () => {
    const body = action === 'payout' ? { positive_action: 'payout' } : { negative_action: action };
    const r = action ? await ApiClient.post('/api/merchants/' + mid + '/close-statement', body) : await ApiClient.get('/api/merchants/' + mid + '/statement');
    lastStatement = r;
    setListState('statement', 'ready');
    renderStatementBox(r);
    if (action) {
      toast('أُغلق كشف الراسل.' + (r.payout_to_sender ? ' وصُرف له ' + moneyText(r.payout_to_sender) + '.' : ''));
      /* بعد الإغلاق يبقى الكشف المغلق معروضًا حتى ينزّل XLSX الصحيح؛ لا نستبدله بكشف الفترة التالية. */
      const closed = r;
      await load();
      lastStatement = closed;
      renderStatementBox(closed);
    }
  };
  try { if (btn) await withButtonLock(btn, run, { keepDisabledOnSuccess: !!action, loadingText: action ? 'جاري إغلاق الكشف…' : 'جاري عرض الكشف…' }); else await run(); }
  catch (e) { toast(e.message, true); if (!action) { setListState('statement', 'error', e); $('#statementBox').innerHTML = errorState('statement', 'تعذر تحميل كشف الراسل'); } if (opts.throwOnError) throw e; }
}
/* تسوية بزر واحد: التأكيد يعرض الحالة المحسوبة، والخادم يقرر المسار من الإشارة. */
async function settleFlow(btn) {
  const mid = $('#statementSender').value;
  if (!mid) return toast('اختر راسلًا أولًا.', true);
  if (!lastStatement) return toast('اعرض الكشف أولًا.', true);
  const closing = numVal(lastStatement.closing_balance);
  const stateText = closing > 0 ? 'رصيد موجب — سيُصرف للراسل' : closing < 0 ? 'رصيد سالب — سيُحصَّل من الراسل' : 'الصافي صفر — سيُغلق الكشف ويُرحَّل صفر';
  const body = '<p>تسوية كشف ' + esc(merchantName(mid)) + ': ' + esc(stateText) + '.</p>' +
    '<div class="confirm-amount">رصيد الإغلاق: ' + moneyHtml(closing) + '</div>' +
    '<label>طريقة الدفع <select name="payment_method"><option value="cash">نقدي</option><option value="instapay">إنستاباي</option><option value="vodafone_cash">فودافون كاش</option><option value="bank">بنك</option></select></label>' +
    '<label>رقم مرجع التحويل <input name="payment_reference" placeholder="رقم العملية (اختياري)"></label>';
  await showModal({ title: 'تسوية حساب الراسل', bodyHtml: body, confirmText: 'تنفيذ التسوية', onConfirm: async values => {
    await withButtonLock(btn, async () => {
      const r = await ApiClient.post('/api/merchants/' + mid + '/settle', { payment_method: values.payment_method, payment_reference: values.payment_reference || '' });
      toast(r.action === 'payout' ? 'سُوّي الكشف وصُرف ' + moneyText(r.amount) + ' للراسل.' : r.action === 'collect' ? 'سُوّي الكشف وحُصّل ' + moneyText(r.amount) + ' من الراسل.' : 'سُوّي الكشف ورُحّل الصافي صفر.');
      const closed = { ...lastStatement, statement_id: r.statement_id, doc_no: r.doc_no || ('SET-' + String(r.statement_id).padStart(6, '0')), closing_balance: r.closing_balance, payout_to_sender: r.payout_to_sender, collection_from_sender: r.collection_from_sender, available_payout: 0 };
      await load();
      lastStatement = closed;
      renderStatementBox(closed);
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري التسوية…' });
  } });
}

function renderExceptions() {
  const box = $('#syncExceptions');
  if (!box || !S || !['manager', 'office'].includes(S.user.role)) return;
  const list = S.sync_exceptions || [];
  const exGuard = listGuardHtml('exceptions', 'جاري تحميل استثناءات المزامنة…', 'تعذر تحميل استثناءات المزامنة');
  box.innerHTML = exGuard ? exGuard : list.length ? list.map(e => {
    const o = e.order_id ? orderById(e.order_id) : null;
    return '<div class="exception-row"><span>' + esc(actionLabel(e.action)) + (o ? ' — الشحنة ' + codeHtml(o.code) : '') + '<br>' + esc(arabizeText(e.reason)) + '<br><small>' + esc(fmtDate(e.created_at)) + '</small></span><span class="card-actions"><button type="button" data-resolve-ex="' + e.id + '">اعتماد سعر المكتب</button><button type="button" data-resolve-ex-courier="' + e.id + '">اعتماد مبلغ المندوب</button></span></div>';
  }).join('') : emptyState('لا توجد استثناءات مفتوحة', 'ستظهر هنا تعارضات المزامنة التي تحتاج حسم المحاسب قبل التقفيلة.');
  $$('[data-resolve-ex]', box).forEach(b => b.onclick = () => resolveExceptionFlow(b.dataset.resolveEx, 'accept_server_price', b));
  $$('[data-resolve-ex-courier]', box).forEach(b => b.onclick = () => resolveExceptionFlow(b.dataset.resolveExCourier, 'accept_courier_amount', b));
  refreshActionStates();
}
async function resolveExceptionFlow(id, resolution, btn) {
  const label = resolution === 'accept_courier_amount' ? 'اعتماد مبلغ المندوب' : 'اعتماد سعر المكتب';
  await confirmAction('حسم استثناء المزامنة', '<p>سيُحسم الاستثناء بخيار: ' + esc(label) + '.</p>', 'حسم الاستثناء', async () => {
    await withButtonLock(btn, async () => {
      if (!navigator.onLine || sessionExpired) throw new Error('حسم الاستثناء يحتاج اتصالًا وجلسة نشطة.');
      await ApiClient.post('/api/sync/exceptions/' + id + '/resolve', { resolution });
      toast('تم حسم استثناء المزامنة.');
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري الحسم…' });
  });
}
function filteredAudit() {
  const q = ($('#auditSearch').value || '').trim().toLowerCase();
  const action = $('#auditActionFilter').value;
  return (S.audit || []).filter(a => (!action || a.action === action) && (!q || [a.user_name, actionLabel(a.action), entityLabel(a.entity), a.entity_id, a.reason].join(' ').toLowerCase().includes(q)));
}
function renderAuditRows(rows, total) {
  const box = $('#auditBox');
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (auditPage > pages) auditPage = pages;
  $('#auditCount').textContent = total ? 'المعروض ' + rows.length + ' من ' + total + ' حركة' : '';
  const aGuard = listGuardHtml('audit', 'جاري تحميل سجل التدقيق…', 'تعذر تحميل سجل التدقيق من الخادم');
  box.innerHTML = (aGuard && listState('audit').status === 'error' ? aGuard + '<p class="muted">المعروض أدناه آخر نسخة محلية محفوظة.</p>' : '') + (rows.length ? rows.map(a => '<div class="audit-row"><span>' + esc(actionLabel(a.action)) + ' — ' + esc(entityLabel(a.entity)) + (a.entity_id ? ' ' + numHtml(a.entity_id) : '') + '<br><small>' + esc(a.user_name || 'النظام') + (a.reason ? ' — السبب: ' + esc(a.reason) : '') + '</small></span><small>' + esc(fmtDate(a.created_at)) + '</small></div>').join('') : aGuard && listState('audit').status === 'loading' ? aGuard : emptyState('لا توجد حركات مطابقة', 'غيّر البحث أو فلتر الحركة لعرض سجل آخر.'));
  $('#auditPager').innerHTML = total > PAGE_SIZE ? pagerHtml(auditPage, total, 'audit') : '';
  $$('[data-pager="audit"]').forEach(b => b.onclick = () => { auditPage = Number(b.dataset.page); renderAudit(); });
}
function renderAuditLocal() {
  const list = filteredAudit();
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  if (auditPage > pages) auditPage = pages;
  renderAuditRows(list.slice((auditPage - 1) * PAGE_SIZE, auditPage * PAGE_SIZE), list.length);
}
async function loadAuditPage() {
  const seq = ++auditFetchSeq;
  const q = ($('#auditSearch').value || '').trim();
  const action = $('#auditActionFilter').value;
  const params = new URLSearchParams({ page: String(auditPage), page_size: String(PAGE_SIZE) });
  if (action) params.set('action', action);
  if (q) params.set('q', q);
  try {
    const r = await ApiClient.get('/api/audit?' + params.toString());
    if (seq !== auditFetchSeq) return;
    auditPage = Number(r.page) || auditPage;
    setListState('audit', 'ready');
    renderAuditRows(r.audit || [], Number(r.total) || 0);
  } catch (e) {
    if (seq === auditFetchSeq) {
      if (e.status === 401) handleSessionExpired();
      else toast('تعذر تحميل سجل التدقيق من الخادم: ' + e.message, true);
      setListState('audit', 'error', e);
      renderAuditLocal();
    }
  }
}
function renderAudit() {
  const box = $('#auditBox');
  if (!box || !S || !['manager', 'office'].includes(S.user.role)) return;
  if (navigator.onLine && !sessionExpired) { setListState('audit', 'loading'); renderAuditLocal(); loadAuditPage(); }
  else renderAuditLocal();
}

const WAREHOUSE_CATEGORIES = [
  { id: 'all', label: 'الكل' },
  { id: 'returned', label: 'مرتجعات' },
  { id: 'postponed', label: 'مؤجلات' },
  { id: 'partial', label: 'باقي تسليم جزئي' },
  { id: 'exchange', label: 'بدائل طرد مقابل طرد' },
  { id: 'other', label: 'طرود أخرى' }
];
function warehousePendingOrders() { return whReturns; }
/* تجهيز الصوت بعد أول تفاعل مستخدم في شاشة الفرز: المتصفحات تمنع AudioContext قبل نقرة،
   فبدون التجهيز يصمت المسح بعد تحديث الصفحة. */
function primeAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = beep.ctx || (beep.ctx = new AC());
    if (ctx.state === 'suspended') ctx.resume();
  } catch (e) {}
}
function beep(freq, ms) {
  try {
    primeAudio();
    const ctx = beep.ctx;
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = freq === true ? 880 : freq === false ? 220 : (freq || 880);
    osc.connect(gain); gain.connect(ctx.destination);
    gain.gain.value = 0.15;
    osc.start();
    setTimeout(() => osc.stop(), ms || 120);
  } catch (e) {}
}
let lastScanCode = '';
let lastScanAt = 0;
/* طابور مسح متتالٍ: الكود يُلتقط ويُفرغ الحقل فورًا، ثم يُعالج بالتتابع
   دون فقد؛ لكل مسح نتيجته ونغمته حتى عند مسح 50 طردًا متتاليًا. */
const warehouseScanQueue = ShippingCalc.createScanQueue(code => processScanReceive(code));
function scanReceive(rawCode) {
  const code = ShippingCalc.normalizeScanInput(String(rawCode || '').trim()).trim();
  if (!code) return Promise.resolve();
  return warehouseScanQueue.push(code);
}
async function processScanReceive(code) {
  const box = $('#scanBox');
  const result = $('#scanResult');
  const now = Date.now();
  /* نفس الكود خلال ثانيتين: نتيجة تكرار هادئة لهذا المسح بلا طلب خادم جديد. */
  if (ShippingCalc.shouldIgnoreScan(lastScanCode, lastScanAt, code, now, 2000)) {
    if (box) box.className = 'scan-box scan-dup';
    if (result) result.textContent = 'تم مسحه للتو: ' + code;
    const dupInput = $('#scanCode');
    if (dupInput) dupInput.focus();
    return;
  }
  lastScanCode = String(code || '').trim();
  lastScanAt = now;
  try {
    const courierMatch = String(code || '').trim().match(/^C-(\d+)$/i);
    if (courierMatch) {
      const courier = ((S && S.couriers) || []).find(c => Number(c.id) === Number(courierMatch[1]));
      if (!courier) throw new Error('كود مندوب غير معروف: ' + code);
      returnSessionCourierId = Number(courier.id);
      returnSessionGeneral = false;
      returnSessionAt = Date.now();
      renderWarehouseLocationControls();
      await refreshReturnSessionProgress();
      beep(660, 100);
      if (box) box.className = 'scan-box scan-ok';
      if (result) result.textContent = 'بدأت جلسة رجوع للمندوب ' + courier.name + '. امسح طروده الراجعة الآن.';
      return;
    }
    if (/^LOC-/i.test(String(code || '').trim())) {
      const locCode = String(code).replace(/^LOC-/i, '').trim().toUpperCase();
      const loc = ((S && S.warehouse_locations) || []).find(l => String(l.code || '').toUpperCase() === locCode);
      if (!loc) throw new Error('كود مكان غير معروف: ' + code + ' — أضفه من الإعدادات/البيانات الأساسية أولًا.');
      warehouseSessionLocation = loc;
      warehouseSessionLocationAt = Date.now();
      renderWarehouseLocationControls();
      beep(660, 100);
      if (box) box.className = 'scan-box scan-ok';
      if (result) result.textContent = 'جلسة مكان: ' + (loc.scan_code || ('LOC-' + loc.code)) + ' — ' + loc.name + '. الطرود التالية على هذا الرف حتى مسح رف آخر.';
      return;
    }
    const payload = { mode: 'auto', codes: [code] };
    const sessionLoc = activeWarehouseSessionLocation();
    if (sessionLoc) { payload.session_location_code = sessionLoc.scan_code || ('LOC-' + sessionLoc.code); warehouseSessionLocationAt = Date.now(); }
    const retSession = activeReturnSession();
    if (retSession.courierId) { payload.return_courier_user_id = retSession.courierId; returnSessionAt = Date.now(); }
    else if (retSession.general) payload.general_intake = true;
    const r = await ApiClient.post('/api/warehouse/receive-bulk', payload);
    const item = (r.results || [])[0] || {};
    if (item.result === 'custody_conflict') {
      beep(220, 220);
      if (box) box.className = 'scan-box scan-err';
      if (result) result.textContent = 'تعارض عهدة: ' + item.code + ' — ' + item.message;
      toast(item.message || 'تعارض عهدة: الطرد على رف المشاكل بانتظار حسم المكتب.', true);
    } else if (item.result === 'received_intake' || item.result === 'received_return') {
      beep(880, 120);
      if (box) box.className = 'scan-box scan-ok';
      if (result) result.textContent = 'تم الاستلام: ' + item.code + ' — ' + item.message;
      /* بعد الاستلام مباشرة: زر إسناد لرحلة دون بحث جديد عن الشحنة. */
      const nextBox = $('#scanNext');
      if (nextBox) {
        nextBox.innerHTML = '<button type="button" class="primary big" data-scan-assign>إسناد لرحلة الآن</button>';
        const assignBtn = nextBox.querySelector('[data-scan-assign]');
        if (assignBtn) assignBtn.onclick = async () => {
          const found = (S.orders || []).find(o => String(o.code) === String(item.code));
          if (found) return openTripAssign([found.id]);
          try {
            const r2 = await ApiClient.get('/api/orders?q=' + encodeURIComponent(item.code) + '&limit=5');
            const match = (r2.orders || []).find(o => String(o.code) === String(item.code));
            if (match) return openTripAssign([match.id]);
          } catch (e) {}
          toast('استُلمت الشحنة؛ افتح إدارة الرحلة وستجدها ضمن الجاهز بالمخزن.', true);
          openTripAssign([]);
        };
      }
    } else if (item.result === 'duplicate') {
      beep(440, 90); setTimeout(() => beep(440, 90), 140);
      if (box) box.className = 'scan-box scan-dup';
      if (result) result.textContent = 'تكرار: ' + code + ' — ' + item.message;
    } else {
      beep(220, 220);
      if (box) box.className = 'scan-box scan-err';
      if (result) result.textContent = 'خطأ: ' + code + ' — ' + (item.message || 'تعذر الاستلام.');
    }
    await loadRouteData('warehouse');
    await refreshBootCounters();
    renderWarehouse();
  } catch (e) {
    beep(220, 220);
    if (box) box.className = 'scan-box scan-err';
    if (result) result.textContent = 'خطأ: ' + e.message;
  }
  await refreshReturnSessionProgress();
  const input = $('#scanCode');
  if (input) input.focus();
}
function isInteractiveElement(el) {
  return !!el && el !== document.body && (!!el.isContentEditable || (el.matches && el.matches('input,select,textarea,button,[contenteditable="true"]')));
}
function shouldFocusScan() {
  return currentRoute === 'warehouse' && !isInteractiveElement(document.activeElement);
}
function locationLabel(o) {
  if (!o || !o.warehouse_location) return '';
  const loc = o.warehouse_location;
  return 'مكان المخزن: ' + (loc.scan_code || ('LOC-' + (loc.code || ''))) + ' — ' + (loc.name || '');
}
function locationBadgeHtml(o) {
  const label = locationLabel(o);
  return label ? '<span class="warehouse-location">' + esc(label) + '</span>' : '';
}
function custodyFlagsHtml(o) {
  if (!o) return '';
  let html = '';
  if (o.not_found) html += '<span class="bad">مش لاقيه' + (o.not_found_by ? ' — علّمه ' + esc(o.not_found_by) : '') + (o.not_found_at ? ' — ' + esc(fmtDate(o.not_found_at)) : '') + '</span>';
  if (o.custody_conflict) html += '<span class="bad">الأوردر ده متسجل مع المندوب ' + esc(o.custody_conflict.courier_name || '') + '</span>';
  return html;
}
function renderWarehouseLocationControls() {
  if (warehouseSessionLocation && Date.now() - warehouseSessionLocationAt > WAREHOUSE_SESSION_IDLE_MS) { warehouseSessionLocation = null; warehouseSessionLocationAt = 0; }
  if (returnSessionCourierId && Date.now() - returnSessionAt > WAREHOUSE_SESSION_IDLE_MS) { returnSessionCourierId = null; returnSessionAt = 0; }
  const locations = (S && S.warehouse_locations) || [];
  const sel = $('#warehouseLocationSelect');
  if (sel) {
    const current = warehouseSessionLocation ? String(warehouseSessionLocation.id) : '';
    sel.innerHTML = '<option value="">مكان تلقائي حسب نوع الطرد</option>' + locations.map(loc => '<option value="' + loc.id + '">' + esc(loc.scan_code || ('LOC-' + loc.code)) + ' — ' + esc(loc.name) + '</option>').join('');
    sel.value = current;
  }
  const retSel = $('#returnSessionCourier');
  if (retSel) {
    const couriers = (S && S.couriers) || [];
    retSel.innerHTML = '<option value="">امسح كود المندوب لفتح جلسة الرجوع</option><option value="general">استلام من غير مندوب (راسل / مكتب)</option>' + couriers.map(c => '<option value="' + c.id + '">جلسة رجوع: ' + esc(c.name) + '</option>').join('');
    retSel.value = returnSessionGeneral ? 'general' : (returnSessionCourierId ? String(returnSessionCourierId) : '');
  }
  const retStatus = $('#returnSessionStatus');
  if (retStatus) {
    const courier = returnSessionCourierId ? ((S && S.couriers) || []).find(c => Number(c.id) === Number(returnSessionCourierId)) : null;
    retStatus.textContent = courier
      ? 'جلسة رجوع: ' + courier.name + ' — امسح طروده الراجعة؛ طرد مندوب آخر يذهب رف المشاكل.'
      : returnSessionGeneral
        ? 'استلام من غير مندوب (راسل / مكتب) — لطرود الراسل فقط؛ طرد بعهدة مندوب يذهب رف المشاكل.'
        : 'امسح كود المندوب لفتح جلسة الرجوع قبل مسح طروده الراجعة.';
  }
  const session = $('#locationSession');
  if (session) session.textContent = warehouseSessionLocation
    ? 'جلسة مكان: ' + (warehouseSessionLocation.scan_code || ('LOC-' + warehouseSessionLocation.code)) + ' — ' + warehouseSessionLocation.name + ' (كل الطرود التالية على هذا الرف حتى مسح رف آخر؛ تنتهي بعد 10 دقائق خمول)'
    : 'جلسة مكان: تلقائي — العادي على رف فرز منطقته، والمرتجع/اللاغي على رف راسله، والمؤجل على رف تاريخه.';
}
/* تقدم جلسة الرجوع حيًا: اسم المندوب كبيرًا وعدّاد «رجّع X من Y» والناقص. */
async function refreshReturnSessionProgress() {
  const box = $('#returnSessionProgress');
  if (!box) return;
  const session = activeReturnSession();
  if (!session.courierId) { box.innerHTML = ''; return; }
  try {
    const r = await ApiClient.get('/api/warehouse/return-session-progress?courier_user_id=' + session.courierId);
    const missing = r.missing || [];
    box.innerHTML = '<div class="return-progress"><strong class="return-progress-name">' + esc(r.courier_name) + '</strong>' +
      '<span class="return-progress-count">رجّع ' + numHtml(r.returned_count) + ' من ' + numHtml(r.expected_total) + '</span>' +
      (missing.length
        ? '<ul class="return-progress-missing">' + missing.map(m => '<li>' + codeHtml(m.code) + ' — ' + statusBadge(m.status) + (m.pieces_total > 1 ? ' — ناقص ' + numHtml(m.pieces_missing) + ' من ' + numHtml(m.pieces_total) + ' قطعة' : '') + '</li>').join('') + '</ul>'
        : '<p class="muted">كل الطرود المتوقع رجوعها استُلمت.</p>') + '</div>';
  } catch (e) { /* التقدم تحسين عرض؛ فشله لا يعطّل المسح */ }
}
function renderWarehouse() {
  const listBox = $('#warehouseList');
  if (!listBox || !S || !['manager', 'office', 'warehouse'].includes(S.user.role)) return;
  renderWarehouseLocationControls();
  const alertsBox = $('#warehouseAlerts');
  if (alertsBox) {
    const a = whAlerts || {};
    const parts = [];
    (a.intake_shortages || []).forEach(s => parts.push('<div class="attention-row"><span>نقص استلام من ' + esc(s.merchant_name) + ': متوقع ' + numHtml(s.expected_count) + ' واستُلم ' + numHtml(s.received_count) + ' — الناقص ' + numHtml(s.shortage) + '<br><small>قارن مع الشيت قبل التوزيع.</small></span></div>'));
    if (a.stale_red) parts.push('<div class="attention-row"><span>عهدة راكدة أكثر من 48 ساعة: ' + numHtml(a.stale_red) + ' شحنة</span></div>');
    if (a.stale_yellow) parts.push('<div class="attention-row"><span>عهدة راكدة أكثر من 24 ساعة: ' + numHtml(a.stale_yellow) + ' شحنة</span></div>');
    if (a.return_overdue) parts.push('<div class="attention-row"><span>مرتجعات بالمخزن أكثر من 72 ساعة: ' + numHtml(a.return_overdue) + ' — سلّمها للراسل بإذن تسليم.</span></div>');
    if (a.not_found) parts.push('<div class="attention-row"><span>طرود معلّمة «مش لاقيه»: ' + numHtml(a.not_found) + ' — دوّر عليها بالبحث؛ أي مسح لها يلغي العلامة.</span></div>');
    if (a.custody_conflicts) parts.push('<div class="attention-row"><span>تعارضات عهدة على رف المشاكل: ' + numHtml(a.custody_conflicts) + ' — المكتب يحسمها بتسجيل الوجود بالمخزن.</span></div>');
    if (a.parcel_shortages) parts.push('<div class="attention-row"><span>عجز طرود مفتوح باسم مناديب: ' + numHtml(a.parcel_shortages) + ' — الإسناد الجديد لهم موقوف حتى الحسم.</span></div>');
    alertsBox.innerHTML = parts.join('');
  }
  const postponedBox = $('#postponedReassign');
  if (postponedBox) {
    const postponedCount = (S.counts && S.counts.warehouse_postponed) || 0;
    const canAssign = ['manager', 'office'].includes(S.user.role);
    postponedBox.innerHTML = postponedCount ? '<div class="next-step"><span class="next-code">مؤجلات بالمخزن جاهزة لإعادة الإسناد: ' + numHtml(postponedCount) + '</span>' +
      (canAssign ? '<button type="button" class="primary" data-postponed-assign>فتحها للإسناد في رحلة اليوم</button>' : '<span class="muted">الإسناد من شاشة الرحلات بالمكتب.</span>') + '</div>' : '';
    const pBtn = postponedBox.querySelector('[data-postponed-assign]');
    if (pBtn) pBtn.onclick = async () => {
      await withButtonLock(pBtn, async () => {
        const r = await ApiClient.get('/api/warehouse/queue?mode=postponed&limit=200');
        openTripAssign((r.orders || []).map(o => o.id));
      }, { loadingText: 'جاري فتح المؤجلات…' });
    };
  }
  const pending = whReturns;
  const counts = {};
  WAREHOUSE_CATEGORIES.forEach(c => counts[c.id] = c.id === 'all' ? pending.length : pending.filter(o => warehouseCategory(o) === c.id).length);
  $('#warehouseChips').innerHTML = WAREHOUSE_CATEGORIES.map(c => '<button type="button" class="chip' + (warehouseFilter === c.id ? ' active' : '') + '" data-wh-filter="' + c.id + '">' + esc(c.label) + ' — ' + numHtml(counts[c.id] || 0) + '</button>').join('');
  $$('[data-wh-filter]').forEach(b => b.onclick = () => { warehouseFilter = b.dataset.whFilter; renderWarehouse(); });
  const qRaw = ($('#warehouseSearch').value || '').trim();
  const q = qRaw.toLowerCase();
  /* بحث «دوّر على أوردر»: كود مكتوب بتخطيط عربي يُحوَّل ويُبحث به أيضًا،
     دون تحويل بحث الأسماء العربية الحرة. */
  const qNorm = ShippingCalc.normalizeScanInput(qRaw).trim().toLowerCase();
  const qCodeLike = qNorm !== q && (/[0-9]/.test(qNorm) || /^(loc-|c-)/.test(qNorm));
  const matchQ = o => !q || orderSearchText(o).includes(q) || (qCodeLike && orderSearchText(o).includes(qNorm));
  const list = pending.filter(o => (warehouseFilter === 'all' || warehouseCategory(o) === warehouseFilter) && matchQ(o));
  $('#warehouseCount').textContent = 'بانتظار الاستلام من الرواسل: ' + (whIntakeTotal || whIntake.length) + ' — طرود راجعة: ' + (whReturnsTotal || pending.length);
  const whGuard = listGuardHtml('warehouse', 'جاري تحميل قوائم المخزن…', 'تعذر تحميل قوائم المخزن');
  const intakeBox = $('#intakeList');
  if (intakeBox) {
    const intakeList = whIntake.filter(matchQ);
    intakeBox.innerHTML = whGuard ? whGuard : intakeList.length ? intakeList.map(o => '<article class="warehouse-card"><h4>' + codeHtml(o.code) + ' — ' + esc(o.customer_name) + '</h4><p><span class="badge badge-neutral">' + esc(o.custody_label || 'بانتظار الاستلام من الراسل') + '</span> ' + locationBadgeHtml(o) + ' ' + custodyFlagsHtml(o) + '</p><p>الراسل: ' + esc(merchantName(o.merchant_id)) + ' — المنطقة: ' + esc(areaName(o)) + '</p>' + (canReceiveWarehouse() ? '<div class="card-actions"><button type="button" class="primary big" data-intake-receive="' + esc(o.code) + '">استلام من الراسل</button></div>' : '') + '</article>').join('') : emptyState('لا شحنات بانتظار الاستلام من الرواسل', 'الشحنات المستوردة أو المسجلة حديثًا تظهر هنا حتى تُستلم بالمخزن.');
    $$('[data-intake-receive]', intakeBox).forEach(b => b.onclick = () => scanReceive(b.dataset.intakeReceive));
  }
  listBox.innerHTML = whGuard ? whGuard : list.length ? list.map(o => {
    const cat = WAREHOUSE_CATEGORIES.find(c => c.id === warehouseCategory(o));
    return '<article class="warehouse-card"><h4>' + codeHtml(o.code) + ' — ' + esc(o.customer_name) + '</h4>' +
      '<p>' + statusBadge(o.status) + ' <span class="badge badge-neutral">' + esc(cat ? cat.label : 'طرد') + '</span> ' + locationBadgeHtml(o) + ' ' + custodyFlagsHtml(o) + '</p>' +
      '<p>الراسل: ' + esc(merchantName(o.merchant_id)) + ' — المنطقة: ' + esc(areaName(o)) + ' — الهاتف: ' + phoneHtml(o.phone) + '</p>' +
      '<p>العهدة: ' + esc(o.custody_summary || o.custody_label || '') + (o.last_scan_at ? ' — آخر مسح: ' + esc(o.last_scan_label || '') + ' ' + esc(fmtDate(o.last_scan_at)) + (o.last_scan_by ? ' بواسطة ' + esc(o.last_scan_by) : '') : '') + '</p>' +
      (o.status === 'partial' && o.partial_desc ? '<p>وصف الجزء الراجع: ' + esc(o.partial_desc) + '</p>' : '') +
      (o.is_exchange && o.status === 'delivered' ? '<p>المطلوب استلام الطرد البديل من العميل.</p>' : '') +
      '<p class="muted">تاريخ الشحنة: ' + esc(fmtDate(o.created_at)) + '</p>' +
      (o.status === 'withCourier' ? '<p class="warn">قسم المندوب بانتظار التقفيلة؛ سجّل حالة الشحنة أولًا ثم أكّد استلامها بالمخزن.</p>' : canReceiveWarehouse() ? '<div class="card-actions"><button type="button" class="primary big" data-wh-receive="' + o.id + '" data-ex="' + (o.is_exchange && o.status === 'delivered' ? 1 : 0) + '">تأكيد استلام الطرد</button></div>' : '<p class="muted">تأكيد الاستلام صلاحية أمين المخزن أو المدير.</p>') + '</article>';
  }).join('') : emptyState('لا توجد طرود راجعة بانتظار الاستلام', 'عند تسجيل مرتجع أو مؤجل أو باقي جزئي أو بديل ستظهر الطرود هنا لتأكيد استلامها بالمخزن.');
  $$('[data-wh-receive]', listBox).forEach(b => b.onclick = () => confirmWarehouseReceipt(Number(b.dataset.whReceive), b.dataset.ex === '1', b));
  const storedBox = $('#warehouseStoredList');
  if (storedBox) {
    const storedList = whStored.filter(matchQ);
    storedBox.innerHTML = whGuard ? whGuard : storedList.length ? storedList.map(o => '<article class="warehouse-card"><h4>' + codeHtml(o.code) + ' — ' + esc(o.customer_name) + '</h4><p>' + statusBadge(o.status) + ' ' + locationBadgeHtml(o) + ' ' + custodyFlagsHtml(o) + '</p><p>العهدة: ' + esc(o.custody_summary || o.custody_label || '') + ' — الراسل: ' + esc(merchantName(o.merchant_id)) + ' — المنطقة: ' + esc(areaName(o)) + '</p><p class="muted">آخر مسح: ' + (o.last_scan_at ? esc(o.last_scan_label || '') + ' — ' + esc(fmtDate(o.last_scan_at)) + (o.last_scan_by ? ' — بواسطة ' + esc(o.last_scan_by) : '') : 'لا مسح مسجل') + '</p><div class="card-actions"><button type="button" class="big" data-not-found="' + o.id + '">مش لاقيه</button></div></article>').join('') : emptyState('لا طرود مخزنة حاليًا', 'الطرود المستلمة بالمخزن تظهر هنا بمكانها الفعلي.');
    $$('[data-not-found]', storedBox).forEach(b => b.onclick = () => markNotFound(Number(b.dataset.notFound), b));
  }
  preserveSelectValue($('#handoverSender'), (S.merchants || []).map(m => '<option value="' + m.id + '">' + esc(m.name) + '</option>').join(''));
  preserveSelectValue($('#receiptSender'), (S.merchants || []).map(m => '<option value="' + m.id + '">' + esc(m.name) + '</option>').join(''));
  const scanInput = $('#scanCode');
  if (scanInput && shouldFocusScan()) setTimeout(() => { if (shouldFocusScan()) scanInput.focus(); }, 30);
}

async function markNotFound(id, btn) {
  await withButtonLock(btn, async () => {
    await ApiClient.post('/api/orders/' + id + '/not-found', {});
    toast('سُجل الطرد «مش لاقيه»؛ أي مسح لاحق له يلغي العلامة تلقائيًا.');
    await loadRouteData('warehouse');
    renderWarehouse();
    if (warehouseLookupResults.length) renderWarehouseLookup();
  }, { loadingText: 'جاري التعليم…' });
}
function warehouseLookupCardHtml(o) {
  const canRegister = ['manager', 'office'].includes(S.user.role) && o.custody_conflict;
  return '<article class="warehouse-card lookup-card"><h4>' + codeHtml(o.code) + ' — ' + esc(o.customer_name) + '</h4>' +
    '<p>' + statusBadge(o.status) + ' ' + locationBadgeHtml(o) + ' ' + custodyFlagsHtml(o) + '</p>' +
    '<p><strong>العهدة الحالية:</strong> ' + esc(o.custody_summary || o.custody_label || '') + '</p>' +
    (o.warehouse_location ? '<p class="warehouse-location-big">' + esc(o.warehouse_location.scan_code || ('LOC-' + o.warehouse_location.code)) + ' — ' + esc(o.warehouse_location.name) + '</p>' : '') +
    '<p>آخر مسح: ' + (o.last_scan_at ? esc(o.last_scan_label || '') + ' — ' + esc(fmtDate(o.last_scan_at)) + (o.last_scan_by ? ' — بواسطة ' + esc(o.last_scan_by) : '') : 'لا مسح مسجل') + '</p>' +
    '<p>الراسل: ' + esc(merchantName(o.merchant_id)) + ' — المنطقة: ' + esc(areaName(o)) + ' — الهاتف: ' + phoneHtml(o.phone) + (o.external_ref ? ' — باركود الشركة: <bdi dir="ltr">' + esc(o.external_ref) + '</bdi>' : '') + '</p>' +
    '<div class="card-actions"><button type="button" class="big" data-lookup-not-found="' + o.id + '">مش لاقيه</button>' +
    (o.not_found && S.user && S.user.role === 'manager' ? '<button type="button" class="big" data-lookup-not-found-clear="' + o.id + '">حسم العلامة (مدير)</button>' : '') +
    '<button type="button" class="big" data-lookup-barcode="' + o.id + '">' + (o.external_ref ? 'تغيير باركود الشركة' : 'ربط باركود الشركة') + '</button>' +
    (canRegister ? '<button type="button" class="primary big" data-register-warehouse="' + o.id + '">تسجيل وجوده بالمخزن</button>' : '') + '</div></article>';
}
function renderWarehouseLookup() {
  const box = $('#warehouseLookupResult');
  if (!box) return;
  box.innerHTML = warehouseLookupResults.length ? warehouseLookupResults.map(warehouseLookupCardHtml).join('') : emptyState('لا نتائج', 'جرّب كود الأوردر أو رقم الهاتف أو جزءًا من اسم العميل.');
  $$('[data-lookup-not-found]', box).forEach(b => b.onclick = () => markNotFound(Number(b.dataset.lookupNotFound), b));
  $$('[data-lookup-not-found-clear]', box).forEach(b => b.onclick = () => clearNotFoundFlow(Number(b.dataset.lookupNotFoundClear), b));
  $$('[data-register-warehouse]', box).forEach(b => b.onclick = () => registerInWarehouseFlow(Number(b.dataset.registerWarehouse), b));
  $$('[data-lookup-barcode]', box).forEach(b => b.onclick = () => linkBarcodeFlow(Number(b.dataset.lookupBarcode), b));
}
async function warehouseLookup() {
  const input = $('#warehouseLookupInput');
  const q = input ? input.value.trim() : '';
  if (!q) return toast('اكتب كود الأوردر أو الهاتف أو اسم العميل أولًا.', true);
  const r = await ApiClient.get('/api/warehouse/lookup?q=' + encodeURIComponent(q));
  warehouseLookupResults = r.orders || [];
  renderWarehouseLookup();
}
async function clearNotFoundFlow(id, btn) {
  const o = warehouseLookupResults.find(x => x.id === id) || orderById(id);
  if (!o) return;
  const body = '<p>حسم علامة «مش لاقيه» بلا مسح فعلي للمدير فقط، ويُسجل السبب في سجل التدقيق. البحث وحده لا يزيل العلامة.</p>' +
    '<label>سبب الحسم <input name="reason" required placeholder="مثال: اتسلم للراسل يدوي"></label>';
  await openActionModal('حسم علامة «مش لاقيه» — ' + o.code, body, 'حسم العلامة', async form => {
    const reason = form.elements.reason.value.trim();
    if (!reason) throw new Error('سبب الحسم إلزامي.');
    await ApiClient.post('/api/orders/' + id + '/not-found-clear', { reason });
    toast('حُسمت علامة «مش لاقيه» وسُجل السبب.');
    await loadRouteData('warehouse');
    await warehouseLookup();
    renderWarehouse();
  }, btn);
}
async function registerInWarehouseFlow(id, btn) {
  const o = warehouseLookupResults.find(x => x.id === id) || orderById(id);
  if (!o) return;
  const conflictName = o.custody_conflict ? o.custody_conflict.courier_name : '';
  const body = '<p>الأوردر ده متسجل مع المندوب <strong>' + esc(conflictName) + '</strong> لكنه موجود فعليًا بالمخزن. التسجيل يعيد العهدة للمخزن مع سجل تدقيق وتنبيه للمندوب.</p>' +
    '<label>سبب التسجيل <input name="reason" required placeholder="مثال: وُجد على رف المشاكل أثناء الفرز"></label>' +
    '<label>مكان الطرد بالمخزن <select name="warehouse_location_id"><option value="">تلقائي حسب نوع الطرد</option>' + ((S.warehouse_locations || []).map(loc => '<option value="' + loc.id + '">' + esc(loc.scan_code || ('LOC-' + loc.code)) + ' — ' + esc(loc.name) + '</option>').join('')) + '</select></label>';
  await openActionModal('تسجيل وجوده بالمخزن — ' + o.code, body, 'تسجيل بالمخزن', async form => {
    const reason = form.elements.reason.value.trim();
    if (!reason) throw new Error('سبب التسجيل إلزامي.');
    const payload = { reason };
    if (form.elements.warehouse_location_id.value) payload.warehouse_location_id = Number(form.elements.warehouse_location_id.value);
    await ApiClient.post('/api/orders/' + id + '/register-in-warehouse', payload);
    toast('سُجل وجود الطرد بالمخزن وعادت عهدته للمخزن.');
    await loadRouteData('warehouse');
    await warehouseLookup();
    renderWarehouse();
  }, btn);
}
function followupOrdersByStatus(status) { return (S.orders || []).filter(o => o.status === status); }
function renderFollowup() {
  const box = $('#followupList');
  if (!box || !S || !['manager', 'followup'].includes(S.user.role)) return;
  const fd = followupData || {};
  const pending = followupTab === 'pending' ? (fd.evasions || []) : [];
  const postponed = followupTab === 'postponed' ? (fd.orders || []) : [];
  const returnedList = followupTab === 'returned' ? (fd.orders || []) : [];
  const cancelled = followupTab === 'cancelled' ? (fd.orders || []) : [];
  const decisions = followupTab === 'decisions' ? (fd.evasions || []) : [];
  const tabTotal = fd.total || 0;
  const tabs = [
    { id: 'pending', label: 'تهرب بانتظار القرار', count: followupTab === 'pending' ? tabTotal : ((S.counts || {}).evasion_pending || 0) },
    { id: 'postponed', label: 'مؤجلة', count: followupTab === 'postponed' ? tabTotal : null },
    { id: 'returned', label: 'مرتجعات', count: followupTab === 'returned' ? tabTotal : null },
    { id: 'cancelled', label: 'ملغية', count: followupTab === 'cancelled' ? tabTotal : null },
    { id: 'decisions', label: 'سجل القرارات', count: followupTab === 'decisions' ? tabTotal : null }
  ];
  $('#followupTabs').innerHTML = tabs.map(t => '<button type="button" class="subtab' + (followupTab === t.id ? ' active' : '') + '" data-fu-tab="' + t.id + '">' + esc(t.label) + (t.count !== null ? ' — ' + numHtml(t.count) : '') + '</button>').join('');
  $$('[data-fu-tab]').forEach(b => b.onclick = async () => { followupTab = b.dataset.fuTab; await loadRouteData('followup'); renderFollowup(); });
  const q = ($('#followupSearch').value || '').trim().toLowerCase();
  const matchOrder = o => !q || orderSearchText(o || {}).includes(q);
  let html = '';
  let count = 0;
  if (followupTab === 'pending') {
    const list = pending.filter(e => matchOrder(orderById(e.order_id)));
    count = list.length;
    html = list.length ? list.map(e => {
      const o = orderById(e.order_id) || {};
      return '<article class="evasion-card"><h4>' + codeHtml(o.code || e.order_id) + ' — ' + esc(o.customer_name || '') + '</h4>' +
        '<p>' + evasionBadge(e.status) + ' — الهاتف: ' + phoneHtml(o.phone) + '</p>' +
        '<p>العنوان: ' + esc(o.address || '—') + ' — المنطقة: ' + esc(areaName(o)) + '</p>' +
        '<p>موقع التهرب: ' + esc(e.location_text || 'غير مكتوب') + (e.lat != null && e.lng != null ? ' — إحداثيات: ' + numHtml(Number(e.lat).toFixed(5) + ', ' + Number(e.lng).toFixed(5)) : '') + '</p>' +
        (e.gps ? '<p><span class="badge badge-ok">موقع GPS</span></p>' : '<p><span class="badge badge-red">موقع يدوي دون GPS</span></p>') +
        (e.photo_path ? '<p><a href="' + esc(e.photo_path) + '" target="_blank" rel="noopener">فتح صورة إثبات التهرب</a></p>' : '<p class="warn">لا توجد صورة مرفوعة بعد.</p>') +
        '<p class="muted">وصل الطلب في ' + esc(fmtDate(e.created_at)) + '</p>' +
        contactLinks(o, { lat: e.lat, lng: e.lng }) +
        '<div class="card-actions"><button type="button" class="primary big" data-ev-approve="' + e.id + '" ' + (e.photo_path ? '' : 'disabled title="الاعتماد يشترط صورة إثبات؛ الصورة لم تصل بعد."') + '>اعتماد التهرب</button><button type="button" class="big" data-ev-reject="' + e.id + '">رفض الطلب</button>' + whatsappButtonsHtml(o) + '</div></article>';
    }).join('') : emptyState('لا توجد طلبات تهرب بانتظار القرار', 'عند إرسال مندوب طلب تهرب سيظهر هنا مع الصورة والموقع ووسائل الاتصال.');
  } else if (['postponed', 'returned', 'cancelled'].includes(followupTab)) {
    const list = (followupTab === 'postponed' ? postponed : followupTab === 'returned' ? returnedList : cancelled).filter(matchOrder);
    count = list.length;
    const emptyTitle = followupTab === 'postponed' ? 'لا توجد شحنات مؤجلة' : followupTab === 'returned' ? 'لا توجد مرتجعات' : 'لا توجد شحنات ملغية';
    const convertible = o => followupTab === 'postponed' && o.custody_status === 'warehouse_postponed' && !o.settled && !o.statement_id && !o.incident_type;
    const bulkBar = followupTab === 'postponed' && list.some(convertible)
      ? '<div class="next-step"><span class="next-code">إرجاع مؤجلات بالمخزن للراسل:</span>' +
        '<button type="button" data-return-convert-selected>إرجاع المحدد</button>' +
        '<label>أو كل مؤجلات راسل <select id="fuConvertMerchant">' + (S.merchants || []).map(m => '<option value="' + m.id + '">' + esc(m.name) + '</option>').join('') + '</select></label>' +
        '<button type="button" data-return-convert-merchant>إرجاع مؤجلات الراسل</button></div>'
      : '';
    html = list.length ? bulkBar + list.map(o => '<article class="followup-card"><h4>' + (convertible(o) ? '<label><input type="checkbox" class="fuConvertCheck" value="' + o.id + '" aria-label="تحديد الشحنة ' + esc(o.code) + ' للإرجاع"> </label>' : '') + codeHtml(o.code) + ' — ' + esc(o.customer_name) + '</h4><p>' + statusBadge(o.status) + ' — الهاتف: ' + phoneHtml(o.phone) + '</p><p>العنوان: ' + esc(o.address || '—') + ' — المنطقة: ' + esc(areaName(o)) + ' — الراسل: ' + esc(merchantName(o.merchant_id)) + '</p>' + (reasonText(o) ? '<p><strong>' + esc(reasonText(o)) + '</strong></p>' : '') + (o.notes ? '<p>ملاحظات: ' + esc(o.notes) + '</p>' : '') + '<p class="muted">تاريخ الشحنة: ' + esc(fmtDate(o.created_at)) + (o.postpone_count ? ' — مرات التأجيل: ' + numHtml(o.postpone_count) + (o.merchant_max_attempts ? ' من ' + numHtml(o.merchant_max_attempts) : '') : '') + (o.postpone_until ? ' — مؤجلة حتى: ' + esc(o.postpone_until) : '') + '</p>' + contactLinks(o) + '<div class="card-actions">' + (convertible(o) ? '<button type="button" class="big" data-return-convert="' + o.id + '">إرجاع للراسل</button>' : '') + whatsappButtonsHtml(o) + '</div></article>').join('') : emptyState(emptyTitle, 'ستظهر الشحنات هنا عند تسجيلها بهذه الحالة مع سببها.');
  } else {
    const list = decisions.filter(e => matchOrder(orderById(e.order_id)));
    count = list.length;
    html = list.length ? list.map(e => { const o = orderById(e.order_id) || {}; return '<div class="audit-row"><span>' + codeHtml(o.code || e.order_id) + ' — ' + esc(o.customer_name || '') + '<br>' + evasionBadge(e.status) + (e.status === 'rejected' ? ' <small>النتيجة: ' + esc(STATUSES[e.reject_target] || 'مؤجل') + '</small>' : '') + '<br><small>القرار بواسطة ' + esc(e.reviewed_by || '—') + '</small></span><small>' + esc(fmtDate(e.reviewed_at || e.created_at)) + '</small></div>'; }).join('') : emptyState('لا توجد قرارات مسجلة بعد', 'بعد اعتماد طلب تهرب أو رفضه سيظهر القرار هنا بتاريخه واسم المراجع.');
  }
  $('#followupCount').textContent = count ? 'المعروض ' + count : '';
  const fuGuard = listGuardHtml('followup', 'جاري تحميل المتابعة…', 'تعذر تحميل المتابعة');
  box.innerHTML = fuGuard || html;
  $$('[data-ev-approve]', box).forEach(b => b.onclick = () => evDecisionFlow(b.dataset.evApprove, 'approve', b));
  $$('[data-ev-reject]', box).forEach(b => b.onclick = () => evDecisionFlow(b.dataset.evReject, 'reject', b));
  bindWhatsappButtons(box);
  $$('[data-return-convert]', box).forEach(b => b.onclick = () => returnConversionFlow([Number(b.dataset.returnConvert)], b));
  const selBtn = box.querySelector('[data-return-convert-selected]');
  if (selBtn) selBtn.onclick = () => {
    const ids = $$('.fuConvertCheck', box).filter(c => c.checked).map(c => Number(c.value));
    if (!ids.length) return toast('حدد شحنة مؤجلة واحدة على الأقل أولًا.', true);
    returnConversionFlow(ids, selBtn);
  };
  const merBtn = box.querySelector('[data-return-convert-merchant]');
  if (merBtn) merBtn.onclick = () => {
    const sel = box.querySelector('#fuConvertMerchant');
    const mid = sel ? Number(sel.value) : 0;
    if (!mid) return toast('اختر الراسل أولًا.', true);
    returnConversionFlow([], merBtn, mid);
  };
  refreshActionStates();
}
async function evDecisionFlow(id, decision, btn) {
  const ev = (S.evasion_requests || []).find(e => String(e.id) === String(id));
  const o = ev ? orderById(ev.order_id) || {} : {};
  const approve = decision === 'approve';
  const body = '<p>الشحنة ' + codeHtml(o.code || id) + ' — العميل: ' + esc(o.customer_name || '') + '</p>' +
    (approve ? '<p>اعتماد التهرب يعني احتساب الشحن على الراسل واستحقاق المندوب لعمولته وفق إعدادات الشركة.</p>' : '<p>رفض التهرب يعني عدم احتساب عمولة التهرب، وستتحول الشحنة إلى الحالة المختارة.</p><label>حالة الشحنة بعد الرفض <select name="reject_target"><option value="postponed">مؤجل</option><option value="returned">مرتجع</option></select></label><label>سبب الحالة بعد الرفض <select name="status_reason_code"><option value="">اختر السبب…</option></select></label><label>ملاحظة السبب <input name="status_reason_note" placeholder="إلزامية عند اختيار أخرى"></label>');
  await showModal({ title: approve ? 'تأكيد اعتماد التهرب' : 'تأكيد رفض التهرب', bodyHtml: body, confirmText: approve ? 'اعتماد التهرب' : 'رفض الطلب', danger: approve, confirmDisabled: !approve, onOpen: (overlay, confirmBtn) => {
    if (approve) return;
    const targetSel = overlay.querySelector('[name="reject_target"]');
    const reasonSel = overlay.querySelector('[name="status_reason_code"]');
    const noteInput = overlay.querySelector('[name="status_reason_note"]');
    const fillReasons = () => {
      const map = window.ShippingCalc && window.ShippingCalc.reasonsForStatus ? window.ShippingCalc.reasonsForStatus(targetSel.value) : STATUS_REASONS;
      reasonSel.innerHTML = '<option value="">اختر السبب…</option>' + Object.entries(map).map(([c, l]) => '<option value="' + c + '">' + esc(l) + '</option>').join('');
      refresh();
    };
    const refresh = () => { confirmBtn.disabled = !reasonSel.value || (reasonSel.value === 'other' && !(noteInput && noteInput.value.trim())); };
    targetSel.addEventListener('change', fillReasons);
    reasonSel.addEventListener('change', refresh);
    if (noteInput) noteInput.addEventListener('input', refresh);
    fillReasons();
  }, validate: v => {
    if (approve) return '';
    if (!v.status_reason_code) return 'اختر سبب الحالة بعد الرفض صراحة.';
    if (v.status_reason_code === 'other' && !String(v.status_reason_note || '').trim()) return 'سبب «أخرى» يحتاج ملاحظة.';
    return '';
  }, onConfirm: async values => {
    await withButtonLock(btn, async () => {
      if (!navigator.onLine || sessionExpired) throw new Error('قرار التهرب يحتاج اتصالًا وجلسة نشطة.');
      await ApiClient.post('/api/evasion/' + id + '/decision', { decision, reject_target: values.reject_target || 'postponed', status_reason_code: values.status_reason_code || '', status_reason_note: values.status_reason_note || '' });
      toast('تم تسجيل قرار التهرب.');
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري تسجيل القرار…' });
  } });
}

function courierTrip() {
  if (!S) return null;
  return (S.trips || []).find(t => (t.section_status || t.status) === 'active' || (t.section_status || t.status) === 'awaiting_close') || (S.trips || [])[0] || null;
}
function courierTripOrders(trip) {
  if (!trip) return [];
  const byId = new Map((S.orders || []).map(o => [Number(o.id), o]));
  // ترتيب الإسناد الحالي هو ذيل القائمة؛ الترتيب اليدوي المحفوظ لا يُمسح عند وصول شحنات جديدة.
  const assignmentIds = (S.trip_orders || [])
    .filter(t => trip.trip_courier_id ? Number(t.trip_courier_id) === Number(trip.trip_courier_id) : Number(t.trip_id) === Number(trip.id))
    .slice().sort((a, b) => Number(a.id) - Number(b.id))
    .map(t => Number(t.order_id)).filter(id => byId.has(id));
  const saved = courierRouteOrder[String(trip.trip_courier_id || trip.id)] || courierRouteOrder[String(trip.id)] || [];
  const merged = window.ShippingCalc && window.ShippingCalc.mergeCourierRouteOrder
    ? window.ShippingCalc.mergeCourierRouteOrder(saved, assignmentIds)
    : assignmentIds;
  return merged.map(id => byId.get(Number(id))).filter(Boolean);
}
function saveCourierRoute(tripId, orders) {
  courierRouteOrder[String(tripId)] = orders.map(o => Number(o.id));
  try { localStorage.setItem('shippingCourierRouteOrder', JSON.stringify(courierRouteOrder)); } catch (e) {}
}
function courierDone(order) {
  return ['delivered', 'partial', 'returned', 'cancelled'].includes(order.status) || (order.status === 'evasion' && order.evasionApproved);
}
function renderCourierTransferRequests() {
  const box = $('#transferRequests');
  if (!box || !S || S.user.role !== 'courier') return;
  const data = S.transferRequests || {};
  const incoming = data.incoming || [];
  const outgoing = data.outgoing || [];
  let html = '';
  if (incoming.length) {
    html += '<h4>طلبات نقل تحتاج موافقتك</h4>' + incoming.map(r => '<article class="courier-card"><h4>' + codeHtml(r.order_code) + ' — ' + esc(r.customer_name || '') + '</h4><p>المندوب ' + esc(r.to_courier_name || '') + ' مسح الطرد وطلب نقل عهدته إليه. الطرد ما زال على اسمك ومسؤوليتك حتى توافق.</p><div class="card-actions"><button type="button" class="primary big" data-transfer-approve="' + r.id + '">موافقة على نقل العهدة</button><button type="button" class="big" data-transfer-reject="' + r.id + '">رفض النقل</button></div></article>').join('');
  }
  if (outgoing.length) {
    html += '<h4>طلبات نقل أرسلتها</h4>' + outgoing.map(r => '<article class="courier-card"><h4>' + codeHtml(r.order_code) + ' — ' + esc(r.customer_name || '') + '</h4><p>بانتظار موافقة المندوب ' + esc(r.from_courier_name || '') + '؛ الطرد على اسمه ومسؤوليته حتى يوافق.</p></article>').join('');
  }
  box.innerHTML = html || '<p class="muted">لا طلبات نقل عهدة معلقة.</p>';
  $$('[data-transfer-approve]', box).forEach(b => b.onclick = () => courierTransferDecision(Number(b.dataset.transferApprove), 'approve', b));
  $$('[data-transfer-reject]', box).forEach(b => b.onclick = () => courierTransferDecision(Number(b.dataset.transferReject), 'reject', b));
}
async function courierTransferDecision(id, decision, btn) {
  await withButtonLock(btn, async () => {
    await ApiClient.post('/api/courier/transfer-requests/' + id + '/' + decision, {});
    toast(decision === 'approve' ? 'وافقت على نقل العهدة؛ الطرد أصبح على اسم المندوب المستلم.' : 'رفضت نقل العهدة؛ الطرد باقٍ على اسمك.');
    await loadRouteData('courier');
    renderCourier();
  }, { loadingText: 'جاري تسجيل القرار…' });
}
async function courierTransferScan() {
  const input = $('#transferScanCode');
  const result = $('#transferScanResult');
  const code = input ? input.value.trim() : '';
  if (!code) return toast('امسح كود الطرد أولًا.', true);
  try {
    const r = await ApiClient.post('/api/courier/transfer-scan', { code });
    beep(true);
    if (result) result.textContent = r.message || 'سُجل مسح النقل.';
    toast(r.message || 'سُجل مسح النقل.');
    await loadRouteData('courier');
    renderCourier();
  } catch (e) {
    beep(false);
    if (result) result.textContent = e.message;
    toast(e.message, true);
  }
  const again = $('#transferScanCode');
  if (again) { again.value = ''; again.focus(); }
}
function renderCourier() {
  const box = $('#courierOrders');
  if (!box || !S || S.user.role !== 'courier') return;
  const tripGroups = (S.courierTrips && S.courierTrips.length ? S.courierTrips.map(g => g.trip) : (S.trips || [])).filter(t => (t.section_status || t.status) === 'active' || (t.section_status || t.status) === 'awaiting_close');
  const filter = $('#courierFilter').value || 'remaining';
  let totalOrders = 0, totalDone = 0, totalCollected = 0, totalRemainingCod = 0;
  const sections = tripGroups.map(trip => {
    const orders = courierTripOrders(trip);
    const done = orders.filter(courierDone).length;
    totalOrders += orders.length; totalDone += done;
    totalCollected += orders.reduce((s, o) => s + numVal(o.actual_collected_amount), 0);
    totalRemainingCod += orders.filter(o => !courierDone(o)).reduce((s, o) => s + numVal(o.cod_amount), 0);
    const visible = orders.filter(o => filter === 'all' ? true : filter === 'done' ? courierDone(o) : !courierDone(o));
    const cards = visible.length ? visible.map(o => {
      const idx = orders.findIndex(x => Number(x.id) === Number(o.id));
      const recorded = o.status !== 'withCourier';
      return '<article class="courier-card" data-courier-card="' + o.id + '"><h4>' + codeHtml(o.code) + ' — ' + esc(o.customer_name) + '</h4>' +
        '<p>' + statusBadge(o.status) + '</p>' + (reasonText(o) ? '<p><strong>' + esc(reasonText(o)) + '</strong></p>' : '') + (o.incident_type ? '<p>حادث مسجل من المكتب: ' + esc(STATUSES[o.incident_type] || '') + ' على حساب ' + esc(INCIDENT_BEARERS[o.incident_bearer] || '') + '</p>' : '') + (o.notes ? '<p>ملاحظات: ' + esc(o.notes) + '</p>' : '') + '<p>' + esc(o.address || 'لا عنوان مكتوب') + ' — ' + esc(areaName(o)) + '</p>' +
        '<p>الهاتف: ' + phoneHtml(o.phone) + '</p><p>المطلوب تحصيله: <strong>' + moneyHtml(o.cod_amount) + '</strong></p>' +
        contactLinks(o, { className: 'courier-contact' }) +
        '<div class="route-actions"><button type="button" data-route-up="' + o.id + '" data-trip="' + trip.id + '" ' + (idx <= 0 ? 'disabled' : '') + '>أعلى في المسار</button><button type="button" data-route-down="' + o.id + '" data-trip="' + trip.id + '" ' + (idx >= orders.length - 1 ? 'disabled' : '') + '>أسفل في المسار</button></div>' +
        ((trip.section_status || trip.status) === 'active' && !recorded ? '<div class="courier-actions">' +
          '<button type="button" data-st="delivered" data-id="' + o.id + '" class="primary big">تم التسليم</button>' +
          '<button type="button" data-st="partial" data-id="' + o.id + '" class="big">تسليم جزئي</button>' +
          '<button type="button" data-st="postponed" data-id="' + o.id + '" class="big">مؤجل</button>' +
          '<button type="button" data-st="returned" data-id="' + o.id + '" class="big">مرتجع</button>' +
          '<button type="button" data-ev="' + o.id + '" class="big danger">تهرب عميل</button></div>' +
          '<div class="evasion-form" id="evf-' + o.id + '" hidden><label>وصف المكان <input id="evloc-' + o.id + '" placeholder="وصف مكان وصولك"></label><button type="button" data-gps="' + o.id + '">استخدام موقع GPS</button><span id="evgps-' + o.id + '" class="muted"></span><label>صورة المكان <input type="file" accept="image/*" capture="environment" id="evphoto-' + o.id + '"></label><button type="button" data-evsend="' + o.id + '" class="primary big">إرسال طلب التهرب</button></div>'
          : '<p class="muted">' + (recorded ? 'تم تسجيل حالة هذه الشحنة، وأزرار الحالة معطلة.' : 'أزرار الحالة معطلة لأن الرحلة ليست نشطة.') + '</p>') +
        '</article>';
    }).join('') : emptyState('لا توجد شحنات في هذا العرض', filter === 'done' ? 'لم تُسجل حالات منجزة بعد في هذه الرحلة.' : 'كل شحنات هذه الرحلة منجزة.');
    return '<section class="courier-trip"><h3>' + esc(tripTitle(trip)) + ' — قسمك: ' + tripBadge(trip.section_status || trip.status) + ' — أنجزت ' + numHtml(done) + ' من ' + numHtml(orders.length) + '</h3>' +
      ((trip.section_status || trip.status) !== 'active' ? '<p class="warn">قسمك مجمد بانتظار المكتب.</p>' : '') +
      '<button type="button" class="primary big" data-request-close="' + trip.id + '" data-section="' + (trip.trip_courier_id || '') + '" ' + ((trip.section_status || trip.status) !== 'active' ? 'disabled' : '') + '>طلب تقفيلة قسمي</button>' + cards + '</section>';
  }).join('');
  const pct = totalOrders ? Math.round(totalDone / totalOrders * 100) : 0;
  $('#courierProgress').style.width = pct + '%';
  $('#courierProgressText').textContent = totalOrders ? 'أنجزت ' + totalDone + ' من ' + totalOrders + ' شحنة في كل رحلاتك النشطة (' + pct + '٪)' : 'لا توجد شحنات في رحلاتك.';
  const cs = S.courierSummary;
  const breakdownHtml = cs ? '<div class="courier-breakdown"><p>عمولات التسليم: <strong>' + moneyHtml(cs.delivery_commissions) + '</strong></p>' +
    '<p>عمولات التهرب المعتمد: <strong>' + moneyHtml(cs.evasion_commissions) + '</strong>' + (cs.pending_evasion_commissions ? ' <span class="muted">(بانتظار القرار: ' + moneyHtml(cs.pending_evasion_commissions) + ')</span>' : '') + '</p>' +
    '<p>خصومات مفقود/تالف على حسابك: <strong>' + moneyHtml(cs.incident_deductions) + '</strong></p>' +
    '<p>رصيد تسويات مفتوح عليك: <strong>' + moneyHtml(cs.ledger_balance) + '</strong></p>' +
    '<p>صافي خدمتك المستحق: <strong>' + moneyHtml(cs.net_service_due) + '</strong></p>' +
    '<p>المحصل نقدًا: ' + moneyHtml(cs.cash_collected) + ' — <strong>الكاش المطلوب توريده للمكتب: ' + moneyHtml(cs.cash_to_remit) + '</strong></p></div>' : '';
  const cGuard = listGuardHtml('courier', 'جاري تحميل رحلاتك…', 'تعذر تحميل رحلاتك');
  $('#courierSummary').innerHTML = cGuard ? cGuard : tripGroups.length ? '<p>رحلاتك النشطة: ' + numHtml(tripGroups.length) + '</p><p>المحصل حتى الآن: ' + moneyHtml(totalCollected) + ' — المطلوب تحصيله من المتبقي: ' + moneyHtml(totalRemainingCod) + '</p>' + breakdownHtml : emptyState('لا توجد رحلة مسندة', 'عند إسناد رحلة إليك ستظهر شحناتها هنا بترتيب المسار.');
  const requestBtn = $('#requestClose');
  if (requestBtn) { requestBtn.hidden = true; requestBtn.disabled = true; }
  box.innerHTML = sections || emptyState('لا توجد شحنات', 'لا توجد رحلة نشطة مسندة إليك الآن.');
  $$('[data-route-up]', box).forEach(b => b.onclick = () => moveCourierOrder(Number(b.dataset.routeUp), -1, Number(b.dataset.trip)));
  $$('[data-route-down]', box).forEach(b => b.onclick = () => moveCourierOrder(Number(b.dataset.routeDown), 1, Number(b.dataset.trip)));
  $$('[data-request-close]', box).forEach(b => b.onclick = () => requestCloseFlow(Number(b.dataset.requestClose), b, Number(b.dataset.section) || null));
  $$('[data-st]', box).forEach(b => b.onclick = () => courierStatusFlow(Number(b.dataset.id), b.dataset.st, b));
  $$('[data-ev]', box).forEach(b => b.onclick = () => { const f = $('#evf-' + b.dataset.ev); if (f) { f.hidden = false; const input = $('#evloc-' + b.dataset.ev); if (input) input.focus(); } });
  $$('[data-gps]', box).forEach(b => b.onclick = () => {
    const id = b.dataset.gps;
    navigator.geolocation.getCurrentPosition(p => { const el = $('#evgps-' + id); el.textContent = 'تم تحديد الموقع: ' + p.coords.latitude.toFixed(5) + '، ' + p.coords.longitude.toFixed(5); el.dataset.lat = p.coords.latitude; el.dataset.lng = p.coords.longitude; }, () => toast('تعذر تحديد GPS. سيُسجل الموقع يدويًا من الوصف.', true));
  });
  $$('[data-evsend]', box).forEach(b => b.onclick = () => courierEvasionFlow(Number(b.dataset.evsend), b));
  renderCourierTransferRequests();
}
function moveCourierOrder(orderId, dir, tripId) {
  const trip = tripId ? indexes.trips.get(Number(tripId)) : courierTrip();
  if (!trip) return;
  const orders = courierTripOrders(trip);
  const i = orders.findIndex(o => Number(o.id) === Number(orderId));
  const j = i + dir;
  if (i < 0 || j < 0 || j >= orders.length) return;
  const tmp = orders[i]; orders[i] = orders[j]; orders[j] = tmp;
  saveCourierRoute(trip.trip_courier_id || trip.id, orders);
  renderCourier();
}
function disableCourierCard(orderId, exceptBtn) {
  const card = document.querySelector('[data-courier-card="' + orderId + '"]');
  if (card) $$('button', card).forEach(b => { if (b !== exceptBtn) b.disabled = true; });
}
async function courierStatusFlow(orderId, status, btn) {
  const o = orderById(orderId);
  if (!o || o.status !== 'withCourier') return;
  if (status === 'delivered') {
    /* التسليم العادي بمبلغ مقفل للقراءة فقط؛ العميل استلم جزءًا فقط؟ ينقل للتسليم الجزئي. */
    const body = '<p>الشحنة ' + codeHtml(o.code) + ' — العميل: ' + esc(o.customer_name) + '</p>' +
      '<label>المحصل من العميل <input name="collected_locked" value="' + esc(moneyText(o.cod_amount)) + '" readonly aria-readonly="true"></label>' +
      '<p>تأكد من استلام المبلغ كاملًا قبل تأكيد التسليم.</p>' +
      '<button type="button" data-to-partial class="big">العميل استلم جزءًا فقط؟</button>';
    await showModal({ title: 'تأكيد التسليم', bodyHtml: body, confirmText: 'تأكيد التسليم والتحصيل', onOpen: (overlay, confirmBtn) => {
      const toPartial = overlay.querySelector('[data-to-partial]');
      if (toPartial) toPartial.onclick = async () => {
        confirmBtn.disabled = true;
        overlay.remove();
        await courierStatusFlow(orderId, 'partial', btn);
      };
    }, onConfirm: async () => { await recordCourierStatus(o, 'delivered', btn); } });
    return;
  }
  if (status === 'partial') {
    const body = '<p>الشحنة ' + codeHtml(o.code) + ' — قيمة التحصيل الكاملة: ' + moneyHtml(o.cod_amount) + (o.prepaid ? ' — مدفوعة مسبقًا، المحصل صفر' : '') + '</p>' +
      '<label>المحصل فعليًا <input name="actual_collected_amount" inputmode="decimal" required placeholder="المبلغ المستلم"></label>' +
      '<label>وصف الجزء الراجع <input name="returnedPartDesc" required placeholder="ما الذي سيعود للمخزن؟"></label>';
    await showModal({ title: 'تسليم جزئي', bodyHtml: body, confirmText: 'تسجيل التسليم الجزئي', validate: v => {
      const amt = numVal(v.actual_collected_amount);
      if (v.actual_collected_amount === '' || amt < 0) return 'اكتب المبلغ المحصل فعليًا.';
      if (o.prepaid && amt !== 0) return 'الشحنة مدفوعة مسبقًا ولا تحصيل عليها؛ اكتب صفرًا.';
      if (!o.prepaid && amt === 0) return 'المحصل صفر يعني مرتجعًا؛ استخدم زر «مرتجع».';
      if (!o.prepaid && amt >= numVal(o.cod_amount)) return 'المحصل الكامل يعني تسليمًا كاملًا؛ استخدم زر «تم التسليم».';
      if (!String(v.returnedPartDesc || '').trim()) return 'وصف الجزء الراجع مطلوب.';
      return '';
    }, onConfirm: async values => { await recordCourierStatus(o, 'partial', btn, values); } });
    return;
  }
  if (status === 'postponed' || status === 'returned') {
    /* أسباب منفصلة لكل حالة، بلا اختيار مسبق، والحفظ معطل حتى اختيار سبب صريح. */
    const reasonMap = window.ShippingCalc && window.ShippingCalc.reasonsForStatus ? window.ShippingCalc.reasonsForStatus(status) : STATUS_REASONS;
    const chips = Object.entries(reasonMap).map(([code, label]) => '<label class="reason-chip"><input type="radio" name="status_reason_code" value="' + code + '"> ' + esc(label) + '</label>').join('');
    const body = '<p>الشحنة ' + codeHtml(o.code) + ' — اختر سبب ' + (status === 'postponed' ? 'التأجيل' : 'المرتجع') + ' بلمسة واحدة:</p><div class="reason-chips">' + chips + '</div>' +
      (status === 'postponed' ? '<label>تاريخ التأجيل (اختياري) <input name="postpone_until" type="date"></label>' : '') +
      '<label>ملاحظة <input name="status_reason_note" placeholder="ملاحظة إضافية (إلزامية عند اختيار أخرى)"></label>';
    await showModal({ title: status === 'postponed' ? 'سبب التأجيل' : 'سبب المرتجع', bodyHtml: body, confirmText: status === 'postponed' ? 'تسجيل التأجيل' : 'تسجيل المرتجع', confirmDisabled: true, onOpen: (overlay, confirmBtn) => {
      const noteInput = overlay.querySelector('[name="status_reason_note"]');
      const refresh = () => {
        const chosen = overlay.querySelector('input[name="status_reason_code"]:checked');
        confirmBtn.disabled = !chosen || (chosen.value === 'other' && !(noteInput && noteInput.value.trim()));
      };
      overlay.querySelectorAll('input[name="status_reason_code"]').forEach(r => r.addEventListener('change', refresh));
      if (noteInput) noteInput.addEventListener('input', refresh);
      refresh();
    }, validate: v => {
      if (!v.status_reason_code) return 'اختر سببًا صراحة قبل الحفظ.';
      if (v.status_reason_code === 'other' && !String(v.status_reason_note || '').trim()) return 'سبب «أخرى» يحتاج ملاحظة.';
      return '';
    }, onConfirm: async values => { await recordCourierStatus(o, status, btn, values); } });
    return;
  }
  try { await recordCourierStatus(o, status, btn); } catch (e) { /* رسالة الخطأ ظهرت للمندوب */ }
}
async function recordCourierStatus(o, status, btn, extra) {
  try {
    await withButtonLock(btn, async () => {
      disableCourierCard(o.id, btn);
      if (status === 'partial') {
        await queueEvent(newEvent('order.partial', o, { actual_collected_amount: numVal(extra.actual_collected_amount), returnedPartDesc: extra.returnedPartDesc, cod_amount_seen: o.cod_amount }));
        o.status = 'partial'; o.actual_collected_amount = numVal(extra.actual_collected_amount); o.partial_desc = extra.returnedPartDesc;
      } else {
        const payload = { status, cod_amount_seen: o.cod_amount };
        if (extra && extra.status_reason_code) { payload.status_reason_code = extra.status_reason_code; payload.status_reason_note = extra.status_reason_note || ''; }
        if (status === 'postponed' && extra && extra.postpone_until) payload.postpone_until = extra.postpone_until;
        await queueEvent(newEvent('order.status', o, payload));
        o.status = status; if (status === 'delivered') o.actual_collected_amount = o.cod_amount;
        o.postpone_until = status === 'postponed' ? (payload.postpone_until || '') : '';
        if (extra && extra.status_reason_code) { o.status_reason_code = extra.status_reason_code; o.status_reason_note = extra.status_reason_note || ''; }
      }
      o.version = (o.version || 1) + 1;
      await saveMirror();
      renderCourier(); renderDashboard();
      toast(navigator.onLine ? 'تم تسجيل الحالة ومزامنتها.' : 'تم تسجيل الحالة وحفظها على الجهاز للمزامنة.');
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري تسجيل الحالة…' });
  } catch (e) {
    renderCourier();
    toast(e.message, true);
    throw e;
  }
}
async function courierEvasionFlow(orderId, btn) {
  const o = orderById(orderId);
  if (!o) return;
  const gpsEl = $('#evgps-' + orderId);
  const location = $('#evloc-' + orderId).value.trim();
  if (!location && !(gpsEl && gpsEl.dataset.lat)) return toast('اكتب وصف المكان أو استخدم GPS قبل إرسال طلب التهرب.', true);
  try {
    await withButtonLock(btn, async () => {
      disableCourierCard(orderId, btn);
      const payload = { location_text: location, lat: gpsEl.dataset.lat ? Number(gpsEl.dataset.lat) : null, lng: gpsEl.dataset.lng ? Number(gpsEl.dataset.lng) : null, gps: !!gpsEl.dataset.lat };
      const f = $('#evphoto-' + orderId).files[0];
      if (f) {
        const clientPhotoId = crypto.randomUUID();
        await IDB.put('photos', { client_photo_id: clientPhotoId, data_url: await compressImage(f), photo_name: f.name, created_at: new Date().toISOString() });
        payload.client_photo_id = clientPhotoId;
      }
      await queueEvent(newEvent('order.evasion', o, payload));
      o.status = 'evasion'; o.version = (o.version || 1) + 1;
      await saveMirror(); renderCourier(); renderDashboard();
      toast(navigator.onLine ? 'أُرسل طلب التهرب إلى المتابعة.' : 'حُفظ طلب التهرب والصورة على الجهاز للمزامنة.');
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري إرسال الطلب…' });
  } catch (e) { renderCourier(); toast(e.message, true); }
}
async function requestCloseFlow(tripId, btnArg, tripCourierId) {
  const btn = btnArg || $('#requestClose');
  const trip = tripId ? indexes.trips.get(Number(tripId)) : courierTrip();
  if (!trip) return;
  const sectionId = tripCourierId || trip.trip_courier_id || null;
  const orders = courierTripOrders(trip);
  const remaining = orders.filter(o => !courierDone(o));
  await confirmAction('طلب تقفيلة قسمي', '<p>ستتجمد أزرار حالات قسمك في ' + esc(tripTitle(trip)) + ' حتى يراجعها المكتب.</p>' + (remaining.length ? '<p class="warn">توجد ' + numHtml(remaining.length) + ' شحنة غير منجزة.</p>' : '<p>كل شحنات قسمك مسجلة.</p>'), 'طلب التقفيلة', async () => {
    await withButtonLock(btn, async () => {
      await queueEvent(newEvent('trip.request_close', null, { trip_id: trip.id, trip_courier_id: sectionId }, trip.id, sectionId));
      trip.section_status = 'awaiting_close';
      await saveMirror(); renderCourier();
      toast('تم طلب التقفيلة وتجمدت أزرار حالات الرحلة.');
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري طلب التقفيلة…' });
  });
}

/* جلب المستخدمين: فشل عابر واحد لا يترك الجدول فارغًا للأبد؛ الحالة تُعاد لمحاولة جديدة. */
async function fetchUsers() {
  if (usersFetching || !S || S.user.role !== 'manager') return;
  usersFetching = true;
  try {
    const r = await ApiClient.get('/api/users?limit=200');
    S.users = r.users || [];
    usersLoaded = true;
    usersLoadFailed = false;
  } catch (e) {
    usersLoadFailed = true;
    if (e.status === 401) handleSessionExpired();
  } finally {
    usersFetching = false;
    if (currentRoute === 'settings') renderUsers();
  }
}
function renderUsers() {
  const table = $('#usersTable');
  if (!table || !S || S.user.role !== 'manager') return;
  if (!usersLoaded) {
    if (!usersLoadFailed && navigator.onLine && !sessionExpired) fetchUsers();
    $('#usersCount').textContent = '';
    table.innerHTML = '<thead><tr><th>الاسم</th><th>اسم الدخول</th><th>الهاتف</th><th>الدور</th><th>الحالة</th><th>تاريخ الإنشاء</th><th>إجراءات</th></tr></thead><tbody><tr><td colspan="7">' +
      (usersLoadFailed
        ? emptyState('تعذر تحميل المستخدمين', 'تحقق من الاتصال ثم أعد المحاولة.') + '<button type="button" data-users-retry>إعادة المحاولة</button>'
        : emptyState('جاري تحميل المستخدمين…', 'لحظات ويظهر فريق العمل.')) +
      '</td></tr></tbody>';
    $$('[data-users-retry]', table).forEach(b => b.onclick = () => { usersLoadFailed = false; fetchUsers(); });
    return;
  }
  const q = ($('#userSearch').value || '').trim().toLowerCase();
  const list = (S.users || []).filter(u => !q || [u.name, u.username, u.phone, ROLES[u.role] || ''].join(' ').toLowerCase().includes(q));
  $('#usersCount').textContent = list.length ? 'المعروض ' + list.length + ' مستخدم' : '';
  table.innerHTML = '<thead><tr><th>الاسم</th><th>اسم الدخول</th><th>الهاتف</th><th>الدور</th><th>الحالة</th><th>تاريخ الإنشاء</th><th>إجراءات</th></tr></thead><tbody>' +
    (list.length ? list.map(u => '<tr><td data-label="الاسم">' + esc(u.name) + '</td><td data-label="اسم الدخول"><span class="num" dir="ltr">' + esc(u.username) + '</span></td><td data-label="الهاتف">' + phoneHtml(u.phone) + '</td><td data-label="الدور">' + roleBadge(u.role) + '</td><td data-label="الحالة">' + (u.active ? '<span class="badge badge-ok">مفعّل</span>' : '<span class="badge badge-red">معطّل</span>') + '</td><td data-label="تاريخ الإنشاء">' + esc(fmtDate(u.created_at)) + '</td><td data-label="إجراءات"><button type="button" data-user-active="' + u.id + '" data-active="' + (u.active ? 0 : 1) + '" ' + (!u.active || Number(u.id) !== Number(S.user.id) ? '' : 'disabled title="لا يمكنك تعطيل حسابك الحالي."') + '>' + (u.active ? 'تعطيل' : 'تفعيل') + '</button> <button type="button" data-user-reset="' + u.id + '">إعادة تعيين كلمة المرور</button></td></tr>').join('') : '<tr><td colspan="7">' + emptyState('لا توجد نتائج', 'غيّر بحث المستخدمين أو أضف مستخدمًا جديدًا.') + '</td></tr>') + '</tbody>';
  $$('[data-user-active]', table).forEach(b => b.onclick = () => userActiveFlow(Number(b.dataset.userActive), b.dataset.active === '1', b));
  $$('[data-user-reset]', table).forEach(b => b.onclick = () => userResetFlow(Number(b.dataset.userReset), b));
}
async function userActiveFlow(userId, active, btn) {
  const u = (S.users || []).find(x => Number(x.id) === Number(userId));
  await confirmAction(active ? 'تفعيل مستخدم' : 'تعطيل مستخدم', '<p>' + (active ? 'سيتمكن ' : 'لن يتمكن ') + esc(u ? u.name : 'المستخدم') + (active ? ' من تسجيل الدخول.' : ' من تسجيل الدخول، وستُنهى جلساته الحالية.') + '</p>', active ? 'تفعيل' : 'تعطيل', async () => {
    await withButtonLock(btn, async () => {
      await ApiClient.post('/api/users/' + userId + '/active', { active });
      toast(active ? 'تم تفعيل المستخدم.' : 'تم تعطيل المستخدم وإنهاء جلساته.');
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري التنفيذ…' });
  }, { danger: !active });
}
async function userResetFlow(userId, btn) {
  const u = (S.users || []).find(x => Number(x.id) === Number(userId));
  await showModal({ title: 'إعادة تعيين كلمة المرور', bodyHtml: '<p>المستخدم: ' + esc(u ? u.name : '') + '</p><label>كلمة المرور الجديدة <input name="password" type="password" required minlength="8" placeholder="8 أحرف على الأقل"></label><p class="muted">ستُنهى جلسات المستخدم الحالية بعد الحفظ.</p>', confirmText: 'حفظ كلمة المرور', validate: v => String(v.password || '').length >= 8 ? '' : 'كلمة المرور يجب ألا تقل عن 8 أحرف.', onConfirm: async values => {
    await withButtonLock(btn, async () => {
      await ApiClient.post('/api/users/' + userId + '/reset-password', { password: values.password });
      toast('أُعيد تعيين كلمة المرور وأُنهيت جلسات المستخدم.');
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري الحفظ…' });
  } });
}

const IMPORT_FIELDS = [
  { id: 'code', label: 'كود الشحنة', aliases: ['code', 'الكود', 'كود', 'رقم الشحنة', 'رقم الشحنه', 'shipment', 'tracking'] },
  { id: 'customer_name', label: 'اسم العميل', aliases: ['customer_name', 'اسم العميل', 'المرسل إليه', 'المرسل اليه', 'العميل', 'customer'] },
  { id: 'phone', label: 'هاتف العميل', aliases: ['phone', 'رقم التليفون', 'التليفون', 'تليفون', 'موبايل', 'mobile', 'رقم الهاتف'] },
  { id: 'address', label: 'العنوان', aliases: ['address', 'العنوان', 'عنوان'] },
  { id: 'merchant_name', label: 'الراسل', aliases: ['merchant_name', 'الراسل', 'راسل', 'الحساب', 'المرسل', 'sender', 'merchant'] },
  { id: 'merchant_id', label: 'كود الراسل', aliases: ['merchant_id', 'كود الراسل', 'رقم الراسل', 'merchant code'] },
  { id: 'area_name', label: 'المنطقة', aliases: ['area_name', 'المدينة', 'المحافظة', 'المنطقة', 'المسار', 'city', 'area'] },
  { id: 'cod_amount', label: 'قيمة التحصيل', aliases: ['cod_amount', 'السعر', 'تحصيل نقدي', 'التحصيل', 'المبلغ', 'price', 'cod'] },
  { id: 'prepaid', label: 'مدفوع مسبقًا', aliases: ['prepaid', 'مدفوع مسبقًا', 'مدفوع مسبقا', 'مدفوع مقدمًا', 'حالة الدفع'] },
  { id: 'multiplier', label: 'أجرة المندوب', aliases: ['multiplier', 'معامل المندوب', 'المعامل', 'معامل', 'أجرة المندوب'] },
  { id: 'extra_bearer', label: 'متحمل زيادة الأجرة', aliases: ['extra_bearer', 'متحمل الزيادة', 'تحمل الزيادة', 'زيادة المعامل على'] },
  { id: 'pieces_count', label: 'عدد القطع', aliases: ['pieces_count', 'عدد القطع', 'القطع', 'عدد الطرود', 'pieces'] },
  { id: 'sender_order_ref', label: 'رقم أوردر الراسل', aliases: ['sender_order_ref', 'رقم أوردر الراسل', 'رقم الأوردر', 'رقم الطلب', 'مرجع الراسل', 'order ref'] },
  { id: 'phone2', label: 'هاتف ثانٍ', aliases: ['phone2', 'تليفون ثان', 'هاتف ثان', 'رقم آخر', 'موبايل ثان', 'هاتف آخر'] },
  { id: 'content_desc', label: 'وصف المحتوى', aliases: ['content_desc', 'وصف المحتوى', 'المحتوى', 'وصف المنتج', 'المنتج', 'content'] },
  { id: 'notes', label: 'ملاحظات', aliases: ['notes', 'الملاحظات', 'ملاحظات', 'ملاحظات الراسل', 'تعليمات خاصة'] },
  { id: 'is_exchange', label: 'طرد مقابل طرد', aliases: ['is_exchange', 'طرد مقابل طرد', 'تبديل', 'exchange'] }
];
function normalizeBearerClient(v) {
  const s = String(v || '').trim().toLowerCase();
  if (['company', 'الشركة', 'الشركه', 'شركة الشحن', 'على الشركة'].includes(s)) return 'company';
  return 'sender';
}
function normHeader(h) { return String(h || '').trim().replace(/\s+/g, ' '); }
function autoImportMapping(headers) {
  const mapping = {};
  const usedHeaders = new Set();
  headers.forEach(h => {
    const n = normHeader(h);
    for (const field of IMPORT_FIELDS) {
      if (!mapping[field.id] && field.aliases.some(a => normHeader(a) === n)) { mapping[field.id] = h; usedHeaders.add(h); break; }
    }
  });
  headers.forEach(h => {
    if (usedHeaders.has(h)) return;
    const n = normHeader(h);
    for (const field of IMPORT_FIELDS) {
      if (!mapping[field.id] && field.aliases.some(a => n.includes(normHeader(a)))) { mapping[field.id] = h; usedHeaders.add(h); break; }
    }
  });
  return mapping;
}
function templateMapping(templateId) {
  const t = (S.import_templates || []).find(x => String(x.id) === String(templateId));
  if (!t) return null;
  try { return typeof t.mapping_json === 'string' ? JSON.parse(t.mapping_json) : t.mapping_json; } catch (e) { return null; }
}
function mapImportRow(headers, cells, mapping) {
  const byHeader = {};
  headers.forEach((h, i) => { byHeader[h] = cells[i] ?? ''; });
  const out = {};
  IMPORT_FIELDS.forEach(f => { out[f.id] = mapping[f.id] ? byHeader[mapping[f.id]] ?? '' : ''; });
  out.is_exchange = ['1', 'true', 'نعم', 'yes'].includes(String(out.is_exchange || '').trim().toLowerCase());
  out.multiplier = numVal(out.multiplier) > 0 ? numVal(out.multiplier) : 1;
  out.extra_bearer = normalizeBearerClient(out.extra_bearer);
  return out;
}
function validateImportRows(mapped) {
  const existingCodes = new Set((S.orders || []).map(o => String(o.code || '').trim()).filter(Boolean));
  const seen = new Map();
  return mapped.map((row, idx) => {
    const errors = [];
    const warnings = [];
    const code = String(row.code || '').trim();
    if (!code) errors.push('كود الشحنة غير موجود.');
    else if (seen.has(code)) errors.push('كود مكرر داخل الملف، ظهر أولًا في الصف ' + seen.get(code) + '.');
    else if (existingCodes.has(code)) errors.push('كود موجود بالفعل في النظام.');
    if (code && !seen.has(code)) seen.set(code, idx + 2);
    const phoneRaw = String(row.phone || '').trim();
    if (!phoneRaw) errors.push('هاتف العميل غير موجود.');
    else if (!isValidEgyptPhone(phoneRaw)) errors.push('هاتف العميل غير صحيح: ' + phoneRaw + '.');
    const codRaw = String(row.cod_amount ?? '').trim();
    const prepaidText = ['مدفوع مسبقًا', 'مدفوع مسبقا', 'مدفوع مقدمًا', 'prepaid', 'paid'].includes(codRaw.toLowerCase());
    const prepaidFlag = prepaidText || ['1', 'true', 'نعم', 'yes'].includes(String(row.prepaid ?? '').trim().toLowerCase());
    const effectiveCod = prepaidText ? 0 : numVal(codRaw);
    if (!prepaidFlag && codRaw === '') errors.push('مبلغ التحصيل فارغ؛ اكتب المبلغ أو «مدفوع مسبقًا».');
    else if (prepaidFlag && effectiveCod > 0) errors.push('لا يجتمع مبلغ تحصيل موجب مع «مدفوع مسبقًا».');
    else if (!prepaidFlag && !(effectiveCod > 0)) errors.push('مبلغ التحصيل صفر دون علامة «مدفوع مسبقًا».');
    if (!String(row.customer_name || '').trim()) warnings.push('اسم العميل غير موجود.');
    /* الراسل بالاختيار من القائمة أو بالكود أو باسم مطابق؛ غير المتطابق خطأ مانع لا إنشاء تلقائي. */
    const activeMerchants = (S.merchants || []).filter(m => Number(m.active === undefined ? 1 : m.active) !== 0);
    const chosenMerchantId = Number((document.querySelector('#importMerchant') || {}).value || 0);
    const rowMerchantId = String(row.merchant_id || '').trim();
    const rowMerchantName = String(row.merchant_name || '').trim();
    if (chosenMerchantId) { /* اختيار القائمة يحسم راسل الملف كله */ }
    else if (rowMerchantId) { if (!activeMerchants.some(m => Number(m.id) === Number(rowMerchantId))) errors.push('كود الراسل غير موجود في القائمة: ' + rowMerchantId + '.'); }
    else if (rowMerchantName) { if (!activeMerchants.some(m => String(m.name).trim() === rowMerchantName)) errors.push('راسل غير موجود في القائمة: ' + rowMerchantName + ' — أضفه من شاشة الرواسل أولًا أو اختر راسلًا قائمًا.'); }
    else warnings.push('الراسل غير موجود.');
    if ([row.customer_name, row.address, row.merchant_name, row.area_name].some(v => String(v || '').includes('�'))) errors.push('نص مشوه الترميز (�)؛ صحح الملف قبل الحفظ.');
    if (!String(row.area_name || '').trim()) warnings.push('المنطقة غير موجودة.');
    if (!(numVal(row.multiplier) > 0)) errors.push('معامل أجرة المندوب غير صالح.');
    return { row: idx + 2, data: row, errors, warnings, valid: errors.length === 0, effectiveCod };
  });
}
function renderImportPreview() {
  const preview = $('#importPreview');
  const errorsBox = $('#importErrors');
  const mappingBox = $('#importMapping');
  const runBtn = $('#runImport');
  if (!importState) {
    mappingBox.innerHTML = '';
    preview.innerHTML = emptyState('لا توجد معاينة بعد', 'اختر ملف CSV أو XLSX وستظهر مطابقة الأعمدة وأول الصفوف قبل أي حفظ.');
    errorsBox.innerHTML = '';
    runBtn.disabled = true;
    runBtn.textContent = 'اعتماد الاستيراد';
    return;
  }
  mappingBox.innerHTML = IMPORT_FIELDS.map(f => '<label>' + esc(f.label) + '<select data-import-map="' + f.id + '"><option value="">غير مستخدم</option>' + importState.headers.map(h => '<option value="' + esc(h) + '" ' + (importState.mapping[f.id] === h ? 'selected' : '') + '>' + esc(h) + '</option>').join('') + '</select></label>').join('');
  $$('[data-import-map]', mappingBox).forEach(sel => sel.onchange = () => {
    if (sel.value) importState.mapping[sel.dataset.importMap] = sel.value; else delete importState.mapping[sel.dataset.importMap];
    refreshImportValidation();
  });
  const valid = importState.validation.filter(x => x.valid);
  const invalid = importState.validation.filter(x => !x.valid);
  const warningRows = importState.validation.filter(x => x.warnings.length);
  preview.innerHTML = '<p>' + (importState.serverValidated ? '<strong>أرقام الخادم:</strong> ' : '<strong>تقديري قبل تحقق الخادم:</strong> ') + 'الملف: <span class="num" dir="ltr">' + esc(importState.fileName) + '</span> — الصفوف: ' + numHtml(importState.validation.length) + ' — الصالحة للاعتماد: ' + numHtml(valid.length) + ' — الموقوفة بسبب أخطاء: ' + numHtml(invalid.length) + '</p>' +
    '<div class="table-wrap"><table class="responsive-table"><thead><tr><th>الصف</th><th>الكود</th><th>العميل</th><th>الهاتف</th><th>الراسل</th><th>المنطقة</th><th>قيمة التحصيل</th><th>النتيجة</th></tr></thead><tbody>' +
    importState.validation.slice(0, 10).map(x => '<tr><td data-label="الصف">' + numHtml(x.row) + '</td><td data-label="الكود">' + codeHtml(x.data.code || '—') + '</td><td data-label="العميل">' + esc(x.data.customer_name || '—') + '</td><td data-label="الهاتف">' + phoneHtml(normalizePhone(x.data.phone) || x.data.phone || '') + '</td><td data-label="الراسل">' + esc(x.data.merchant_name || '—') + '</td><td data-label="المنطقة">' + esc(x.data.area_name || '—') + '</td><td data-label="قيمة التحصيل">' + moneyHtml(x.effectiveCod ?? x.data.cod_amount) + '</td><td data-label="النتيجة">' + (x.valid ? '<span class="badge badge-ok">صالح</span>' : '<span class="badge badge-red">يوجد خطأ</span>') + (x.warnings.length ? ' <span class="badge badge-pending">تنبيه</span>' : '') + '</td></tr>').join('') +
    '</tbody></table></div><p class="muted">تُعرض أول عشرة صفوف بعد المطابقة. الصفوف ذات الأخطاء المانعة لن تُرسل عند الاعتماد.</p>';
  const issues = [];
  importState.validation.forEach(x => {
    x.errors.forEach(e => issues.push('<li>الصف ' + numHtml(x.row) + ': ' + esc(e) + '</li>'));
    x.warnings.forEach(w => issues.push('<li>الصف ' + numHtml(x.row) + ' — تنبيه: ' + esc(w) + '</li>'));
  });
  errorsBox.innerHTML = '<h4>تقرير الأخطاء والتنبيهات</h4><p>أخطاء مانعة في ' + numHtml(invalid.length) + ' صف — تنبيهات في ' + numHtml(warningRows.length) + ' صف.</p>' + (importState.serverError ? '<p class="warn">تعذر تحقق الخادم: ' + esc(importState.serverError) + ' — المعاينة المحلية تقديرية وظاهرة مؤقتًا.</p>' : '') + (invalid.length ? '<div class="card-actions"><button type="button" id="downloadRejected">تنزيل الصفوف المرفوضة CSV</button></div>' : '') + (issues.length ? '<ul class="issue-list">' + issues.slice(0, 80).join('') + '</ul>' + (issues.length > 80 ? '<p class="muted">توجد ملاحظات إضافية غير معروضة في القائمة المختصرة.</p>' : '') : '<p>لا توجد أخطاء أو تنبيهات في الصفوف المعروضة للفحص.</p>');
  const dlBtn = $('#downloadRejected');
  if (dlBtn) dlBtn.onclick = downloadRejectedRows;
  runBtn.disabled = valid.length === 0;
  runBtn.textContent = valid.length ? 'اعتماد استيراد ' + valid.length + ' صف' : 'اعتماد الاستيراد';
}
function downloadRejectedRows() {
  if (!importState) return;
  const invalid = importState.validation.filter(x => !x.valid);
  if (!invalid.length) return toast('لا توجد صفوف مرفوضة للتنزيل.', true);
  const cell = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const lines = [['رقم الصف'].concat(importState.headers).concat(['أسباب الرفض']).map(cell).join(',')];
  invalid.forEach(x => {
    const original = importState.rows[x.row - 2] || [];
    lines.push([x.row].concat(importState.headers.map((h, i) => original[i] ?? '')).concat([x.errors.join('؛ ')]).map(cell).join(','));
  });
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'rejected-rows.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function refreshImportValidation() {
  if (!importState) return;
  importState.serverValidated = false;
  importState.serverError = '';
  importState.mapped = importState.rows.map(cells => mapImportRow(importState.headers, cells, importState.mapping));
  importState.validation = validateImportRows(importState.mapped);
  renderImportPreview();
  fetchServerImportPreview();
}
async function fetchServerImportPreview() {
  if (!importState || !navigator.onLine || sessionExpired) return;
  const seq = ++importPreviewSeq;
  const snapshot = importState;
  try {
    const r = await ApiClient.post('/api/import/preview', { headers: snapshot.headers, rows: snapshot.rows, mapping: snapshot.mapping, merchant_id: Number((document.querySelector('#importMerchant') || {}).value || 0) || undefined });
    if (seq !== importPreviewSeq || importState !== snapshot || !Array.isArray(r.rows)) return;
    snapshot.validation = snapshot.validation.map((x, i) => {
      const s = r.rows[i] || {};
      return { ...x, errors: s.errors || x.errors, warnings: s.warnings || x.warnings, valid: s.valid !== undefined ? !!s.valid : x.valid, effectiveCod: s.cod_amount !== undefined ? s.cod_amount : x.effectiveCod };
    });
    snapshot.serverValidated = true;
    snapshot.serverError = '';
    renderImportPreview();
  } catch (e) {
    if (e.status === 401) handleSessionExpired();
    else { snapshot.serverError = e.message; renderImportPreview(); toast('تعذر تحقق الخادم من الاستيراد: ' + e.message, true); }
  }
}
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  const s = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  row.push(cell); rows.push(row);
  const clean = rows.filter(r => r.some(c => String(c || '').trim() !== ''));
  const headers = (clean[0] || []).map(h => String(h || '').trim());
  return { headers, rows: clean.slice(1) };
}
async function prepareImportPreview(file) {
  const preview = $('#importPreview');
  preview.innerHTML = '<p>جاري قراءة الملف وتجهيز المعاينة…</p>';
  let parsed = null;
  if (file.name.toLowerCase().endsWith('.xlsx')) {
    parsed = await parseXlsxInBrowser(file).catch(() => null);
    if (!parsed || !parsed.headers.length) throw new Error('تعذرت قراءة ملف XLSX للمعاينة في هذا المتصفح. جرّب ملف CSV أو متصفحًا أحدث.');
  } else {
    parsed = parseCsv(await file.text());
    if (!parsed.headers.length) throw new Error('ملف CSV لا يحتوي على عناوين أعمدة.');
  }
  const selectedTemplate = $('#importTemplate').value;
  importState = {
    fileName: file.name,
    headers: parsed.headers,
    rows: parsed.rows,
    mapping: (selectedTemplate && templateMapping(selectedTemplate)) || autoImportMapping(parsed.headers),
    mapped: [], validation: []
  };
  refreshImportValidation();
  $('#importMsg').textContent = 'راجع المعاينة وتقرير الأخطاء، ثم اعتمد الاستيراد.';
}
async function runImportFlow() {
  const btn = $('#runImport');
  if (!importState) return toast('اختر ملفًا وراجع المعاينة أولًا.', true);
  const validIndexes = new Set(importState.validation.filter(x => x.valid).map(x => x.row - 2));
  const validRows = importState.rows.filter((_, i) => validIndexes.has(i));
  if (!validRows.length) return toast('لا توجد صفوف صالحة للاستيراد.', true);
  await confirmAction('تأكيد اعتماد الاستيراد', '<p>سيُستورد ' + numHtml(validRows.length) + ' صف صالح من الملف <span class="num" dir="ltr">' + esc(importState.fileName) + '</span>.</p><p>الصفوف ذات الأخطاء المانعة لن تُرسل.</p>', 'اعتماد الاستيراد', async () => {
    await withButtonLock(btn, async () => {
      const r = await ApiClient.post('/api/import/rows', { headers: importState.headers, rows: validRows, mapping: importState.mapping, merchant_id: Number((document.querySelector('#importMerchant') || {}).value || 0) || undefined, save_template_name: $('#importTemplateName').value || '' });
      $('#importMsg').textContent = 'اكتمل الاستيراد: أُنشئ ' + r.created + ' شحنة وتُخطي ' + r.skipped + ' صف' + ((r.rejected_rows || []).length ? ' — صفوف رفضها الخادم: ' + r.rejected_rows.length + ' (راجع تقرير الأخطاء قبل الاستيراد التالي)' : '') + ((r.warnings || []).length ? ' — ملاحظات الخادم: ' + r.warnings.join('، ') : '') + '.';
      importState = null;
      $('#importFile').value = '';
      renderImportPreview();
      /* الخطوة التالية بعد الاستيراد: تأكيد استلام الدفعة بالمخزن أو فتح محضر الاستلام بها. */
      const importNext = $('#importNext');
      if (importNext) {
        const batches = r.import_batches || [];
        const allCodes = r.created_codes || [];
        importNext.innerHTML = allCodes.length ? '<div class="next-step"><span class="next-code">أُنشئت ' + numHtml(allCodes.length) + ' شحنة بانتظار الاستلام بالمخزن</span>' +
          '<button type="button" class="primary" data-import-receive>تأكيد استلام الدفعة بالمخزن (' + numHtml(allCodes.length) + ')</button>' +
          batches.map((b, i) => '<button type="button" data-import-manifest="' + i + '">فتح محضر استلام ' + esc(merchantName(b.merchant_id)) + ' (' + numHtml(b.count) + ')</button>').join('') + '</div>' : '';
        const recvBtn = importNext.querySelector('[data-import-receive]');
        if (recvBtn) recvBtn.onclick = async () => {
          await withButtonLock(recvBtn, async () => {
            const rr = await ApiClient.post('/api/warehouse/receive-bulk', { mode: 'intake', codes: allCodes });
            toast('استُلمت ' + rr.received + ' شحنة بالمخزن وأصبحت جاهزة للإسناد.' + (rr.errors ? ' أخطاء: ' + rr.errors : ''));
            importNext.innerHTML = '<div class="next-step"><span class="next-code">الدفعة بالمخزن الآن</span><button type="button" class="primary" data-import-assign>إسناد للمناديب</button></div>';
            const assignBtn = importNext.querySelector('[data-import-assign]');
            if (assignBtn) assignBtn.onclick = async () => {
              const found = await ApiClient.get('/api/orders?custody_status=warehouse_ready&limit=200');
              const ids = (found.orders || []).filter(o => allCodes.includes(String(o.code))).map(o => o.id);
              openTripAssign(ids);
            };
            await load();
          }, { loadingText: 'جاري استلام الدفعة…' });
        };
        importNext.querySelectorAll('[data-import-manifest]').forEach(mb => mb.onclick = () => {
          const batch = batches[Number(mb.dataset.importManifest)];
          navigate('warehouse', { after: () => {
            if ($('#receiptSender')) $('#receiptSender').value = batch.merchant_id || '';
            if ($('#receiptDeclared')) $('#receiptDeclared').value = batch.count;
            if ($('#receiptCodes')) { $('#receiptCodes').value = (batch.codes || []).join('\n'); $('#receiptCodes').dispatchEvent(new Event('input', { bubbles: true })); }
            const btn = $('#receiptBtn'); if (btn) btn.focus();
          } });
        });
      }
      await load();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري الاستيراد…' });
  });
}

/* قراءة XLSX في المتصفح للمعاينة قبل الحفظ؛ عند غياب الدعم لا يُستورد الملف دون معاينة. */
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

function validatePhoneInput(input) {
  const label = input.closest('label');
  const msg = label ? label.querySelector('[data-phone-msg]') : null;
  const text = phoneMessage(input.value, !!input.required);
  const invalid = (!!String(input.value || '').trim() && !isValidEgyptPhone(input.value)) || (!!input.required && !String(input.value || '').trim());
  input.setAttribute('aria-invalid', invalid ? 'true' : 'false');
  if (msg) { msg.textContent = text; msg.className = 'field-msg' + (invalid ? ' error' : text ? ' ok' : ''); }
  return !invalid;
}
function formPhonesValid(form) {
  let ok = true;
  $$('[data-phone]', form).forEach(input => { if (!validatePhoneInput(input)) { ok = false; input.focus(); } });
  return ok;
}
function bindPhoneInputs(root) {
  $$('[data-phone]', root || document).forEach(input => {
    if (input.dataset.phoneBound) return;
    input.dataset.phoneBound = '1';
    input.addEventListener('input', () => validatePhoneInput(input));
    input.addEventListener('blur', () => { if (isValidEgyptPhone(input.value)) input.value = normalizePhone(input.value); validatePhoneInput(input); });
  });
}
function bindPasswordToggles(root) {
  $$('[data-toggle-password]', root || document).forEach(btn => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.onclick = () => {
      const input = btn.parentElement.querySelector('input');
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? 'إخفاء' : 'إظهار';
      btn.setAttribute('aria-label', show ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور');
      input.focus();
    };
  });
}
/* بوليصات الشحن: حرارية 100×150مم أو A4 بأربع بوليصات، باركود Code128 محلي كـ SVG.
   المستند على الطرد «بوليصة شحن» لا فاتورة: لا اسم مندوب ولا أسعار داخلية،
   واسم الراسل التجاري يظهر «من:» ما لم يخفِه إعداد الراسل. */
function labelHtml(companyName, l, meta) {
  meta = meta || {};
  const badges = (l.is_exchange ? '<span class="label-badge">طرد مقابل طرد — استبدال</span>' : '');
  /* مبلغ التحصيل على القطعة الأولى فقط؛ باقي القطع تابعة حتى لا يُحصَّل المبلغ مرتين. */
  const dependentPiece = l.piece_total && l.piece_total > 1 && l.piece_index > 1;
  const codLine = dependentPiece
    ? '<div class="waybill-cod">التحصيل على القطعة 1 من ' + numHtml(l.piece_total) + '<div style="font-size:0.55em;font-weight:400">تابعة لـ <bdi>' + esc(l.base_code || '') + '</bdi></div></div>'
    : (!l.prepaid && numVal(l.cod_amount) > 0)
      ? '<div class="waybill-cod"><span class="waybill-cod-label">مبلغ التحصيل (نيابة عن الراسل)</span><span class="waybill-cod-amount">' + moneyHtml(l.cod_amount) + '</span></div>'
      : '<div class="waybill-cod">مدفوع مسبقًا — لا يُحصَّل</div>';
  const openBlock = '<div class="waybill-open">' + (l.allow_open ? 'مسموح بالفتح' : 'غير مسموح بالفتح') + '</div>';
  const row = (label, value) => '<div class="waybill-row"><span>' + label + '</span><strong>' + value + '</strong></div>';
  const sortBlock = (l.sort_code || l.area_name) ? '<div class="waybill-sort">' + (l.sort_code ? '<bdi>' + esc(l.sort_code) + '</bdi>' : '') + (l.sort_code && l.area_name ? ' — ' : '') + esc(l.area_name || '') + '</div>' : '';
  const pieceLine = (l.piece_total && l.piece_total > 1) ? '<div class="waybill-piece">قطعة ' + numHtml(l.piece_index) + ' من ' + numHtml(l.piece_total) + '</div>' : '';
  return '<div class="waybill">' +
    '<div class="waybill-head"><strong>' + esc(companyName) + '</strong><span>بوليصة شحن</span><span>' + esc(fmtDate(new Date())) + '</span></div>' +
    ((meta.hotline || meta.license_no) ? '<div class="waybill-company-meta">' + (meta.hotline ? 'الخط الساخن: ' + esc(meta.hotline) : '') + (meta.hotline && meta.license_no ? ' — ' : '') + (meta.license_no ? 'ترخيص الهيئة القومية للبريد: ' + esc(meta.license_no) : '') + '</div>' : '') +
    sortBlock +
    '<div class="waybill-barcode">' + ShippingCalc.code128Svg(l.code, { height: 30 }) + '<div class="waybill-code">' + esc(l.code) + '</div></div>' +
    pieceLine +
    (l.from_name ? row('من', esc(l.from_name)) : '') +
    row('إلى العميل', esc(l.customer_name)) +
    row('الهاتف', '<span dir="ltr">' + esc(l.phone) + '</span>') +
    (l.phone2 ? row('هاتف ثانٍ', '<span dir="ltr">' + esc(l.phone2) + '</span>') : '') +
    row('المنطقة والعنوان', (l.governorate ? esc(l.governorate) + ' — ' : '') + esc(l.area_name) + (l.address ? ' — ' + esc(l.address) : '')) +
    (l.sender_order_ref ? row('رقم الأوردر', '<bdi>' + esc(l.sender_order_ref) + '</bdi>') : '') +
    (l.content_desc ? row('المحتوى', esc(l.content_desc)) : '') +
    '<div class="waybill-cod-wrap">' + codLine + openBlock + '</div>' +
    (badges ? '<div class="waybill-badges">' + badges + '</div>' : '') +
    (l.notes ? '<div class="waybill-notes">ملاحظات: ' + esc(l.notes) + '</div>' : '') +
    '</div>';
}
async function printLabels(payload, btn) {
  if (!navigator.onLine || sessionExpired) return toast('طباعة البوليصات تحتاج اتصالًا وجلسة نشطة.', true);
  const format = ($('#labelFormat') && $('#labelFormat').value) || 'thermal';
  await withButtonLock(btn, async () => {
    const r = await ApiClient.post('/api/labels', { ...payload, format });
    if (!r.labels.length) return toast('لا شحنات مطابقة لطباعة بوليصاتها.', true);
    const area = $('#printArea');
    area.className = 'print-area labels-' + (r.format === 'a4' ? 'a4' : 'thermal');
    area.innerHTML = r.labels.map(l => labelHtml(r.company_name, l, { hotline: r.hotline || '', license_no: r.license_no || '' })).join('');
    window.print();
    toast('تم تجهيز ' + r.labels.length + ' بوليصة للطباعة.' + ((r.skipped_review || []).length ? ' وتخطّينا ' + r.skipped_review.length + ' محتاجة مراجعة مبلغ التحصيل.' : ''));
  }, { loadingText: 'جاري تجهيز البوليصات…' });
}
function printHtml(title, body, signatures) {
  const sigs = Array.isArray(signatures) && signatures.length ? signatures : ['توقيع المحاسب', 'توقيع المندوب أو الراسل'];
  $('#printArea').className = 'print-area';
  $('#printArea').innerHTML = '<div class="print-doc"><header><h1>' + esc((S && S.settings && S.settings.company_name) || 'شركة شحن') + '</h1><h2>' + esc(title) + '</h2><p>' + esc(fmtDate(new Date())) + '</p></header>' + body + '<footer>' + sigs.map(s => '<p>' + esc(s) + ': __________________</p>').join('') + '</footer></div>';
  window.print();
}

function bindEvents() {
  bindPasswordToggles(document);
  bindPhoneInputs(document);
  $('#backBtn').onclick = () => {
    const prev = navStack.pop();
    if (prev && allowedRoutes().includes(prev)) { currentRoute = prev; history.pushState(null, '', '#' + prev); showRoute(prev); }
    else navigate(homeRoute(), { replace: true });
  };
  $('#loginForm').onsubmit = async e => {
    e.preventDefault();
    const form = e.target;
    const btn = $('#loginSubmit');
    const fd = new FormData(form);
    $('#loginError').hidden = true;
    try {
      await withButtonLock(btn, async () => {
        await ApiClient.post('/api/login', { username: String(fd.get('username') || '').trim(), password: fd.get('password') });
        enterApp();
        await load();
        syncQueue(true);
      }, { loadingText: 'جاري تسجيل الدخول…' });
    } catch (err) {
      showLoginError(err.status === 401 ? 'بيانات الدخول غير صحيحة. راجع اسم المستخدم أو الهاتف وكلمة المرور.' : err.message);
      const pw = form.elements.password;
      if (pw) { pw.value = ''; pw.focus(); }
    }
  };
  $('#reauthForm').onsubmit = async e => {
    e.preventDefault();
    const form = e.target;
    const btn = $('#reauthSubmit');
    const fd = new FormData(form);
    $('#reauthError').hidden = true;
    try {
      await withButtonLock(btn, async () => {
        await ApiClient.post('/api/login', { username: String(fd.get('username') || '').trim(), password: fd.get('password') });
        sessionExpired = false;
        sessionActive = true;
        form.reset();
        $('#reauthOverlay').hidden = true;
        await load();
        await syncQueue(true);
      }, { loadingText: 'جاري تسجيل الدخول…' });
    } catch (err) {
      showReauthError(err.status === 401 ? 'بيانات الدخول غير صحيحة. راجع الاسم وكلمة المرور.' : err.message);
      const pw = form.elements.password;
      if (pw) { pw.value = ''; pw.focus(); }
    }
  };
  $('#logoutBtn').onclick = async e => {
    await withButtonLock(e.currentTarget, async () => {
      await ApiClient.post('/api/logout').catch(() => {});
      location.reload();
    }, { keepDisabledOnSuccess: true, loadingText: 'جاري الخروج…' }).catch(() => location.reload());
  };
  $('#syncNow').onclick = async e => {
    await withButtonLock(e.currentTarget, async () => { await syncQueue(false); }, { loadingText: 'جاري المزامنة…' }).catch(err => toast(err.message, true));
  };
  $('#senderForm').onsubmit = async e => {
    e.preventDefault();
    const form = e.target;
    if (!formPhonesValid(form)) return toast('راجع رقم الهاتف قبل الحفظ.', true);
    const fd = new FormData(form);
    try {
      await withButtonLock(submitButton(form), async () => {
        await ApiClient.post('/api/merchants', { name: fd.get('name'), phone: normalizePhone(fd.get('phone') || ''), display_name: fd.get('display_name') || '', hide_sender_name: !!fd.get('hide_sender_name'), return_charge_mode: fd.get('return_charge_mode') || 'inherit', max_attempts: fd.get('max_attempts') ? Number(fd.get('max_attempts')) : null, compensation_cap: fd.get('compensation_cap') ? Number(fd.get('compensation_cap')) : null });
        form.reset(); toast('تمت إضافة الراسل.'); await load();
      }, { loadingText: 'جاري الإضافة…' });
    } catch (err) { toast(err.message, true); }
  };
  $('#areaForm').onsubmit = async e => {
    e.preventDefault();
    const form = e.target;
    const fd = new FormData(form);
    try {
      await withButtonLock(submitButton(form), async () => {
        await ApiClient.post('/api/areas', { name: fd.get('name'), courier_fee_base: fd.get('courier_fee_base'), company_profit_base: fd.get('company_profit_base'), governorate: fd.get('governorate') || '', sort_code: fd.get('sort_code') || '' });
        form.reset(); toast('تمت إضافة المنطقة.'); await load();
      }, { loadingText: 'جاري الإضافة…' });
    } catch (err) { toast(err.message, true); }
  };
  const priceForm = $('#priceForm');
  if (priceForm) priceForm.onsubmit = async e => {
    e.preventDefault();
    const form = e.target;
    const fd = new FormData(form);
    try {
      await withButtonLock(submitButton(form), async () => {
        await ApiClient.post('/api/merchant-area-prices', { merchant_id: Number(fd.get('merchant_id')), area_id: Number(fd.get('area_id')), office_service: fd.get('office_service'), courier_fee: String(fd.get('courier_fee') || '').trim() === '' ? null : fd.get('courier_fee') });
        form.elements.office_service.value = ''; form.elements.courier_fee.value = '';
        await loadMerchantAreaPrices(); renderPricesList(); updateOrderFeePreview(false); toast('تم حفظ السعر الخاص.');
      }, { loadingText: 'جاري الحفظ…' });
    } catch (err) { toast(err.message, true); }
  };
  const locationForm = $('#locationForm');
  if (locationForm) locationForm.onsubmit = async e => {
    e.preventDefault();
    const form = e.target;
    const fd = new FormData(form);
    try {
      await withButtonLock(submitButton(form), async () => {
        await ApiClient.post('/api/warehouse-locations', { code: fd.get('code'), name: fd.get('name'), kind: fd.get('kind') || 'general', merchant_id: fd.get('merchant_id') ? Number(fd.get('merchant_id')) : null, area_id: fd.get('area_id') ? Number(fd.get('area_id')) : null, postpone_until: fd.get('postpone_until') || '' });
        form.reset(); toast('تمت إضافة مكان المخزن.'); await load();
      }, { loadingText: 'جاري الإضافة…' });
    } catch (err) { toast(err.message, true); }
  };
  const warehouseLookupBtn = $('#warehouseLookupBtn');
  if (warehouseLookupBtn) warehouseLookupBtn.onclick = () => warehouseLookup().catch(err => toast(err.message, true));
  const warehouseLookupInput = $('#warehouseLookupInput');
  if (warehouseLookupInput) warehouseLookupInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); warehouseLookup().catch(err => toast(err.message, true)); } });
  const warehouseLocationSelect = $('#warehouseLocationSelect');
  if (warehouseLocationSelect) warehouseLocationSelect.addEventListener('change', () => {
    const id = Number(warehouseLocationSelect.value || 0);
    warehouseSessionLocation = id ? ((S && S.warehouse_locations) || []).find(l => Number(l.id) === id) || null : null;
    warehouseSessionLocationAt = warehouseSessionLocation ? Date.now() : 0;
    renderWarehouseLocationControls();
    const scanInput = $('#scanCode');
    if (scanInput) scanInput.focus();
  });
  const returnSessionSelect = $('#returnSessionCourier');
  if (returnSessionSelect) returnSessionSelect.addEventListener('change', () => {
    if (returnSessionSelect.value === 'general') { returnSessionCourierId = null; returnSessionGeneral = true; returnSessionAt = 0; }
    else if (returnSessionSelect.value) { returnSessionCourierId = Number(returnSessionSelect.value); returnSessionGeneral = false; returnSessionAt = Date.now(); }
    else { returnSessionCourierId = null; returnSessionGeneral = false; returnSessionAt = 0; }
    renderWarehouseLocationControls();
    refreshReturnSessionProgress();
    const scanInput = $('#scanCode');
    if (scanInput) scanInput.focus();
  });
  const transferScanBtn = $('#transferScanBtn');
  if (transferScanBtn) transferScanBtn.onclick = () => courierTransferScan();
  const transferScanCode = $('#transferScanCode');
  if (transferScanCode) transferScanCode.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); courierTransferScan(); } });
  const orderForm = $('#orderForm');
  orderForm.elements.area_id.addEventListener('change', () => updateOrderFeePreview());
  orderForm.elements.merchant_id.addEventListener('change', () => updateOrderFeePreview());
  orderForm.elements.multiplier.addEventListener('change', () => updateOrderFeePreview());
  orderForm.elements.extra_bearer.addEventListener('change', () => updateOrderFeePreview());
  orderForm.elements.cod_amount.addEventListener('input', () => updateOrderFeePreview());
  if (orderForm.elements.prepaid) orderForm.elements.prepaid.addEventListener('change', () => updateOrderFeePreview());
  /* شريط الخطوة التالية بعد حفظ شحنة: الكود ونسخه واستلام المخزن وطباعة البوليصة دون بحث. */
  function showOrderNextStep(code, orderId, offline) {
    const box = $('#orderNextStep');
    if (!box) return;
    box.innerHTML = '<div class="next-step"><span class="next-code">كود الشحنة: ' + codeHtml(code) + '</span>' +
      '<button type="button" data-next-copy>نسخ الكود</button>' +
      (offline ? '<span class="muted">حُفظت على الجهاز؛ الاستلام والطباعة بعد المزامنة.</span>'
        : '<button type="button" class="primary" data-next-receive>استلام بالمخزن الآن</button><button type="button" data-next-label>طباعة بوليصة</button>') +
      '</div>';
    const copyBtn = box.querySelector('[data-next-copy]');
    if (copyBtn) copyBtn.onclick = async () => {
      try { await navigator.clipboard.writeText(String(code)); toast('نُسخ كود الشحنة.'); }
      catch (e) { toast('تعذر النسخ التلقائي؛ الكود ظاهر أعلى الشريط.', true); }
    };
    const recvBtn = box.querySelector('[data-next-receive]');
    if (recvBtn) recvBtn.onclick = async () => { await scanReceive(code); await load(); showOrderNextStep(code, orderId, false); };
    const labelBtn = box.querySelector('[data-next-label]');
    if (labelBtn) labelBtn.onclick = () => printLabels(orderId ? { order_ids: [orderId] } : { codes: [code] }, labelBtn);
    box.scrollIntoView({ block: 'nearest' });
  }
  orderForm.onsubmit = async e => {
    e.preventDefault();
    const form = e.target;
    if (!formPhonesValid(form)) return toast('راجع هاتف العميل قبل حفظ الشحنة.', true);
    const fd = new FormData(form);
    const prepaidChecked = !!fd.get('prepaid');
    if (!prepaidChecked && String(fd.get('cod_amount') ?? '').trim() === '') { form.elements.cod_amount.focus(); return toast('اكتب مبلغ التحصيل صراحة أو علّم «مدفوع مسبقًا».', true); }
    if (prepaidChecked && numVal(fd.get('cod_amount')) > 0) return toast('لا يجتمع مبلغ تحصيل موجب مع «مدفوع مسبقًا».', true);
    const payload = {
      code: String(fd.get('code') || '').trim() || ('S' + Date.now().toString(36).toUpperCase()),
      merchant_id: Number(fd.get('merchant_id')), customer_name: fd.get('customer_name'), phone: normalizePhone(fd.get('phone') || ''),
      phone2: normalizePhone(fd.get('phone2') || ''),
      address: fd.get('address'), area_id: Number(fd.get('area_id')), cod_amount: prepaidChecked ? 0 : fd.get('cod_amount'), prepaid: prepaidChecked ? 1 : 0, multiplier: fd.get('multiplier'),
      extra_bearer: fd.get('extra_bearer'), is_exchange: !!fd.get('is_exchange'), allow_open: !!fd.get('allow_open'), notes: String(fd.get('notes') || ''),
      pieces_count: Math.max(1, Math.floor(numVal(fd.get('pieces_count'))) || 1), sender_order_ref: String(fd.get('sender_order_ref') || '').trim(), external_ref: String(fd.get('external_ref') || '').trim(), content_desc: String(fd.get('content_desc') || '').trim()
    };
    const photoFile = form.elements.order_photo && form.elements.order_photo.files[0];
    let photoDataUrl = '';
    if (photoFile) {
      try {
        const clientPhotoId = crypto.randomUUID();
        photoDataUrl = await compressImage(photoFile);
        await IDB.put('photos', { client_photo_id: clientPhotoId, data_url: photoDataUrl, photo_name: photoFile.name, created_at: new Date().toISOString() });
        payload.client_photo_id = clientPhotoId;
      } catch (err) { return toast('تعذر تجهيز صورة الأوردر: ' + err.message, true); }
    }
    try {
      await withButtonLock(submitButton(form), async () => {
        if (!navigator.onLine || sessionExpired) {
          await queueEvent(newEvent('order.create', null, payload));
          form.reset(); form.elements.cod_amount.dataset.manual = ''; updateOrderFeePreview(true);
          toast('حُفظت الشحنة على الجهاز وستُزامن عند عودة الاتصال وتسجيل الدخول.');
          showOrderNextStep(payload.code, null, true);
          return;
        }
        try {
          const createdOrder = await ApiClient.post('/api/orders', { ...payload, ...(photoDataUrl ? { data_url: photoDataUrl } : {}), client_op_id: crypto.randomUUID() });
          form.reset(); form.elements.cod_amount.dataset.manual = ''; toast('تم حفظ الشحنة ' + payload.code + '.'); await load();
          showOrderNextStep(payload.code, createdOrder.id || null, false);
        } catch (err) {
          if (err.status === 401) throw err;
          await queueEvent(newEvent('order.create', null, payload));
          form.reset(); form.elements.cod_amount.dataset.manual = ''; updateOrderFeePreview(true);
          toast('تعذر الاتصال بالخادم. حُفظت الشحنة على الجهاز للمزامنة.', true);
          showOrderNextStep(payload.code, null, true);
        }
      }, { loadingText: 'جاري حفظ الشحنة…' });
    } catch (err) { toast(err.message, true); }
  };
  let orderSearchTimer = null;
  const refetchOrders = () => { fetchOrdersPage(true).then(renderOrders).catch(err => toast(err.message, true)); };
  $('#orderSearch').addEventListener('input', () => { clearTimeout(orderSearchTimer); orderSearchTimer = setTimeout(refetchOrders, 250); });
  $('#statusFilter').addEventListener('change', refetchOrders);
  $('#senderFilter').addEventListener('change', refetchOrders);
  $('#areaFilter').addEventListener('change', refetchOrders);
  $('#warehousePendingFilter').addEventListener('change', refetchOrders);
  const needsReviewEl = $('#needsReviewFilter');
  if (needsReviewEl) needsReviewEl.addEventListener('change', refetchOrders);
  const newOrderBtn = $('#newOrderBtn');
  if (newOrderBtn) newOrderBtn.onclick = () => navigate('entry', { focus: '#orderForm [name=customer_name]' });
  const importExcelBtn = $('#importExcelBtn');
  if (importExcelBtn) importExcelBtn.onclick = () => navigate('entry', { focus: '#importFile' });
  const custodyFilterEl = $('#custodyFilter');
  if (custodyFilterEl) custodyFilterEl.addEventListener('change', refetchOrders);
  const archiveFilterEl = $('#archiveFilter');
  if (archiveFilterEl) archiveFilterEl.addEventListener('change', refetchOrders);
  $('#clearOrderFilters').onclick = () => { $('#orderSearch').value = ''; $('#statusFilter').value = ''; $('#senderFilter').value = ''; $('#areaFilter').value = ''; $('#warehousePendingFilter').checked = false; if (needsReviewEl) needsReviewEl.checked = false; if (custodyFilterEl) custodyFilterEl.value = ''; if (archiveFilterEl) archiveFilterEl.checked = false; refetchOrders(); };
  /* الإسناد بالاسكان من قسم المناديب أو إدارة الرحلة؛ لا زر إسناد محوِّل من شاشة الشحنات. */
  const createTripBtn = $('#createTrip');
  if (createTripBtn) createTripBtn.onclick = e => createTripFlow(e.currentTarget);
  const scanAssignBtn = $('#scanAssignBtn');
  if (scanAssignBtn) {
    /* جلسة إسناد آمنة: مسح كود المندوب C-<id> يثبّت اسمه كبيرًا طوال الجلسة
       مع عدّاد «اتسند له X»؛ صوت قبول وصوت خطأ مختلفان عند طرد غير جاهز. */
    let scanSession = null;
    const beep = ok => {
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        const ctx = beep._ctx || (beep._ctx = new AC());
        const osc = ctx.createOscillator(); const gain = ctx.createGain();
        osc.connect(gain); gain.connect(ctx.destination);
        osc.frequency.value = ok ? 880 : 220;
        gain.gain.value = 0.08;
        osc.start(); osc.stop(ctx.currentTime + (ok ? 0.09 : 0.25));
      } catch (e) { /* الصوت تحسين لا يعطّل الإسناد */ }
    };
    const SESSION_IDLE_MS = 10 * 60 * 1000;
    const renderScanSession = () => {
      const el = $('#scanSession');
      if (!el) return;
      el.textContent = scanSession ? 'جلسة إسناد: ' + scanSession.name + ' (' + scanSession.scan_code + ') — اتسند له ' + scanSession.count + ' في هذه الجلسة.' : 'لا جلسة إسناد نشطة — امسح كود مندوب أو اختره من القائمة.';
      const endBtn = $('#scanSessionEnd');
      if (endBtn) endBtn.hidden = !scanSession;
    };
    const endScanSession = (message) => {
      scanSession = null;
      $('#scanAssignCourier').value = '';
      renderScanSession();
      if (message) { $('#scanAssignResult').textContent = message; toast(message, true); }
    };
    const setScanSession = courier => {
      scanSession = courier ? { courier_user_id: courier.courier_user_id || courier.id, name: courier.name, scan_code: courier.scan_code || ('C-' + (courier.courier_user_id || courier.id)), count: 0, lastActivity: Date.now() } : null;
      if (scanSession) $('#scanAssignCourier').value = String(scanSession.courier_user_id);
      renderScanSession();
    };
    setInterval(() => { if (scanSession && Date.now() - scanSession.lastActivity > SESSION_IDLE_MS) endScanSession('انتهت جلسة الإسناد بعد 10 دقائق بلا نشاط؛ امسح كود المندوب لبدء جلسة جديدة.'); }, 30000);
    const endBtn = $('#scanSessionEnd');
    if (endBtn) endBtn.onclick = () => { endScanSession('انتهت جلسة الإسناد.'); $('#scanAssignCode').focus(); };
    $('#scanAssignCourier').addEventListener('change', () => {
      const id = Number($('#scanAssignCourier').value) || 0;
      const c = (S.couriersBoard || []).find(x => x.courier_user_id === id) || (S.couriers || []).find(x => x.id === id);
      setScanSession(c || null);
      if (scanSession) { beep(true); $('#scanAssignResult').textContent = 'بدأت جلسة إسناد للمندوب ' + scanSession.name + '. امسح الشحنات الآن.'; $('#scanAssignCode').focus(); }
    });
    /* طابور إسناد متتالٍ: الالتقاط والتفريغ فورًا ثم المعالجة بالتتابع. */
    const assignScanQueue = ShippingCalc.createScanQueue(code => processScanAssign(code));
    const runScanAssign = () => {
      const code = ShippingCalc.normalizeScanInput($('#scanAssignCode').value.trim()).trim();
      $('#scanAssignCode').value = '';
      $('#scanAssignCode').focus();
      if (!code) return toast('امسح كود المندوب أو الشحنة.', true);
      assignScanQueue.push(code);
    };
    const processScanAssign = async (code) => {
      const resultEl = $('#scanAssignResult');
      if (scanSession && Date.now() - scanSession.lastActivity > SESSION_IDLE_MS) endScanSession('انتهت جلسة الإسناد بعد 10 دقائق بلا نشاط؛ امسح كود المندوب لبدء جلسة جديدة.');
      const courierMatch = code.match(/^C-(\d+)$/i);
      if (courierMatch) {
        const c = (S.couriersBoard || []).find(x => x.courier_user_id === Number(courierMatch[1])) || (S.couriers || []).find(x => x.id === Number(courierMatch[1]));
        if (!c) { beep(false); resultEl.textContent = 'كود مندوب غير معروف: ' + code; $('#scanAssignCode').value = ''; $('#scanAssignCode').focus(); return toast('كود مندوب غير معروف: ' + code, true); }
        const switched = scanSession && scanSession.courier_user_id !== (c.courier_user_id || c.id);
        setScanSession(c);
        beep(true); if (switched) setTimeout(() => beep(true), 140);
        resultEl.textContent = (switched ? 'بُدّلت الجلسة إلى المندوب ' : 'بدأت جلسة إسناد للمندوب ') + scanSession.name + '. امسح الشحنات الآن.';
                $('#scanAssignCode').focus();
        return;
      }
      /* مسح شحنة بلا جلسة نشطة خطأ واضح؛ لا إسناد لاختيار قائمة غير مقصود. */
      if (!scanSession) { beep(false); resultEl.textContent = 'لا جلسة إسناد نشطة؛ امسح كود المندوب أو اختره من القائمة أولًا.'; $('#scanAssignCode').value = ''; $('#scanAssignCode').focus(); return toast('لا جلسة إسناد نشطة؛ امسح كود المندوب أو اختره من القائمة أولًا.', true); }
      const courierId = scanSession.courier_user_id;
      try {
        await withButtonLock(scanAssignBtn, async () => {
          const r = await ApiClient.post('/api/couriers/scan-assign', { courier_user_id: courierId, session_courier_user_id: courierId, code });
          scanSession.lastActivity = Date.now();
          if (r.custody_conflict && r.requires_transfer_confirmation) {
            beep(false);
            resultEl.textContent = r.message;
                        await confirmAction('نقل عهدة بين مناديب', '<p>' + esc(r.message) + '</p><p>تأكيد النقل ينقل الطرد والمسؤولية إلى المندوب المختار فورًا ويُسجل في التدقيق.</p>', 'تأكيد نقل العهدة', async () => {
              const r2 = await ApiClient.post('/api/couriers/scan-assign', { courier_user_id: courierId, session_courier_user_id: courierId, code, confirm_transfer: true });
              scanSession.count += 1;
              renderScanSession();
              beep(true);
              resultEl.textContent = 'نُقلت العهدة: ' + r2.code + ' لقسم المندوب في رحلة ' + r2.trip_id + '.';
              await load();
              renderScanSession();
              $('#scanAssignCode').focus();
            });
            return;
          }
          if (r.custody_conflict) {
            beep(false);
            resultEl.textContent = r.message;
                        $('#scanAssignCode').focus();
            return;
          }
          if (r.partial) {
            beep(false);
            resultEl.textContent = r.message;
                        $('#scanAssignCode').focus();
            return;
          }
          scanSession.count += 1;
          renderScanSession();
          beep(true);
          resultEl.textContent = 'أُسندت ' + r.code + ' لقسم المندوب في رحلة ' + r.trip_id + (r.created_trip ? ' (فُتحت رحلة اليوم)' : '') + '.';
                    await load();
          renderScanSession();
          $('#scanAssignCode').focus();
        }, { loadingText: 'جاري الإسناد…' });
      } catch (err) { beep(false); resultEl.textContent = err.message; $('#scanAssignCode').value = ''; $('#scanAssignCode').focus(); toast(err.message, true); }
    };
    scanAssignBtn.onclick = runScanAssign;
    $('#scanAssignCode').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); runScanAssign(); } });
    $('#couriersOpenOnly').addEventListener('change', renderCouriers);
    const tripsLink = $('#tripsManageLink');
    if (tripsLink) tripsLink.onclick = () => navigate('trips');
    const cardsBtn = $('#printCourierCards');
    if (cardsBtn) cardsBtn.onclick = () => {
      const list = (S.couriersBoard && S.couriersBoard.length ? S.couriersBoard : (S.couriers || []).map(c => ({ courier_user_id: c.id, name: c.name, scan_code: 'C-' + c.id })));
      if (!list.length) return toast('لا مناديب مفعّلون لطباعة كروتهم.', true);
      const cards = list.map(c => '<div style="display:inline-block;text-align:center;border:1px solid #333;padding:8px;margin:4px;width:44%">' + ShippingCalc.code128Svg(c.scan_code || ('C-' + c.courier_user_id), { height: 50 }) + '<h3 dir="ltr">' + esc(c.scan_code || ('C-' + c.courier_user_id)) + '</h3><p>' + esc(c.name) + '</p></div>').join('');
      printHtml('كروت أكواد المناديب', '<p>امسح كود المندوب لبدء جلسة إسناد له.</p>' + cards);
    };
  }
  const hybridBtn = $('#hybridSyncBtn');
  if (hybridBtn) hybridBtn.onclick = async () => {
    try {
      await withButtonLock(hybridBtn, async () => {
        const r = await ApiClient.post('/api/hybrid/sync-now');
        toast('اكتملت المزامنة الفورية: سُحبت ' + ((r.pull && r.pull.pulled) || 0) + ' حركة.');
        await loadHybridStatus();
        await load();
      }, { loadingText: 'جاري المزامنة…' });
    } catch (err) { toast(err.message, true); loadHybridStatus(); }
  };
  const xlsxBtn = $('#downloadStatementXlsx');
  if (xlsxBtn) xlsxBtn.onclick = async () => {
    const mid = $('#statementSender').value;
    if (!mid) return toast('اختر راسلًا أولًا.', true);
    try {
      const sid = lastStatement && lastStatement.statement_id ? '&statement_id=' + lastStatement.statement_id : '';
      const res = await fetch('/api/merchants/' + mid + '/statement.xlsx?' + sid.replace('&', ''), { credentials: 'same-origin' });
      if (!res.ok) throw new Error('تعذر تنزيل الكشف.');
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'statement-' + mid + '.xlsx';
      a.click();
      URL.revokeObjectURL(a.href);
      toast('نُزّل كشف الراسل بصيغة XLSX.');
    } catch (err) { toast(err.message, true); }
  };
  $('#tripSelect').addEventListener('change', () => { lastPreview = null; $('#tripReport').innerHTML = ''; renderEntryData(); updateTripControls(); showClosing(null); });
  const tripCourierSelect = $('#tripCourierSelect');
  if (tripCourierSelect) tripCourierSelect.addEventListener('change', () => { lastPreview = null; $('#tripReport').innerHTML = ''; updateTripControls(); showClosing(null); });
  const tripStatusFilter = $('#tripStatusFilter');
  if (tripStatusFilter) tripStatusFilter.addEventListener('change', async () => { setListState('trips', 'loading'); renderTrips(); try { await fetchTrips(); setListState('trips', 'ready'); } catch (e) { setListState('trips', 'error', e); toast(e.message, true); } renderTrips(); renderEntryData(); });
  const closeAggregateBtn = $('#closeAggregateTrip');
  if (closeAggregateBtn) closeAggregateBtn.onclick = closeAggregateFlow;
  $('#showClosing').onclick = e => showClosing(e.currentTarget);
  $('#cancelClose').onclick = cancelCloseFlow;
  $('#closeTrip').onclick = closeTripFlow;
  $('#cashReceived').addEventListener('input', () => { updateCashDiff(); updateTripControls(); });
  const tripDateEl = $('#newTripDate');
  if (tripDateEl && !tripDateEl.value) tripDateEl.value = todayKey();
  $('#printTrip').onclick = async () => {
    if (!lastPreview) await showClosing(null);
    const r = lastPreview; if (!r) return;
    const p = r.preview;
    const cb = p.courier_breakdown || {};
    printHtml('إيصال تقفيلة قسم مندوب — ' + tripTitle(r.trip), '<p>المندوب: ' + esc(p.trip_courier.courier_name || courierName(p.trip_courier.courier_user_id)) + '</p><table><tbody>' +
      '<tr><td>المحصل من العملاء</td><td>' + moneyHtml(p.cashCollected) + '</td></tr>' +
      '<tr><td>عمولات التسليم</td><td>' + moneyHtml(cb.delivery_commissions || 0) + '</td></tr>' +
      '<tr><td>عمولات التهرب المعتمد</td><td>' + moneyHtml(cb.evasion_commissions || 0) + '</td></tr>' +
      '<tr><td>خصومات مفقود/تالف على المندوب</td><td>' + moneyHtml(cb.incident_deductions || 0) + '</td></tr>' +
      '<tr><td>رصيد تسويات سابق</td><td>' + moneyHtml(p.openingCourierBalance || 0) + '</td></tr>' +
      '<tr><td>صافي خدمة المندوب المستحق</td><td>' + moneyHtml(p.courierDue) + '</td></tr>' +
      '<tr><td>الكاش المطلوب توريده للمكتب</td><td>' + moneyHtml(p.courierRemitToOffice) + '</td></tr>' +
      '<tr><td>المستلم فعليًا</td><td>' + moneyHtml($('#cashReceived').value) + '</td></tr></tbody></table>');
  };
  const cashReceiptBtn = $('#printCashReceipt');
  if (cashReceiptBtn) cashReceiptBtn.onclick = async () => {
    if (!lastPreview) await showClosing(null);
    const r = lastPreview; if (!r) return;
    const p = r.preview;
    const section = p.trip_courier;
    if (!section || section.status !== 'closed') return toast('إيصال استلام النقدية يطبع بعد إغلاق قسم المندوب.', true);
    const handed = numVal(section.cash_received);
    const expected = numVal(p.courierRemitToOffice);
    const variance = Math.round((handed - expected) * 100) / 100;
    printHtml('إيصال استلام نقدية — ' + tripTitle(r.trip),
      '<p>المندوب: ' + esc(section.courier_name || courierName(section.courier_user_id)) + ' — أُغلق القسم بواسطة ' + esc(section.closed_by || '') + ' في ' + esc(fmtDate(section.closed_at)) + '</p><table><tbody>' +
      '<tr><td>المحصل من العملاء</td><td>' + moneyHtml(p.cashCollected) + '</td></tr>' +
      '<tr><td>صافي عمولة المندوب</td><td>' + moneyHtml(p.courierDue) + '</td></tr>' +
      '<tr><td>المطلوب توريده للخزنة</td><td>' + moneyHtml(expected) + '</td></tr>' +
      '<tr><td>المسلم فعليًا للخزنة</td><td>' + moneyHtml(handed) + '</td></tr>' +
      '<tr><td>' + (variance < 0 ? 'عجز كاش' : variance > 0 ? 'زيادة كاش' : 'الفرق') + '</td><td>' + moneyHtml(Math.abs(variance)) + '</td></tr></tbody></table>',
      ['توقيع المندوب', 'توقيع الخزنة']);
  };
  $('#showStatement').onclick = e => statement(null, e.currentTarget);
  const settleBtn = $('#settleSender');
  if (settleBtn) settleBtn.onclick = e => settleFlow(e.currentTarget);
  $('#statementSender').addEventListener('change', () => { lastStatement = null; $('#statementBox').innerHTML = ''; updateStatementButtons(); });
  $('#printStatement').onclick = () => { if (!lastStatement) return toast('اعرض الكشف أولًا.', true); printHtml('كشف حساب راسل — ' + merchantName($('#statementSender').value), $('#statementBox').innerHTML); };
  $('#auditSearch').addEventListener('input', () => { auditPage = 1; scheduleRenderAudit(); });
  $('#auditActionFilter').addEventListener('change', () => { auditPage = 1; renderAudit(); });
  $('#warehouseSearch').addEventListener('input', () => requestAnimationFrame(renderWarehouse));
  const scanInput = $('#scanCode');
  if (scanInput) {
    scanInput.addEventListener('focus', primeAudio);
    scanInput.addEventListener('pointerdown', primeAudio);
    const warehouseView = $('#warehouseView') || scanInput.closest('section');
    if (warehouseView) warehouseView.addEventListener('pointerdown', primeAudio);
    scanInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); const code = scanInput.value.trim(); scanInput.value = ''; if (code) scanReceive(code); }
    });
    scanInput.addEventListener('blur', e => {
      if (currentRoute !== 'warehouse' || isInteractiveElement(e.relatedTarget)) return;
      setTimeout(() => { if (shouldFocusScan()) scanInput.focus(); }, 50);
    });
  }
  const receiptCodesEl = $('#receiptCodes');
  const receiptCounter = () => {
    const codes = receiptCodesEl ? [...new Set(receiptCodesEl.value.split(/[\s,;،]+/).map(s => s.trim()).filter(Boolean))] : [];
    const declared = Number(($('#receiptDeclared') || {}).value) || 0;
    const el = $('#receiptCounter');
    if (el) el.textContent = 'الممسوح: ' + codes.length + ' — المعلن: ' + declared + (declared ? (codes.length < declared ? ' — الناقص: ' + (declared - codes.length) : codes.length > declared ? ' — الزائد: ' + (codes.length - declared) : ' — مطابق للمعلن') : '');
    return codes;
  };
  if (receiptCodesEl) receiptCodesEl.addEventListener('input', receiptCounter);
  const receiptDeclaredEl = $('#receiptDeclared');
  if (receiptDeclaredEl) receiptDeclaredEl.addEventListener('input', receiptCounter);
  const printLabelsBtn = $('#printLabelsBtn');
  if (printLabelsBtn) printLabelsBtn.onclick = () => {
    const ids = selectedOrders.size ? [...selectedOrders] : (S.orders || []).map(o => o.id);
    if (!ids.length) return toast('لا شحنات معروضة لطباعة بوليصاتها.', true);
    printLabels({ order_ids: ids }, printLabelsBtn);
  };
  const receiptBtn = $('#receiptBtn');
  if (receiptBtn) receiptBtn.onclick = async () => {
    const mid = $('#receiptSender').value;
    if (!mid) return toast('اختر الراسل أولًا.', true);
    const codes = receiptCounter();
    if (!codes.length) return toast('امسح كود شحنة واحدًا على الأقل.', true);
    if (!navigator.onLine || sessionExpired) return toast('محضر الاستلام يحتاج اتصالًا وجلسة نشطة.', true);
    await confirmAction('إصدار محضر استلام', '<p>سيُسجل محضر استلام ' + numHtml(codes.length) + ' كودًا للراسل ' + esc(merchantName(mid)) + '، وتصبح الشحنات المطابقة جاهزة للتوزيع بالمخزن.</p>', 'إصدار المحضر', async () => {
      await withButtonLock(receiptBtn, async () => {
        const r = await ApiClient.post('/api/warehouse/intake-receipt', { merchant_id: Number(mid), declared_count: Number($('#receiptDeclared').value) || 0, codes });
        const rec = r.receipt;
        $('#receiptResult').innerHTML = '<p>محضر رقم ' + numHtml(rec.id) + ' — الراسل: ' + esc(rec.merchant_name) + ' — المعلن: ' + numHtml(rec.declared_count) + ' — المستلم: ' + numHtml(rec.received_count) + (rec.shortage_count ? ' — الناقص: ' + numHtml(rec.shortage_count) : '') + (rec.extra_count ? ' — الزائد: ' + numHtml(rec.extra_count) : '') + '</p>' +
          (rec.rejected && rec.rejected.length ? '<p class="warn">أكواد لم تُستلم: ' + rec.rejected.map(x => esc(x.code || x.key) + ' (' + esc(x.message) + ')').join('؛ ') + '</p>' : '') +
          '<div class="card-actions"><button type="button" id="printReceipt">طباعة المحضر</button><button type="button" id="printReceiptLabels">طباعة بوليصات الدفعة</button><a class="button-link" href="/api/warehouse/intake-receipts/' + rec.id + '.xlsx">تنزيل المحضر Excel</a></div>';
        const pb = $('#printReceipt');
        if (pb) pb.onclick = () => printHtml('محضر استلام — ' + rec.merchant_name, '<p>محضر رقم ' + rec.id + ' — المعلن: ' + rec.declared_count + ' — المستلم: ' + rec.received_count + ' — الناقص: ' + rec.shortage_count + ' — الزائد: ' + rec.extra_count + '</p><p>' + (rec.codes || []).map(codeHtml).join(' ') + '</p>');
        const lb = $('#printReceiptLabels');
        if (lb) lb.onclick = () => printLabels({ codes: rec.codes || [] }, lb);
        toast('تم إصدار محضر الاستلام.');
        receiptCodesEl.value = ''; receiptCounter();
        await load();
      }, { loadingText: 'جاري إصدار المحضر…' });
    });
  };
  const handoverBtn = $('#handoverBtn');
  if (handoverBtn) handoverBtn.onclick = async () => {
    const mid = $('#handoverSender').value;
    if (!mid) return toast('اختر الراسل أولًا.', true);
    await confirmAction('إذن تسليم مرتجعات', '<p>سيُسجل تسليم المرتجعات النهائية فقط لهذا الراسل وإغلاق عهدتها. الشحنات المؤجلة لإعادة التوزيع لا تدخل هذا الإذن.</p>', 'تسليم وإغلاق العهدة', async () => {
      await withButtonLock(handoverBtn, async () => {
        const r = await ApiClient.post('/api/warehouse/return-handover', { merchant_id: Number(mid) });
        $('#handoverResult').innerHTML = '<p>أُغلقت عهدة ' + numHtml(r.count) + ' طرد مرتجع للراسل ' + esc(r.merchant.name) + '.</p><p>' + r.codes.map(codeHtml).join(' ') + '</p><button type="button" id="printHandover">طباعة إذن التسليم</button>';
        const pb = $('#printHandover');
        if (pb) pb.onclick = () => printHtml('إذن تسليم مرتجعات — ' + r.merchant.name, '<p>عدد الطرود: ' + r.count + '</p><p>' + r.codes.map(codeHtml).join(' ') + '</p>');
        toast('تم تسليم المرتجعات وإغلاق العهدة.');
        await load();
      }, { loadingText: 'جاري تسليم المرتجعات…' });
    });
  };
  const statementHandoverBtn = $('#statementHandoverBtn');
  if (statementHandoverBtn) statementHandoverBtn.onclick = async () => {
    const mid = $('#statementSender').value;
    if (!mid || !lastStatement) return toast('اعرض كشف الراسل أولًا.', true);
    const count = numVal(lastStatement.returns_ready_count);
    if (count <= 0) return toast('لا مرتجعات نهائية بالمخزن لهذا الراسل.', true);
    if (S.user.role !== 'manager') {
      toast('إذن تسليم المرتجعات ينفذه أمين المخزن أو المدير؛ فتحنا شاشة المخزن على هذا الراسل.');
      navigate('warehouse', { after: () => { if ($('#handoverSender')) $('#handoverSender').value = mid; } });
      return;
    }
    await confirmAction('إذن تسليم مرتجعات', '<p>سيُسجل تسليم ' + numHtml(count) + ' طرد مرتجع نهائي للراسل ' + esc(merchantName(mid)) + ' وإغلاق عهدتها. المؤجلات لإعادة التوزيع لا تدخل الإذن.</p>', 'تسليم وإغلاق العهدة', async () => {
      await withButtonLock(statementHandoverBtn, async () => {
        const r = await ApiClient.post('/api/warehouse/return-handover', { merchant_id: Number(mid) });
        toast('سُلّمت ' + r.count + ' طرد مرتجع للراسل وأُغلقت عهدتها.');
        await load();
        await statement(null, null);
      }, { loadingText: 'جاري تسليم المرتجعات…' });
    });
  };
  $('#followupSearch').addEventListener('input', () => requestAnimationFrame(renderFollowup));
  $('#courierFilter').addEventListener('change', renderCourier);
  $('#requestClose').onclick = () => requestCloseFlow();
  $('#importFile').addEventListener('change', async e => {
    const f = e.target.files[0];
    if (!f) { importState = null; renderImportPreview(); return; }
    try { await prepareImportPreview(f); } catch (err) { importState = null; renderImportPreview(); toast(err.message, true); }
  });
  $('#importTemplate').addEventListener('change', () => {
    if (!importState) return;
    const tid = $('#importTemplate').value;
    importState.mapping = (tid && templateMapping(tid)) || autoImportMapping(importState.headers);
    refreshImportValidation();
  });
  const importMerchantSel = $('#importMerchant');
  if (importMerchantSel) importMerchantSel.addEventListener('change', () => { if (importState) refreshImportValidation(); });
  $('#runImport').onclick = runImportFlow;
  $('#settingsForm').onsubmit = async e => {
    e.preventDefault();
    const form = e.target;
    const fd = new FormData(form);
    try {
      await withButtonLock(submitButton(form), async () => {
        await ApiClient.put('/api/settings', Object.fromEntries(fd.entries()));
        toast('تم حفظ الإعدادات.'); await load();
      }, { loadingText: 'جاري حفظ الإعدادات…' });
    } catch (err) { toast(err.message, true); }
  };
  $('#userForm').onsubmit = async e => {
    e.preventDefault();
    const form = e.target;
    if (!formPhonesValid(form)) return toast('راجع رقم الهاتف قبل إضافة المستخدم.', true);
    const fd = new FormData(form);
    if (String(fd.get('password') || '').length < 8) return toast('كلمة المرور يجب ألا تقل عن 8 أحرف.', true);
    try {
      await withButtonLock(submitButton(form), async () => {
        await ApiClient.post('/api/users', { name: fd.get('name'), username: fd.get('username'), phone: normalizePhone(fd.get('phone') || ''), role: fd.get('role'), password: fd.get('password') });
        form.reset(); toast('تمت إضافة المستخدم.'); await load();
      }, { loadingText: 'جاري إضافة المستخدم…' });
    } catch (err) { toast(err.message, true); }
  };
  $('#userSearch').addEventListener('input', () => requestAnimationFrame(renderUsers));
  $('#downloadBackup').onclick = async e => {
    try {
      await withButtonLock(e.currentTarget, async () => {
        activeRequests++; updateGlobalProgress();
        try {
          const res = await fetch('/api/backup/download', { credentials: 'same-origin' });
          if (!res.ok) { let d = {}; try { d = await res.json(); } catch (err) {} const ex = new Error(d.error || 'تعذر تنزيل النسخة الاحتياطية.'); ex.status = res.status; if (res.status === 401) handleSessionExpired(); throw ex; }
          const blob = await res.blob();
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = 'shipping-backup-' + new Date().toISOString().slice(0, 10) + '.json.gz';
          a.click();
          URL.revokeObjectURL(a.href);
          toast('تم تنزيل النسخة الاحتياطية الشاملة.');
        } finally { activeRequests = Math.max(0, activeRequests - 1); updateGlobalProgress(); }
      }, { loadingText: 'جاري تجهيز النسخة…' });
    } catch (err) { toast(err.message, true); }
  };
}

function refreshOnVisible() {
  if (!S || !sessionActive || sessionExpired || !navigator.onLine || document.visibilityState === 'hidden') return null;
  if (visibleRefreshPromise) return visibleRefreshPromise;
  beginRouteLoad(currentRoute);
  visibleRefreshPromise = load().catch(() => {}).finally(() => { visibleRefreshPromise = null; });
  return visibleRefreshPromise;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshOnVisible();
});
window.addEventListener('focus', refreshOnVisible);
window.addEventListener('pageshow', refreshOnVisible);

if ('serviceWorker' in navigator) {
  let swReloaded = false;
  navigator.serviceWorker.addEventListener('message', e => {
    if (e.data && e.data.type === 'sw-updated' && !swReloaded) {
      swReloaded = true;
      toast('يتوفر تحديث جديد للبرنامج. ستُعاد تحميل الصفحة الآن.');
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
  }).catch(e => toast('تعذر تفعيل وضع عدم الاتصال (Service Worker): ' + e.message, true));
}

bindEvents();
renderImportPreview();
(async () => {
  try {
    await ApiClient.get('/api/me');
    enterApp();
    currentRoute = routeFromHash() || homeRoute();
    await load();
    syncQueue(true);
  } catch (e) {
    if (e.status !== 401) {
      const cached = await IDB.get('cache', 'bootstrap').catch(() => null);
      if (cached && cached.data && cached.data.user) {
        S = cached.data;
        enterApp();
        sessionActive = true;
        currentRoute = routeFromHash() || homeRoute();
        render();
        startLiveRefresh();
        toast('تعذر الاتصال بالخادم. تُعرض بيانات آخر مزامنة محفوظة على الجهاز.', true);
        return;
      }
    }
    const loginView = $('#loginView');
    if (loginView) loginView.hidden = false;
  }
})();
