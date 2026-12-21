'use strict';
/**
 * Page Management System MVP — zero-dependency Node (>=22.5, node:sqlite).
 * Security: scrypt password hashes, HttpOnly session cookie, CSRF token,
 * login rate-limit, role-based access (admin / employee), audit log,
 * security headers, secrets only via server .env, real data in data/ (gitignored).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { checkDongvan, checkGraph } = require('./lib/checker');

// ---- tiny .env loader (server-side only) ----
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^"|"$/g, '');
  }
} catch { /* no .env yet */ }

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','employee')),
  pass_hash TEXT NOT NULL, salt TEXT NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  csrf TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bms(
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, bm_id TEXT DEFAULT '',
  declared_pages INTEGER, status TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS pages(
  id INTEGER PRIMARY KEY, page_id TEXT DEFAULT '', link_id TEXT DEFAULT '',
  name TEXT NOT NULL, link TEXT DEFAULT '', bm TEXT DEFAULT '', via TEXT DEFAULT '',
  holder TEXT DEFAULT '', assigned_to TEXT DEFAULT '', status TEXT DEFAULT '',
  employee TEXT DEFAULT '', followers INTEGER, activity TEXT DEFAULT '',
  effectiveness TEXT DEFAULT '', country TEXT DEFAULT '', post_form TEXT DEFAULT '',
  post_method TEXT DEFAULT '', post_time TEXT DEFAULT '', state TEXT DEFAULT '',
  note TEXT DEFAULT '', received_date TEXT DEFAULT '', cap_fb TEXT DEFAULT '',
  live_status TEXT NOT NULL DEFAULT 'unknown' CHECK(live_status IN ('unknown','live','die')),
  last_checked_at TEXT, check_source TEXT DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')), updated_by TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_pages_employee ON pages(employee);
CREATE INDEX IF NOT EXISTS idx_pages_bm ON pages(bm);
CREATE INDEX IF NOT EXISTS idx_pages_via ON pages(via);
CREATE INDEX IF NOT EXISTS idx_pages_live ON pages(live_status);
CREATE INDEX IF NOT EXISTS idx_pages_pageid ON pages(page_id);
CREATE TABLE IF NOT EXISTS check_history(
  id INTEGER PRIMARY KEY, page_pk INTEGER NOT NULL, checked_id TEXT NOT NULL,
  result TEXT NOT NULL, source TEXT NOT NULL, checked_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS audit_log(
  id INTEGER PRIMARY KEY, username TEXT NOT NULL, action TEXT NOT NULL,
  detail TEXT DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS daily_updates(
  id INTEGER PRIMARY KEY, page_pk INTEGER NOT NULL REFERENCES pages(id),
  username TEXT NOT NULL, employee TEXT DEFAULT '',
  update_date TEXT NOT NULL DEFAULT (date('now','localtime')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_daily_date ON daily_updates(update_date, employee);
`);
// Safe migration for databases created by the MVP: daily-update tracking.
{
  const cols = db.prepare('PRAGMA table_info(pages)').all().map((c) => c.name);
  if (!cols.includes('last_daily_update_at')) {
    db.exec('ALTER TABLE pages ADD COLUMN last_daily_update_at TEXT');
  }
  if (!cols.includes('last_daily_update_by')) {
    db.exec("ALTER TABLE pages ADD COLUMN last_daily_update_by TEXT DEFAULT ''");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_pages_daily ON pages(last_daily_update_at)');
}

// ---- password helpers ----
const scrypt = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: scrypt(pw, salt) };
}
function verifyPassword(pw, salt, hash) {
  const a = Buffer.from(scrypt(pw, salt), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const genPassword = () => crypto.randomBytes(9).toString('base64url') + 'A1!';
// Dummy hash so login timing does not reveal whether a username exists.
const DUMMY = hashPassword(crypto.randomBytes(18).toString('hex'));
const isSecure = (req) => process.env.COOKIE_SECURE === '1' ||
  String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
const cleanupSessions = () =>
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
setInterval(cleanupSessions, 3600 * 1000).unref();

// ---- first-run seed ----
function seed() {
  const n = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (n > 0) return;
  const seedPath = path.join(DATA_DIR, 'seed.json');
  const seedData = fs.existsSync(seedPath)
    ? JSON.parse(fs.readFileSync(seedPath, 'utf8'))
    : { employees: [], bms: [], pages: [] };
  const lines = ['# Mat khau khoi tao - chi gui rieng cho tung nguoi, doi ngay lan dang nhap dau',
                 '# Xoa file nay sau khi da phat xong.'];
  const insUser = db.prepare(
    'INSERT INTO users(username,name,role,pass_hash,salt,must_change) VALUES(?,?,?,?,?,1)');
  const adminUser = process.env.ADMIN_USERNAME || 'admin';
  const adminPw = process.env.ADMIN_PASSWORD || genPassword();
  let h = hashPassword(adminPw);
  insUser.run(adminUser, 'Admin', 'admin', h.hash, h.salt);
  lines.push(`${adminUser}\t${adminPw}\t(admin)`);
  for (const e of seedData.employees) {
    const pw = genPassword();
    h = hashPassword(pw);
    insUser.run(e.username, e.name, 'employee', h.hash, h.salt);
    lines.push(`${e.username}\t${pw}\t${e.name}`);
  }
  const insBm = db.prepare('INSERT OR IGNORE INTO bms(name,bm_id,declared_pages,status) VALUES(?,?,?,?)');
  for (const b of seedData.bms) insBm.run(b.name, b.bm_id || '', b.declared_pages, b.status || '');
  const insPage = db.prepare(`INSERT INTO pages(page_id,link_id,name,link,bm,via,holder,assigned_to,
    status,employee,followers,activity,effectiveness,country,post_form,post_method,post_time,
    state,note,received_date,cap_fb) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  db.exec('BEGIN');
  try {
    for (const p of seedData.pages) {
      insPage.run(p.page_id || '', p.link_id || '', p.name, p.link || '', p.bm || '', p.via || '',
        p.holder || '', p.assigned_to || '', p.status || '', p.employee || '',
        p.followers ?? null, p.activity || '', p.effectiveness || '', p.country || '',
        p.post_form || '', p.post_method || '', p.post_time || '', p.state || '',
        (p.note || '').slice(0, 500), p.received_date || '', p.cap_fb || '');
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  fs.writeFileSync(path.join(DATA_DIR, 'initial-passwords.txt'), lines.join('\n') + '\n', { mode: 0o600 });
  console.log(`Seeded: ${seedData.employees.length} employees, ${seedData.pages.length} pages.`);
  console.log('Initial passwords: data/initial-passwords.txt (delete after distributing)');
}
seed();

/** One-time seed import for hosted deploys (Render disk has no file upload UI).
 * Guarded by SETUP_TOKEN env + only while pages table is empty. Returns the
 * generated employee temp passwords ONCE to the caller. */
function importSeedData(seedData) {
  const passwords = [];
  const insUser = db.prepare(
    'INSERT OR IGNORE INTO users(username,name,role,pass_hash,salt,must_change) VALUES(?,?,?,?,?,1)');
  for (const e of seedData.employees || []) {
    if (!e.username || !e.name) continue;
    const pw = genPassword(); const h = hashPassword(pw);
    const r = insUser.run(String(e.username).toLowerCase(), e.name, 'employee', h.hash, h.salt);
    if (r.changes) passwords.push({ username: e.username, name: e.name, temp_password: pw });
  }
  const insBm = db.prepare('INSERT OR IGNORE INTO bms(name,bm_id,declared_pages,status) VALUES(?,?,?,?)');
  for (const b of seedData.bms || []) insBm.run(b.name, b.bm_id || '', b.declared_pages ?? null, b.status || '');
  const insPage = db.prepare(`INSERT INTO pages(page_id,link_id,name,link,bm,via,holder,assigned_to,
    status,employee,followers,activity,effectiveness,country,post_form,post_method,post_time,
    state,note,received_date,cap_fb) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  let pages = 0;
  db.exec('BEGIN');
  try {
    for (const p of seedData.pages || []) {
      if (!p.name) continue;
      insPage.run(p.page_id || '', p.link_id || '', p.name, p.link || '', p.bm || '', p.via || '',
        p.holder || '', p.assigned_to || '', p.status || '', p.employee || '',
        p.followers ?? null, p.activity || '', p.effectiveness || '', p.country || '',
        p.post_form || '', p.post_method || '', p.post_time || '', p.state || '',
        String(p.note || '').slice(0, 500), p.received_date || '', p.cap_fb || '');
      pages++;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { pages, employees: passwords.length, passwords };
}

const audit = (username, action, detail = '') =>
  db.prepare('INSERT INTO audit_log(username,action,detail) VALUES(?,?,?)').run(username, action, String(detail).slice(0, 300));
const markDaily = (pageId, user) => {
  const row = db.prepare('SELECT employee FROM pages WHERE id=?').get(pageId);
  db.prepare(`UPDATE pages SET last_daily_update_at=datetime('now'), last_daily_update_by=? WHERE id=?`)
    .run(user.username, pageId);
  db.prepare('INSERT INTO daily_updates(page_pk,username,employee) VALUES(?,?,?)')
    .run(pageId, user.username, row ? row.employee : '');
};
const TODAY = "date(last_daily_update_at,'localtime') = date('now','localtime')";

// ---- http helpers ----
const loginAttempts = new Map(); // ip+username -> {count, until}
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 2_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}
function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function currentUser(req) {
  const token = cookies(req).sid;
  if (!token) return null;
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const s = db.prepare('SELECT * FROM sessions WHERE token_hash=?').get(hash);
  if (!s || s.expires_at < Date.now()) return null;
  const u = db.prepare('SELECT id,username,name,role,must_change,active FROM users WHERE id=?').get(s.user_id);
  if (!u || !u.active) return null;
  return { ...u, csrf: s.csrf, tokenHash: hash };
}
function requireAuth(req, res, role) {
  const u = currentUser(req);
  if (!u) { sendJson(res, 401, { error: 'Chưa đăng nhập' }); return null; }
  if (role && u.role !== role) { sendJson(res, 403, { error: 'Không có quyền' }); return null; }
  if (req.method !== 'GET' && req.headers['x-csrf'] !== u.csrf) {
    sendJson(res, 403, { error: 'CSRF token không hợp lệ' }); return null;
  }
  return u;
}
const esc = (s) => String(s ?? '');

// ---- API ----
async function api(req, res, url) {
  const p = url.pathname;
  if (p === '/api/setup/import-seed' && req.method === 'POST') {
    const expected = process.env.SETUP_TOKEN || '';
    const given = String(req.headers['x-setup-token'] || '');
    const ok = expected.length >= 16 && given.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok) return sendJson(res, 403, { error: 'SETUP_TOKEN không đúng hoặc chưa cấu hình' });
    if (db.prepare('SELECT COUNT(*) c FROM pages').get().c > 0) {
      return sendJson(res, 409, { error: 'Hệ thống đã có dữ liệu page, không nhập seed nữa' });
    }
    const body = await readBody(req, 20_000_000);
    if (!body || !Array.isArray(body.pages)) return sendJson(res, 400, { error: 'File seed không hợp lệ' });
    const out = importSeedData(body);
    audit('setup', 'import_seed', `pages=${out.pages} employees=${out.employees}`);
    return sendJson(res, 200, out);
  }
  if (p === '/api/login' && req.method === 'POST') {
    const body = await readBody(req);
    const username = esc(body.username).trim().toLowerCase();
    const key = `${req.socket.remoteAddress}|${username}`;
    const att = loginAttempts.get(key) || { count: 0, until: 0 };
    if (att.until > Date.now()) return sendJson(res, 429, { error: 'Đăng nhập sai quá nhiều lần, thử lại sau 15 phút' });
    cleanupSessions();
    const u = db.prepare('SELECT * FROM users WHERE username=? AND active=1').get(username);
    // Always run scrypt (dummy hash for unknown users) to avoid timing leaks.
    const ok = verifyPassword(esc(body.password), u ? u.salt : DUMMY.salt, u ? u.pass_hash : DUMMY.hash) && !!u;
    if (!ok) {
      att.count += 1;
      if (att.count >= 5) { att.until = Date.now() + 15 * 60 * 1000; att.count = 0; }
      loginAttempts.set(key, att);
      audit(username || '?', 'login_failed');
      return sendJson(res, 401, { error: 'Sai username hoặc mật khẩu' });
    }
    loginAttempts.delete(key);
    const token = crypto.randomBytes(32).toString('hex');
    const csrf = crypto.randomBytes(24).toString('hex');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    db.prepare('INSERT INTO sessions(token_hash,user_id,csrf,expires_at) VALUES(?,?,?,?)')
      .run(hash, u.id, csrf, Date.now() + 7 * 24 * 3600 * 1000);
    audit(u.username, 'login');
    res.setHeader('set-cookie',
      `sid=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${7 * 24 * 3600}` +
      (isSecure(req) ? '; Secure' : ''));
    return sendJson(res, 200, { user: { username: u.username, name: u.name, role: u.role, must_change: !!u.must_change }, csrf });
  }

  const u = requireAuth(req, res);
  if (!u) return;
  if (u.must_change && !['/api/me', '/api/change-password', '/api/logout'].includes(p)) {
    return sendJson(res, 403, { error: 'MUST_CHANGE_PASSWORD' });
  }

  if (p === '/api/me') return sendJson(res, 200, { user: { username: u.username, name: u.name, role: u.role, must_change: !!u.must_change }, csrf: u.csrf });
  if (p === '/api/logout' && req.method === 'POST') {
    db.prepare('DELETE FROM sessions WHERE token_hash=?').run(u.tokenHash);
    res.setHeader('set-cookie', 'sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' + (isSecure(req) ? '; Secure' : ''));
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/change-password' && req.method === 'POST') {
    const body = await readBody(req);
    const row = db.prepare('SELECT * FROM users WHERE id=?').get(u.id);
    if (!verifyPassword(esc(body.current), row.salt, row.pass_hash)) {
      return sendJson(res, 400, { error: 'Mật khẩu hiện tại không đúng' });
    }
    const next = esc(body.next);
    if (next.length < 10) return sendJson(res, 400, { error: 'Mật khẩu mới tối thiểu 10 ký tự' });
    if (next.toLowerCase() === u.username.toLowerCase()) {
      return sendJson(res, 400, { error: 'Mật khẩu mới không được trùng username' });
    }
    const h = hashPassword(next);
    db.prepare('UPDATE users SET pass_hash=?,salt=?,must_change=0 WHERE id=?').run(h.hash, h.salt, u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(u.id, u.tokenHash);
    audit(u.username, 'change_password');
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/dashboard') {
    const scope = u.role === 'admin' ? '' : 'WHERE employee=?';
    const args = u.role === 'admin' ? [] : [u.name];
    const one = (sql) => db.prepare(sql).get(...args);
    const totals = one(`SELECT COUNT(*) pages, COALESCE(SUM(followers),0) followers,
      SUM(employee<>'') assigned_employee, SUM(employee='') unassigned, SUM(cap_fb LIKE '%ĐÃ CẤP%') cap_fb,
      SUM(live_status='live') live, SUM(live_status='die') die, SUM(live_status='unknown') unknown_live,
      SUM(activity LIKE '%HOẠT ĐỘNG%' AND activity NOT LIKE '%DỪNG%') active,
      SUM(${TODAY}) updated_today
      FROM pages ${scope}`);
    totals.updated_today = totals.updated_today || 0;
    totals.not_updated_today = (totals.pages || 0) - totals.updated_today;
    const byBm = db.prepare(`SELECT bm, COUNT(*) pages, COALESCE(SUM(followers),0) followers,
      SUM(live_status='die') die FROM pages ${scope} GROUP BY bm ORDER BY pages DESC`).all(...args);
    const byEmployee = u.role === 'admin' ? db.prepare(
      `SELECT employee, COUNT(*) pages, COALESCE(SUM(followers),0) followers,
       SUM(live_status='die') die FROM pages WHERE employee<>'' GROUP BY employee ORDER BY pages DESC`).all() : [];
    const byEffect = db.prepare(
      `SELECT effectiveness k, COUNT(*) c FROM pages ${scope} GROUP BY effectiveness`).all(...args);
    const bms = db.prepare('SELECT * FROM bms ORDER BY declared_pages DESC').all();
    // Daily-update progress: admin sees every employee, employee sees own.
    const progressSql = `SELECT u.name employee, u.username,
        COUNT(p.id) total,
        COALESCE(SUM(CASE WHEN p.id IS NOT NULL AND ${TODAY.replaceAll('last_daily_update_at', 'p.last_daily_update_at')} THEN 1 ELSE 0 END),0) updated_today
      FROM users u LEFT JOIN pages p ON p.employee = u.name
      WHERE u.role='employee' AND u.active=1 ${u.role === 'admin' ? '' : 'AND u.id=?'}
      GROUP BY u.id ORDER BY updated_today ASC, total DESC`;
    const dailyProgress = (u.role === 'admin'
      ? db.prepare(progressSql).all()
      : db.prepare(progressSql).all(u.id))
      .map((r) => ({ ...r, remaining: r.total - r.updated_today,
                     percent: r.total ? Math.round((r.updated_today / r.total) * 100) : 100 }));
    const recent = u.role === 'admin' ? {
      audit: db.prepare('SELECT username,action,detail,created_at FROM audit_log ORDER BY id DESC LIMIT 20').all(),
      checks: db.prepare(`SELECT c.checked_id,c.result,c.source,c.checked_at,p.name,p.employee,p.bm
        FROM check_history c LEFT JOIN pages p ON p.id=c.page_pk ORDER BY c.id DESC LIMIT 20`).all(),
      recentDie: db.prepare(`SELECT id,name,page_id,link_id,bm,via,employee,followers,last_checked_at,check_source
        FROM pages WHERE live_status='die' ORDER BY last_checked_at DESC LIMIT 20`).all(),
    } : { audit: [], checks: [], recentDie: [] };
    return sendJson(res, 200, { totals, byBm, byEmployee, byEffect, bms, dailyProgress, recent });
  }

  if (p === '/api/filters') {
    const distinct = (col) => db.prepare(
      `SELECT DISTINCT ${col} v FROM pages WHERE ${col}<>'' ORDER BY v`).all().map((r) => r.v);
    return sendJson(res, 200, {
      bm: distinct('bm'), via: distinct('via'), employee: distinct('employee'),
      status: distinct('status'), activity: distinct('activity'),
      effectiveness: distinct('effectiveness'), country: distinct('country'),
    });
  }

  const pageFilter = (q) => {
    const where = [], args = [];
    if (u.role !== 'admin') { where.push('employee=?'); args.push(u.name); }
    const eq = (col, val) => { if (val) { where.push(`${col}=?`); args.push(val); } };
    if (q.get('q')) {
      where.push('(name LIKE ? OR page_id LIKE ? OR link_id LIKE ?)');
      const v = `%${q.get('q')}%`; args.push(v, v, v);
    }
    eq('bm', q.get('bm')); eq('via', q.get('via')); eq('status', q.get('status'));
    eq('activity', q.get('activity')); eq('effectiveness', q.get('effectiveness'));
    eq('country', q.get('country')); eq('live_status', q.get('live'));
    if (u.role === 'admin') eq('employee', q.get('employee'));
    const quick = q.get('quick');
    if (quick === 'unassigned') where.push("employee=''");
    else if (quick === 'unknown') where.push("live_status='unknown'");
    else if (quick === 'die') where.push("live_status='die'");
    else if (quick === 'not_updated_today') where.push(`NOT (${TODAY})`);
    else if (quick === 'updated_today') where.push(`(${TODAY})`);
    return { w: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
  };
  const SORTS = {
    followers: 'followers DESC, name ASC',
    name: 'name ASC',
    updated: 'COALESCE(last_daily_update_at, updated_at) DESC, name ASC',
    followers_asc: 'followers ASC, name ASC',
  };

  if (p === '/api/pages/export.csv' && req.method === 'GET') {
    const { w, args } = pageFilter(url.searchParams);
    const sort = SORTS[url.searchParams.get('sort')] || SORTS.followers;
    const rows = db.prepare(`SELECT * FROM pages ${w} ORDER BY ${sort} LIMIT 20000`).all(...args);
    const cols = ['id','name','page_id','link_id','link','bm','via','employee','followers',
      'activity','effectiveness','country','cap_fb','live_status','last_checked_at',
      'last_daily_update_at','last_daily_update_by','status','note'];
    const csvCell = (v) => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // CSV/formula injection guard
      return `"${s.replaceAll('"', '""')}"`;
    };
    const csv = '\uFEFF' + [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n');
    audit(u.username, 'export_csv', `${rows.length} rows`);
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="pages.csv"', 'cache-control': 'no-store' });
    return res.end(csv);
  }

  if (p === '/api/pages' && req.method === 'GET') {
    const q = url.searchParams;
    const { w, args } = pageFilter(q);
    const total = db.prepare(`SELECT COUNT(*) c FROM pages ${w}`).get(...args).c;
    const limit = Math.min(200, Math.max(10, Number(q.get('limit') || 50)));
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, Number(q.get('page') || 1)));
    const sort = SORTS[q.get('sort')] || SORTS.followers;
    const rows = db.prepare(`SELECT * FROM pages ${w} ORDER BY ${sort} LIMIT ? OFFSET ?`)
      .all(...args, limit, (page - 1) * limit);
    return sendJson(res, 200, { total, page, limit, totalPages, rows });
  }

  if (p === '/api/pages' && req.method === 'POST') {
    if (u.role !== 'admin') return sendJson(res, 403, { error: 'Chỉ admin được thêm page' });
    const body = await readBody(req);
    const name = esc(body.name).trim();
    if (!name) return sendJson(res, 400, { error: 'Thiếu tên page' });
    const pageId = esc(body.page_id).trim(), linkId = esc(body.link_id).trim();
    if (pageId && db.prepare('SELECT id FROM pages WHERE page_id=?').get(pageId)) {
      return sendJson(res, 409, { error: 'Page ID đã tồn tại trong hệ thống' });
    }
    const info = db.prepare(`INSERT INTO pages(page_id,link_id,name,link,bm,via,employee,followers,
      activity,effectiveness,country,cap_fb,note,status,updated_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      pageId, linkId, name.slice(0, 300), esc(body.link).slice(0, 500),
      esc(body.bm).slice(0, 200), esc(body.via).slice(0, 100), esc(body.employee).slice(0, 200),
      body.followers === '' || body.followers == null ? null : Number(body.followers),
      esc(body.activity).slice(0, 100), esc(body.effectiveness).slice(0, 100),
      esc(body.country).slice(0, 100), esc(body.cap_fb).slice(0, 100),
      esc(body.note).slice(0, 500), esc(body.status).slice(0, 100), u.username);
    markDaily(Number(info.lastInsertRowid), u);
    audit(u.username, 'add_page', `#${info.lastInsertRowid} ${name}`);
    return sendJson(res, 201, { ok: true, row: db.prepare('SELECT * FROM pages WHERE id=?').get(info.lastInsertRowid) });
  }

  if (p === '/api/pages/bulk' && req.method === 'POST') {
    const body = await readBody(req);
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [])
      .map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 1000);
    if (!ids.length) return sendJson(res, 400, { error: 'Chưa chọn page nào' });
    const fields = body.fields && typeof body.fields === 'object' ? body.fields : {};
    const allowed = u.role === 'admin'
      ? ['activity', 'effectiveness', 'cap_fb', 'employee', 'via', 'bm']
      : ['activity', 'effectiveness', 'cap_fb'];
    const sets = [], args = [];
    for (const k of allowed) {
      if (k in fields && esc(fields[k]) !== '') {
        sets.push(`${k}=?`); args.push(esc(fields[k]).slice(0, 200));
      }
    }
    if (!sets.length) return sendJson(res, 400, { error: 'Chưa chọn nội dung cập nhật' });
    sets.push("updated_at=datetime('now')", 'updated_by=?'); args.push(u.username);
    const placeholders = ids.map(() => '?').join(',');
    const scopeSql = u.role === 'admin' ? '' : 'AND employee=?';
    const scopeArgs = u.role === 'admin' ? [] : [u.name];
    const targets = db.prepare(`SELECT id FROM pages WHERE id IN (${placeholders}) ${scopeSql}`)
      .all(...ids, ...scopeArgs).map((r) => r.id);
    db.exec('BEGIN');
    try {
      if (targets.length) {
        const tp = targets.map(() => '?').join(',');
        db.prepare(`UPDATE pages SET ${sets.join(',')} WHERE id IN (${tp})`).run(...args, ...targets);
        for (const id of targets) markDaily(id, u);
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    audit(u.username, 'bulk_update', `${targets.length} pages: ${Object.keys(fields).join(',')}`);
    return sendJson(res, 200, { ok: true, updated: targets.length, skipped: ids.length - targets.length });
  }

  const pageMatch = p.match(/^\/api\/pages\/(\d+)$/);
  if (pageMatch && req.method === 'PATCH') {
    const id = Number(pageMatch[1]);
    const row = db.prepare('SELECT * FROM pages WHERE id=?').get(id);
    if (!row) return sendJson(res, 404, { error: 'Không thấy page' });
    if (u.role !== 'admin' && row.employee !== u.name) return sendJson(res, 403, { error: 'Page không thuộc về bạn' });
    const body = await readBody(req);
    const allowed = u.role === 'admin'
      ? ['name','bm','via','employee','status','activity','effectiveness','country','cap_fb','note','followers','post_form','post_method','post_time']
      : ['activity','effectiveness','note','cap_fb','followers'];
    const sets = [], args = [];
    for (const k of allowed) {
      if (k in body) { sets.push(`${k}=?`); args.push(k === 'followers' ? (body[k] === '' ? null : Number(body[k])) : esc(body[k]).slice(0, 500)); }
    }
    if (!sets.length) return sendJson(res, 400, { error: 'Không có trường nào để cập nhật' });
    sets.push("updated_at=datetime('now')", 'updated_by=?'); args.push(u.username, id);
    db.prepare(`UPDATE pages SET ${sets.join(',')} WHERE id=?`).run(...args);
    markDaily(id, u);
    audit(u.username, 'update_page', `#${id} ${row.name}`);
    return sendJson(res, 200, { ok: true, row: db.prepare('SELECT * FROM pages WHERE id=?').get(id) });
  }

  if (p === '/api/users' && u.role === 'admin') {
    return sendJson(res, 200, { rows: db.prepare(
      'SELECT id,username,name,role,must_change,active FROM users ORDER BY role,name').all() });
  }
  const resetMatch = p.match(/^\/api\/users\/(\d+)\/reset-password$/);
  if (resetMatch && req.method === 'POST') {
    if (u.role !== 'admin') return sendJson(res, 403, { error: 'Không có quyền' });
    const pw = genPassword(); const h = hashPassword(pw);
    db.prepare('UPDATE users SET pass_hash=?,salt=?,must_change=1 WHERE id=?').run(h.hash, h.salt, Number(resetMatch[1]));
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(Number(resetMatch[1]));
    audit(u.username, 'reset_password', `user#${resetMatch[1]}`);
    return sendJson(res, 200, { temp_password: pw });
  }

  // ---- live check ----
  if (p === '/api/check/export-ids') {
    if (u.role !== 'admin') return sendJson(res, 403, { error: 'Không có quyền' });
    const rows = db.prepare(
      `SELECT id,page_id,link_id,name FROM pages WHERE page_id<>'' OR link_id<>'' ORDER BY id`).all();
    return sendJson(res, 200, { count: rows.length, ids: rows.map((r) => r.page_id || r.link_id) });
  }
  const applyResults = (liveIds, dieIds, source, followers = {}) => {
    const find = db.prepare('SELECT id FROM pages WHERE page_id=? OR link_id=?');
    const upd = db.prepare(`UPDATE pages SET live_status=?,last_checked_at=datetime('now'),
      check_source=?,followers=COALESCE(?,followers) WHERE id=?`);
    const hist = db.prepare('INSERT INTO check_history(page_pk,checked_id,result,source) VALUES(?,?,?,?)');
    let live = 0, die = 0, changed = [];
    const apply = (ids, result) => {
      for (const raw of ids) {
        const id = String(raw).trim(); if (!id) continue;
        const row = find.get(id, id); if (!row) continue;
        const before = db.prepare('SELECT live_status,name,employee,bm,via FROM pages WHERE id=?').get(row.id);
        upd.run(result, source, followers[id] ?? null, row.id);
        hist.run(row.id, id, result, source);
        if (result === 'live') live++; else die++;
        if (before.live_status !== result) changed.push({ ...before, to: result });
      }
    };
    db.exec('BEGIN');
    try { apply(liveIds, 'live'); apply(dieIds, 'die'); db.exec('COMMIT'); }
    catch (e) { db.exec('ROLLBACK'); throw e; }
    return { live, die, changed };
  };
  if (p === '/api/check/import-result' && req.method === 'POST') {
    if (u.role !== 'admin') return sendJson(res, 403, { error: 'Không có quyền' });
    const body = await readBody(req);
    const parse = (v) => Array.isArray(v) ? v : esc(v).split(/[\s,;|]+/).filter(Boolean);
    const out = applyResults(parse(body.live), parse(body.die), 'dongvan-manual');
    audit(u.username, 'check_import', `live=${out.live} die=${out.die}`);
    return sendJson(res, 200, out);
  }
  if (p === '/api/check/run' && req.method === 'POST') {
    if (u.role !== 'admin') return sendJson(res, 403, { error: 'Không có quyền' });
    const body = await readBody(req);
    const source = body.source === 'graph' ? 'graph' : 'dongvan';
    let ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    if (!ids.length) {
      ids = db.prepare(`SELECT page_id,link_id FROM pages WHERE page_id<>'' OR link_id<>''
        ORDER BY COALESCE(last_checked_at,'') ASC LIMIT 500`).all()
        .map((r) => r.page_id || r.link_id);
    }
    try {
      const r = source === 'graph' ? await checkGraph(ids) : await checkDongvan(ids);
      const out = applyResults(r.live, r.die, r.source, r.followers || {});
      audit(u.username, 'check_run', `${source} live=${out.live} die=${out.die}`);
      return sendJson(res, 200, { ...out, checked: ids.length });
    } catch (e) {
      if (e.code === 'DONGVAN_NOT_CONFIGURED') {
        return sendJson(res, 501, { error: 'Dongvan chưa có endpoint API để gọi tự động. Dùng luồng: Xuất ID → dán vào dongvanfb.net/check_live_uid → nhập kết quả LIVE/DIE về đây. Khi có endpoint/token, điền DONGVAN_ENDPOINT trong .env của server.' });
      }
      if (e.code === 'GRAPH_NOT_CONFIGURED') {
        return sendJson(res, 501, { error: 'Chưa cấu hình GRAPH_API_TOKEN trong .env của server.' });
      }
      return sendJson(res, 502, { error: `Check thất bại: ${e.message}` });
    }
  }

  return sendJson(res, 404, { error: 'Không tìm thấy' });
}

// ---- static + server ----
const STATIC = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const server = http.createServer(async (req, res) => {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'");
  if (isSecure(req)) res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true, service: 'page-management' });
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    const file = STATIC[url.pathname];
    if (!file) { res.writeHead(404); return res.end('Not found'); }
    const fp = path.join(__dirname, 'public', file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)], 'cache-control': 'no-cache' });
    return res.end(fs.readFileSync(fp));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'Lỗi server' });
  }
});
server.listen(PORT, () => console.log(`Page Management System: http://localhost:${PORT}`));
