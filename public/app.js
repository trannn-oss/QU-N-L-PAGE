'use strict';
let me = null, csrf = '', pageNum = 1, totalPages = 1, editingId = null, quickFilter = '';
let selectFilter = null; // { params, total } when "select all matching filter" is on
let dashDirty = true, pagesReq = 0;
const selected = new Set();
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => n == null ? '—' : Number(n).toLocaleString('vi-VN');
// D1 stores UTC "YYYY-MM-DD HH:MM:SS"; show it in Vietnam time.
const fmtTime = (s) => (s ? new Date(`${s.replace(' ', 'T')}Z`).toLocaleString('vi-VN',
  { timeZone: 'Asia/Ho_Chi_Minh', hour12: false }) : '—');

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', 'x-csrf': csrf, ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const show = (id) => ['#login', '#change-pw', '#app'].forEach((s) => $(s).classList.toggle('hidden', s !== id));

async function boot() {
  try {
    const d = await api('/api/me');
    me = d.user; csrf = d.csrf;
    if (me.must_change) return show('#change-pw');
    enterApp();
  } catch { show('#login'); }
}
function enterApp() {
  show('#app');
  $('#who').textContent = `${me.name} (${me.username}${me.role === 'admin' ? ' · Admin' : ''})`;
  document.querySelectorAll('.admin-only').forEach((el) =>
    el.classList.toggle('hidden', me.role !== 'admin'));
  loadDashboard(); loadFilters(); loadPages();
  if (me.role === 'admin') { loadUsers(); loadTelegram(); }
}
// Dashboard scans the whole table: reload it only when it is on screen.
const dashVisible = () => !$('#tab-dashboard').classList.contains('hidden');
function refreshDashboard() { if (dashVisible()) loadDashboard(); else dashDirty = true; }
async function busy(btn, fn) {
  btn.disabled = true;
  try { await fn(); } finally { btn.disabled = false; }
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    const d = await api('/api/login', { method: 'POST',
      body: JSON.stringify({ username: f.get('username'), password: f.get('password') }) });
    me = d.user; csrf = d.csrf;
    if (me.must_change) show('#change-pw'); else enterApp();
  } catch (err) { $('#login-error').textContent = err.message; }
});
$('#change-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api('/api/change-password', { method: 'POST',
      body: JSON.stringify({ current: f.get('current'), next: f.get('next') }) });
    me.must_change = false; enterApp();
  } catch (err) { $('#change-error').textContent = err.message; }
});
$('#logout').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST', body: '{}' }).catch(() => {});
  location.reload();
});
document.querySelectorAll('nav .tab').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('nav .tab').forEach((x) => x.classList.toggle('active', x === b));
  ['dashboard', 'pages', 'check', 'users', 'telegram'].forEach((t) =>
    $(`#tab-${t}`).classList.toggle('hidden', t !== b.dataset.tab));
  if (b.dataset.tab === 'dashboard' && dashDirty) loadDashboard();
}));

