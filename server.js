'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const Busboy = require('busboy');

const ROOT = __dirname;
const PORT = parseInt(process.env.DEPLOY_RUN_PORT || process.env.PORT || '5000', 10);
const DB_URL = process.env.DATABASE_URL || '';
const SESSION_COOKIE = 'treehouse_sid';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_UPLOAD = 30 * 1024 * 1024;

if (!DB_URL) console.warn('[warn] DATABASE_URL 未设置，API 将不可用');

const pool = DB_URL
  ? new Pool({ connectionString: DB_URL, ssl: { rejectUnauthorized: false }, max: 6 })
  : null;

/* ---------------- 建表（幂等） ---------------- */

const SCHEMA = `
create extension if not exists pgcrypto;

create table if not exists admin_users (
  id uuid primary key default gen_random_uuid(),
  username text unique not null,
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists admin_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references admin_users(id) on delete cascade,
  token_hash text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists admin_sessions_token_idx on admin_sessions(token_hash);

create table if not exists treehouse_events (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  event_date date not null,
  start_time text,
  end_time text,
  location text,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz
);

create table if not exists treehouse_files (
  id uuid primary key default gen_random_uuid(),
  file_name text not null,
  content_type text,
  size int,
  data bytea not null,
  created_at timestamptz not null default now()
);

create table if not exists treehouse_media (
  id uuid primary key default gen_random_uuid(),
  kind text not null default 'image',
  file_key text not null,
  file_name text not null,
  content_type text,
  caption text,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists treehouse_showcases (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  event_date date not null,
  summary text,
  kind text not null default 'article',
  body text,
  images jsonb not null default '[]'::jsonb,
  is_published boolean not null default false,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz
);
`;

async function ensureSchema() {
  if (!pool) return;
  await pool.query(SCHEMA);
  console.log('[db] schema ready');
}

/* ---------------- 工具 ---------------- */

function json(res, code, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  }, extraHeaders || {}));
  res.end(body);
}

