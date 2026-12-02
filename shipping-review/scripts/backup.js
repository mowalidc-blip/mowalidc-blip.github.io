'use strict';
/* نسخ احتياطي محلي (SQLite): VACUUM INTO + نسخ uploads.
   على Neon: النسخ من لوحة Neon/PITR أو pg_dump؛ هذا الأمر يطبع الإرشاد ولا يدّعي نسخًا محليًا على Vercel. */
const DB = require('../lib/db.js');
const storage = require('../lib/storage.js');
(async () => {
  const result = await DB.backupLocal();
  if (result.dir) result.uploads = await storage.copyUploadsTo(result.dir);
  console.log(JSON.stringify(result, null, 2));
})().catch(e => { console.error(e.message); process.exit(1); });
