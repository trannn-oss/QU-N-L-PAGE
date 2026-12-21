// Test Worker bằng node thuần: mock D1 trên node:sqlite.
// Chạy: node tests/worker.test.mjs
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';

function mockD1() {
  const db = new DatabaseSync(':memory:');
  const wrap = (stmt, args) => ({
    bind: (...a) => wrap(stmt, a),
    all: async () => ({ results: stmt.all(...args) }),
    first: async () => stmt.get(...args) ?? null,
    run: async () => {
      const r = stmt.run(...args);
      return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    _stmt: stmt, _args: args,
  });
  return {
    prepare: (sql) => wrap(db.prepare(sql), []),
    batch: async (stmts) => {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    exec: async (sql) => { db.exec(sql); return { count: 1 }; },
  };
}

const env = {
  DB: mockD1(),
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD: 'AdminPass123!',
  SETUP_TOKEN: 'setup-token-1234567890',
};
let pass = 0, fail = 0;
const check = (name, cond) => {
  if (cond) { pass++; console.log('ok -', name); }
  else { fail++; console.log('FAIL -', name); }
};
async function call(path, { method = 'GET', body, cookie, csrf, headers = {} } = {}) {
  const res = await worker.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json',
      ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf': csrf } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, {});
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  const setCookie = res.headers.get('set-cookie') || '';
  return { status: res.status, data, text, cookie: setCookie.split(';')[0] };
}
const seed = {
  employees: [{ name: 'Nhân Viên A', username: 'nv-a' }, { name: 'Nhân Viên B', username: 'nv-b' }],
  bms: [{ name: 'BM Test', declared_pages: 10, status: '' }],
  pages: [
    { page_id: '100000000000001', name: '=Formula Page', bm: 'BM Test', via: 'VIA_001', employee: 'Nhân Viên A', followers: 100, activity: 'HOẠT ĐỘNG', effectiveness: 'VIRAL', country: 'MỸ', cap_fb: 'ĐÃ CẤP' },
    { page_id: '100000000000002', name: 'Page Hai', bm: 'BM Test', via: 'VIA_002', employee: 'Nhân Viên A', followers: 50, activity: 'HOẠT ĐỘNG', effectiveness: 'CHƯA LÊN', country: 'Ý' },
    { page_id: '100000000000003', name: 'Page Ba', bm: 'BM Test', via: 'VIA_003', employee: 'Nhân Viên B', followers: 10, activity: 'DỪNG HOẠT ĐỘNG', effectiveness: 'FLOP', country: 'Ý' },
    { link_id: '615000000000004', name: 'Page Chưa Gắn', followers: null },
  ],
};

// healthz + static
let r = await call('/healthz');
check('healthz', r.status === 200 && r.data.ok === true);
r = await call('/');
check('index html served', r.status === 200 && r.text.includes('<html'));
r = await call('/app.js');
check('app.js served', r.status === 200 && r.text.includes('/api/dashboard'));

// setup import: wrong token, then ok, then blocked
r = await call('/api/setup/import-seed', { method: 'POST', body: seed, headers: { 'x-setup-token': 'wrong' } });
check('setup wrong token 403', r.status === 403);
r = await call('/api/setup/import-seed', { method: 'POST', body: seed, headers: { 'x-setup-token': env.SETUP_TOKEN } });
check('setup import seed', r.status === 200 && r.data.pages === 4 && r.data.employees === 2);
const empPw = Object.fromEntries(r.data.passwords.map((x) => [x.username, x.temp_password]));
r = await call('/api/setup/import-seed', { method: 'POST', body: seed, headers: { 'x-setup-token': env.SETUP_TOKEN } });
check('setup import second time 409', r.status === 409);

// admin login: wrong, unknown user, correct, forced change
r = await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'sai' } });
check('login wrong password 401', r.status === 401);
r = await call('/api/login', { method: 'POST', body: { username: 'khong-ton-tai', password: 'x' } });
check('login unknown user 401', r.status === 401);
r = await call('/api/login', { method: 'POST', body: { username: 'admin', password: env.ADMIN_PASSWORD } });
check('admin login + must_change', r.status === 200 && r.data.user.must_change === true);
let admin = { cookie: r.cookie, csrf: r.data.csrf };
r = await call('/api/dashboard', admin);
check('must_change blocks dashboard', r.status === 403 && r.data.error === 'MUST_CHANGE_PASSWORD');
r = await call('/api/change-password', { ...admin, method: 'POST', body: { current: env.ADMIN_PASSWORD, next: 'admin' } });
check('password = username rejected', r.status === 400);
r = await call('/api/change-password', { ...admin, method: 'POST', body: { current: env.ADMIN_PASSWORD, next: 'AdminNewPass123' } });
check('admin change password', r.status === 200);