function readJson(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('请求体过大'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('请求体格式错误'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function sha256Hex(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  try {
    const actual = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
    const expected = Buffer.from(hash, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch { return false; }
}

const loginFails = new Map();
function assertNotLocked(ip) {
  const rec = loginFails.get(ip);
  if (rec && rec.count >= 8 && Date.now() - rec.at < 10 * 60 * 1000) {
    const err = new Error('尝试过于频繁，请稍后再试');
    err.status = 429;
    throw err;
  }
}
function recordLoginFailure(ip) {
  const rec = loginFails.get(ip) || { count: 0, at: Date.now() };
  rec.count += 1; rec.at = Date.now();
  loginFails.set(ip, rec);
}

function sessionCookie(token, maxAgeMs) {
  const secure = (process.env.COZE_PROJECT_ENV === 'PROD') ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure}`;
}

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_TTL_MS);
  await pool.query(
    'insert into admin_sessions (user_id, token_hash, expires_at) values ($1,$2,$3)',
    [userId, sha256Hex(token), expires.toISOString()],
  );
  return token;
}

async function currentAdmin(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const { rows } = await pool.query(
    `select u.id, u.username from admin_sessions s
     join admin_users u on u.id = s.user_id
     where s.token_hash = $1 and s.expires_at > now() limit 1`,
    [sha256Hex(token)],
  );
  return rows[0] || null;
}

/* ---------------- 数据访问 ---------------- */

const fileUrl = id => `/api/files/${id}`;

async function listEvents() {
  const { rows } = await pool.query(
    `select id, title, event_date::text as event_date, start_time, end_time, location, notes, created_at
     from treehouse_events order by event_date asc, start_time asc nulls first`,
  );
  return rows.map(r => ({ ...r, event_date: toDateStr(r.event_date) }));
}

function toDateStr(v) {
  if (!v) return v;
  if (typeof v === 'string') return v.slice(0, 10);
  return new Date(v).toISOString().slice(0, 10);
}

async function listMedia() {
  const { rows } = await pool.query(
    `select id, kind, file_key, file_name, content_type, caption, sort_order
     from treehouse_media order by sort_order asc, created_at asc`,
  );
  return rows.map(r => ({
    id: r.id, kind: r.kind, file_name: r.file_name, caption: r.caption,
    sort_order: r.sort_order, url: fileUrl(r.file_key),
  }));
}

function mapShowcase(r) {
  const images = Array.isArray(r.images) ? r.images : [];
  return {
    id: r.id, title: r.title, event_date: toDateStr(r.event_date), summary: r.summary,
    kind: r.kind, body: r.body, is_published: r.is_published, sort_order: r.sort_order,
    created_at: r.created_at,
    images: images.map(img => ({ ...img, url: img.file_key ? fileUrl(img.file_key) : null })),
  };
}

async function listShowcases(onlyPublished) {
  const sql = `select id, title, event_date::text as event_date, summary, kind, body, images, is_published, sort_order, created_at
               from treehouse_showcases ${onlyPublished ? 'where is_published = true' : ''}
               order by sort_order asc, created_at asc`;
  const { rows } = await pool.query(sql);
  return rows.map(mapShowcase);
}

async function saveUpload(req) {
  return new Promise((resolve, reject) => {
    let bb;
    try {
      bb = Busboy({ headers: req.headers, limits: { fileSize: MAX_UPLOAD, files: 1 } });
    } catch (e) { return reject(Object.assign(new Error('上传格式错误'), { status: 400 })); }
    const fields = {};
    let file = null;
    let tooLarge = false;
    bb.on('field', (name, val) => { fields[name] = val; });
    bb.on('file', (_name, stream, info) => {
      const chunks = [];
      stream.on('data', c => chunks.push(c));
      stream.on('limit', () => { tooLarge = true; });
      stream.on('end', () => {
        file = { buffer: Buffer.concat(chunks), filename: info.filename, mimeType: info.mimeType };
      });
    });
    bb.on('error', reject);
    bb.on('finish', () => {
      if (tooLarge) return reject(Object.assign(new Error('文件超过 30MB 限制'), { status: 413 }));
      resolve({ fields, file });
    });
    req.pipe(bb);
  });
}

async function storeFile(file) {
  const { rows } = await pool.query(
    'insert into treehouse_files (file_name, content_type, size, data) values ($1,$2,$3,$4) returning id',
    [file.filename || 'file', file.mimeType || 'application/octet-stream', file.buffer.length, file.buffer],
  );
  return rows[0].id;
}

/* ---------------- 静态文件 ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function cacheControlFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html') return 'no-cache, must-revalidate';
  if (filePath.includes('/assets/') && /-[A-Za-z0-9_-]{8,}\.(js|css)$/.test(filePath)) return 'public, max-age=31536000, immutable';
  return 'public, max-age=3600';
}

function sendIndex(res) {
  const idx = path.join(ROOT, 'index.html');
  fs.readFile(idx, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not Found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-cache, must-revalidate' });
    res.end(buf);
  });
}

function sendStatic(filePath, req, res) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) return sendIndex(res);
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
      if (isNaN(start) || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      if (end >= stat.size) end = stat.size - 1;
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Cache-Control': cacheControlFor(filePath),
      });
      return fs.createReadStream(filePath, { start, end }).pipe(res);
    }
    res.writeHead(200, {
      'Content-Type': type, 'Content-Length': stat.size,
      'Accept-Ranges': 'bytes', 'Cache-Control': cacheControlFor(filePath),
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

/* ---------------- API 路由 ---------------- */

function requireDb() {
  if (!pool) {
    const e = new Error('数据库未配置');
    e.status = 503;
    throw e;
  }
}

/* ---------------- 表情包素材库（静态目录 + 动态清单 / 打包下载） ---------------- */

const STICKER_ROOT = path.join(ROOT, 'treehouse', 'stickers');
const STICKER_IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.apng', '.avif']);
const isStickerImg = name => STICKER_IMG_EXT.has(path.extname(name).toLowerCase());
const stickerUrl = rel => '/treehouse/stickers/' + rel.split('/').map(encodeURIComponent).join('/');

async function readStickerDir(dir) {
  try {
    const list = await fs.promises.readdir(dir, { withFileTypes: true });
    return list
      .filter(d => d.isFile() && isStickerImg(d.name))
      .map(d => d.name)
      .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true }));
  } catch {
    return [];
  }
}

async function listStickerLib() {
  const result = { original: { count: 0, files: [] }, series: [] };

  const originFiles = await readStickerDir(path.join(STICKER_ROOT, 'original'));
  result.original.count = originFiles.length;
  result.original.files = originFiles.map(n => ({ name: n, url: stickerUrl('original/' + n) }));

  let seriesDirs = [];
  try {
    seriesDirs = (await fs.promises.readdir(path.join(STICKER_ROOT, 'series'), { withFileTypes: true }))
      .filter(d => d.isDirectory())
      .map(d => d.name)
      .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true }));
  } catch { /* series 目录不存在时返回空 */ }

  for (const dirName of seriesDirs) {
    const files = await readStickerDir(path.join(STICKER_ROOT, 'series', dirName));
    if (!files.length) continue;
    const coverFile = files.find(n => /^cover\./i.test(n));
    const items = coverFile ? files.filter(n => n !== coverFile) : files;
    if (!items.length) continue;
    const title = dirName.replace(/^\d+[-_.\s]*/, '') || dirName;
    result.series.push({
      id: dirName,
      title,
      count: items.length,
      cover: stickerUrl('series/' + dirName + '/' + (coverFile || items[0])),
      files: items.map(n => ({ name: n, url: stickerUrl('series/' + dirName + '/' + n) })),
    });
  }

  return result;
}

function buildStickerZip(entries) {
  const crc32Of = buf => (require('zlib').crc32(buf) >>> 0);
  const parts = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32Of(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);

    parts.push(local, nameBuf, data);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...parts, centralBuf, end]);
}

async function collectStickerFiles(dir, prefix, out) {
  const items = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const item of items) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) await collectStickerFiles(full, prefix + item.name + '/', out);
    else if (isStickerImg(item.name)) out.push({ name: prefix + item.name, data: await fs.promises.readFile(full) });
  }
}

async function sendStickerZip(res, target) {
  const clean = String(target || 'original').replace(/\\/g, '/').replace(/\.\.+/g, '');
  const dir = path.join(STICKER_ROOT, clean);
  if (!dir.startsWith(STICKER_ROOT + path.sep)) throw Object.assign(new Error('非泊路径'), { status: 400 });

  const entries = [];
  try {
    await collectStickerFiles(dir, '', entries);
  } catch {
    throw Object.assign(new Error('素材目录不存在'), { status: 404 });
  }
  if (!entries.length) throw Object.assign(new Error('该库暂无素材'), { status: 404 });

  const zip = buildStickerZip(entries);
  const baseName = clean === 'original' ? 'HoiHoi-原始形象库' : (clean.split('/').pop() || 'stickers');
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(baseName + '.zip'),
    'Content-Length': zip.length,
    'Cache-Control': 'public, max-age=600',
  });
  res.end(zip);
}


async function handleApi(req, res, pathname, query) {
  const method = req.method.toUpperCase();
  requireDb();

  /* 文件读取 */
  let m = pathname.match(/^\/api\/files\/([0-9a-f-]{36})$/i);
  if (m && method === 'GET') {
    const { rows } = await pool.query('select file_name, content_type, data from treehouse_files where id = $1', [m[1]]);
    if (!rows.length) return json(res, 404, { error: '文件不存在' });
    const f = rows[0];
    res.writeHead(200, {
      'Content-Type': f.content_type || 'application/octet-stream',
      'Content-Length': f.data.length,
      'Cache-Control': 'public, max-age=604800',
      'Content-Disposition': `inline; filename="${encodeURIComponent(f.file_name)}"`,
    });
    return res.end(f.data);
  }

  /* 活动 */
  if (pathname === '/api/events' && method === 'GET') {
    return json(res, 200, { events: await listEvents() });
  }
  if (pathname === '/api/events' && method === 'POST') {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '请先登录' });
    const b = await readJson(req);
    if (!b.title || !b.event_date) return json(res, 400, { error: '缺少标题或日期' });
    const { rows } = await pool.query(
      `insert into treehouse_events (title, event_date, start_time, end_time, location, notes)
       values ($1,$2,$3,$4,$5,$6) returning id, title, event_date::text as event_date, start_time, end_time, location, notes, created_at`,
      [String(b.title).trim(), b.event_date, b.start_time || null, b.end_time || null, b.location || null, b.notes || null],
    );
    return json(res, 200, { event: { ...rows[0], event_date: toDateStr(rows[0].event_date) } });
  }
  m = pathname.match(/^\/api\/events\/([0-9a-f-]{36})$/i);
  if (m && (method === 'PUT' || method === 'PATCH')) {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '请先登录' });
    const b = await readJson(req);
    const { rows } = await pool.query(
      `update treehouse_events set
         title = coalesce($2, title), event_date = coalesce($3, event_date),
         start_time = $4, end_time = $5, location = $6, notes = $7, updated_at = now()
       where id = $1
       returning id, title, event_date::text as event_date, start_time, end_time, location, notes, created_at`,
      [m[1], b.title ? String(b.title).trim() : null, b.event_date || null,
       b.start_time || null, b.end_time || null, b.location || null, b.notes || null],
    );
    if (!rows.length) return json(res, 404, { error: '活动不存在' });
    return json(res, 200, { event: { ...rows[0], event_date: toDateStr(rows[0].event_date) } });
  }
  if (m && method === 'DELETE') {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '请先登录' });
    await pool.query('delete from treehouse_events where id = $1', [m[1]]);
    return json(res, 200, { ok: true });
  }

  /* 媒体（公开读） */
  if (pathname === '/api/media' && method === 'GET') {
    return json(res, 200, { media: await listMedia() });
  }

  /* 展示集（公开读） */
  if (pathname === '/api/showcases' && method === 'GET') {
    return json(res, 200, { showcases: await listShowcases(true) });
  }

  /* 管理：状态 / 初始化 / 登录 */
  if (pathname === '/api/admin/status' && method === 'GET') {
    const { rows } = await pool.query('select count(*)::int as c from admin_users');
    return json(res, 200, { needsSetup: rows[0].c === 0, initialized: rows[0].c > 0 });
  }
  if (pathname === '/api/admin/setup' && method === 'POST') {
    const { rows } = await pool.query('select count(*)::int as c from admin_users');
    if (rows[0].c > 0) return json(res, 403, { error: '系统已初始化，首次设置入口已关闭' });
    const b = await readJson(req);
    const name = String(b.username || '').trim();
    const password = String(b.password || '');
    if (!/^[a-zA-Z0-9_]{3,32}$/.test(name)) return json(res, 400, { error: '用户名需为 3-32 位字母/数字/下划线' });
    if (password.length < 8 || password.length > 128) return json(res, 400, { error: '密码长度需为 8-128 位' });
    const ins = await pool.query(
      'insert into admin_users (username, password_hash) values ($1,$2) returning id, username',
      [name, hashPassword(password)],
    );
    const token = await createSession(ins.rows[0].id);
    return json(res, 200, { ok: true, user: ins.rows[0] }, { 'Set-Cookie': sessionCookie(token, SESSION_TTL_MS) });
  }
  if (pathname === '/api/admin/login' && method === 'POST') {
    const ip = req.socket.remoteAddress || 'unknown';
    try { assertNotLocked(ip); } catch (e) { return json(res, e.status || 429, { error: e.message }); }
    const b = await readJson(req);
    const name = String(b.username || '').trim();
    const password = String(b.password || '');
    if (!name || !password) return json(res, 400, { error: '缺少用户名或密码' });
    const { rows } = await pool.query('select id, username, password_hash from admin_users where username = $1', [name]);
    const user = rows[0];
    if (!user || !verifyPassword(password, user.password_hash)) {
      recordLoginFailure(ip);
      return json(res, 401, { error: '用户名或密码错误' });
    }
    loginFails.delete(ip);
    const token = await createSession(user.id);
    return json(res, 200, { ok: true, user: { id: user.id, username: user.username } },
      { 'Set-Cookie': sessionCookie(token, SESSION_TTL_MS) });
  }
  if (pathname === '/api/admin/logout' && method === 'POST') {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (token) await pool.query('delete from admin_sessions where token_hash = $1', [sha256Hex(token)]);
    return json(res, 200, { ok: true }, { 'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
  }
  if (pathname === '/api/admin/me' && method === 'GET') {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '未登录' });
    return json(res, 200, { user: admin });
  }

  /* 管理：展示集 */
  if (pathname === '/api/admin/showcases' && method === 'GET') {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '请先登录' });
    return json(res, 200, { showcases: await listShowcases(false) });
  }
  if (pathname === '/api/admin/showcases' && method === 'POST') {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '请先登录' });
    const b = await readJson(req);
    if (!b.title || !b.event_date) return json(res, 400, { error: '缺少标题或日期' });
    const { rows } = await pool.query(
      `insert into treehouse_showcases (title, event_date, summary, kind, body, images, is_published, sort_order)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       returning id, title, event_date::text as event_date, summary, kind, body, images, is_published, sort_order, created_at`,
      [String(b.title).trim(), b.event_date, b.summary || null, b.kind === 'gallery' ? 'gallery' : 'article',
       b.body || null, JSON.stringify(Array.isArray(b.images) ? b.images : []),
       !!b.is_published, Number(b.sort_order) || 0],
    );
    return json(res, 200, { showcase: mapShowcase(rows[0]) });
  }
  if (pathname === '/api/admin/showcases/media' && method === 'POST') {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '请先登录' });
    const { file } = await saveUpload(req);
    if (!file) return json(res, 400, { error: '未收到文件' });
    const key = await storeFile(file);
    return json(res, 200, {
      image: { file_key: key, file_name: file.filename || 'image', content_type: file.mimeType || 'image/jpeg', url: fileUrl(key) },
    });
  }
  m = pathname.match(/^\/api\/admin\/showcases\/([0-9a-f-]{36})$/i);
  if (m && (method === 'PUT' || method === 'PATCH')) {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '请先登录' });
    const b = await readJson(req);
    const { rows } = await pool.query(
      `update treehouse_showcases set
         title = coalesce($2, title), event_date = coalesce($3, event_date),
         summary = $4, kind = coalesce($5, kind), body = $6,
         images = coalesce($7, images), is_published = coalesce($8, is_published),
         sort_order = coalesce($9, sort_order), updated_at = now()
       where id = $1
       returning id, title, event_date::text as event_date, summary, kind, body, images, is_published, sort_order, created_at`,
      [m[1], b.title ? String(b.title).trim() : null, b.event_date || null,
       b.summary === undefined ? null : b.summary, b.kind || null, b.body === undefined ? null : b.body,
       Array.isArray(b.images) ? JSON.stringify(b.images) : null,
       typeof b.is_published === 'boolean' ? b.is_published : null,
       b.sort_order === undefined ? null : Number(b.sort_order)],
    );
    if (!rows.length) return json(res, 404, { error: '展示集不存在' });
    return json(res, 200, { showcase: mapShowcase(rows[0]) });
  }
  if (m && method === 'DELETE') {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '请先登录' });
    await pool.query('delete from treehouse_showcases where id = $1', [m[1]]);
    return json(res, 200, { ok: true });
  }

  /* 管理：媒体上传 / 编辑 / 排序 / 删除 */
  if (pathname === '/api/admin/media' && method === 'POST') {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '请先登录' });
    const { fields, file } = await saveUpload(req);
    if (!file) return json(res, 400, { error: '未收到文件' });
    const kind = (file.mimeType || '').startsWith('video') ? 'video' : 'image';
    const key = await storeFile(file);
    const { rows: maxRows } = await pool.query('select coalesce(max(sort_order),0)+1 as next from treehouse_media');
    const { rows } = await pool.query(
      `insert into treehouse_media (kind, file_key, file_name, content_type, caption, sort_order)
       values ($1,$2,$3,$4,$5,$6) returning id, kind, file_name, caption, sort_order`,
      [kind, key, file.filename || 'file', file.mimeType || '', fields.caption || null, maxRows[0].next],
    );
    const r = rows[0];
    return json(res, 200, {
      media: { id: r.id, kind: r.kind, file_name: r.file_name, caption: r.caption, sort_order: r.sort_order, url: fileUrl(key) },
    });
  }
  if (pathname === '/api/admin/media/reorder' && method === 'POST') {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '请先登录' });
    const b = await readJson(req);
    const ids = Array.isArray(b.ids) ? b.ids : [];
    for (let i = 0; i < ids.length; i++) {
      await pool.query('update treehouse_media set sort_order = $2 where id = $1', [ids[i], i]);
    }
    return json(res, 200, { ok: true });
  }
  m = pathname.match(/^\/api\/admin\/media\/([0-9a-f-]{36})$/i);
  if (m && (method === 'PUT' || method === 'PATCH')) {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '请先登录' });
    const b = await readJson(req);
    const { rows } = await pool.query(
      'update treehouse_media set caption = $2 where id = $1 returning id, kind, file_key, file_name, caption, sort_order',
      [m[1], b.caption === undefined ? null : b.caption],
    );
    if (!rows.length) return json(res, 404, { error: '媒体不存在' });
    const r = rows[0];
    return json(res, 200, {
      media: { id: r.id, kind: r.kind, file_name: r.file_name, caption: r.caption, sort_order: r.sort_order, url: fileUrl(r.file_key) },
    });
  }
  if (m && method === 'DELETE') {
    const admin = await currentAdmin(req);
    if (!admin) return json(res, 401, { error: '请先登录' });
    const { rows } = await pool.query('delete from treehouse_media where id = $1 returning file_key', [m[1]]);
    if (rows.length) await pool.query('delete from treehouse_files where id = $1', [rows[0].file_key]);
    return json(res, 200, { ok: true });
  }

  /* 表情包素材库：清单 + 打包下载 */
  if (pathname === '/api/stickers' && method === 'GET') {
    return json(res, 200, await listStickerLib());
  }
  if (pathname === '/api/stickers/zip' && method === 'GET') {
    return await sendStickerZip(res, query.target);
  }

  return json(res, 404, { error: '接口不存在' });
}

/* ---------------- 服务器 ---------------- */

const server = http.createServer((req, res) => {
  let pathname = '/';
  let query = {};
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    pathname = decodeURIComponent(u.pathname);
    u.searchParams.forEach((v, k) => { query[k] = v; });
  } catch { /* ignore */ }

  if (pathname.startsWith('/api/')) {
    Promise.resolve()
      .then(() => handleApi(req, res, pathname, query))
      .catch(err => {
        const status = err && err.status ? err.status : 500;
        if (status >= 500) console.error('[api]', pathname, err && err.message);
        if (!res.headersSent) json(res, status, { error: (err && err.message) || '服务器错误' });
        else res.end();
      });
    return;
  }

  let filePath = pathname.endsWith('/') ? pathname + 'index.html' : pathname;
  const abs = path.join(ROOT, path.normalize(filePath));
  if (!abs.startsWith(ROOT)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(abs, (err, stat) => {
    if (!err && stat.isDirectory()) return sendStatic(path.join(abs, 'index.html'), req, res);
    sendStatic(abs, req, res);
  });
});

(async () => {
  try { await ensureSchema(); } catch (e) { console.error('[db] schema 初始化失败:', e.message); }
  server.listen(PORT, '0.0.0.0', () => console.log(`HoiHoi merged site (with API) on ${PORT}`));
})();
