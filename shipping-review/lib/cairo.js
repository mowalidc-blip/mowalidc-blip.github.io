'use strict';
/* حدود اليوم بتوقيت Africa/Cairo (لا UTC).
   قواعد البيانات هنا تخزّن الطوابع الزمنية بـ UTC (CURRENT_TIMESTAMP في SQLite، وNeon بـ UTC افتراضيًا)،
   لذا تُحوَّل منتصف ليل القاهرة إلى لحظة UTC وتُقارن بها الطوابع المخزنة. */
const TIMEZONE = 'Africa/Cairo';
const dtf = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
});

function cairoParts(instant) {
  const parts = {};
  for (const p of dtf.formatToParts(instant)) parts[p.type] = p.value;
  // hour12:false قد يعيد "24" عند منتصف الليل في بعض البيئات.
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour, minute: Number(parts.minute), second: Number(parts.second) };
}

function pad(n) { return String(n).padStart(2, '0'); }
function dateString(y, m, d) { return y + '-' + pad(m) + '-' + pad(d); }

// لحظة UTC المقابلة لبداية تاريخ قاهري: أبكر لحظة تاريخُها القاهري هو التاريخ المطلوب.
// بحث ثنائي بدل تعديل الإزاحة، لأن منتصف ليل يوم بدء التوقيت الصيفي غير موجود أصلًا
// (الساعة تقفز من 00:00 إلى 01:00) فتتذبذب طريقة الإزاحة حوله.
function cairoMidnightUtc(year, month, day) {
  const target = dateString(year, month, day);
  const baseSec = Math.floor(Date.UTC(year, month - 1, day) / 1000);
  let lo = baseSec - 2 * 86400;
  let hi = baseSec + 2 * 86400;
  const dateAt = sec => { const p = cairoParts(new Date(sec * 1000)); return dateString(p.year, p.month, p.day); };
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dateAt(mid) < target) lo = mid; else hi = mid;
  }
  return new Date(hi * 1000);
}

function nextDay(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day + 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function formatSqlUtc(date) {
  // نفس صيغة CURRENT_TIMESTAMP في SQLite: 'YYYY-MM-DD HH:MM:SS' بـ UTC، قابلة للمقارنة نصيًا.
  return date.getUTCFullYear() + '-' + pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate()) +
    ' ' + pad(date.getUTCHours()) + ':' + pad(date.getUTCMinutes()) + ':' + pad(date.getUTCSeconds());
}

/* input: لحظة (Date/ISO/طابع SQL بـ UTC) أو تاريخ قاهري 'YYYY-MM-DD' أو فارغ (= الآن).
   يعيد حدود اليوم القاهري: [startUtc, endUtc) مع صيغ جاهزة لاستعلامات SQL. */
function cairoDayBounds(input) {
  let year, month, day;
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
    [year, month, day] = input.trim().split('-').map(Number);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
      throw new Error('تاريخ غير صالح لحساب حدود يوم القاهرة.');
    }
  } else {
    let instant;
    if (!input) instant = new Date();
    else if (input instanceof Date) instant = input;
    else {
      const s = String(input).trim();
      // طابع SQL 'YYYY-MM-DD HH:MM:SS' بلا منطقة يُفسَّر UTC كما يُخزَّن.
      instant = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s) ? s.replace(' ', 'T') + 'Z' : s);
    }
    if (Number.isNaN(instant.getTime())) throw new Error('تاريخ غير صالح لحساب حدود يوم القاهرة.');
    const p = cairoParts(instant);
    year = p.year; month = p.month; day = p.day;
  }
  const start = cairoMidnightUtc(year, month, day);
  const nd = nextDay(year, month, day);
  const end = cairoMidnightUtc(nd.year, nd.month, nd.day);
  return {
    timezone: TIMEZONE,
    date: dateString(year, month, day),
    startUtc: start.toISOString(),
    endUtc: end.toISOString(),
    startSql: formatSqlUtc(start),
    endSql: formatSqlUtc(end)
  };
}

function cairoDateString(input) { return cairoDayBounds(input).date; }

module.exports = { TIMEZONE, cairoDayBounds, cairoDateString, cairoMidnightUtc, formatSqlUtc, cairoParts };