// heads are static strings/markup from this file (never user data), so not escaped.
function table(el, heads, rows) {
  el.innerHTML = `<div class="table-wrap"><table><thead><tr>${heads.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('') || '<tr><td>Chưa có dữ liệu</td></tr>'}</tbody></table></div>`;
}
async function loadDashboard() {
  dashDirty = false;
  const d = await api('/api/dashboard'); const t = d.totals;
  const cards = [
    [fmt(t.pages), 'Tổng Page'], [fmt(t.followers), 'Tổng Followers'],
    [fmt(t.assigned_employee), 'Đã gắn nhân viên'], [fmt(t.unassigned), 'Chưa gắn nhân viên'],
    [fmt(t.cap_fb), 'Đã cấp FB ✓'], [fmt(t.active), 'Đang hoạt động'],
    [fmt(t.updated_today), 'Đã cập nhật hôm nay'], [fmt(t.not_updated_today), 'Chưa cập nhật hôm nay'],
    [fmt(t.live), 'LIVE', 'live'], [fmt(t.die), 'DIE', 'die'], [fmt(t.unknown_live), 'Chưa check live'],
  ];
  $('#cards').innerHTML = cards.map(([v, l, cls]) =>
    `<div class="stat ${cls || ''}"><b>${v}</b><span>${l}</span></div>`).join('');
  table($('#bm-table'), ['BM', 'Page khai báo', 'Trạng thái'],
    d.bms.filter((b) => b.declared_pages != null).map((b) =>
      [esc(b.name), fmt(b.declared_pages), esc(b.status)]));
  table($('#emp-table'), ['Nhân viên', 'Page', 'Followers', 'DIE'],
    d.byEmployee.map((r) => [esc(r.employee), fmt(r.pages), fmt(r.followers), fmt(r.die)]));
  table($('#bm-actual'), ['BM', 'Dòng page', 'Followers', 'DIE'],
    d.byBm.map((r) => [esc(r.bm), fmt(r.pages), fmt(r.followers), fmt(r.die)]));
  table($('#daily-progress'), ['Nhân viên', 'Đã cập nhật hôm nay', 'Còn lại', 'Tiến độ'],
    (d.dailyProgress || []).map((r) => [esc(r.employee),
      `${fmt(r.updated_today)}/${fmt(r.total)}`, fmt(r.remaining),
      `<progress class="progress" max="100" value="${r.percent}"></progress>${r.percent}%` +
      (r.remaining > 0 ? ' <span class="badge die">chưa xong</span>' : ' <span class="badge tick">✓ xong</span>')]));
  if (me.role === 'admin' && d.recent) {
    table($('#recent-die'), ['Page', 'BM', 'VIA', 'Nhân viên', 'Check cuối'],
      d.recent.recentDie.map((r) => [esc(r.name), esc(r.bm), esc(r.via), esc(r.employee || '—'), esc(fmtTime(r.last_checked_at))]));
    table($('#recent-checks'), ['Page', 'Kết quả', 'Nguồn', 'Thời gian'],
      d.recent.checks.map((r) => [esc(r.name || r.checked_id),
        `<span class="badge ${esc(r.result)}">${esc(r.result.toUpperCase())}</span>`, esc(r.source), esc(fmtTime(r.checked_at))]));
    table($('#recent-audit'), ['Thời gian', 'Người dùng', 'Hành động', 'Chi tiết'],
      d.recent.audit.map((r) => [esc(fmtTime(r.created_at)), esc(r.username), esc(r.action), esc(r.detail)]));
  }
}
async function loadFilters() {
  const f = await api('/api/filters');
  const fill = (sel, vals) => {
    const el = $(sel); el.length = 1; // keep the "all" option, drop stale values
    vals.forEach((v) => { const o = document.createElement('option'); o.value = v; o.textContent = v; el.append(o); });
  };
  fill('#f-bm', f.bm); fill('#f-via', f.via); fill('#f-employee', f.employee);
  fill('#f-activity', f.activity); fill('#f-effectiveness', f.effectiveness);
}
function filterParams() {
  return new URLSearchParams({ q: $('#f-q').value.trim(), bm: $('#f-bm').value, via: $('#f-via').value,
    employee: $('#f-employee').value, activity: $('#f-activity').value,
    effectiveness: $('#f-effectiveness').value, live: $('#f-live').value,
    quick: quickFilter, sort: $('#f-sort').value });
}
const selCount = () => (selectFilter ? selectFilter.total : selected.size);
function updateBulkCount() {
  const el = $('#bulk-count');
  el.textContent = selectFilter
    ? `Đã chọn TẤT CẢ ${fmt(selectFilter.total)} page theo bộ lọc`
    : `Đã chọn ${fmt(selected.size)} page`;
  el.classList.toggle('all', !!selectFilter);
}
function clearSelection() {
  selected.clear(); selectFilter = null;
  document.querySelectorAll('[data-select],#select-all').forEach((c) => { c.checked = false; c.disabled = false; });
  updateBulkCount();
}
// Changing the filter invalidates a "select all matching filter" selection.
function applyFilters() { pageNum = 1; if (selectFilter) clearSelection(); loadPages(); }

