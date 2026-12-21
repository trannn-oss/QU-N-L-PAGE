# Hệ thống Quản trị Page

Web quản lý Facebook Page quy mô lớn (Node >= 22.5, **zero-dependency**, SQLite):
đăng nhập username phân quyền Admin/Nhân viên, dashboard BM/VIA/nhân viên,
theo dõi tiến độ cập nhật hằng ngày, check LIVE/DIE.

## Tính năng
- **Đăng nhập phân quyền**: `admin` + nhân viên theo username; nhân viên chỉ
  thấy/cập nhật page của mình; bắt đổi mật khẩu lần đầu; admin cấp lại mật khẩu tạm.
- **Dashboard**: tổng page/followers, LIVE/DIE/chưa check, chưa gắn nhân viên,
  số page BM khai báo, **tiến độ cập nhật hôm nay từng nhân viên** (X/Y, ai chưa xong),
  page DIE mới nhất, lịch sử check + nhật ký hoạt động gần nhất (admin).
- **Danh sách Page**: tìm kiếm, lọc BM/VIA/nhân viên/hoạt động/hiệu quả/quốc gia,
  lọc nhanh (chưa gắn nhân viên / chưa check / DIE / chưa cập nhật hôm nay),
  sắp xếp followers/tên/mới cập nhật, phân trang.
- **Cập nhật nhanh**: sửa từng page, **chọn nhiều page cập nhật hàng loạt**
  (hoạt động/hiệu quả/đã cấp; admin thêm gán nhân viên/VIA/BM), admin thêm page mới.
- **Xuất CSV** theo bộ lọc hiện tại (nhân viên chỉ xuất page của mình, có chống
  CSV/formula injection).
- **Check LIVE/DIE**: Dongvan tạm thời (xuất ID → dán dongvanfb.net/check_live_uid
  → nhập kết quả LIVE/DIE), Graph API khi có token.

## Chạy local
```bash
cp .env.example .env   # điền cấu hình server, KHÔNG commit .env
node server.js         # http://localhost:3000
npm test               # smoke test bằng dữ liệu mẫu tạm, không đụng dữ liệu thật
```
Lần chạy đầu: hệ thống đọc `data/seed.json` (dữ liệu thật, đã gitignore),
tạo tài khoản admin + nhân viên, mật khẩu khởi tạo ghi ở
`data/initial-passwords.txt` — phát riêng cho từng người rồi **xóa file**.

## Biến môi trường
| Biến | Ý nghĩa |
|---|---|
| `PORT` | Cổng chạy (mặc định 3000) |
| `DATA_DIR` | Thư mục chứa `app.db` + `seed.json` (mặc định `./data`; trên server trỏ vào persistent disk) |
| `TZ` | Múi giờ tính "hôm nay" cho tiến độ cập nhật (`Asia/Ho_Chi_Minh`) |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Tài khoản admin lần đầu (trống mật khẩu = sinh ngẫu nhiên) |
| `COOKIE_SECURE` | `1` khi chạy HTTPS (tự bật thêm nếu proxy gửi `x-forwarded-proto: https`) |
| `DONGVAN_ENDPOINT` / `DONGVAN_API_KEY` | Endpoint check live Dongvan nếu có (trống = luồng dán tay) |
| `GRAPH_API_TOKEN` | System user token của BM để check + followers tự động |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | Cảnh báo Telegram khi page chết (bước tiếp theo) |

## Deploy
### Render (khuyến nghị, có sẵn `render.yaml`)
1. Đưa **code** lên GitHub (dữ liệu thật đã bị `.gitignore` loại trừ).
2. Render → New → Blueprint → chọn repo; Render đọc `render.yaml`
   (web service + persistent disk 1GB tại `/var/data`, `DATA_DIR=/var/data`,
   `COOKIE_SECURE=1`, health check `/healthz`).
3. Upload riêng `seed.json` vào disk tại `/var/data/seed.json` (qua Shell/SSH
   của Render, **không qua GitHub**) rồi restart để seed lần đầu.
4. Đặt `ADMIN_PASSWORD` mạnh trong Environment, hoặc lấy mật khẩu sinh ngẫu
   nhiên trong `/var/data/initial-passwords.txt` rồi xóa file.

### Docker / VPS
```bash
docker build -t quan-ly-page .
docker run -d --name quan-ly-page -p 3000:3000 \
  -v page-data:/app/data -e COOKIE_SECURE=1 -e TZ=Asia/Ho_Chi_Minh \
  quan-ly-page
# đặt sau reverse proxy HTTPS (Caddy/Nginx); copy seed.json vào volume trước lần chạy đầu
```
Image chạy non-root, có healthcheck `/healthz`.

## Đưa code lên GitHub (public) — QUAN TRỌNG VỀ BẢO MẬT
- Repo public chỉ chứa **code**. Dữ liệu thật (`data/`, seed, database,
  mật khẩu, token) đã nằm trong `.gitignore`, tuyệt đối không commit.
- **GitHub Pages KHÔNG chạy được hệ thống này**: Pages chỉ phục vụ file tĩnh,
  không có backend/database/đăng nhập an toàn.
- Cách đúng: code ở GitHub → deploy backend lên Render/VPS kết nối repo đó.

## Check LIVE/DIE
- Dongvan (tạm thời): chưa có API công khai → luồng trong tab Check Live.
  Nếu có endpoint, điền `DONGVAN_ENDPOINT` để gọi tự động.
- Graph API (chuẩn, bổ sung sau): điền `GRAPH_API_TOKEN`; hệ thống check +
  lấy followers, không đăng nhập VIA, không cookie, không để lại vết truy cập.
- Telegram: điền `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` (tích hợp bước sau).

## Bảo mật đã có
Mật khẩu băm scrypt (kèm dummy hash chống dò username qua timing), mật khẩu
không trùng username, cookie phiên HttpOnly + Secure khi HTTPS, HSTS, CSRF
token, khóa đăng nhập sai 5 lần/15 phút, dọn session hết hạn, phân quyền
nhân viên, audit log, security headers + CSP, chống CSV injection.
Hệ thống **không lưu mật khẩu Facebook/2FA/cookie** từ các tab VIA trong Sheets.
CI (`.github/workflows/ci.yml`) chạy syntax check + smoke test mỗi lần push.
