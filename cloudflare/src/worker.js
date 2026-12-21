/**
 * Page Management System — Cloudflare Workers + D1 (free tier).
 * Same API contract as ../server.js so public/ frontend runs unchanged.
 * Auth: PBKDF2-SHA256 (50k iterations — Workers Free CPU limit is 10ms/req;
 * raise iterations if upgrading to Workers Paid), session token stored as
 * SHA-256 hash, HttpOnly Secure cookie, CSRF token, login rate-limit in D1.
 * "Today" for daily progress uses Asia/Ho_Chi_Minh (UTC+7) via SQL offset.
 */
import { INDEX_HTML, APP_JS, STYLE_CSS } from './assets.js';

const PBKDF2_ITER = 50000;
const TODAY = "date(last_daily_update_at,'+7 hours') = date('now','+7 hours')";
const NOT_TODAY = `(last_daily_update_at IS NULL OR NOT (${TODAY}))`;
const esc = (s) => String(s ?? '');
// D1 allows max 100 bound params per query: pass id lists as ONE JSON param
// and expand with json_each, so set-based updates work for thousands of rows.
const J = (arr) => JSON.stringify(arr);
const IN_JSON = 'IN (SELECT value FROM json_each(?))';
const MAX_BULK = 5000;

// ---------- crypto helpers (WebCrypto) ----------
const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => new Uint8Array(hex.match(/.{1,2}/g).map((h) => parseInt(h, 16)));
const randHex = (n) => toHex(crypto.getRandomValues(new Uint8Array(n)).buffer);
const genPassword = () => {
  const b = crypto.getRandomValues(new Uint8Array(9));
  return btoa(String.fromCharCode(...b)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '') + 'A1!';
};
async function pbkdf2(pw, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(saltHex), iterations: PBKDF2_ITER }, key, 256);
  return toHex(bits);
}
async function hashPassword(pw) {
  const salt = randHex(16);
  return { salt, hash: await pbkdf2(pw, salt) };
}
function timingSafeEq(a, b) {
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
async function verifyPassword(pw, salt, hash) {
  return timingSafeEq(await pbkdf2(pw, salt), hash);
}
const sha256Hex = async (s) => toHex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
// Dummy hash so login timing does not reveal whether a username exists.
let dummyPromise = null;
const dummyHash = () => (dummyPromise ??= hashPassword(randHex(18)));

// ---------- D1 helpers ----------
const all = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
const first = (db, sql, ...args) => db.prepare(sql).bind(...args).first();
const run = (db, sql, ...args) => db.prepare(sql).bind(...args).run();
async function batch(db, stmts) {
  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
}

const SCHEMA = `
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
  last_daily_update_at TEXT, last_daily_update_by TEXT DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')), updated_by TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_pages_employee ON pages(employee);
CREATE INDEX IF NOT EXISTS idx_pages_bm ON pages(bm);
CREATE INDEX IF NOT EXISTS idx_pages_via ON pages(via);
CREATE INDEX IF NOT EXISTS idx_pages_live ON pages(live_status);
CREATE INDEX IF NOT EXISTS idx_pages_pageid ON pages(page_id);
CREATE INDEX IF NOT EXISTS idx_pages_daily ON pages(last_daily_update_at);
CREATE TABLE IF NOT EXISTS check_history(
  id INTEGER PRIMARY KEY, page_pk INTEGER NOT NULL, checked_id TEXT NOT NULL,
  result TEXT NOT NULL, source TEXT NOT NULL, checked_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS audit_log(
  id INTEGER PRIMARY KEY, username TEXT NOT NULL, action TEXT NOT NULL,
  detail TEXT DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS daily_updates(
  id INTEGER PRIMARY KEY, page_pk INTEGER NOT NULL REFERENCES pages(id),
  username TEXT NOT NULL, employee TEXT DEFAULT '',
  update_date TEXT NOT NULL DEFAULT (date('now','+7 hours')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_daily_date ON daily_updates(update_date, employee);
CREATE INDEX IF NOT EXISTS idx_daily_page ON daily_updates(page_pk, update_date);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_pages_name ON pages(name);
CREATE INDEX IF NOT EXISTS idx_pages_linkid ON pages(link_id);
CREATE INDEX IF NOT EXISTS idx_pages_followers ON pages(followers DESC);
CREATE INDEX IF NOT EXISTS idx_check_time ON check_history(checked_at, result);
CREATE INDEX IF NOT EXISTS idx_check_page ON check_history(page_pk, checked_at);
CREATE TABLE IF NOT EXISTS login_attempts(
  key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, until INTEGER NOT NULL DEFAULT 0);
`;

let initPromise = null;
function init(env) {
  initPromise ??= (async () => {
    await env.DB.exec(SCHEMA.replaceAll('\n', ' '));
    // Create admin from secret on first run so the owner can log in and import seed.
    if (env.ADMIN_PASSWORD) {
      const admin = await first(env.DB, "SELECT id FROM users WHERE role='admin' LIMIT 1");
      if (!admin) {
        const h = await hashPassword(env.ADMIN_PASSWORD);
        await run(env.DB,
          'INSERT OR IGNORE INTO users(username,name,role,pass_hash,salt,must_change) VALUES(?,?,?,?,?,1)',
          (env.ADMIN_USERNAME || 'admin').toLowerCase(), 'Admin', 'admin', h.hash, h.salt);
      }
    }
  })();
  return initPromise;
}

const audit = (db, username, action, detail = '') =>
  run(db, 'INSERT INTO audit_log(username,action,detail) VALUES(?,?,?)',
    username, action, String(detail).slice(0, 300)).catch(() => {});

// Mark pages as updated today: 2 statements whatever the count. daily_updates
// keeps one row per page per VN day (fewer D1 row writes on repeated edits).
const markDailyStmts = (db, idsJson, username) => [
  db.prepare(`UPDATE pages SET last_daily_update_at=datetime('now'), last_daily_update_by=?
    WHERE id ${IN_JSON}`).bind(username, idsJson),
  db.prepare(`INSERT INTO daily_updates(page_pk,username,employee)
    SELECT p.id, ?, p.employee FROM pages p WHERE p.id ${IN_JSON}
    AND NOT EXISTS (SELECT 1 FROM daily_updates d WHERE d.page_pk=p.id
      AND d.update_date=date('now','+7 hours'))`).bind(username, idsJson),
];
const markDaily = (db, pageId, user) => db.batch(markDailyStmts(db, J([pageId]), user.username));

// ---------- http helpers ----------
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'",
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
};
function json(code, obj, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status: code,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
               ...SECURITY_HEADERS, ...extraHeaders },
  });
}
async function readBody(request, limit = 2_000_000) {
  const text = await request.text();
  if (text.length > limit) throw Object.assign(new Error('too large'), { status: 413 });
  try { return text ? JSON.parse(text) : {}; }
  catch { throw Object.assign(new Error('bad json'), { status: 400 }); }
}
function cookies(request) {
  const out = {};
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
async function currentUser(request, env) {
  const token = cookies(request).sid;
  if (!token) return null;
  const hash = await sha256Hex(token);
  const s = await first(env.DB, 'SELECT * FROM sessions WHERE token_hash=?', hash);
  if (!s || s.expires_at < Date.now()) return null;
  const u = await first(env.DB,
    'SELECT id,username,name,role,must_change,active FROM users WHERE id=?', s.user_id);
  if (!u || !u.active) return null;
  return { ...u, csrf: s.csrf, tokenHash: hash };
}

// ---------- seed import (one-time, SETUP_TOKEN guarded) ----------
async function importSeedData(env, seedData) {
  const db = env.DB;
  if (env.ADMIN_PASSWORD) {
    const admin = await first(db, "SELECT id FROM users WHERE role='admin' LIMIT 1");
    if (!admin) {
      const h = await hashPassword(env.ADMIN_PASSWORD);
      await run(db, 'INSERT OR IGNORE INTO users(username,name,role,pass_hash,salt,must_change) VALUES(?,?,?,?,?,1)',
        (env.ADMIN_USERNAME || 'admin').toLowerCase(), 'Admin', 'admin', h.hash, h.salt);
    }
  }
  const employees = (seedData.employees || []).filter((e) => e.username && e.name);
  const hashed = await Promise.all(employees.map(async (e) => {
    const pw = genPassword();
    return { e, pw, h: await hashPassword(pw) };
  }));
  const passwords = [];
  for (const { e, pw, h } of hashed) {
    const r = await run(db,
      'INSERT OR IGNORE INTO users(username,name,role,pass_hash,salt,must_change) VALUES(?,?,?,?,?,1)',
      String(e.username).toLowerCase(), e.name, 'employee', h.hash, h.salt);
    if (r.meta.changes) passwords.push({ username: e.username, name: e.name, temp_password: pw });
  }
  await batch(db, (seedData.bms || []).map((b) =>
    db.prepare('INSERT OR IGNORE INTO bms(name,bm_id,declared_pages,status) VALUES(?,?,?,?)')
      .bind(b.name, b.bm_id || '', b.declared_pages ?? null, b.status || '')));
  const insPage = `INSERT INTO pages(page_id,link_id,name,link,bm,via,holder,assigned_to,
    status,employee,followers,activity,effectiveness,country,post_form,post_method,post_time,
    state,note,received_date,cap_fb) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;
  const pageRows = (seedData.pages || []).filter((p) => p.name);
  await batch(db, pageRows.map((p) => db.prepare(insPage).bind(
    p.page_id || '', p.link_id || '', p.name, p.link || '', p.bm || '', p.via || '',
    p.holder || '', p.assigned_to || '', p.status || '', p.employee || '',
    p.followers ?? null, p.activity || '', p.effectiveness || '', p.country || '',
    p.post_form || '', p.post_method || '', p.post_time || '', p.state || '',
    String(p.note || '').slice(0, 500), p.received_date || '', p.cap_fb || '')));
  return { pages: pageRows.length, employees: passwords.length, passwords };
}

// ---------- live check ----------
// Set-based: 2 reads + 1 batch regardless of how many IDs (was 1 query per ID,
// which breaks D1 Free's per-request query limit on a full Dongvan import).
async function applyResults(db, liveIds, dieIds, source, followers = {}) {
  const clean = (ids) => [...new Set(ids.map((x) => String(x).trim()).filter(Boolean))];
  const L = clean(liveIds), D = clean(dieIds);
  const match = async (ids) => (ids.length ? all(db,
    `SELECT p.id,p.live_status,p.name,p.employee,p.bm,p.via,j.value cid
     FROM json_each(?) j JOIN pages p ON p.page_id=j.value OR p.link_id=j.value`, J(ids)) : []);
  const liveRows = await match(L), dieRows = await match(D);
  const byPage = new Map();
  for (const r of liveRows) byPage.set(r.id, { ...r, to: 'live' });
  for (const r of dieRows) byPage.set(r.id, { ...r, to: 'die' }); // DIE wins if listed twice
  const pagesTo = (to) => [...byPage.values()].filter((r) => r.to === to).map((r) => r.id);
  const lp = pagesTo('live'), dp = pagesTo('die');
  const stmts = [];
  for (const [ids, result] of [[lp, 'live'], [dp, 'die']]) {
    if (!ids.length) continue;
    const idsJson = J(ids);
    stmts.push(
      db.prepare(`UPDATE pages SET live_status=?,last_checked_at=datetime('now'),check_source=?
        WHERE id ${IN_JSON}`).bind(result, source, idsJson),
      db.prepare(`INSERT INTO check_history(page_pk,checked_id,result,source)
        SELECT id, COALESCE(NULLIF(page_id,''),link_id), ?, ? FROM pages WHERE id ${IN_JSON}`)
        .bind(result, source, idsJson));
  }
  for (const r of liveRows) {
    if (typeof followers[r.cid] === 'number') {
      stmts.push(db.prepare('UPDATE pages SET followers=? WHERE id=?').bind(followers[r.cid], r.id));
    }
  }
  if (stmts.length) await batch(db, stmts);
  const matched = new Set([...liveRows, ...dieRows].map((r) => r.cid));
  const unmatched = [...L, ...D].filter((id) => !matched.has(id));
  const changed = [...byPage.values()].filter((r) => r.live_status !== r.to);
  return { live: lp.length, die: dp.length, changed, unmatched };
}

async function checkGraph(env, ids) {
  const token = env.GRAPH_API_TOKEN || '';
  if (!token) throw Object.assign(new Error('GRAPH_NOT_CONFIGURED'), { code: 'GRAPH_NOT_CONFIGURED' });
  const live = [], die = [], followers = {};
  // Workers Free: 50 subrequests/invocation — cap Graph calls at 40.
  for (const id of ids.slice(0, 40)) {
    const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(id)}` +
      `?fields=id,name,followers_count,fan_count,is_published&access_token=${encodeURIComponent(token)}`;
    try {
      const res = await fetch(url);
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.id) {
        live.push(String(id));
        if (typeof data.followers_count === 'number') followers[id] = data.followers_count;
        else if (typeof data.fan_count === 'number') followers[id] = data.fan_count;
      } else die.push(String(id));
    } catch { /* network error: leave unknown, do not mark die */ }
  }
  return { live, die, followers, source: 'graph' };
}

