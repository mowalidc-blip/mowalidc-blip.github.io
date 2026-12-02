'use strict';
/* قارئ XLSX مبني على zlib المدمجة فقط (قراءة ZIP + XML + sharedStrings).
   يدعم: خلايا نصية مشتركة، inlineStr، أرقام، قيم منطقية. يحافظ على العربية كما هي. */
const zlib = require('node:zlib');

function readZipEntries(buffer) {
  // EOCD: ابحث من النهاية
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ملف XLSX غير صالح: لا نهاية أرشيف ZIP.');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = {};
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    let compSize = buffer.readUInt32LE(offset + 20);
    let uncompSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    let localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen);
    // ZIP64: القيم الحقيقية في حقل extra ذي الوسم 0x0001 عند بلوغ 0xFFFFFFFF.
    // الأحجام تؤخذ من الفهرس المركزي دائمًا، فيُتجاهل Data Descriptor في الترويسة المحلية.
    let ex = offset + 46 + nameLen;
    const exEnd = ex + extraLen;
    while (ex + 4 <= exEnd) {
      const tag = buffer.readUInt16LE(ex); const len = buffer.readUInt16LE(ex + 2);
      if (tag === 0x0001) {
        let p = ex + 4;
        if (uncompSize === 0xFFFFFFFF) { uncompSize = Number(buffer.readBigUInt64LE(p)); p += 8; }
        if (compSize === 0xFFFFFFFF) { compSize = Number(buffer.readBigUInt64LE(p)); p += 8; }
        if (localOffset === 0xFFFFFFFF) { localOffset = Number(buffer.readBigUInt64LE(p)); }
      }
      ex += 4 + len;
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const comp = buffer.subarray(dataStart, dataStart + compSize);
    entries[name] = method === 8 ? zlib.inflateRawSync(comp) : Buffer.from(comp);
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function decodeXml(s) {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}
function textOf(xmlFragment) {
  // Rich Text: تجميع كل <t> داخل <r>، مع استبعاد النص الصوتي <rPh> حتى لا يلوث القيمة.
  const clean = String(xmlFragment || '').replace(/<rPh[\s\S]*?<\/rPh>/g, '');
  const parts = [];
  const re = /<t[^>]*>([\s\S]*?)<\/t>/g;
  let m;
  while ((m = re.exec(clean))) parts.push(decodeXml(m[1]));
  return parts.join('');
}
function numericText(v) {
  // أرقام الهواتف الرقمية قد تصل بصيغة علمية (1.012345678E+09) أو عشرية (1012345678.0)؛
  // تُعاد كأعداد صحيحة نصية حتى لا تفسد عند إزالة غير الأرقام لاحقًا.
  const s = String(v || '').trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return s;
  const n = Number(s);
  if (Number.isFinite(n) && Math.abs(n - Math.round(n)) < 1e-9 && Math.abs(n) < 1e15) return String(Math.round(n));
  return s;
}
function colIndex(ref) {
  const letters = String(ref || '').match(/^[A-Z]+/i);
  if (!letters) return 0;
  let n = 0;
  for (const ch of letters[0].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseXlsx(buffer) {
  const entries = readZipEntries(buffer);
  const shared = [];
  if (entries['xl/sharedStrings.xml']) {
    const xml = entries['xl/sharedStrings.xml'].toString('utf8');
    const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = re.exec(xml))) shared.push(textOf(m[1]));
  }
  const workbook = entries['xl/workbook.xml'] ? entries['xl/workbook.xml'].toString('utf8') : '';
  const rels = entries['xl/_rels/workbook.xml.rels'] ? entries['xl/_rels/workbook.xml.rels'].toString('utf8') : '';
  const relMap = {};
  let rm;
  const relRe = /<Relationship\b([^>]*)\/?>/g;
  while ((rm = relRe.exec(rels))) {
    const id = (rm[1].match(/\bId="([^"]+)"/) || [])[1];
    const target = (rm[1].match(/\bTarget="([^"]+)"/) || [])[1];
    if (id && target) relMap[id] = target.replace(/^\//, '').replace(/^xl\//, '');
  }
  const sheets = [];
  const sheetRe = /<sheet\b([^>]*)\/?>/g;
  let sm;
  while ((sm = sheetRe.exec(workbook))) {
    const name = (sm[1].match(/\bname="([^"]+)"/) || [])[1];
    const rid = (sm[1].match(/\br:id="([^"]+)"/) || [])[1];
    if (!name) continue;
    const target = (rid && relMap[rid]) || ('worksheets/sheet' + (sheets.length + 1) + '.xml');
    sheets.push({ name: decodeXml(name), path: 'xl/' + target.replace(/^xl\//, '') });
  }
  if (!sheets.length) sheets.push({ name: 'Sheet1', path: 'xl/worksheets/sheet1.xml' });

  const parsedSheets = sheets.map(sheet => {
    const xml = entries[sheet.path] ? entries[sheet.path].toString('utf8') : '';
    const rows = [];
    const rowRe = /<row\b([^>]*)(?:\/>|>([\s\S]*?)<\/row>)/g;
    let rowMatch;
    while ((rowMatch = rowRe.exec(xml))) {
      const rowNo = Number((rowMatch[1].match(/\br="(\d+)"/) || [])[1]) || (rows.length + 1);
      const cells = [];
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm;
      while ((cm = cellRe.exec(rowMatch[2] || ''))) {
        const attrs = cm[1] || '';
        const inner = cm[2] || '';
        const ref = (attrs.match(/r="([^"]+)"/) || [])[1] || '';
        const type = (attrs.match(/t="([^"]+)"/) || [])[1] || '';
        let value = '';
        if (type === 's') {
          const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
          value = shared[Number(v)] ?? '';
        } else if (type === 'inlineStr') {
          value = textOf(inner);
        } else if (type === 'b') {
          value = ((inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1] === '1') ? 'true' : 'false';
        } else if (type === 'str') {
          value = decodeXml((inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1] || '');
        } else if (type === 'e') {
          value = '';
        } else {
          value = numericText(decodeXml((inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1] || ''));
        }
        cells[colIndex(ref)] = value;
      }
      for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = '';
      rows[rowNo - 1] = cells;
    }
    for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
    const headers = (rows[0] || []).map(h => String(h || '').trim());
    const dataRows = rows.slice(1).filter(r => r.some(c => String(c || '').trim() !== ''));
    return { name: sheet.name, headers, rows: dataRows };
  });

  return { sheets: parsedSheets, headers: parsedSheets[0].headers, rows: parsedSheets[0].rows };
}

module.exports = { parseXlsx };
