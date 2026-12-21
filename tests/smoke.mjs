// Smoke test: boots the real server against a TEMP data dir with a tiny
// synthetic seed (no real data), exercises auth/roles/bulk/CSV/check flows.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-system-test-'));
const PORT = 3217;
const base = `http://127.0.0.1:${PORT}`;
let passed = 0, failed = 0;
const check = (name, cond, extra = '') => {
  if (cond) { passed++; console.log(`ok - ${name}`); }
  else { failed++; console.error(`FAIL - ${name} ${extra}`); }
};

fs.writeFileSync(path.join(dataDir, 'seed.json'), JSON.stringify({
  employees: [
    { name: 'Nhân Viên A', username: 'nv-a' },
    { name: 'Nhân Viên B', username: 'nv-b' },
  ],
  bms: [{ name: 'BM Test', bm_id: '111', declared_pages: 10, status: 'HOẠT ĐỘNG' }],
  pages: [
    { page_id: '100000000000001', link_id: '', name: '=Formula Page', link: '', bm: 'BM Test', via: 'VIA_001', employee: 'Nhân Viên A', followers: 100, activity: 'HOẠT ĐỘNG', effectiveness: 'VIRAL', country: 'MỸ', cap_fb: 'ĐÃ CẤP' },
    { page_id: '100000000000002', link_id: '', name: 'Page Hai', link: '', bm: 'BM Test', via: 'VIA_002', employee: 'Nhân Viên A', followers: 50, activity: 'HOẠT ĐỘNG', effectiveness: 'CHƯA LÊN', country: 'Ý', cap_fb: '' },
    { page_id: '100000000000003', link_id: '', name: 'Page Ba', link: '', bm: 'BM Test', via: 'VIA_003', employee: 'Nhân Viên B', followers: 10, activity: 'DỪNG HOẠT ĐỘNG', effectiveness: 'FLOP', country: 'Ý', cap_fb: '' },
    { page_id: '', link_id: '615000000000004', name: 'Page Chưa Gắn', link: '', bm: '', via: '', employee: '', followers: null },
  ],
}));

const server = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir,
         ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'AdminTestPass123' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