async function loadPages() {
  const req = ++pagesReq;
  const q = filterParams(); q.set('page', pageNum); q.set('limit', $('#f-limit').value);
  let d;
  try { d = await api(`/api/pages?${q}`); }
  catch (e) { $('#pages-total').textContent = e.message; return; }
  if (req !== pagesReq) return; // a newer request already rendered
  pageNum = d.page; totalPages = d.totalPages;
  $('#pages-total').textContent = `${fmt(d.total)} page`;
  $('#page-num').textContent = `Trang ${d.page}/${d.totalPages}`;
  const lock = selectFilter ? 'checked disabled' : '';
  const liveBadge = (s) => `<span class="badge ${s}">${s === 'live' ? 'LIVE' : s === 'die' ? 'DIE' : 'Chưa check'}</span>`;
  table($('#pages-table'),
    [`<input type="checkbox" id="select-all" title="Chọn tất cả page ở trang này" ${lock}>`, 'Page', 'Page ID', 'BM', 'VIA', 'Nhân viên', 'Followers', 'Hoạt động', 'Hiệu quả', 'Đã cấp', 'Live', 'Cập nhật gần nhất', ''],
    d.rows.map((r) => [
      `<input type="checkbox" data-select="${r.id}" ${lock || (selected.has(r.id) ? 'checked' : '')}>`,
      `<strong>${esc(r.name)}</strong>${r.link ? `<br><a href="${esc(r.link)}" target="_blank" rel="noopener">Mở page</a>` : ''}`,
      esc(r.page_id || r.link_id || '—'), esc(r.bm), esc(r.via), esc(r.employee || '—'),
      fmt(r.followers), esc(r.activity || r.status), esc(r.effectiveness),
      (r.cap_fb || '').includes('ĐÃ CẤP') ? '<span class="badge tick">✓ ĐÃ CẤP</span>' : esc(r.cap_fb || '—'),
      liveBadge(r.live_status),
      esc(fmtTime(r.last_daily_update_at)) + (r.last_daily_update_by ? `<br><span class="muted">${esc(r.last_daily_update_by)}</span>` : ''),
      `<button data-edit="${r.id}">Cập nhật</button>`,
    ]));
  const all = $('#select-all');
  if (all && !selectFilter) {
    all.checked = d.rows.length > 0 && d.rows.every((r) => selected.has(r.id));
    all.addEventListener('change', () => {
      d.rows.forEach((r) => (all.checked ? selected.add(r.id) : selected.delete(r.id)));
      document.querySelectorAll('[data-select]').forEach((c) => { c.checked = all.checked; });
      updateBulkCount();
    });
  }
  document.querySelectorAll('[data-select]').forEach((c) => c.addEventListener('change', () => {
    const id = Number(c.dataset.select);
    if (c.checked) selected.add(id); else selected.delete(id);
    updateBulkCount();
  }));
  updateBulkCount();
  document.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
    const r = d.rows.find((x) => x.id === Number(b.dataset.edit));
    editingId = r.id;
    $('#edit-title').textContent = r.name;
    $('#edit-error').textContent = '';
    const f = $('#edit-form');
    f.activity.value = (r.activity || '').includes('DỪNG') ? 'DỪNG HOẠT ĐỘNG' : 'HOẠT ĐỘNG';
    f.effectiveness.value = ['CHƯA LÊN', 'ĐANG LÊN', 'VIRAL', 'FLOP'].includes(r.effectiveness) ? r.effectiveness : 'CHƯA LÊN';
    f.followers.value = r.followers ?? '';
    const cap = r.cap_fb || '';
    f.cap_fb.value = cap.includes('ĐÃ CẤP') ? 'ĐÃ CẤP' : cap.includes('CHỜ') ? 'CHỜ CẤP' : '';
    f.note.value = r.note || '';
    $('#edit-dialog').showModal();
  }));
}
$('#f-apply').addEventListener('click', applyFilters);
$('#f-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyFilters(); });
['#f-sort', '#f-limit'].forEach((s) => $(s).addEventListener('change', () => { pageNum = 1; loadPages(); }));
['#f-bm', '#f-via', '#f-employee', '#f-activity', '#f-effectiveness', '#f-live']
  .forEach((s) => $(s).addEventListener('change', applyFilters));
document.querySelectorAll('[data-quick]').forEach((b) => b.addEventListener('click', () => {
  quickFilter = b.dataset.quick;
  document.querySelectorAll('[data-quick]').forEach((x) => x.classList.toggle('primary', x === b));
  applyFilters();
}));
$('#export-csv').addEventListener('click', () => {
  location.href = `/api/pages/export.csv?${filterParams()}`;
});

$('#select-filter').addEventListener('click', (e) => busy(e.target, async () => {
  const params = Object.fromEntries(filterParams());
  delete params.sort;
  const d = await api(`/api/pages?${new URLSearchParams(params)}&limit=10`);
  if (!d.total) { $('#bulk-msg').textContent = 'Bộ lọc hiện tại không có page nào.'; return; }
  selected.clear(); selectFilter = { params, total: d.total };
  $('#bulk-msg').textContent = '';
  loadPages();
}));
$('#bulk-clear').addEventListener('click', () => { clearSelection(); $('#bulk-msg').textContent = ''; });
$('#paste-select').addEventListener('click', (e) => busy(e.target, async () => {
  const text = $('#paste-list').value;
  if (!text.trim()) { $('#paste-msg').textContent = 'Chưa dán danh sách.'; return; }
  try {
    const d = await api('/api/pages/resolve', { method: 'POST', body: JSON.stringify({ text }) });
    if (selectFilter) clearSelection();
    d.ids.forEach((id) => selected.add(id));
    $('#paste-msg').textContent = `Tìm thấy ${fmt(d.ids.length)} page từ ${fmt(d.lines)} dòng.` +
      (d.unmatched_count ? ` Không tìm thấy${me.role === 'admin' ? '' : ' (hoặc không thuộc bạn)'} ${fmt(d.unmatched_count)} dòng: ${d.unmatched.slice(0, 10).join(' · ')}${d.unmatched_count > 10 ? ' …' : ''}` : '');
    updateBulkCount(); loadPages();
  } catch (err) { $('#paste-msg').textContent = err.message; }
}));

function bulkFields() {
  const fields = { activity: $('#bulk-activity').value, effectiveness: $('#bulk-effectiveness').value,
    cap_fb: $('#bulk-cap').value };
  if (me.role === 'admin') {
    fields.employee = $('#bulk-employee').value.trim();
    fields.via = $('#bulk-via').value.trim();
    fields.bm = $('#bulk-bm').value.trim();
  }
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v));
}
const FIELD_LABEL = { activity: 'Hoạt động', effectiveness: 'Hiệu quả', cap_fb: 'Đã cấp',
  employee: 'Nhân viên', via: 'VIA', bm: 'BM' };
