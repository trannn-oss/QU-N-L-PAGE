# Quản lý Page — Cloudflare Workers + D1 (miễn phí)

Bản chạy trên Cloudflare Workers (free: 100.000 request/ngày) + D1 (5GB),
cùng giao diện/API với bản Node ở thư mục gốc. Cron mỗi 30 phút check Graph API
+ báo Telegram khi đã cấu hình token.

## Deploy bằng Wrangler

```bash
cd cloudflare
npm i -g wrangler        # hoặc dùng npx wrangler
wrangler login
wrangler d1 create quan-ly-page-db
# -> copy database_id vào wrangler.toml (thay REPLACE_WITH_D1_ID)

wrangler secret put ADMIN_PASSWORD   # mật khẩu admin lần đầu
wrangler secret put SETUP_TOKEN      # chuỗi ngẫu nhiên >=16 ký tự, dùng 1 lần nhập dữ liệu
# Tùy chọn sau này:
# wrangler secret put GRAPH_API_TOKEN
# wrangler secret put TELEGRAM_BOT_TOKEN
# wrangler secret put TELEGRAM_CHAT_ID

node scripts/build-assets.mjs        # nhúng giao diện mới nhất vào Worker
wrangler deploy
```

Worker tự tạo schema D1 ở request đầu tiên (không cần chạy migration tay;
`schema.sql` chỉ để tham khảo). Link web dạng
`https://quan-ly-page.<tài-khoản>.workers.dev`.

## Nhập dữ liệu lần đầu

1. Mở link web, đăng nhập `admin` + `ADMIN_PASSWORD`, đổi mật khẩu khi được yêu cầu.
2. Tab **Nhân viên** → mục “Nhập dữ liệu ban đầu”: nhập `SETUP_TOKEN`,
   chọn file `seed.json` private, bấm **Nhập dữ liệu**.
   Hệ thống tạo tài khoản nhân viên + toàn bộ page, mật khẩu tạm hiện 1 lần.
3. Xóa secret `SETUP_TOKEN` để khóa cổng nhập:
   `wrangler secret delete SETUP_TOKEN`

## Cập nhật giao diện

Sửa `../public/*` xong chạy `node scripts/build-assets.mjs` rồi `wrangler deploy`.

## Workers Builds (tự deploy từ GitHub)

Cloudflare Dashboard → Workers & Pages → Create → Workers → Connect to Git,
chọn repo, root directory `cloudflare`, build command
`node scripts/build-assets.mjs`, deploy command `npx wrangler deploy`.
Vẫn cần tạo D1 + điền `database_id` + đặt secrets như trên.

## Test local (không cần Cloudflare)

```bash
node tests/worker.test.mjs   # mock D1 bằng node:sqlite, 32 test
wrangler dev                 # chạy thử với D1 local
```

## Giới hạn gói free cần biết

- CPU 10ms/request: mật khẩu băm PBKDF2 50.000 vòng (nâng lên khi dùng Workers Paid).
- 50 subrequest/invocation: mỗi lần check Graph tối đa 40 page
  (cron 30 phút/lần vẫn phủ hết vài nghìn page trong vài ngày;
  page cũ nhất được ưu tiên).
- D1: 5GB lưu trữ, 5 triệu dòng đọc + 100.000 dòng ghi mỗi ngày.