// ---------- Telegram ----------
async function getSettings(db) {
  const rows = await all(db, "SELECT key,value FROM settings WHERE key LIKE 'telegram_%'");
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}
async function telegramConfig(env) {
  const st = await getSettings(env.DB);
  return {
    token: st.telegram_bot_token || env.TELEGRAM_BOT_TOKEN || '',
    chatId: st.telegram_chat_id || env.TELEGRAM_CHAT_ID || '',
    botUsername: st.telegram_bot_username || '',
    chatTitle: st.telegram_chat_title || '',
    fromSettings: !!st.telegram_bot_token,
  };
}
async function telegramApi(token, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.description || `Telegram HTTP ${res.status}`);
  }
  return data.result;
}
async function sendTelegram(env, text) {
  try {
    const cfg = await telegramConfig(env);
    if (!cfg.token || !cfg.chatId) return false;
    await telegramApi(cfg.token, 'sendMessage',
      { chat_id: cfg.chatId, text: String(text).slice(0, 4000) });
    return true;
  } catch { return false; } // never break the main request
}
const pageLine = (c) => `${c.to === 'die' ? '🔴 DIE' : '🟢 LIVE lại'}: ${c.name}` +
  `${c.employee ? ` · NV: ${c.employee}` : ''}${c.bm ? ` · BM: ${c.bm}` : ''}${c.via ? ` · ${c.via}` : ''}`;