// dashboard + pages + filters
r = await call('/api/dashboard', admin);
check('dashboard totals', r.status === 200 && r.data.totals.pages === 4 && r.data.dailyProgress.length === 2);
r = await call('/api/pages?limit=50', admin);
check('admin sees all pages', r.data.total === 4);
const pageA = r.data.rows.find((x) => x.employee === 'Nhân Viên A');
r = await call('/api/filters', admin);
check('filters', r.data.bm.includes('BM Test'));

// add page + duplicate
r = await call('/api/pages', { ...admin, method: 'POST', body: { name: 'Page Mới', page_id: '100000000000009', employee: 'Nhân Viên B' } });
check('admin add page', r.status === 201);
r = await call('/api/pages', { ...admin, method: 'POST', body: { name: 'Trùng', page_id: '100000000000009' } });
check('duplicate page_id 409', r.status === 409);

// bulk + csv + check import
r = await call('/api/pages/bulk', { ...admin, method: 'POST', body: { ids: [pageA.id], fields: { effectiveness: 'VIRAL' } } });
check('admin bulk update', r.status === 200 && r.data.updated === 1);
r = await call('/api/pages/export.csv', admin);
check('csv export + injection guard', r.status === 200 && r.text.includes(`"'=Formula Page"`));
r = await call('/api/check/import-result', { ...admin, method: 'POST', body: { live: '100000000000001', die: '100000000000002' } });
check('import LIVE/DIE', r.status === 200 && r.data.live === 1 && r.data.die === 1);
r = await call('/api/check/export-ids', admin);
check('export ids', r.data.count === 5);
r = await call('/api/check/run', { ...admin, method: 'POST', body: { source: 'graph' } });
check('graph without token 501', r.status === 501);

// employee scope
r = await call('/api/login', { method: 'POST', body: { username: 'nv-a', password: empPw['nv-a'] } });
check('employee login must_change', r.status === 200 && r.data.user.must_change === true);
let emp = { cookie: r.cookie, csrf: r.data.csrf };
r = await call('/api/change-password', { ...emp, method: 'POST', body: { current: empPw['nv-a'], next: 'NhanVienA123' } });
check('employee change password', r.status === 200);
r = await call('/api/pages?limit=50', emp);
check('employee sees only own pages', r.data.total === 2 && r.data.rows.every((x) => x.employee === 'Nhân Viên A'));
r = await call('/api/users', emp);
check('employee blocked from users api', r.status === 403 || !r.data.rows);
r = await call('/api/dashboard', emp);
check('employee dashboard own progress', r.data.dailyProgress.length === 1 && r.data.totals.pages === 2);
const otherPage = (await call('/api/pages?employee=' + encodeURIComponent('Nhân Viên B'), admin)).data.rows[0];
r = await call(`/api/pages/${otherPage.id}`, { ...emp, method: 'PATCH', body: { activity: 'HOẠT ĐỘNG' } });
check('employee cannot edit others page', r.status === 403);
r = await call('/api/pages/bulk', { ...emp, method: 'POST', body: { ids: [pageA.id, otherPage.id], fields: { activity: 'HOẠT ĐỘNG', employee: 'Nhân Viên B' } } });
check('employee bulk scoped, no reassign', r.status === 200 && r.data.updated === 1 && r.data.skipped === 1);
r = await call('/api/pages/export.csv', emp);
check('employee csv only own', !r.text.includes('Page Ba'));

// CSRF + scheduled no-op
r = await call('/api/pages/bulk', { cookie: admin.cookie, method: 'POST', body: { ids: [pageA.id], fields: { activity: 'HOẠT ĐỘNG' } } });
check('missing csrf 403', r.status === 403);
await worker.scheduled({}, env, {});
check('scheduled no-op without graph token', true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