async function req(p, { method = 'GET', body, cookie, csrf, headers = {} } = {}) {
  const res = await fetch(base + p, { method, redirect: 'manual',
    headers: { 'content-type': 'application/json',
               ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf': csrf } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* csv/html */ }
  return { status: res.status, json, text, headers: res.headers };
}
const cookieOf = (r) => (r.headers.get('set-cookie') || '').split(';')[0];

try {
  for (let i = 0; i < 50; i++) {
    try { const r = await req('/healthz'); if (r.status === 200) break; } catch { /* boot */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  let r = await req('/healthz');
  check('healthz', r.status === 200 && r.json.ok === true);
  r = await req('/');
  check('home page', r.status === 200 && r.text.includes('Quản trị Page'));
  r = await req('/api/dashboard');
  check('unauthenticated blocked', r.status === 401);

  r = await req('/api/login', { method: 'POST', body: { username: 'admin', password: 'wrong-password' } });
  check('wrong password rejected', r.status === 401);
  r = await req('/api/login', { method: 'POST', body: { username: 'khong-ton-tai', password: 'whatever123' } });
  check('unknown user rejected same way', r.status === 401);

  r = await req('/api/login', { method: 'POST', body: { username: 'admin', password: 'AdminTestPass123' } });
  check('admin login', r.status === 200 && r.json.user.must_change === true);
  const adminCookie = cookieOf(r); let adminCsrf = r.json.csrf;
  r = await req('/api/dashboard', { cookie: adminCookie });
  check('must change password gate', r.status === 403 && r.json.error === 'MUST_CHANGE_PASSWORD');
  r = await req('/api/change-password', { method: 'POST', cookie: adminCookie, csrf: adminCsrf,
    body: { current: 'AdminTestPass123', next: 'admin' } });
  check('password = username rejected', r.status === 400);
  r = await req('/api/change-password', { method: 'POST', cookie: adminCookie, csrf: adminCsrf,
    body: { current: 'AdminTestPass123', next: 'AdminNewPass1234' } });
  check('admin change password', r.status === 200);

  r = await req('/api/dashboard', { cookie: adminCookie });
  check('dashboard totals', r.json.totals.pages === 4 && r.json.totals.unassigned === 1);
  check('dashboard daily progress lists employees',
    Array.isArray(r.json.dailyProgress) && r.json.dailyProgress.length === 2 &&
    r.json.dailyProgress.every((x) => x.updated_today === 0));
  check('dashboard recent blocks', !!r.json.recent && Array.isArray(r.json.recent.audit));

  r = await req('/api/pages?sort=name&limit=10', { cookie: adminCookie });
  check('pages list + totalPages', r.json.total === 4 && r.json.totalPages === 1);
  const ids = r.json.rows.map((x) => x.id);
  r = await req('/api/pages?quick=unassigned', { cookie: adminCookie });
  check('quick filter unassigned', r.json.total === 1 && r.json.rows[0].name === 'Page Chưa Gắn');

  r = await req('/api/pages/bulk', { method: 'POST', cookie: adminCookie, csrf: adminCsrf,
    body: { ids: ids.slice(0, 2), fields: { activity: 'HOẠT ĐỘNG', cap_fb: 'ĐÃ CẤP' } } });
  check('admin bulk update', r.status === 200 && r.json.updated === 2);
  r = await req('/api/dashboard', { cookie: adminCookie });
  check('bulk counts as daily update', r.json.totals.updated_today === 2);

  r = await req('/api/pages', { method: 'POST', cookie: adminCookie, csrf: adminCsrf,
    body: { name: 'Page Mới', page_id: '100000000000009', bm: 'BM Test', via: 'VIA_009',
            employee: 'Nhân Viên B', followers: 5 } });
  check('admin add page', r.status === 201 && r.json.row.name === 'Page Mới');
  r = await req('/api/pages', { method: 'POST', cookie: adminCookie, csrf: adminCsrf,
    body: { name: 'Trùng ID', page_id: '100000000000009' } });
  check('duplicate page_id rejected', r.status === 409);

  r = await req('/api/check/import-result', { method: 'POST', cookie: adminCookie, csrf: adminCsrf,
    body: { live: '100000000000001', die: '100000000000002' } });
  check('import LIVE/DIE', r.status === 200 && r.json.live === 1 && r.json.die === 1);
  r = await req('/api/pages?quick=die', { cookie: adminCookie });
  check('quick filter die', r.json.total === 1);
  r = await req('/api/dashboard', { cookie: adminCookie });
  check('recent die + checks on dashboard',
    r.json.recent.recentDie.length === 1 && r.json.recent.checks.length === 2);

  r = await req('/api/pages/export.csv', { cookie: adminCookie });
  check('export csv', r.status === 200 && r.text.includes('Page Mới'));
  check('csv injection guard', r.text.includes(`"'=Formula Page"`));

  // Employee flow: password from generated initial-passwords in temp dir.
  const pwFile = fs.readFileSync(path.join(dataDir, 'initial-passwords.txt'), 'utf8');
  const empPw = pwFile.split('\n').find((l) => l.startsWith('nv-a\t')).split('\t')[1];
  r = await req('/api/login', { method: 'POST', body: { username: 'nv-a', password: empPw } });
  check('employee login', r.status === 200);
  const empCookie = cookieOf(r); const empCsrf = r.json.csrf;
  r = await req('/api/change-password', { method: 'POST', cookie: empCookie, csrf: empCsrf,
    body: { current: empPw, next: 'EmployeePass123' } });
  check('employee change password', r.status === 200);
  r = await req('/api/pages?limit=50', { cookie: empCookie });
  check('employee sees only own pages',
    r.json.total === 2 && r.json.rows.every((x) => x.employee === 'Nhân Viên A'));
  const ownIds = r.json.rows.map((x) => x.id);
  r = await req('/api/pages/export.csv', { cookie: empCookie });
  check('employee csv only own pages', r.text.includes('Page Hai') && !r.text.includes('Page Ba'));
  r = await req('/api/pages', { method: 'POST', cookie: empCookie, csrf: empCsrf,
    body: { name: 'Không Được Thêm' } });
  check('employee cannot add page', r.status === 403);
  r = await req('/api/pages/bulk', { method: 'POST', cookie: empCookie, csrf: empCsrf,
    body: { ids: [...ownIds, 99999], fields: { effectiveness: 'ĐANG LÊN', employee: 'Nhân Viên B' } } });
  check('employee bulk own pages only', r.status === 200 && r.json.updated === 2 && r.json.skipped === 1);
  r = await req('/api/pages?limit=50', { cookie: empCookie });
  check('employee bulk cannot reassign', r.json.total === 2);
  r = await req('/api/dashboard', { cookie: empCookie });
  check('employee dashboard own progress',
    r.json.dailyProgress.length === 1 && r.json.dailyProgress[0].updated_today === 2);
  r = await req('/api/users', { cookie: empCookie });
  check('employee blocked from users api', r.status === 404 || r.status === 403);
} catch (e) {
  failed++;
  console.error('FAIL - exception', e);
  console.error(serverLog);
} finally {
  server.kill('SIGTERM');
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
