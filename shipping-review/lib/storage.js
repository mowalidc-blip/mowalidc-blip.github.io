'use strict';
/* طبقة تخزين صور قابلة للتبديل:
   - local: مجلد uploads/ محليًا للتطوير والاختبار.
   - object: تخزين كائنات عبر HTTP(S) PUT/GET/DELETE (لـ Vercel؛ قرص Vercel مؤقت ولا يصلح).
   الحماية لا تعتمد على التخزين: التقديم دائمًا عبر مسار API محمي بالجلسة والصلاحية، والأسماء crypto.randomUUID. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const UPLOADS = process.env.SHIPPING_UPLOADS || path.join(ROOT, 'uploads');
const DRIVER = process.env.STORAGE_DRIVER || (process.env.VERCEL ? 'object' : 'local');
const OBJ_ENDPOINT = (process.env.OBJECT_STORAGE_ENDPOINT || '').replace(/\/$/, '');
const OBJ_TOKEN = process.env.OBJECT_STORAGE_TOKEN || '';

function newPhotoName(ext) { return crypto.randomUUID() + ext; }
function safeName(name) { return /^[0-9a-f-]{36}\.(jpg|png)$/i.test(String(name || '')) ? String(name) : null; }

async function putPhoto(buffer, ext) {
  const name = newPhotoName(ext);
  if (DRIVER === 'object') {
    if (!OBJ_ENDPOINT) throw new Error('STORAGE_DRIVER=object لكن OBJECT_STORAGE_ENDPOINT غير مضبوط.');
    const res = await fetch(OBJ_ENDPOINT + '/' + encodeURIComponent(name), {
      method: 'PUT',
      headers: { 'Content-Type': ext === '.png' ? 'image/png' : 'image/jpeg', ...(OBJ_TOKEN ? { Authorization: 'Bearer ' + OBJ_TOKEN } : {}) },
      body: buffer
    });
    if (!res.ok) throw new Error('فشل رفع الصورة لتخزين الكائنات: HTTP ' + res.status);
  } else {
    fs.mkdirSync(UPLOADS, { recursive: true });
    fs.writeFileSync(path.join(UPLOADS, name), buffer);
  }
  return name;
}

async function getPhoto(name) {
  const safe = safeName(name);
  if (!safe) return null;
  if (DRIVER === 'object') {
    if (!OBJ_ENDPOINT) return null;
    const res = await fetch(OBJ_ENDPOINT + '/' + encodeURIComponent(safe), { headers: OBJ_TOKEN ? { Authorization: 'Bearer ' + OBJ_TOKEN } : {} });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  }
  const f = path.join(UPLOADS, safe);
  return fs.existsSync(f) ? fs.readFileSync(f) : null;
}

async function copyUploadsTo(dir) {
  if (DRIVER !== 'local') return { copied: 0, note: 'صور الكائنات تُنسخ من مزود التخزين نفسه.' };
  const target = path.join(dir, 'uploads');
  fs.mkdirSync(target, { recursive: true });
  let copied = 0;
  if (fs.existsSync(UPLOADS)) {
    for (const f of fs.readdirSync(UPLOADS)) { fs.copyFileSync(path.join(UPLOADS, f), path.join(target, f)); copied++; }
  }
  return { copied, dir: target };
}

module.exports = { putPhoto, getPhoto, copyUploadsTo, safeName, DRIVER, UPLOADS };