async function runBulk(btn, markOnly) {
  const n = selCount();
  if (!n) { $('#bulk-msg').textContent = 'Chưa chọn page nào.'; return; }
  const fields = markOnly ? {} : bulkFields();
  if (!markOnly && !Object.keys(fields).length) {
    $('#bulk-msg').textContent = 'Chọn ít nhất 1 nội dung cần đổi (Hoạt động, Hiệu quả…).'; return;
  }
  const what = markOnly ? 'đánh dấu "đã cập nhật hôm nay"'
    : Object.entries(fields).map(([k, v]) => `${FIELD_LABEL[k]} = ${v}`).join(', ');
  if (n > 20 && !confirm(`Áp dụng cho ${fmt(n)} page: ${what}?`)) return;
  await busy(btn, async () => {
    $('#bulk-msg').textContent = `Đang cập nhật ${fmt(n)} page…`;
    try {
      const body = { fields, mark_only: markOnly };
      if (selectFilter) body.filter = selectFilter.params; else body.ids = [...selected];
      const d = await api('/api/pages/bulk', { method: 'POST', body: JSON.stringify(body) });
      $('#bulk-msg').textContent = `✓ Đã cập nhật ${fmt(d.updated)} page${d.skipped ? `, bỏ qua ${fmt(d.skipped)} (không thuộc quyền)` : ''}.`;
      clearSelection();
      ['#bulk-activity', '#bulk-effectiveness', '#bulk-cap', '#bulk-employee', '#bulk-via', '#bulk-bm']
        .forEach((s) => { $(s).value = ''; });
      loadPages(); refreshDashboard();
      if (fields.employee || fields.bm || fields.via) loadFilters();
    } catch (e) { $('#bulk-msg').textContent = e.message; }
  });
}
$('#bulk-apply').addEventListener('click', (e) => runBulk(e.target, false));
$('#bulk-mark').addEventListener('click', (e) => runBulk(e.target, true));