async function notifyTelegram(env, changed, sourceLabel = '') {
  // Alert on live->die, die->live, and unknown->die (newly found dead).
  const relevant = changed.filter((c) => c.to === 'die' || c.live_status === 'die');
  if (!relevant.length) return;
  const lines = relevant.slice(0, 20).map(pageLine);
  if (relevant.length > 20) lines.push(`… và ${relevant.length - 20} page nữa`);
  await sendTelegram(env,
    `Cảnh báo trạng thái Page${sourceLabel ? ` (${sourceLabel})` : ''} — ${relevant.length} thay đổi:\n` +
    lines.join('\n'));
}
async function dailySummaryText(db) {
  const t = await first(db, `SELECT COUNT(*) pages,
    SUM(live_status='live') live, SUM(live_status='die') die,
    SUM(live_status='unknown') unknown_live, SUM(employee='') unassigned FROM pages`);
  // Pages that transitioned to DIE yesterday (VN): last check yesterday = die,
  // and the check before it was not die (or none).
  const dieNew = await first(db, `SELECT COUNT(DISTINCT c.page_pk) c FROM check_history c
    WHERE c.result='die' AND date(c.checked_at,'+7 hours') = date('now','+7 hours','-1 day')
    AND NOT EXISTS (SELECT 1 FROM check_history p WHERE p.page_pk=c.page_pk AND p.id<c.id
      AND p.result='die' AND date(p.checked_at,'+7 hours') >= date('now','+7 hours','-1 day'))`);
  const staff = await all(db, `SELECT u.name employee, COUNT(p.id) total,
      COALESCE(SUM(CASE WHEN p.id IS NOT NULL AND EXISTS (
        SELECT 1 FROM daily_updates d WHERE d.page_pk=p.id
        AND d.update_date = date('now','+7 hours','-1 day')) THEN 1 ELSE 0 END),0) updated_yesterday
    FROM users u LEFT JOIN pages p ON p.employee=u.name
    WHERE u.role='employee' AND u.active=1 GROUP BY u.id ORDER BY u.name`);
  const notDone = staff.filter((r) => r.total > r.updated_yesterday);
  const lines = [
    '☀️ Tóm tắt Page buổi sáng',
    `Tổng page: ${t.pages} · LIVE: ${t.live || 0} · DIE: ${t.die || 0} · Chưa check: ${t.unknown_live || 0}`,
    `DIE mới hôm qua: ${dieNew.c}`,
    `Page chưa gắn nhân viên: ${t.unassigned || 0}`,
  ];
  if (notDone.length) {
    lines.push(`Nhân viên chưa cập nhật đủ hôm qua (${notDone.length}):`);
    for (const r of notDone.slice(0, 30)) {
      lines.push(`- ${r.employee}: còn ${r.total - r.updated_yesterday}/${r.total} page`);
    }
    if (notDone.length > 30) lines.push(`… và ${notDone.length - 30} người nữa`);
  } else lines.push('✅ Tất cả nhân viên đã cập nhật đủ hôm qua.');
  return lines.join('\n');
}

