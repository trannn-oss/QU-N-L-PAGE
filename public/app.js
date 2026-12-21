'use strict';
let me = null, csrf = '', pageNum = 1, editingId = null, quickFilter = '';
const selected = new Set();
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => n == null ? '—' : Number(n).toLocaleString('vi-VN');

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
}));

function table(el, heads, rows) {
  el.innerHTML = `<div class="table-wrap"><table><thead><tr>${heads.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('') || '<tr><td>Chưa có dữ liệu</td></tr>'}</tbody></table></div>`;
}
async function loadDashboard() {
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
      `<div class="progress"><i style="width:${r.percent}%"></i></div>${r.percent}%` +
      (r.remaining > 0 ? ' <span class="badge die">chưa xong</span>' : ' <span class="badge tick">✓ xong</span>')]));
  if (me.role === 'admin' && d.recent) {
    table($('#recent-die'), ['Page', 'BM', 'VIA', 'Nhân viên', 'Check cuối'],
      d.recent.recentDie.map((r) => [esc(r.name), esc(r.bm), esc(r.via), esc(r.employee || '—'), esc(r.last_checked_at || '—')]));
    table($('#recent-checks'), ['Page', 'Kết quả', 'Nguồn', 'Thời gian'],
      d.recent.checks.map((r) => [esc(r.name || r.checked_id),
        `<span class="badge ${r.result}">${r.result.toUpperCase()}</span>`, esc(r.source), esc(r.checked_at)]));
    table($('#recent-audit'), ['Thời gian', 'Người dùng', 'Hành động', 'Chi tiết'],
      d.recent.audit.map((r) => [esc(r.created_at), esc(r.username), esc(r.action), esc(r.detail)]));
  }
}
async function loadFilters() {
  const f = await api('/api/filters');
  const fill = (sel, vals) => { const el = $(sel); vals.forEach((v) => {
    const o = document.createElement('option'); o.value = v; o.textContent = v; el.append(o); }); };
  fill('#f-bm', f.bm); fill('#f-via', f.via); fill('#f-employee', f.employee);
  fill('#f-activity', f.activity); fill('#f-effectiveness', f.effectiveness);
  const dl = $('#employee-list');
  f.employee.forEach((v) => { const o = document.createElement('option'); o.value = v; dl.append(o); });
}
function filterParams() {
  return new URLSearchParams({ q: $('#f-q').value, bm: $('#f-bm').value, via: $('#f-via').value,
    employee: $('#f-employee').value, activity: $('#f-activity').value,
    effectiveness: $('#f-effectiveness').value, live: $('#f-live').value,
    quick: quickFilter, sort: $('#f-sort').value });
}
function updateBulkCount() { $('#bulk-count').textContent = `Đã chọn ${selected.size} page`; }
async function loadPages() {
  const q = filterParams(); q.set('page', pageNum); q.set('limit', 50);
  const d = await api(`/api/pages?${q}`);
  pageNum = d.page;
  $('#pages-total').textContent = `${fmt(d.total)} page`;
  $('#page-num').textContent = `Trang ${d.page}/${d.totalPages}`;
  const liveBadge = (s) => `<span class="badge ${s}">${s === 'live' ? 'LIVE' : s === 'die' ? 'DIE' : 'Chưa check'}</span>`;
  table($('#pages-table'),
    ['<input type="checkbox" id="select-all" title="Chọn tất cả trang này">', 'Page', 'Page ID', 'BM', 'VIA', 'Nhân viên', 'Followers', 'Hoạt động', 'Hiệu quả', 'Đã cấp', 'Live', 'Cập nhật gần nhất', ''],
    d.rows.map((r) => [
      `<input type="checkbox" data-select="${r.id}" ${selected.has(r.id) ? 'checked' : ''}>`,
      `<strong>${esc(r.name)}</strong>${r.link ? `<br><a href="${esc(r.link)}" target="_blank" rel="noopener">Mở page</a>` : ''}`,
      esc(r.page_id || r.link_id || '—'), esc(r.bm), esc(r.via), esc(r.employee || '—'),
      fmt(r.followers), esc(r.activity || r.status), esc(r.effectiveness),
      r.cap_fb.includes('ĐÃ CẤP') ? '<span class="badge tick">✓ ĐÃ CẤP</span>' : esc(r.cap_fb || '—'),
      liveBadge(r.live_status),
      esc(r.last_daily_update_at || '—') + (r.last_daily_update_by ? `<br><span class="muted">${esc(r.last_daily_update_by)}</span>` : ''),
      `<button data-edit="${r.id}">Cập nhật</button>`,
    ]));
  const all = $('#select-all');
  if (all) all.addEventListener('change', () => {
    d.rows.forEach((r) => all.checked ? selected.add(r.id) : selected.delete(r.id));
    document.querySelectorAll('[data-select]').forEach((c) => { c.checked = all.checked; });
    updateBulkCount();
  });
  document.querySelectorAll('[data-select]').forEach((c) => c.addEventListener('change', () => {
    const id = Number(c.dataset.select);
    c.checked ? selected.add(id) : selected.delete(id);
    updateBulkCount();
  }));
  updateBulkCount();
  document.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
    const r = d.rows.find((x) => x.id === Number(b.dataset.edit));
    editingId = r.id;
    $('#edit-title').textContent = r.name;
    const f = $('#edit-form');
    f.activity.value = r.activity.includes('DỪNG') ? 'DỪNG HOẠT ĐỘNG' : 'HOẠT ĐỘNG';
    f.effectiveness.value = ['CHƯA LÊN', 'ĐANG LÊN', 'VIRAL', 'FLOP'].includes(r.effectiveness) ? r.effectiveness : 'CHƯA LÊN';
    f.followers.value = r.followers ?? '';
    f.cap_fb.value = r.cap_fb.includes('ĐÃ CẤP') ? 'ĐÃ CẤP' : r.cap_fb.includes('CHỜ') ? 'CHỜ CẤP' : '';
    f.note.value = r.note || '';
    $('#edit-dialog').showModal();
  }));
}
$('#f-apply').addEventListener('click', () => { pageNum = 1; loadPages(); });
$('#f-sort').addEventListener('change', () => { pageNum = 1; loadPages(); });
document.querySelectorAll('[data-quick]').forEach((b) => b.addEventListener('click', () => {
  quickFilter = b.dataset.quick; pageNum = 1;
  document.querySelectorAll('[data-quick]').forEach((x) => x.classList.toggle('primary', x === b));
  loadPages();
}));
$('#export-csv').addEventListener('click', () => {
  location.href = `/api/pages/export.csv?${filterParams()}`;
});
$('#bulk-apply').addEventListener('click', async () => {
  if (!selected.size) { $('#bulk-msg').textContent = 'Chưa chọn page nào.'; return; }
  const fields = { activity: $('#bulk-activity').value, effectiveness: $('#bulk-effectiveness').value,
    cap_fb: $('#bulk-cap').value };
  if (me.role === 'admin') {
    fields.employee = $('#bulk-employee').value.trim();
    fields.via = $('#bulk-via').value.trim();
    fields.bm = $('#bulk-bm').value.trim();
  }
  try {
    const d = await api('/api/pages/bulk', { method: 'POST',
      body: JSON.stringify({ ids: [...selected], fields }) });
    $('#bulk-msg').textContent = `Đã cập nhật ${d.updated} page${d.skipped ? `, bỏ qua ${d.skipped}` : ''}.`;
    selected.clear(); loadPages(); loadDashboard();
  } catch (e) { $('#bulk-msg').textContent = e.message; }
});
$('#add-page').addEventListener('click', () => { $('#add-error').textContent = ''; $('#add-dialog').showModal(); });
$('#add-save').addEventListener('click', async (e) => {
  e.preventDefault();
  const f = new FormData($('#add-form'));
  try {
    await api('/api/pages', { method: 'POST', body: JSON.stringify(Object.fromEntries(f)) });
    $('#add-dialog').close(); $('#add-form').reset();
    pageNum = 1; loadPages(); loadDashboard(); loadFilters();
  } catch (err) { $('#add-error').textContent = err.message; }
});
$('#prev').addEventListener('click', () => { if (pageNum > 1) { pageNum--; loadPages(); } });
$('#next').addEventListener('click', () => { pageNum++; loadPages(); });
$('#edit-save').addEventListener('click', async (e) => {
  e.preventDefault();
  const f = $('#edit-form');
  await api(`/api/pages/${editingId}`, { method: 'PATCH', body: JSON.stringify({
    activity: f.activity.value, effectiveness: f.effectiveness.value,
    followers: f.followers.value, cap_fb: f.cap_fb.value, note: f.note.value }) });
  $('#edit-dialog').close(); loadPages(); loadDashboard();
});

async function loadUsers() {
  const d = await api('/api/users');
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
$('#import-result').addEventListener('click', async () => {
  try {
    const d = await api('/api/check/import-result', { method: 'POST', body: JSON.stringify({
      live: $('#import-live').value, die: $('#import-die').value }) });
    $('#check-msg').textContent = `Đã cập nhật: LIVE ${d.live}, DIE ${d.die}, thay đổi trạng thái ${d.changed.length} page.`;
    loadDashboard(); loadPages();
  } catch (e) { $('#check-msg').textContent = e.message; }
});
$('#run-graph').addEventListener('click', async () => {
  $('#check-msg').textContent = 'Đang check...';
  try {
    const d = await api('/api/check/run', { method: 'POST', body: JSON.stringify({ source: 'graph' }) });
    $('#check-msg').textContent = `Graph API: đã check ${d.checked}, LIVE ${d.live}, DIE ${d.die}.`;
    loadDashboard(); loadPages();
  } catch (e) { $('#check-msg').textContent = e.message; }
});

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
