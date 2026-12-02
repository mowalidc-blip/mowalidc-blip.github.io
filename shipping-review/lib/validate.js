'use strict';
/* تحقق خادمي للهاتف المصري وصفوف الاستيراد. التطبيع نفسه من assets/calc.js حتى لا ينحرف عن الواجهة. */
const C = require('../assets/calc.js');

const PHONE_ERROR = 'رقم هاتف مصري غير صالح: يجب أن يكون 11 رقمًا ويبدأ بـ 010 أو 011 أو 012 أو 015.';
const EGYPTIAN_PHONE_RE = /^01[0125]\d{8}$/;

function isValidEgyptianPhone(normalized) { return EGYPTIAN_PHONE_RE.test(String(normalized || '')); }

function validateEgyptianPhone(raw) {
  const phone = C.normalizePhone(raw || '');
  if (!isValidEgyptianPhone(phone)) return { ok: false, phone, error: PHONE_ERROR };
  return { ok: true, phone, error: '' };
}

module.exports = { PHONE_ERROR, EGYPTIAN_PHONE_RE, isValidEgyptianPhone, validateEgyptianPhone };