// ---------- API ----------
async function api(request, env, url) {
  const db = env.DB;
  const p = url.pathname;
  const method = request.method;

  if (p === '/api/setup/import-seed' && method === 'POST') {
    const expected = env.SETUP_TOKEN || '';
    const given = request.headers.get('x-setup-token') || '';
    if (!(expected.length >= 16 && timingSafeEq(given, expected))) {
      return json(403, { error: 'SETUP_TOKEN không đúng hoặc chưa cấu hình' });
    }
    if ((await first(db, 'SELECT COUNT(*) c FROM pages')).c > 0) {
      return json(409, { error: 'Hệ thống đã có dữ liệu page, không nhập seed nữa' });
    }
    const body = await readBody(request, 20_000_000);
    if (!body || !Array.isArray(body.pages)) return json(400, { error: 'File seed không hợp lệ' });
    const out = await importSeedData(env, body);
    await audit(db, 'setup', 'import_seed', `pages=${out.pages} employees=${out.employees}`);
    return json(200, out);
  }

  if (p === '/api/login' && method === 'POST') {
    const body = await readBody(request);
    const username = esc(body.username).trim().toLowerCase();
    const ip = request.headers.get('cf-connecting-ip') || 'local';
    const key = `${ip}|${username}`;
    const att = await first(db, 'SELECT * FROM login_attempts WHERE key=?', key);
    if (att && att.until > Date.now()) {
      return json(429, { error: 'Đăng nhập sai quá nhiều lần, thử lại sau 15 phút' });
    }
    await run(db, 'DELETE FROM sessions WHERE expires_at < ?', Date.now());
    const u = await first(db, 'SELECT * FROM users WHERE username=? AND active=1', username);
    const dummy = await dummyHash();
    const ok = await verifyPassword(esc(body.password), u ? u.salt : dummy.salt,
      u ? u.pass_hash : dummy.hash) && !!u;
    if (!ok) {
      const count = (att?.count || 0) + 1;
      const lock = count >= 5;
      await run(db, `INSERT INTO login_attempts(key,count,until) VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET count=excluded.count, until=excluded.until`,
        key, lock ? 0 : count, lock ? Date.now() + 15 * 60 * 1000 : 0);
      await audit(db, username || '?', 'login_failed');
      return json(401, { error: 'Sai username hoặc mật khẩu' });
    }
    await run(db, 'DELETE FROM login_attempts WHERE key=?', key);
    const token = randHex(32), csrf = randHex(24);
    await run(db, 'INSERT INTO sessions(token_hash,user_id,csrf,expires_at) VALUES(?,?,?,?)',
      await sha256Hex(token), u.id, csrf, Date.now() + 7 * 24 * 3600 * 1000);
    await audit(db, u.username, 'login');
    return json(200,
      { user: { username: u.username, name: u.name, role: u.role, must_change: !!u.must_change }, csrf },
      { 'set-cookie': `sid=${token}; HttpOnly; Path=/; SameSite=Lax; Secure; Max-Age=${7 * 24 * 3600}` });
  }

  const u = await currentUser(request, env);
  if (!u) return json(401, { error: 'Chưa đăng nhập' });
  if (method !== 'GET' && request.headers.get('x-csrf') !== u.csrf) {
    return json(403, { error: 'CSRF token không hợp lệ' });
  }
  if (u.must_change && !['/api/me', '/api/change-password', '/api/logout'].includes(p)) {
    return json(403, { error: 'MUST_CHANGE_PASSWORD' });
  }

  if (p === '/api/me') {
    return json(200, { user: { username: u.username, name: u.name, role: u.role, must_change: !!u.must_change }, csrf: u.csrf });
  }
  if (p === '/api/logout' && method === 'POST') {
    await run(db, 'DELETE FROM sessions WHERE token_hash=?', u.tokenHash);
    return json(200, { ok: true },
      { 'set-cookie': 'sid=; HttpOnly; Path=/; SameSite=Lax; Secure; Max-Age=0' });
  }
  if (p === '/api/change-password' && method === 'POST') {
    const body = await readBody(request);
    const row = await first(db, 'SELECT * FROM users WHERE id=?', u.id);
    if (!await verifyPassword(esc(body.current), row.salt, row.pass_hash)) {
      return json(400, { error: 'Mật khẩu hiện tại không đúng' });
    }
    const next = esc(body.next);
    if (next.length < 10) return json(400, { error: 'Mật khẩu mới tối thiểu 10 ký tự' });
    if (next.toLowerCase() === u.username.toLowerCase()) {
      return json(400, { error: 'Mật khẩu mới không được trùng username' });
    }
    const h = await hashPassword(next);
    await batch(db, [
      db.prepare('UPDATE users SET pass_hash=?,salt=?,must_change=0 WHERE id=?').bind(h.hash, h.salt, u.id),
      db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').bind(u.id, u.tokenHash),
    ]);
    await audit(db, u.username, 'change_password');
    return json(200, { ok: true });
  }

  if (p === '/api/dashboard') {
    const scope = u.role === 'admin' ? '' : 'WHERE employee=?';
    const args = u.role === 'admin' ? [] : [u.name];
    const totals = await first(db, `SELECT COUNT(*) pages, COALESCE(SUM(followers),0) followers,
      SUM(employee<>'') assigned_employee, SUM(employee='') unassigned, SUM(cap_fb LIKE '%ĐÃ CẤP%') cap_fb,
      SUM(live_status='live') live, SUM(live_status='die') die, SUM(live_status='unknown') unknown_live,
      SUM(activity LIKE '%HOẠT ĐỘNG%' AND activity NOT LIKE '%DỪNG%') active,
      SUM(${TODAY}) updated_today FROM pages ${scope}`, ...args);
    totals.updated_today = totals.updated_today || 0;
    totals.not_updated_today = (totals.pages || 0) - totals.updated_today;
    const byBm = await all(db, `SELECT bm, COUNT(*) pages, COALESCE(SUM(followers),0) followers,
      SUM(live_status='die') die FROM pages ${scope} GROUP BY bm ORDER BY pages DESC`, ...args);
    const byEmployee = u.role === 'admin' ? await all(db,
      `SELECT employee, COUNT(*) pages, COALESCE(SUM(followers),0) followers,
       SUM(live_status='die') die FROM pages WHERE employee<>'' GROUP BY employee ORDER BY pages DESC`) : [];
    const byEffect = await all(db,
      `SELECT effectiveness k, COUNT(*) c FROM pages ${scope} GROUP BY effectiveness`, ...args);
    const bms = await all(db, 'SELECT * FROM bms ORDER BY declared_pages DESC');
    const progressSql = `SELECT u.name employee, u.username, COUNT(p.id) total,
        COALESCE(SUM(CASE WHEN p.id IS NOT NULL AND ${TODAY.replaceAll('last_daily_update_at', 'p.last_daily_update_at')} THEN 1 ELSE 0 END),0) updated_today
      FROM users u LEFT JOIN pages p ON p.employee = u.name
      WHERE u.role='employee' AND u.active=1 ${u.role === 'admin' ? '' : 'AND u.id=?'}
      GROUP BY u.id ORDER BY updated_today ASC, total DESC`;
    const dailyProgress = (u.role === 'admin'
      ? await all(db, progressSql) : await all(db, progressSql, u.id))
      .map((r) => ({ ...r, remaining: r.total - r.updated_today,
                     percent: r.total ? Math.round((r.updated_today / r.total) * 100) : 100 }));
    const recent = u.role === 'admin' ? {
      audit: await all(db, 'SELECT username,action,detail,created_at FROM audit_log ORDER BY id DESC LIMIT 20'),
      checks: await all(db, `SELECT c.checked_id,c.result,c.source,c.checked_at,p.name,p.employee,p.bm
        FROM check_history c LEFT JOIN pages p ON p.id=c.page_pk ORDER BY c.id DESC LIMIT 20`),
      recentDie: await all(db, `SELECT id,name,page_id,link_id,bm,via,employee,followers,last_checked_at,check_source
        FROM pages WHERE live_status='die' ORDER BY last_checked_at DESC LIMIT 20`),
    } : { audit: [], checks: [], recentDie: [] };
    return json(200, { totals, byBm, byEmployee, byEffect, bms, dailyProgress, recent });
  }

  if (p === '/api/filters') {
    // Employees only see values from their own pages.
    const own = u.role === 'admin' ? '' : 'AND employee=?';
    const ownArgs = u.role === 'admin' ? [] : [u.name];
    const distinct = async (col) => (await all(db,
      `SELECT DISTINCT ${col} v FROM pages WHERE ${col}<>'' ${own} ORDER BY v`, ...ownArgs)).map((r) => r.v);
    return json(200, {
      bm: await distinct('bm'), via: await distinct('via'), employee: await distinct('employee'),
      status: await distinct('status'), activity: await distinct('activity'),
      effectiveness: await distinct('effectiveness'), country: await distinct('country'),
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
    else if (quick === 'not_updated_today') where.push(NOT_TODAY);
    else if (quick === 'updated_today') where.push(`(${TODAY})`);
    return { w: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
  };
  const SORTS = {
    followers: 'followers DESC, name ASC', name: 'name ASC',
    updated: 'COALESCE(last_daily_update_at, updated_at) DESC, name ASC',
    followers_asc: 'followers ASC, name ASC',
  };

  if (p === '/api/pages/export.csv' && method === 'GET') {
    const { w, args } = pageFilter(url.searchParams);
    const sort = SORTS[url.searchParams.get('sort')] || SORTS.followers;
    const rows = await all(db, `SELECT * FROM pages ${w} ORDER BY ${sort} LIMIT 20000`, ...args);
    const cols = ['id','name','page_id','link_id','link','bm','via','employee','followers',
      'activity','effectiveness','country','cap_fb','live_status','last_checked_at',
      'last_daily_update_at','last_daily_update_by','status','note'];
    const csvCell = (v) => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return `"${s.replaceAll('"', '""')}"`;
    };
    const csv = '\uFEFF' + [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n');
    await audit(db, u.username, 'export_csv', `${rows.length} rows`);
    return new Response(csv, { headers: { 'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="pages.csv"', 'cache-control': 'no-store',
      ...SECURITY_HEADERS } });
  }

  if (p === '/api/pages' && method === 'GET') {
    const q = url.searchParams;
    const { w, args } = pageFilter(q);
    const total = (await first(db, `SELECT COUNT(*) c FROM pages ${w}`, ...args)).c;
    const limit = Math.min(200, Math.max(10, Number(q.get('limit') || 50)));
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, Number(q.get('page') || 1)));
    const sort = SORTS[q.get('sort')] || SORTS.followers;
    const rows = await all(db, `SELECT * FROM pages ${w} ORDER BY ${sort} LIMIT ? OFFSET ?`,
      ...args, limit, (page - 1) * limit);
    return json(200, { total, page, limit, totalPages, rows });
  }

  if (p === '/api/pages' && method === 'POST') {
    if (u.role !== 'admin') return json(403, { error: 'Chỉ admin được thêm page' });
    const body = await readBody(request);
    const name = esc(body.name).trim();
    if (!name) return json(400, { error: 'Thiếu tên page' });
    const pageId = esc(body.page_id).trim(), linkId = esc(body.link_id).trim();
    if (pageId && await first(db, 'SELECT id FROM pages WHERE page_id=?', pageId)) {
      return json(409, { error: 'Page ID đã tồn tại trong hệ thống' });
    }
    const info = await run(db, `INSERT INTO pages(page_id,link_id,name,link,bm,via,employee,followers,
      activity,effectiveness,country,cap_fb,note,status,updated_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      pageId, linkId, name.slice(0, 300), esc(body.link).slice(0, 500),
      esc(body.bm).slice(0, 200), esc(body.via).slice(0, 100), esc(body.employee).slice(0, 200),
      body.followers === '' || body.followers == null ? null : Number(body.followers),
      esc(body.activity).slice(0, 100), esc(body.effectiveness).slice(0, 100),
      esc(body.country).slice(0, 100), esc(body.cap_fb).slice(0, 100),
      esc(body.note).slice(0, 500), esc(body.status).slice(0, 100), u.username);
    const id = info.meta.last_row_id;
    await markDaily(db, id, u);
    await audit(db, u.username, 'add_page', `#${id} ${name}`);
    return json(201, { ok: true, row: await first(db, 'SELECT * FROM pages WHERE id=?', id) });
  }

  // Paste a list (Page ID / link / exact page name, one per line) -> page row ids.
  if (p === '/api/pages/resolve' && method === 'POST') {
    const body = await readBody(request);
    const lines = [...new Set(esc(body.text).split(/\r?\n/).map((s) => s.trim()).filter(Boolean))]
      .slice(0, MAX_BULK);
    const fbIds = [], names = [], keyOf = new Map();
    for (const l of lines) {
      const m = l.match(/\d{8,}/g);
      const k = m ? m[m.length - 1] : l;
      (m ? fbIds : names).push(k); keyOf.set(l, k);
    }
    const own = u.role === 'admin' ? '' : 'WHERE p.employee=?';
    const ownArgs = u.role === 'admin' ? [] : [u.name];
    const rows = [
      ...(fbIds.length ? await all(db, `SELECT p.id, j.value k FROM json_each(?) j
        JOIN pages p ON p.page_id=j.value OR p.link_id=j.value ${own}`, J(fbIds), ...ownArgs) : []),
      ...(names.length ? await all(db, `SELECT p.id, j.value k FROM json_each(?) j
        JOIN pages p ON p.name=j.value ${own}`, J(names), ...ownArgs) : []),
    ];
    const found = new Set(rows.map((r) => r.k));
    const unmatched = lines.filter((l) => !found.has(keyOf.get(l)));
    return json(200, { ids: [...new Set(rows.map((r) => r.id))], lines: lines.length,
      unmatched_count: unmatched.length, unmatched: unmatched.slice(0, 50) });
  }

  // Bulk update by explicit ids OR by the current list filter (no 100-row cap).
  if (p === '/api/pages/bulk' && method === 'POST') {
    const body = await readBody(request);
    const fields = body.fields && typeof body.fields === 'object' ? body.fields : {};
    const allowed = u.role === 'admin'
      ? ['activity', 'effectiveness', 'cap_fb', 'employee', 'via', 'bm']
      : ['activity', 'effectiveness', 'cap_fb'];
    const sets = [], args = [];
    for (const k of allowed) {
      const v = esc(fields[k]).trim();
      if (k in fields && v !== '') { sets.push(`${k}=?`); args.push(v.slice(0, 200)); }
    }
    if (!sets.length && !body.mark_only) return json(400, { error: 'Chưa chọn nội dung cập nhật' });
    const emp = u.role === 'admin' ? esc(fields.employee).trim() : '';
    if (emp && !await first(db,
      "SELECT 1 FROM users WHERE name=? AND role='employee' AND active=1", emp)) {
      return json(400, { error: `Không có nhân viên tên "${emp}". Chọn đúng tên trong danh sách gợi ý.` });
    }
    let targets, requested;
    if (body.filter && typeof body.filter === 'object') {
      const { w, args: fa } = pageFilter(new URLSearchParams(
        Object.entries(body.filter).map(([k, v]) => [k, esc(v)])));
      targets = (await all(db, `SELECT id FROM pages ${w}`, ...fa)).map((r) => r.id);
      requested = targets.length;
    } else {
      const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [])
        .map(Number).filter((n) => Number.isInteger(n) && n > 0))];
      if (!ids.length) return json(400, { error: 'Chưa chọn page nào' });
      if (ids.length > MAX_BULK) return json(400, { error: `Tối đa ${MAX_BULK} page mỗi lần` });
      const own = u.role === 'admin' ? '' : 'AND employee=?';
      targets = (await all(db, `SELECT id FROM pages WHERE id ${IN_JSON} ${own}`,
        J(ids), ...(u.role === 'admin' ? [] : [u.name]))).map((r) => r.id);
      requested = ids.length;
    }
    if (targets.length) {
      const idsJson = J(targets);
      const stmts = [];
      if (sets.length) {
        stmts.push(db.prepare(`UPDATE pages SET ${sets.join(',')},updated_at=datetime('now'),updated_by=?
          WHERE id ${IN_JSON}`).bind(...args, u.username, idsJson));
      }
      stmts.push(...markDailyStmts(db, idsJson, u.username));
      await db.batch(stmts); // one round trip, atomic
    }
    await audit(db, u.username, body.mark_only && !sets.length ? 'bulk_mark_updated' : 'bulk_update',
      `${targets.length} pages${sets.length ? `: ${sets.map((s) => s.split('=')[0]).join(',')}` : ''}`);
    return json(200, { ok: true, updated: targets.length, skipped: requested - targets.length });
  }

  const pageMatch = p.match(/^\/api\/pages\/(\d+)$/);
  if (pageMatch && method === 'PATCH') {
    const id = Number(pageMatch[1]);
    const row = await first(db, 'SELECT * FROM pages WHERE id=?', id);
    if (!row) return json(404, { error: 'Không thấy page' });
    if (u.role !== 'admin' && row.employee !== u.name) return json(403, { error: 'Page không thuộc về bạn' });
    const body = await readBody(request);
    if ('followers' in body && body.followers !== '' && body.followers != null &&
        !(Number.isInteger(Number(body.followers)) && Number(body.followers) >= 0)) {
      return json(400, { error: 'Followers phải là số nguyên ≥ 0' });
    }
    const allowed = u.role === 'admin'
      ? ['name','bm','via','employee','status','activity','effectiveness','country','cap_fb','note','followers','post_form','post_method','post_time']
      : ['activity','effectiveness','note','cap_fb','followers'];
    const sets = [], args = [];
    for (const k of allowed) {
      if (k in body) { sets.push(`${k}=?`); args.push(k === 'followers' ? (body[k] === '' ? null : Number(body[k])) : esc(body[k]).slice(0, 500)); }
    }
    if (!sets.length) return json(400, { error: 'Không có trường nào để cập nhật' });
    sets.push("updated_at=datetime('now')", 'updated_by=?'); args.push(u.username, id);
    await run(db, `UPDATE pages SET ${sets.join(',')} WHERE id=?`, ...args);
    await markDaily(db, id, u);
    await audit(db, u.username, 'update_page', `#${id} ${row.name}`);
    return json(200, { ok: true, row: await first(db, 'SELECT * FROM pages WHERE id=?', id) });
  }

  if (p === '/api/users') {
    if (u.role !== 'admin') return json(403, { error: 'Chỉ admin được xem danh sách nhân viên' });
    return json(200, { rows: await all(db,
      'SELECT id,username,name,role,must_change,active FROM users ORDER BY role,name') });
  }
  const resetMatch = p.match(/^\/api\/users\/(\d+)\/reset-password$/);
  if (resetMatch && method === 'POST') {
    if (u.role !== 'admin') return json(403, { error: 'Không có quyền' });
    const pw = genPassword(); const h = await hashPassword(pw);
    await batch(db, [
      db.prepare('UPDATE users SET pass_hash=?,salt=?,must_change=1 WHERE id=?')
        .bind(h.hash, h.salt, Number(resetMatch[1])),
      db.prepare('DELETE FROM sessions WHERE user_id=?').bind(Number(resetMatch[1])),
    ]);
    await audit(db, u.username, 'reset_password', `user#${resetMatch[1]}`);
    return json(200, { temp_password: pw });
  }

  // ---- Telegram (admin only) ----
  if (p.startsWith('/api/telegram/')) {
    if (u.role !== 'admin') return json(403, { error: 'Chỉ admin được quản lý Telegram' });
    const statusOut = async () => {
      const cfg = await telegramConfig(env);
      return { connected: !!cfg.token, bot_username: cfg.botUsername || null,
               has_chat_id: !!cfg.chatId, chat_title: cfg.chatTitle || null };
    };
    if (p === '/api/telegram/status' && method === 'GET') return json(200, await statusOut());
    if (p === '/api/telegram/connect' && method === 'POST') {
      const body = await readBody(request);
      const token = esc(body.token).trim();
      if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
        return json(400, { error: 'Token bot không đúng định dạng (dạng 123456:ABC...)' });
      }
      let me;
      try { me = await telegramApi(token, 'getMe'); }
      catch (e) { return json(400, { error: `Telegram từ chối token: ${e.message}` }); }
      await batch(db, [
        db.prepare("INSERT INTO settings(key,value) VALUES('telegram_bot_token',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(token),
        db.prepare("INSERT INTO settings(key,value) VALUES('telegram_bot_username',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(me.username || ''),
      ]);
      await audit(db, u.username, 'telegram_connect', `@${me.username || ''}`);
      return json(200, await statusOut());
    }
    if (p === '/api/telegram/discover-chat' && method === 'POST') {
      const cfg = await telegramConfig(env);
      if (!cfg.token) return json(400, { error: 'Chưa kết nối bot, dán token trước' });
      let updates;
      try { updates = await telegramApi(cfg.token, 'getUpdates', { limit: 50 }); }
      catch (e) { return json(502, { error: `Không lấy được tin nhắn từ Telegram: ${e.message}` }); }
      const msgs = (updates || []).map((x) => x.message || x.channel_post).filter((m) => m && m.chat);
      const pick = [...msgs].reverse().find((m) => esc(m.text).startsWith('/start')) || msgs[msgs.length - 1];
      if (!pick) {
        return json(400, { error: 'Chưa thấy ai nhắn cho bot. Hãy mở Telegram, nhắn /start cho bot rồi bấm lại.' });
      }
      const title = pick.chat.title || [pick.chat.first_name, pick.chat.last_name].filter(Boolean).join(' ') ||
        pick.chat.username || String(pick.chat.id);
      await batch(db, [
        db.prepare("INSERT INTO settings(key,value) VALUES('telegram_chat_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(pick.chat.id)),
        db.prepare("INSERT INTO settings(key,value) VALUES('telegram_chat_title',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(title),
      ]);
      await audit(db, u.username, 'telegram_discover_chat', title);
      return json(200, await statusOut());
    }
    if (p === '/api/telegram/test' && method === 'POST') {
      const cfg = await telegramConfig(env);
      if (!cfg.token) return json(400, { error: 'Chưa kết nối bot' });
      if (!cfg.chatId) return json(400, { error: 'Chưa có chat_id, nhắn /start cho bot rồi bấm Lấy chat_id' });
      try {
        await telegramApi(cfg.token, 'sendMessage',
          { chat_id: cfg.chatId, text: '✅ Tin thử từ hệ thống Quản trị Page. Kết nối Telegram hoạt động.' });
      } catch (e) { return json(502, { error: `Gửi tin thử thất bại: ${e.message}` }); }
      await audit(db, u.username, 'telegram_test');
      return json(200, { ok: true });
    }
    if (p === '/api/telegram/disconnect' && method === 'POST') {
      await run(db, "DELETE FROM settings WHERE key LIKE 'telegram_%'");
      await audit(db, u.username, 'telegram_disconnect');
      return json(200, await statusOut());
    }
    return json(404, { error: 'Không tìm thấy' });
  }

  // ---- live check ----
  if (p === '/api/check/export-ids') {
    if (u.role !== 'admin') return json(403, { error: 'Không có quyền' });
    const rows = await all(db,
      `SELECT id,page_id,link_id,name FROM pages WHERE page_id<>'' OR link_id<>'' ORDER BY id`);
    return json(200, { count: rows.length, ids: rows.map((r) => r.page_id || r.link_id) });
  }
  if ((p === '/api/check/import-result' || p === '/api/check/import') && method === 'POST') {
    if (u.role !== 'admin') return json(403, { error: 'Không có quyền' });
    const body = await readBody(request, 5_000_000);
    const parse = (v) => Array.isArray(v) ? v : esc(v).split(/[\s,;|]+/).filter(Boolean);
    const out = await applyResults(db, parse(body.live), parse(body.die), 'dongvan-manual');
    await audit(db, u.username, 'check_import', `live=${out.live} die=${out.die}`);
    await notifyTelegram(env, out.changed, 'Dongvan');
    return json(200, { live: out.live, die: out.die, changed: out.changed.length,
      unmatched_count: out.unmatched.length, unmatched: out.unmatched.slice(0, 50) });
  }
  if ((p === '/api/check/run' || p === '/api/check/graph') && method === 'POST') {
    if (u.role !== 'admin') return json(403, { error: 'Không có quyền' });
    const body = await readBody(request);
    const source = p.endsWith('/graph') ? 'graph' : (body.source === 'graph' ? 'graph' : 'dongvan');
    if (source !== 'graph') {
      return json(501, { error: 'Dongvan chưa có endpoint API để gọi tự động. Dùng luồng: Xuất ID → dán vào dongvanfb.net/check_live_uid → nhập kết quả LIVE/DIE về đây.' });
    }
    let ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    if (!ids.length) {
      ids = (await all(db, `SELECT page_id,link_id FROM pages WHERE page_id<>'' OR link_id<>''
        ORDER BY COALESCE(last_checked_at,'') ASC LIMIT 40`)).map((r) => r.page_id || r.link_id);
    }
    try {
      const r = await checkGraph(env, ids);
      const out = await applyResults(db, r.live, r.die, r.source, r.followers);
      await audit(db, u.username, 'check_run', `graph live=${out.live} die=${out.die}`);
      await notifyTelegram(env, out.changed, 'Graph API');
      return json(200, { live: out.live, die: out.die, changed: out.changed.length,
        checked: Math.min(ids.length, 40) });
    } catch (e) {
      if (e.code === 'GRAPH_NOT_CONFIGURED') {
        return json(501, { error: 'Chưa cấu hình GRAPH_API_TOKEN (wrangler secret put GRAPH_API_TOKEN).' });
      }
      return json(502, { error: `Check thất bại: ${e.message}` });
    }
  }

  return json(404, { error: 'Không tìm thấy' });
}

// ---------- entry ----------
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      await init(env);
      if (url.pathname === '/healthz') return json(200, { ok: true, service: 'page-management' });
      if (url.pathname.startsWith('/api/')) return await api(request, env, url);
      const staticFiles = {
        '/': [INDEX_HTML, 'text/html; charset=utf-8'],
        '/index.html': [INDEX_HTML, 'text/html; charset=utf-8'],
        '/app.js': [APP_JS, 'text/javascript; charset=utf-8'],
        '/style.css': [STYLE_CSS, 'text/css; charset=utf-8'],
      };
      const file = staticFiles[url.pathname];
      if (!file) return new Response('Not found', { status: 404, headers: SECURITY_HEADERS });
      return new Response(file[0], { headers: { 'content-type': file[1], 'cache-control': 'no-cache', ...SECURITY_HEADERS } });
    } catch (e) {
      console.error(e);
      return json(e.status || 500, { error: e.status ? e.message : 'Lỗi server' });
    }
  },

  // Crons: "*/30 * * * *" Graph check; "0 1 * * *" = 08:00 Asia/Ho_Chi_Minh summary.
  async scheduled(event, env, ctx) {
    await init(env);
    if (event.cron === '0 1 * * *') {
      await sendTelegram(env, await dailySummaryText(env.DB));
      await audit(env.DB, 'cron', 'telegram_daily_summary');
      return;
    }
    if (!env.GRAPH_API_TOKEN) return; // no-op until token is configured
    const rows = await all(env.DB, `SELECT page_id,link_id FROM pages
      WHERE page_id<>'' OR link_id<>''
      ORDER BY COALESCE(last_checked_at,'') ASC LIMIT 40`);
    if (!rows.length) return;
    const r = await checkGraph(env, rows.map((x) => x.page_id || x.link_id));
    const out = await applyResults(env.DB, r.live, r.die, 'graph-cron', r.followers);
    await audit(env.DB, 'cron', 'check_run', `graph live=${out.live} die=${out.die}`);
    await notifyTelegram(env, out.changed, 'Graph API tự động');
  },
};
