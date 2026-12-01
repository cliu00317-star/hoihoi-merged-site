#!/usr/bin/env node
/* 一次性修复：把被 busboy latin1 误解码的表情包文件名还原成 UTF-8 */
const { Pool } = require('pg');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) { console.error('DATABASE_URL 未设置'); process.exit(1); }
const pool = new Pool({
  connectionString: DB_URL,
  ssl: /localhost|127\.0\.0\.1/.test(DB_URL) ? false : { rejectUnauthorized: false },
  max: 2
});

function decodeUploadName(name) {
  const s = String(name == null ? '' : name).trim();
  if (!s) return s;
  if (/[^\x00-\xFF]/.test(s)) return s;
  try {
    const t = Buffer.from(s, 'latin1').toString('utf8');
    if (!t.includes('\uFFFD') && t !== s) return t;
  } catch (e) { /* ignore */ }
  return s;
}

(async () => {
  let total = 0, fixed = 0;
  const stickers = await pool.query('select id, series_id, file_key, file_name from treehouse_stickers order by created_at');
  for (const r of stickers.rows) {
    total++;
    const n = decodeUploadName(r.file_name);
    if (n !== r.file_name) {
      await pool.query('update treehouse_stickers set file_name = $1 where id = $2', [n, r.id]);
      console.log('sticker  ' + JSON.stringify(r.file_name) + ' -> ' + JSON.stringify(n));
      fixed++;
    }
  }

  // 顺带修复被表情包引用到的 treehouse_files.file_name（只动这些行，避免影响其他业务）
  const keys = stickers.rows.map(r => r.file_key).filter(Boolean);
  if (keys.length) {
    const files = await pool.query('select id, file_name from treehouse_files where id = any($1::uuid[])', [keys]);
    for (const f of files.rows) {
      const n = decodeUploadName(f.file_name);
      if (n !== f.file_name) {
        await pool.query('update treehouse_files set file_name = $1 where id = $2', [n, f.id]);
        console.log('file     ' + JSON.stringify(f.file_name) + ' -> ' + JSON.stringify(n));
        fixed++;
      }
    }
  }

  console.log('---');
  console.log('stickers total=' + total + ', fixed=' + fixed);
  await pool.end();
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