$('#add-page').addEventListener('click', () => { $('#add-error').textContent = ''; $('#add-dialog').showModal(); });
$('#add-save').addEventListener('click', async (e) => {
  e.preventDefault();
  const f = new FormData($('#add-form'));
  await busy(e.target, async () => {
    try {
      await api('/api/pages', { method: 'POST', body: JSON.stringify(Object.fromEntries(f)) });
      $('#add-dialog').close(); $('#add-form').reset();
      pageNum = 1; loadPages(); refreshDashboard(); loadFilters();
    } catch (err) { $('#add-error').textContent = err.message; }
  });
});
$('#prev').addEventListener('click', () => { if (pageNum > 1) { pageNum--; loadPages(); } });
$('#next').addEventListener('click', () => { if (pageNum < totalPages) { pageNum++; loadPages(); } });
$('#edit-save').addEventListener('click', async (e) => {
  e.preventDefault();
  const f = $('#edit-form');
  await busy(e.target, async () => {
    try {
      await api(`/api/pages/${editingId}`, { method: 'PATCH', body: JSON.stringify({
        activity: f.activity.value, effectiveness: f.effectiveness.value,
        followers: f.followers.value, cap_fb: f.cap_fb.value, note: f.note.value }) });
      $('#edit-dialog').close(); loadPages(); refreshDashboard();
    } catch (err) { $('#edit-error').textContent = err.message; }
  });
});

async function loadUsers() {
  const d = await api('/api/users');
  // Suggestions for "assign employee": every active employee, even with 0 pages.
  $('#employee-list').innerHTML = d.rows.filter((r) => r.role === 'employee' && r.active)
    .map((r) => `<option value="${esc(r.name)}"></option>`).join('');
  table($('#users-table'), ['Username', 'Tên', 'Quyền', 'Trạng thái', ''],
    d.rows.map((r) => [esc(r.username), esc(r.name), r.role === 'admin' ? 'Admin' : 'Nhân viên',
      r.must_change ? 'Chưa đổi mật khẩu đầu' : 'Đã kích hoạt',
      `<button data-reset="${r.id}">Cấp lại mật khẩu</button>`]));
  document.querySelectorAll('[data-reset]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Cấp mật khẩu tạm mới cho tài khoản này?')) return;
    const r = await api(`/api/users/${b.dataset.reset}/reset-password`, { method: 'POST', body: '{}' });
    alert(`Mật khẩu tạm (chỉ hiện 1 lần, gửi riêng cho nhân viên): ${r.temp_password}`);
    loadUsers();
  }));
}

