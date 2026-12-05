(function (global) {
  'use strict';

  var STATUSES = {
    new: 'جديد',
    withCourier: 'مع المندوب',
    delivered: 'تم التسليم',
    partial: 'تسليم جزئي',
    postponed: 'مؤجل',
    cancelled: 'لاغي',
    returned: 'مرتجع',
    evasion: 'تهرب عميل',
    lost: 'مفقود',
    damaged: 'تالف'
  };

  /* أسباب منظمة منفصلة للتأجيل والمرتجع: «تأجيل بطلب العميل» للتأجيل فقط،
     و«رفض استلام» للمرتجع فقط؛ أسباب تعذر التواصل قد تنتهي لأيٍّ منهما.
     لا اختيار مسبق في الواجهة، و«أخرى» بملاحظة إلزامية. */
  var POSTPONE_REASONS = {
    no_answer: 'لا يرد',
    phone_off: 'هاتف مغلق',
    customer_postpone: 'تأجيل بطلب العميل',
    unclear_address: 'عنوان غير واضح',
    other: 'أخرى'
  };
  var RETURN_REASONS = {
    refused: 'رفض استلام',
    no_answer: 'لا يرد',
    phone_off: 'هاتف مغلق',
    unclear_address: 'عنوان غير واضح',
    other: 'أخرى'
  };
  /* أسباب تحويل مؤجل بالمخزن إلى مرتجع نهائي للراسل: قرار متابعة/مكتب بعد
     استنفاد إعادة التوزيع، منفصلة عن أسباب التأجيل والمرتجع الميدانية. */
  var RETURN_CONVERSION_REASONS = {
    sender_request: 'بطلب من الراسل',
    customer_cancelled_followup: 'العميل ألغى أثناء المتابعة',
    attempts_exhausted: 'استنفاد محاولات التوصيل',
    other: 'أخرى'
  };
  var STATUS_REASONS = {
    no_answer: 'لا يرد',
    phone_off: 'هاتف مغلق',
    customer_postpone: 'تأجيل بطلب العميل',
    refused: 'رفض استلام',
    unclear_address: 'عنوان غير واضح',
    sender_request: 'بطلب من الراسل',
    customer_cancelled_followup: 'العميل ألغى أثناء المتابعة',
    attempts_exhausted: 'استنفاد محاولات التوصيل',
    other: 'أخرى'
  };
  function reasonsForStatus(status) { return status === 'returned' ? RETURN_REASONS : POSTPONE_REASONS; }
  function statusReasonLabel(code) { return STATUS_REASONS[code] || ''; }
  function validateStatusReason(status, reasonCode, reasonNote) {
    if (status !== 'postponed' && status !== 'returned') return { ok: true, code: String(reasonCode || ''), note: String(reasonNote || '').trim() };
    var code = String(reasonCode || '').trim();
    var note = String(reasonNote || '').trim();
    var allowed = reasonsForStatus(status);
    if (!allowed[code]) {
      var labels = Object.keys(allowed).map(function (k) { return allowed[k]; }).join('، ');
      return { ok: false, error: 'اختر سبب ' + (status === 'postponed' ? 'التأجيل' : 'المرتجع') + ' صراحة: ' + labels + '.' };
    }
    if (code === 'other' && !note) return { ok: false, error: 'سبب «أخرى» يحتاج ملاحظة توضيحية.' };
    return { ok: true, code: code, note: note };
  }
  function validateReturnConversionReason(reasonCode, reasonNote) {
    var code = String(reasonCode || '').trim();
    var note = String(reasonNote || '').trim();
    if (!RETURN_CONVERSION_REASONS[code]) {
      var labels = Object.keys(RETURN_CONVERSION_REASONS).map(function (k) { return RETURN_CONVERSION_REASONS[k]; }).join('، ');
      return { ok: false, error: 'اختر سبب إرجاع المؤجل للراسل صراحة: ' + labels + '.' };
    }
    if (code === 'other' && !note) return { ok: false, error: 'سبب «أخرى» يحتاج ملاحظة توضيحية.' };
    return { ok: true, code: code, note: note };
  }

  function num(value) {
    if (value === null || value === undefined || value === '') return 0;
    var n = Number(String(value)
      .replace(/[٠-٩]/g, function (d) { return '٠١٢٣٤٥٦٧٨٩'.indexOf(d); })
      .replace(/[۰-۹]/g, function (d) { return '۰۱۲۳۴۵۶۷۸۹'.indexOf(d); })
      .replace(/٫/g, '.').replace(/٬/g, '').replace(/,/g, '')
      .replace(/٪/g, '').replace(/%/g, '').trim());
    return Number.isFinite(n) ? n : 0;
  }

  function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }

  function normalizePhone(raw) {
    var s = String(raw || '').trim();
    // رقم هاتف رقمي من Excel قد يصل بصيغة علمية؛ يُحوّل لعدد صحيح قبل تجريد غير الأرقام.
    if (/^[+-]?(\d+\.?\d*|\.\d+)[eE][+-]?\d+$/.test(s)) { var n = Number(s); if (Number.isFinite(n) && Math.abs(n) < 1e15) s = String(Math.round(n)); }
    var digits = s.replace(/[٠-٩]/g, function (d) { return '٠١٢٣٤٥٦٧٨٩'.indexOf(d); }).replace(/\D/g, '');
    if (digits.indexOf('0020') === 0) digits = digits.slice(4);
    else if (digits.indexOf('20') === 0 && digits.length >= 12) digits = digits.slice(2);
    if (digits.length === 10 && digits.charAt(0) === '1') digits = '0' + digits;
    return digits;
  }

  /* لقطة سياسة مجمدة على الشحنة في return_snapshot:
     partial:free|charged عند حدث التسليم الجزئي، return:free|charged عند
     انتقال الشحنة لمرتجع ميداني/رفض تهرب لمرتجع، evasion:full|half|none
     عند إنشاء طلب التهرب (الاعتماد يفعّلها والرفض يلغيها/يستبدلها)،
     والقيم القديمة free|charged وحدها تعني تحويل مؤجل بالمخزن لمرتجع نهائي
     لحظة التحويل. تغيير سياسة الراسل/الشركة بعد الحدث لا يغيّر الحساب. */
  function parsePolicySnapshot(raw) {
    var s = String(raw || '').trim();
    if (s === 'free' || s === 'charged') return { kind: 'conversion', mode: s, raw: s };
    var m = s.match(/^(partial|return|evasion):(free|charged|full|half|none)$/);
    if (!m) return { kind: '', mode: '', raw: s };
    if ((m[1] === 'partial' || m[1] === 'return') && m[2] !== 'free' && m[2] !== 'charged') return { kind: '', mode: '', raw: s };
    if (m[1] === 'evasion' && m[2] !== 'full' && m[2] !== 'half' && m[2] !== 'none') return { kind: '', mode: '', raw: s };
    return { kind: m[1], mode: m[2], raw: s };
  }
  function policySnapshotOf(order) {
    return parsePolicySnapshot(order && (order.return_snapshot || order.policy_snapshot || order.returnSnapshot));
  }
  function isValidPolicySnapshotFor(status, raw) {
    var snap = parsePolicySnapshot(raw);
    if (status === 'partial') return snap.kind === 'partial';
    if (status === 'returned') return snap.kind === 'return' || snap.kind === 'conversion';
    if (status === 'evasion') return snap.kind === 'evasion';
    return false;
  }

  // order: {cod_amount, actual_collected_amount, status, multiplier, extraBearer,
  //         evasionApproved, is_exchange, exchange_received,
  //         frozen_courier_fee_base, frozen_company_profit_base,
  //         frozen_courier_fee, frozen_office_service, frozen_company_profit,
  //         delivery_channel, return_snapshot}
  // area:  {courier_fee_base, company_profit_base}
  // التجميد المالي: إن وُجدت قيم مجمدة على الشحنة فهي المرجع، وتعديل أسعار
  // المنطقة لاحقًا لا يغيّر حسابات الشحنات القائمة ولا التقفيلات والكشوف.
  function computeOrderMoney(order, area) {
    var cod = round2(num(order.cod_amount));
    var hasFrozenBase = order.frozen_courier_fee_base !== null && order.frozen_courier_fee_base !== undefined;
    var feeBase = hasFrozenBase ? round2(num(order.frozen_courier_fee_base)) : round2(num(area && area.courier_fee_base));
    var profitBase = (order.frozen_company_profit_base !== null && order.frozen_company_profit_base !== undefined)
      ? round2(num(order.frozen_company_profit_base)) : round2(num(area && area.company_profit_base));
    var multiplier = num(order.multiplier) || 1;
    var bearer = order.extraBearer === 'company' ? 'company' : 'sender';

    var courierFee, officeServiceFee, companyProfit, warning = '';
    var hasFrozenFinals = order.frozen_courier_fee !== null && order.frozen_courier_fee !== undefined
      && order.frozen_office_service !== null && order.frozen_office_service !== undefined
      && order.frozen_company_profit !== null && order.frozen_company_profit !== undefined;
    if (hasFrozenFinals) {
      courierFee = round2(num(order.frozen_courier_fee));
      officeServiceFee = round2(num(order.frozen_office_service));
      companyProfit = round2(num(order.frozen_company_profit));
    } else {
      courierFee = round2(feeBase * multiplier);
      if (bearer === 'sender') {
        companyProfit = profitBase;
        officeServiceFee = round2(courierFee + companyProfit);
      } else {
        officeServiceFee = round2(feeBase + profitBase);
        companyProfit = round2(officeServiceFee - courierFee);
      }
    }
    var extra = round2(courierFee - feeBase);
    if (bearer === 'company' && companyProfit < 0) warning = 'ربح الشركة سالب: زيادة معامل المندوب أكبر من ربح الشركة الأساسي.';

    var status = order.status || 'new';
    var actualCollected = 0;
    var courierDue = 0;      // عمولة مستحقة للمندوب الآن
    var courierPending = 0;  // عمولة معلّقة (تهرب غير معتمد)
    var courierDeduction = 0; // خصم مفقود/تالف على المندوب
    var compensation = 0;     // تعويض مستحق للراسل في المفقود/التالف
    var officeCharged = 0;   // خدمة مكتب محمّلة على الراسل
    var companyEarned = 0;

    if (status === 'delivered') {
      actualCollected = cod;
      if (order.delivery_channel === 'office') {
        // تسليم مكتبي: العميل استلم من المكتب؛ لا عمولة مندوب، وخدمة المكتب
        // المحمّلة على الراسل تذهب كلها للشركة، وتدخل الكشف كتحصيل مكتبي.
        courierDue = 0;
        officeCharged = officeServiceFee;
        companyEarned = officeServiceFee;
      } else {
        courierDue = courierFee;
        officeCharged = officeServiceFee;
        companyEarned = companyProfit;
      }
    } else if (status === 'partial') {
      actualCollected = round2(num(order.actual_collected_amount));
      var partialSnap = policySnapshotOf(order);
      if (partialSnap.kind === 'partial' && partialSnap.mode === 'free') {
        courierDue = 0;
        officeCharged = 0;
        companyEarned = 0;
      } else {
        /* بلا لقطة (حساب أساسي/بيانات قديمة قبل التجميد) يبقى التقسيم المشحون؛
           الخادم يطبق سياسة الراسل الحالية كاحتياطي قديم فقط، والشحنات الجديدة
           تحمل partial:free|charged منذ حدث الجزئي. */
        courierDue = courierFee;
        officeCharged = officeServiceFee;
        companyEarned = companyProfit;
      }
    } else if (status === 'returned') {
      actualCollected = 0;
      var returnSnap = policySnapshotOf(order);
      if (returnSnap.kind === 'conversion') {
        courierDue = 0;
        officeCharged = returnSnap.mode === 'charged' ? officeServiceFee : 0;
        companyEarned = returnSnap.mode === 'charged' ? companyProfit : 0;
      } else if (returnSnap.kind === 'return' && returnSnap.mode === 'charged' && (order.incident_scope || order.incidentScope) !== 'warehouse') {
        courierDue = courierFee;
        officeCharged = officeServiceFee;
        companyEarned = companyProfit;
      }
    } else if (status === 'evasion') {
      actualCollected = 0;
      var evasionSnap = policySnapshotOf(order);
      var evasionMode = evasionSnap.kind === 'evasion' ? evasionSnap.mode : 'full';
      if (order.evasionApproved) {
        if (evasionMode === 'none') {
          courierDue = 0;
          officeCharged = 0;
          companyEarned = 0;
        } else if (evasionMode === 'half') {
          courierDue = round2(courierFee / 2);
          officeCharged = officeServiceFee;
          companyEarned = round2(officeCharged - courierDue);
        } else {
          courierDue = courierFee;
          officeCharged = officeServiceFee;
          companyEarned = companyProfit;
        }
      } else if (order.evasionRejected) {
        courierPending = 0;
      } else {
        courierPending = evasionMode === 'none' ? 0 : (evasionMode === 'half' ? round2(courierFee / 2) : courierFee);
      }
    } else if (status === 'lost' || status === 'damaged') {
      /* مفقود/تالف رسمي: لا تحصيل ولا خدمة مكتب. الشركة تتحمل = تعويض للراسل
         على حساب ربح الشركة؛ المندوب يتحمل = تعويض يُخصم من صافي خدمته؛
         تلف المصدر = مرتجع تالف بلا تعويض. المعادلة تبقى مقفولة بصافي المندوب. */
      actualCollected = 0;
      officeCharged = 0;
      var bearerIncident = order.incident_bearer || order.incidentBearer || '';
      compensation = bearerIncident === 'source' ? 0 : round2(num(order.incident_amount));
      if (bearerIncident === 'courier') {
        courierDeduction = compensation;
        companyEarned = 0;
      } else if (bearerIncident === 'company') {
        companyEarned = round2(-compensation);
      } else {
        compensation = 0;
        companyEarned = 0;
      }
    }

    var merchantNet = (status === 'lost' || status === 'damaged')
      ? compensation
      : round2(actualCollected - officeCharged);

    /* حادثة مخزنية: الطرد فُقد/تلف وهو بعهدة المخزن (حتى بعد تقفيلة رحلته السابقة).
       الحالة الأصلية تبقى كما هي فلا يتغير تحصيل المندوب ولا عمولته ولا مطلوب توريده؛
       التعويض يُضاف لصافي الراسل ويُخصم من ربح الشركة، فيظهر في الكشف دون مساس
       بتقفيلة المندوب. لا خصم على المندوب في الحادثة المخزنية أبدًا. */
    var conversionReturn = status === 'returned' && policySnapshotOf(order).kind === 'conversion';
    if (!conversionReturn && (order.incident_scope || order.incidentScope) === 'warehouse' && (order.incident_type || order.incidentType)) {
      var whBearer = order.incident_bearer || order.incidentBearer || 'company';
      compensation = whBearer === 'source' ? 0 : round2(num(order.incident_amount));
      courierDeduction = 0;
      merchantNet = round2(merchantNet + compensation);
      companyEarned = round2(companyEarned - compensation);
    }

    return {
      cod_amount: cod,
      actual_collected_amount: actualCollected,
      courier_fee: courierFee,
      courier_fee_base: feeBase,
      multiplier: multiplier,
      multiplier_extra: extra,
      extra_bearer: bearer,
      office_service_fee: officeServiceFee,
      office_charged: round2(officeCharged),
      company_profit: companyProfit,
      company_earned: round2(companyEarned),
      courier_due: round2(courierDue),
      courier_pending: round2(courierPending),
      courier_deduction: round2(courierDeduction),
      courier_net_due: round2(courierDue - courierDeduction),
      compensation: round2(compensation),
      merchant_net: merchantNet,
      policy_snapshot: policySnapshotOf(order).raw,
      policy_snapshot_kind: policySnapshotOf(order).kind,
      policy_snapshot_mode: policySnapshotOf(order).mode,
      warning: warning
    };
  }

  function isParcelAccounted(order) {
    /* المفقود/التالف المسجل رسميًا بمتحمل تكلفة لا يحبس التقفيلة: المفقود لا طرد له،
       والتالف استُلم كمرتجع تالف أو سُجلت حالته بمحضر الحادثة. */
    if ((order.status === 'lost' || order.status === 'damaged') && (order.incident_type || order.incidentType)) return true;
    if (order.status === 'delivered') {
      if (order.is_exchange) return !!order.exchange_received;
      return true;
    }
    if (order.status === 'partial') {
      // باقي التسليم الجزئي طرد يجب استلامه بالمخزن مثل المرتجع الكامل.
      if (!order.warehouse_received) return false;
      if (order.is_exchange) return !!order.exchange_received;
      return true;
    }
    return !!order.warehouse_received;
  }

  // طرود يجب أن تظهر في جرد المخزن عند التقفيلة.
  function warehouseParcels(orders) {
    return orders.filter(function (o) {
      if (o.status === 'returned' || o.status === 'postponed' || o.status === 'evasion' || o.status === 'cancelled') return true;
      if (o.status === 'partial') return true; // باقي الجزئي
      if (o.is_exchange && o.status === 'delivered') return true; // الطرد البديل
      return false;
    }).map(function (o) { return o.code || o.id || ''; });
  }

  var ROLES = { courier: 'مندوب', followup: 'متابعة', office: 'محاسب/أمين مخزن', manager: 'مدير' };

  function isSettled(order) { return !!(order && (order.settled || order.settlementStatus === 'SETTLED')); }

  function tripStatus(trip) {
    if (!trip) return 'active';
    if (trip.status) return trip.status;
    return trip.closed ? 'closed' : 'active';
  }

  function courierFrozen(trip) { var s = tripStatus(trip); return s === 'awaiting_close' || s === 'closed'; }

  // خطوة 1: المندوب يطلب التقفيلة فتتجمد رحلته.
  function requestTripClose(trip, orders, user, at) {
    if (!trip) return { ok: false, error: 'لا رحلة.' };
    if (tripStatus(trip) !== 'active') return { ok: false, error: 'الرحلة ليست نشطة.' };
    trip.status = 'awaiting_close';
    trip.closeRequestedBy = user || '';
    trip.closeRequestedAt = at || new Date().toISOString();
    return { ok: true, summary: tripClosing(orders || []) };
  }

  // خطوة 2: المكتب يؤكد استلام الطرود والكاش ويغلق نهائيًا.
  function confirmTripClose(trip, orders, role, user, at) {
    if (!trip) return { ok: false, error: 'لا رحلة.' };
    if (role !== 'office' && role !== 'manager') return { ok: false, error: 'الإغلاق النهائي صلاحية المكتب/المدير فقط.' };
    if (tripStatus(trip) !== 'awaiting_close') return { ok: false, error: 'الرحلة ليست بانتظار التقفيلة.' };
    var r = tripClosing(orders || []);
    if (r.pendingEvasions && r.pendingEvasions.length) {
      return { ok: false, error: 'يوجد ' + r.pendingEvasions.length + ' طلب تهرب بانتظار قرار المتابعة (' + r.pendingEvasions.join(', ') + '). الإغلاق النهائي ممنوع حتى تُحسم كل طلبات التهرب.', summary: r };
    }
    if (!r.canClose) return { ok: false, error: 'طرود غير مسجلة بالمخزن: ' + r.parcelsMissing.join(', '), summary: r };
    trip.status = 'closed';
    trip.closed = true;
    trip.closedAt = at || new Date().toISOString();
    trip.closedBy = user || '';
    trip.editCount = trip.editCount || 0;
    trip.treasuryDiffTotal = trip.treasuryDiffTotal || 0;
    return { ok: true, summary: r };
  }

  // تعديل رحلة مقفولة: مدير فقط + سبب إلزامي + منع الشحنات المُسوّاة + فرق خزنة.
  function applyClosedTripEdit(trip, order, patch, opts) {
    opts = opts || {};
    if (!trip || tripStatus(trip) !== 'closed') return { ok: false, error: 'الرحلة ليست مقفولة.' };
    if (opts.role !== 'manager') return { ok: false, error: 'تعديل الرحلة المقفولة صلاحية مدير فقط.' };
    if (!String(opts.reason || '').trim()) return { ok: false, error: 'سبب التعديل إلزامي.' };
    if (isSettled(order)) return { ok: false, error: 'الشحنة مُدرجة في كشف راسل مغلق/مصروف (SETTLED) ولا تُعدّل.' };
    var orders = opts.orders || [order];
    var beforeRemit = tripClosing(orders).courierRemitToOffice;
    var before = JSON.stringify({ status: order.status, cod_amount: order.cod_amount, actual_collected_amount: order.actual_collected_amount, multiplier: order.multiplier, extraBearer: order.extraBearer, evasionApproved: !!order.evasionApproved });
    Object.assign(order, patch || {});
    if (order.status === 'delivered') order.actual_collected_amount = round2(num(order.cod_amount));
    var after = JSON.stringify({ status: order.status, cod_amount: order.cod_amount, actual_collected_amount: order.actual_collected_amount, multiplier: order.multiplier, extraBearer: order.extraBearer, evasionApproved: !!order.evasionApproved });
    var afterRemit = tripClosing(orders).courierRemitToOffice;
    var diff = round2(afterRemit - beforeRemit); // موجب: على المندوب توريد أكثر للمكتب
    trip.editedAfterClose = true;
    trip.editCount = (trip.editCount || 0) + 1;
    trip.lastEditedAt = opts.at || new Date().toISOString();
    trip.lastEditedBy = opts.user || '';
    trip.lastEditReason = String(opts.reason).trim();
    trip.lastTreasuryDiff = diff;
    trip.treasuryDiffTotal = round2((trip.treasuryDiffTotal || 0) + diff);
    return {
      ok: true, treasuryDiff: diff,
      treasuryDiffLabel: diff > 0 ? ('على المندوب ' + diff) : (diff < 0 ? ('للمندوب ' + round2(-diff)) : 'لا فرق خزنة'),
      audit: { user: opts.user || '', time: trip.lastEditedAt, reason: trip.lastEditReason, before: before, after: after, orderCode: order.code || '' }
    };
  }

  // تعديل سعر البوليصة: مكتب/مدير فقط، وليس للشحنات المُسوّاة.
  function editCodAmount(order, newCod, role) {
    if (role !== 'office' && role !== 'manager') return { ok: false, error: 'تعديل سعر البوليصة صلاحية المكتب/المدير فقط.' };
    if (isSettled(order)) return { ok: false, error: 'الشحنة مُسوّاة (SETTLED) ولا تُعدّل.' };
    order.cod_amount = round2(num(newCod));
    if (order.status === 'delivered') order.actual_collected_amount = order.cod_amount;
    return { ok: true, cod_amount: order.cod_amount, actual_collected_amount: order.actual_collected_amount };
  }

  // التسليم الجزئي: محصل فعلي + وصف/صورة الجزء المرتجع إلزاميان.
  function applyPartial(order, data) {
    data = data || {};
    if (data.actual_collected_amount === undefined || data.actual_collected_amount === null || data.actual_collected_amount === '') return { ok: false, error: 'المحصل فعليًا إلزامي في التسليم الجزئي.' };
    var collected = round2(num(data.actual_collected_amount));
    var cod = round2(num(order.cod_amount));
    var prepaid = order.prepaid === true || order.prepaid === 1 || order.prepaid === '1' || order.prepaid === 'true';
    if (collected < 0) return { ok: false, error: 'المحصل في التسليم الجزئي لا يمكن أن يكون سالبًا.' };
    if (prepaid) {
      if (collected !== 0) return { ok: false, error: 'الشحنة مدفوعة مسبقًا ولا تحصيل عليها؛ المحصل في التسليم الجزئي يجب أن يكون صفرًا.' };
    } else if (!(collected > 0 && collected < cod)) {
      return { ok: false, error: 'المحصل في التسليم الجزئي يجب أن يكون أكبر من صفر وأقل من قيمة البوليصة (' + cod + '). صفر يعني مرتجعًا، والقيمة الكاملة تعني تسليمًا كاملًا.' };
    }
    if (!String(data.returnedPartDesc || '').trim() && !String(data.returnedPartPhoto || '').trim()) return { ok: false, error: 'وصف أو صورة الجزء المرتجع إلزامي.' };
    if (isSettled(order)) return { ok: false, error: 'الشحنة مُسوّاة (SETTLED) ولا تُعدّل.' };
    order.status = 'partial';
    var partialSnapIn = parsePolicySnapshot(data.policy_snapshot || data.return_snapshot);
    if (partialSnapIn.kind === 'partial') order.return_snapshot = partialSnapIn.raw;
    else if (!isValidPolicySnapshotFor('partial', order.return_snapshot)) order.return_snapshot = order.return_snapshot || '';
    order.actual_collected_amount = round2(num(data.actual_collected_amount));
    order.partialReturnedDesc = String(data.returnedPartDesc || '').trim();
    order.partialReturnedPhoto = String(data.returnedPartPhoto || '').trim();
    order.warehouse_received = false; // الباقي بانتظار استلام المخزن
    return { ok: true };
  }

  // قرار المتابعة على التهرب: اعتماد أو رفض (الرفض = مؤجل/مرتجع بلا عمولة).
  function evasionDecision(order, decision, user, at, rejectTarget) {
    if (!order || order.status !== 'evasion') return { ok: false, error: 'الشحنة ليست حالة تهرب.' };
    order.evasionReviewedBy = user || '';
    order.evasionReviewedAt = at || new Date().toISOString();
    if (decision === 'approve') {
      order.evasionApproved = true; order.evasionRejected = false;
      return { ok: true, status: 'evasion' };
    }
    order.evasionApproved = false; order.evasionRejected = true;
    order.return_snapshot = '';
    order.status = rejectTarget === 'returned' ? 'returned' : 'postponed';
    if (order.status === 'postponed') order.postponeCount = (order.postponeCount || 0) + 1;
    return { ok: true, status: order.status };
  }

  // إغلاق كشف راسل: يثبّت شحناته SETTLED، ويعالج الرصيد السالب.
  function closeStatement(sender, orders, opts) {
    opts = opts || {};
    var opening = round2(num(opts.openingBalance != null ? opts.openingBalance : (sender && sender.openingBalance)));
    var rows = merchantStatementRows(orders || []);
    var periodNet = round2(rows.reduce(function (s, r) { return s + r.merchant_net; }, 0));
    var closing = round2(opening + periodNet);
    var nextOpening = closing, collection = 0;
    if (closing < 0) {
      if (opts.negativeAction === 'collect') { collection = round2(-closing); nextOpening = 0; }
      else nextOpening = closing; // ترحيل كرصيد افتتاحي سالب
    }
    var statementId = opts.statementId || ('ST-' + Date.now().toString(36));
    (orders || []).forEach(function (o) { o.settled = true; o.settlementStatus = 'SETTLED'; o.statementId = statementId; });
    if (sender) sender.openingBalance = nextOpening;
    return { statementId: statementId, openingBalance: opening, periodNet: periodNet, closingBalance: closing, nextOpeningBalance: nextOpening, collectionFromSender: collection, rows: rows };
  }

  function isPendingEvasion(order) {
    return !!order && order.status === 'evasion' && !order.evasionApproved && !order.evasionRejected;
  }

  function pendingEvasionCodes(orders) {
    return (orders || []).filter(isPendingEvasion).map(function (o) { return o.code || o.id || ''; });
  }

  // رصيد المندوب: موجب = على المندوب للمكتب، سالب = للمندوب على المكتب.
  function courierOpenBalance(entries, courierId) {
    return round2((entries || []).filter(function (e) { return e.courierId === courierId && !e.settledByTripId; })
      .reduce(function (s, e) { return s + num(e.amount); }, 0));
  }

  function postTreasuryDiff(entries, trip, diff, opts) {
    opts = opts || {};
    var amount = round2(num(diff));
    var entry = {
      id: opts.id || ('led-' + Date.now().toString(36)),
      courierId: opts.courierId || (trip && trip.courierId) || '',
      tripId: trip ? trip.id : '',
      amount: amount,
      reason: opts.reason || '',
      orderCode: opts.orderCode || '',
      by: opts.by || '',
      time: opts.at || new Date().toISOString(),
      settledByTripId: ''
    };
    entry.balanceAfter = round2(courierOpenBalance(entries, entry.courierId) + amount);
    entries.push(entry);
    return entry;
  }

  // يطبّق الرصيد المفتوح على تقفيلة رحلة لاحقة ويعلّم القيود مُسوّاة بها.
  function settleCourierBalance(entries, courierId, tripId) {
    var applied = courierOpenBalance(entries, courierId);
    (entries || []).forEach(function (e) {
      if (e.courierId === courierId && !e.settledByTripId) e.settledByTripId = tripId || '';
    });
    return applied;
  }

  // orders: [{...order, area}] — returns dual closing summary; does not mutate.
  // opts.openingCourierBalance: رصيد مندوب سابق (موجب على المندوب) يدخل في المطلوب توريده.
  function tripClosing(orders, opts) {
    opts = opts || {};
    var openingCourierBalance = round2(num(opts.openingCourierBalance));
    var cashCollected = 0, courierDue = 0, courierPending = 0, companyEarned = 0;
    var deliveryCommissions = 0, evasionCommissions = 0, courierDeductions = 0, compensationTotal = 0;
    var parcelsMissing = [];
    var pendingEvasions = pendingEvasionCodes(orders);
    var bySender = {};

    orders.forEach(function (o) {
      var m = computeOrderMoney(o, o.area);
      cashCollected += m.actual_collected_amount;
      courierDue += m.courier_due;
      courierPending += m.courier_pending;
      courierDeductions += m.courier_deduction || 0;
      compensationTotal += m.compensation || 0;
      if (o.status === 'delivered' || o.status === 'partial') deliveryCommissions += m.courier_due;
      if (o.status === 'evasion' && o.evasionApproved) evasionCommissions += m.courier_due;
      companyEarned += m.company_earned;
      if (!isParcelAccounted(o)) parcelsMissing.push(o.code || o.id || '');
      var key = o.senderId || o.senderName || 'غير محدد';
      if (!bySender[key]) bySender[key] = { sender: key, orders: 0, cod: 0, collected: 0, officeCharged: 0, merchantNet: 0 };
      bySender[key].orders += 1;
      bySender[key].cod = round2(bySender[key].cod + m.cod_amount);
      bySender[key].collected = round2(bySender[key].collected + m.actual_collected_amount);
      bySender[key].officeCharged = round2(bySender[key].officeCharged + m.office_charged);
      bySender[key].merchantNet = round2(bySender[key].merchantNet + m.merchant_net);
    });

    var courierNetDue = round2(courierDue - courierDeductions);
    var remitBeforeBalance = round2(cashCollected - courierNetDue);
    return {
      totalOrders: orders.length,
      cashCollected: round2(cashCollected),
      courierDue: round2(courierNetDue),
      courierGrossDue: round2(courierDue),
      deliveryCommissions: round2(deliveryCommissions),
      evasionCommissions: round2(evasionCommissions),
      courierDeductions: round2(courierDeductions),
      compensationTotal: round2(compensationTotal),
      courierPending: round2(courierPending),
      courierRemitBeforeBalance: remitBeforeBalance,
      openingCourierBalance: openingCourierBalance,
      courierRemitToOffice: round2(remitBeforeBalance + openingCourierBalance),
      companyEarned: round2(companyEarned),
      parcelsMissing: parcelsMissing,
      pendingEvasions: pendingEvasions,
      canClose: parcelsMissing.length === 0 && pendingEvasions.length === 0,
      bySender: Object.keys(bySender).map(function (k) { return bySender[k]; })
    };
  }

  // الرحلة المغلقة قابلة للتعديل، لكن التعديل يُعلَّم بوضوح ولا يمر صامتًا.
  function markTripEditedAfterClose(trip, user, at) {
    if (!trip) return trip;
    if (trip.closed) {
      trip.editedAfterClose = true;
      trip.lastEditedAt = at || new Date().toISOString();
      trip.lastEditedBy = user || '';
      trip.editCount = (trip.editCount || 0) + 1;
    }
    return trip;
  }

  function tripEditBadge(trip) {
    if (!trip || !trip.editedAfterClose) return '';
    var diff = trip.lastTreasuryDiff != null ? (' | فرق الخزنة: ' + (trip.lastTreasuryDiff > 0 ? 'على المندوب ' + trip.lastTreasuryDiff : (trip.lastTreasuryDiff < 0 ? 'للمندوب ' + round2(-trip.lastTreasuryDiff) : '0'))) : '';
    return 'عُدّلت بعد الإغلاق (' + (trip.editCount || 0) + ' تعديل) — آخر تعديل ' + (trip.lastEditedAt || '') + ' بواسطة ' + (trip.lastEditedBy || '') + (trip.lastEditReason ? ' | السبب: ' + trip.lastEditReason : '') + diff;
  }

  function statementDisplayStatus(o) {
    if ((o.incident_scope || o.incidentScope) === 'warehouse' && ((o.incident_type || o.incidentType) === 'lost' || (o.incident_type || o.incidentType) === 'damaged')) return o.incident_type || o.incidentType;
    return o.status;
  }

  function merchantStatementRows(orders) {
    return orders.map(function (o) {
      var m = computeOrderMoney(o, o.area);
      var displayStatus = statementDisplayStatus(o);
      return {
        code: o.code || '',
        status: STATUSES[displayStatus] || displayStatus || '',
        display_status: displayStatus || '',
        cod_amount: m.cod_amount,
        actual_collected_amount: m.actual_collected_amount,
        office_service_fee: m.office_charged,
        multiplier: m.multiplier,
        extra_bearer: m.extra_bearer === 'company' ? 'الشركة' : 'الراسل',
        merchant_net: m.merchant_net,
        status_reason_code: o.status_reason_code || '',
        status_reason_label: statusReasonLabel(o.status_reason_code),
        status_reason_note: o.status_reason_note || '',
        notes: o.notes || '',
        incident_type: o.incident_type || '',
        incident_bearer: o.incident_bearer || '',
        incident_scope: o.incident_scope || '',
        compensation: m.compensation || 0
      };
    });
  }

  // ترتيب مسار المندوب: الترتيب اليدوي المحفوظ يبقى كما هو، والشحنات الجديدة
  // تُضاف في الذيل بترتيب إسنادها الحالي دون إعادة خلط ما رتبه المندوب.
  function mergeCourierRouteOrder(savedIds, currentIds) {
    var current = (currentIds || []).map(function (id) { return Number(id); }).filter(function (id) { return Number.isFinite(id); });
    var currentSet = {};
    current.forEach(function (id) { currentSet[id] = true; });
    var seen = {};
    var merged = [];
    (savedIds || []).forEach(function (raw) {
      var id = Number(raw);
      if (currentSet[id] && !seen[id]) { merged.push(id); seen[id] = true; }
    });
    current.forEach(function (id) { if (!seen[id]) { merged.push(id); seen[id] = true; } });
    return merged;
  }

  function findDuplicates(orders) {
    var byCode = {}, byPhone = {}, dupCodes = [], dupPhones = [];
    orders.forEach(function (o) {
      var code = String(o.code || '').trim();
      var phone = normalizePhone(o.phone);
      if (code) { if (byCode[code]) dupCodes.push(code); byCode[code] = true; }
      if (phone) { if (byPhone[phone]) dupPhones.push(phone); byPhone[phone] = true; }
    });
    return { dupCodes: dupCodes, dupPhones: dupPhones };
  }

  /* قفل المسح المزدوج: نفس الكود خلال نافذة قصيرة يُتجاهل بهدوء (مسح متكرر من القارئ). */
  function shouldIgnoreScan(lastCode, lastAt, code, now, windowMs) {
    var c = String(code || '').trim();
    if (!c || !lastCode || !lastAt) return false;
    return String(lastCode).trim() === c && (now - lastAt) < (windowMs || 2000) && (now - lastAt) >= 0;
  }

  /* توافق الاسكانر مع كيبورد ويندوز العربي: الاسكانر يرسل ضربات مفاتيح،
     فإذا كان تخطيط الكيبورد عربيًا وصل الكود اللاتيني حروفًا عربية على نفس
     المفاتيح. نحوّل كل حرف عربي إلى الحرف اللاتيني على مفتاحه (تخطيط عربي
     101)، والأرقام العربية ٠-٩ والفارسية ۰-۹ إلى 0-9، والتطويل ـ إلى -.
     تُستخدم في حقول المسح فقط؛ النصوص العربية الحرة لا تُحوَّل. */
  var ARABIC_LAYOUT_SEQUENCES = { 'لا': 'B', 'لأ': 'G', 'لإ': 'T', 'لآ': 'B' };
  var ARABIC_LAYOUT_MAP = {
    'ض': 'Q', 'ص': 'W', 'ث': 'E', 'ق': 'R', 'ف': 'T', 'غ': 'Y', 'ع': 'U', 'ه': 'I', 'خ': 'O', 'ح': 'P',
    'ش': 'A', 'س': 'S', 'ي': 'D', 'ب': 'F', 'ل': 'G', 'ا': 'H', 'ت': 'J', 'ن': 'K', 'م': 'L',
    'ئ': 'Z', 'ء': 'X', 'ؤ': 'C', 'ر': 'V', 'ى': 'N', 'ة': 'M',
    'ذ': '`', 'ج': '[', 'د': ']', 'ك': ';', 'ط': "'", 'و': ',', 'ز': '.', 'ظ': '/',
    'َ': 'Q', 'ً': 'W', 'ُ': 'E', 'ٌ': 'R', 'إ': 'Y', '÷': 'I', '×': 'O', '؛': 'P',
    'ِ': 'A', 'ّ': 'S', 'أ': 'H', 'ْ': 'X', 'آ': 'N', '،': ',', '؟': '/',
    'ـ': 'J'
  };
  function normalizeScanInput(raw) {
    var s = String(raw == null ? '' : raw);
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var pair = s.slice(i, i + 2);
      if (ARABIC_LAYOUT_SEQUENCES[pair]) { out += ARABIC_LAYOUT_SEQUENCES[pair]; i++; continue; }
      var ch = s[i];
      var code = ch.charCodeAt(0);
      if (code >= 0x0660 && code <= 0x0669) { out += String(code - 0x0660); continue; }
      if (code >= 0x06F0 && code <= 0x06F9) { out += String(code - 0x06F0); continue; }
      out += ARABIC_LAYOUT_MAP[ch] || ch;
    }
    return out;
  }

  /* طابور مسح متتالٍ: كل مسح يُلتقط فورًا ويدخل الطابور، ويُعالج بالتتابع
     دون فقد أو دمج؛ لكل مسح نتيجته المستقلة وخطأ مسح لا يوقف ما بعده. */
  function createScanQueue(handler) {
    var chain = Promise.resolve();
    var pending = 0;
    return {
      push: function (item) {
        pending++;
        var run = chain.then(function () { return handler(item); });
        chain = run.then(function () { pending--; }, function () { pending--; });
        return run;
      },
      size: function () { return pending; }
    };
  }

  /* لقطة تجميد: تُنسخ أسعار المنطقة الحالية إلى الشحنة (أساس + قيم نهائية بالمعامل ومتحمل الزيادة).
     تُستدعى لحظة الإنشاء وعند تعديل منطقة الشحنة/معاملها/متحمل الزيادة فقط. */
  function freezeFromArea(order, area) {
    var feeBase = round2(num(area && area.courier_fee_base));
    var profitBase = round2(num(area && area.company_profit_base));
    var multiplier = num(order.multiplier) || 1;
    var bearer = order.extraBearer === 'company' ? 'company' : 'sender';
    var courierFee = round2(feeBase * multiplier);
    var officeServiceFee, companyProfit;
    if (bearer === 'sender') {
      companyProfit = profitBase;
      officeServiceFee = round2(courierFee + companyProfit);
    } else {
      officeServiceFee = round2(feeBase + profitBase);
      companyProfit = round2(officeServiceFee - courierFee);
    }
    return {
      frozen_courier_fee_base: feeBase,
      frozen_company_profit_base: profitBase,
      frozen_courier_fee: courierFee,
      frozen_office_service: officeServiceFee,
      frozen_company_profit: companyProfit
    };
  }

  /* تسعير راسل×منطقة: خدمة مكتب خاصة للراسل في المنطقة، وعمولة مندوب خاصة اختيارية.
     تُشتق أسعار الأساس المكافئة (عمولة أساسية + ربح شركة أساسي = خدمة المكتب الخاصة)
     حتى يعمل محرك التجميد والمعامل ومتحمل الزيادة كما هو دون مسارات حساب متوازية.
     بلا سعر خاص: أسعار المنطقة العامة. */
  function effectiveAreaPricing(area, custom) {
    var base = {
      courier_fee_base: round2(num(area && area.courier_fee_base)),
      company_profit_base: round2(num(area && area.company_profit_base)),
      is_custom: false
    };
    if (!custom) return base;
    var feeBase = (custom.courier_fee !== null && custom.courier_fee !== undefined && custom.courier_fee !== '')
      ? round2(num(custom.courier_fee)) : base.courier_fee_base;
    var officeService = round2(num(custom.office_service));
    return {
      courier_fee_base: feeBase,
      company_profit_base: round2(officeService - feeBase),
      custom_office_service: officeService,
      custom_courier_fee: feeBase,
      is_custom: true
    };
  }

  /* باركود Code128 (مجموعة B) محليًا بلا مكتبات: أنماط العرض القياسية لكل رمز،
     رقم تحقق mod 103، وإخراج SVG. يدعم ASCII القابل للطباعة (أكواد الشحنات). */
  var CODE128_PATTERNS = ('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 ' +
    '221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 ' +
    '221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 ' +
    '212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 ' +
    '231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 ' +
    '231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 ' +
    '314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 ' +
    '112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 ' +
    '111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 ' +
    '214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 ' +
    '114131 311141 411131 211412 211214 211232 2331112').split(' ');
  function code128Values(text) {
    var s = String(text || '');
    if (!s) return null;
    var values = [104]; // Start B
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 32 || c > 126) return null;
      values.push(c - 32);
    }
    var sum = 104;
    for (var j = 1; j < values.length; j++) sum += values[j] * j;
    values.push(sum % 103);
    values.push(106); // Stop
    return values;
  }
  function code128Modules(text) {
    var values = code128Values(text);
    if (!values) return '';
    var out = '';
    values.forEach(function (v) {
      var pattern = CODE128_PATTERNS[v];
      for (var i = 0; i < pattern.length; i++) {
        var w = Number(pattern[i]);
        out += (i % 2 === 0 ? '1' : '0').repeat(w);
      }
    });
    return out;
  }
  function code128Svg(text, opts) {
    opts = opts || {};
    var modules = code128Modules(text);
    if (!modules) return '';
    var quiet = 10;
    var width = modules.length + quiet * 2;
    var height = opts.height || 40;
    var rects = '';
    var run = 0;
    for (var i = 0; i <= modules.length; i++) {
      if (modules[i] === '1') run++;
      else if (run) { rects += '<rect x="' + (quiet + i - run) + '" y="0" width="' + run + '" height="' + height + '"/>'; run = 0; }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + width + ' ' + height + '" preserveAspectRatio="none" role="img" aria-label="باركود ' + String(text).replace(/[<>&"]/g, '') + '"><rect x="0" y="0" width="' + width + '" height="' + height + '" fill="#fff"/><g fill="#000">' + rects + '</g></svg>';
  }

  var api = {
    STATUSES: STATUSES, STATUS_REASONS: STATUS_REASONS, POSTPONE_REASONS: POSTPONE_REASONS, RETURN_REASONS: RETURN_REASONS, RETURN_CONVERSION_REASONS: RETURN_CONVERSION_REASONS, reasonsForStatus: reasonsForStatus, statusReasonLabel: statusReasonLabel, validateStatusReason: validateStatusReason, validateReturnConversionReason: validateReturnConversionReason,
    ROLES: ROLES, num: num, round2: round2, normalizePhone: normalizePhone,
    shouldIgnoreScan: shouldIgnoreScan, normalizeScanInput: normalizeScanInput, createScanQueue: createScanQueue, freezeFromArea: freezeFromArea, effectiveAreaPricing: effectiveAreaPricing,
    code128Values: code128Values, code128Modules: code128Modules, code128Svg: code128Svg,
    computeOrderMoney: computeOrderMoney, parsePolicySnapshot: parsePolicySnapshot, policySnapshotOf: policySnapshotOf, isValidPolicySnapshotFor: isValidPolicySnapshotFor, isParcelAccounted: isParcelAccounted, warehouseParcels: warehouseParcels,
    tripClosing: tripClosing, markTripEditedAfterClose: markTripEditedAfterClose, tripEditBadge: tripEditBadge,
    merchantStatementRows: merchantStatementRows, findDuplicates: findDuplicates, mergeCourierRouteOrder: mergeCourierRouteOrder,
    isSettled: isSettled, tripStatus: tripStatus, courierFrozen: courierFrozen,
    requestTripClose: requestTripClose, confirmTripClose: confirmTripClose,
    applyClosedTripEdit: applyClosedTripEdit, editCodAmount: editCodAmount,
    applyPartial: applyPartial, evasionDecision: evasionDecision, closeStatement: closeStatement,
    isPendingEvasion: isPendingEvasion, pendingEvasionCodes: pendingEvasionCodes,
    courierOpenBalance: courierOpenBalance, postTreasuryDiff: postTreasuryDiff, settleCourierBalance: settleCourierBalance
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.ShippingCalc = api;
})(typeof window !== 'undefined' ? window : globalThis);
