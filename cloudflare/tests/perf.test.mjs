// Perf + mobile sandbox test: 3.351 page giả, D1 local (node:sqlite).
// Chạy: node tests/perf.test.mjs
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';
import { STYLE_CSS, INDEX_HTML } from '../src/assets.js';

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
      try { const out = []; for (const s of stmts) out.push(await s.run()); db.exec('COMMIT'); return out; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    exec: async (sql) => { db.exec(sql); return { count: 1 }; },
  };
}
const env = { DB: mockD1(), ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'AdminTest12345', SETUP_TOKEN: 'setup-token-1234567890' };
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('ok -', name, extra); }
  else { fail++; console.log('FAIL -', name, extra); }
};
async function call(path, { method = 'GET', body, cookie, csrf, headers = {} } = {}) {
  const t = performance.now();
  const res = await worker.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json',
      ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf': csrf } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, {});
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, ms: performance.now() - t,
           cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}

const employees = Array.from({ length: 24 }, (_, i) => ({ name: `Nhân Viên ${i + 1}`, username: `nv-${i + 1}` }));
const pages = Array.from({ length: 3351 }, (_, i) => ({
  page_id: String(100000000000000 + i), name: `Page Mẫu ${i + 1} ${i % 7 === 0 ? 'Đặc Biệt' : ''}`,
  bm: `BM ${i % 12}`, via: `VIA_${String(i % 80).padStart(3, '0')}`,
  employee: i < 1097 ? employees[i % 24].name : '',
  followers: (i * 137) % 50000, activity: i % 3 ? 'HOẠT ĐỘNG' : 'DỪNG HOẠT ĐỘNG',
  effectiveness: ['VIRAL', 'ĐANG LÊN', 'CHƯA LÊN', 'FLOP'][i % 4], country: 'MỸ',
}));
let r = await call('/api/setup/import-seed', { method: 'POST',
  body: { employees, bms: [{ name: 'BM 0', declared_pages: 300 }], pages },
  headers: { 'x-setup-token': env.SETUP_TOKEN } });
check('import 3351 fake pages', r.status === 200 && r.data.pages === 3351, `${r.ms.toFixed(0)}ms`);

r = await call('/api/login', { method: 'POST', body: { username: 'admin', password: env.ADMIN_PASSWORD } });
const cookie = r.cookie, csrf = r.data.csrf;
r = await call('/api/change-password', { method: 'POST', cookie, csrf,
  body: { current: env.ADMIN_PASSWORD, next: 'AdminNewPass123' } });
check('admin ready', r.status === 200);

for (const [name, path] of [
  ['dashboard', '/api/dashboard'],
  ['list page 1 (50 rows)', '/api/pages?limit=50&page=1'],
  ['list page 67', '/api/pages?limit=50&page=67'],
  ['search by name', '/api/pages?q=' + encodeURIComponent('Đặc Biệt') + '&limit=50'],
  ['search by page_id', '/api/pages?q=100000000003000&limit=50'],
  ['filter bm+via+live', '/api/pages?bm=BM%203&via=VIA_010&live=unknown&limit=50'],
  ['quick unassigned', '/api/pages?quick=unassigned&limit=50'],
  ['filters', '/api/filters'],
]) {
  r = await call(path, { cookie });
  check(`perf ${name}`, r.status === 200 && r.ms < 1000, `${r.ms.toFixed(1)}ms`);
}

// Mobile CSS assertions
check('mobile viewport meta', INDEX_HTML.includes('width=device-width'));
check('mobile tap target 44px', /min-height:\s*44px/.test(STYLE_CSS));
check('mobile input 16px anti-zoom', /font-size:\s*16px/.test(STYLE_CSS));
check('table horizontal scroll', STYLE_CSS.includes('overflow-x:auto') || STYLE_CSS.includes('overflow-x: auto'));
check('nav horizontal scroll mobile', /overflow-x:\s*auto/.test(STYLE_CSS));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