$('#export-ids').addEventListener('click', async () => {
  const d = await api('/api/check/export-ids');
  $('#export-out').value = d.ids.join('\n');
  $('#export-count').textContent = `${fmt(d.count)} ID — copy dán vào Dongvan`;
  $('#export-out').select();
});
$('#import-result').addEventListener('click', (ev) => busy(ev.target, async () => {
  $('#check-msg').textContent = 'Đang nhập kết quả…';
  try {
    const d = await api('/api/check/import-result', { method: 'POST', body: JSON.stringify({
      live: $('#import-live').value, die: $('#import-die').value }) });
    $('#check-msg').textContent = `✓ Đã cập nhật: LIVE ${fmt(d.live)}, DIE ${fmt(d.die)}, đổi trạng thái ${fmt(d.changed)} page.` +
      (d.unmatched_count ? ` ${fmt(d.unmatched_count)} ID không có trong hệ thống: ${d.unmatched.slice(0, 10).join(', ')}${d.unmatched_count > 10 ? ' …' : ''}` : '');
    refreshDashboard(); loadPages();
  } catch (e) { $('#check-msg').textContent = e.message; }
}));
$('#run-graph').addEventListener('click', (ev) => busy(ev.target, async () => {
  $('#check-msg').textContent = 'Đang check...';
  try {
    const d = await api('/api/check/run', { method: 'POST', body: JSON.stringify({ source: 'graph' }) });
    $('#check-msg').textContent = `Graph API: đã check ${d.checked}, LIVE ${d.live}, DIE ${d.die}.`;
    refreshDashboard(); loadPages();
  } catch (e) { $('#check-msg').textContent = e.message; }
}));

$('#import-seed').addEventListener('click', async () => {
  const file = $('#seed-file').files[0];
  if (!file) { $('#seed-result').textContent = 'Chưa chọn file seed.json'; return; }
  try {
    const seed = JSON.parse(await file.text());
    const res = await fetch('/api/setup/import-seed', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-setup-token': $('#setup-token').value },
      body: JSON.stringify(seed) });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
    $('#seed-result').textContent =
      `Đã nhập ${d.pages} page, tạo ${d.employees} tài khoản nhân viên.\n` +
      'Mật khẩu tạm (chỉ hiện 1 lần, phát riêng từng người):\n' +
      d.passwords.map((x) => `${x.username}\t${x.temp_password}\t${x.name}`).join('\n');
    loadDashboard(); loadFilters(); loadPages(); loadUsers();
  } catch (e) { $('#seed-result').textContent = e.message; }
});

async function loadTelegram() {
  try {
    const s = await api('/api/telegram/status');
    $('#tg-status').textContent = s.connected
      ? `Đã kết nối bot @${s.bot_username || '?'}${s.has_chat_id ? ` · Chat: ${s.chat_title || 'đã lưu'}` : ' · Chưa có chat_id'}`
      : 'Chưa kết nối bot.';
  } catch (e) { $('#tg-status').textContent = e.message; }
}
const tgMsg = (t) => { $('#tg-msg').textContent = t; };
$('#tg-connect').addEventListener('click', async () => {
  try {
    await api('/api/telegram/connect', { method: 'POST',
      body: JSON.stringify({ token: $('#tg-token').value }) });
    $('#tg-token').value = '';
    tgMsg('Kết nối bot thành công. Giờ nhắn /start cho bot rồi bấm Lấy chat_id tự động.');
    loadTelegram();
  } catch (e) { tgMsg(e.message); }
});
$('#tg-discover').addEventListener('click', async () => {
  try {
    const s = await api('/api/telegram/discover-chat', { method: 'POST', body: '{}' });
    tgMsg(`Đã lưu chat: ${s.chat_title || ''}. Bấm Gửi tin thử để kiểm tra.`);
    loadTelegram();
  } catch (e) { tgMsg(e.message); }
});
$('#tg-test').addEventListener('click', async () => {
  try { await api('/api/telegram/test', { method: 'POST', body: '{}' });
    tgMsg('Đã gửi tin thử, kiểm tra Telegram của bạn.'); }
  catch (e) { tgMsg(e.message); }
});
$('#tg-disconnect').addEventListener('click', async () => {
  if (!confirm('Ngắt kết nối Telegram? Hệ thống sẽ ngừng gửi cảnh báo.')) return;
  try { await api('/api/telegram/disconnect', { method: 'POST', body: '{}' });
    tgMsg('Đã ngắt kết nối Telegram.'); loadTelegram(); }
  catch (e) { tgMsg(e.message); }
});

boot();
