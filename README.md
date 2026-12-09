# SE AI Audit Project Template — FUKU Omakase

## 1. Thông tin dự án

| Mục | Nội dung |
|---|---|
| Lớp | .NET02 |
| Học kỳ | FA26 |
| Nhóm | 6 |
| Đề tài | FUKU Omakase Restaurant Management System — Hệ thống quản lý nhà hàng FUKU Omakase |
| Repository nhóm | [GROUP-6-RESTAURANT-MANAGEMENT-SYSTEM](https://github.com/tiendat2277sg-wq/GROUP-6-RESTAURANT-MANAGEMENT-SYSTEM) |

Dự án hỗ trợ đặt bàn theo sơ đồ, giữ chỗ và thanh toán cọc, check-in, gọi món tại bàn qua QR, quản lý phiếu món trên màn hình bếp (KDS), thanh toán và theo dõi doanh thu. Hệ thống có các nhóm quyền Khách hàng, Staff, Manager và Admin.

Khu Omakase có **8 ghế**, mỗi ghế phục vụ **1 khách**. Chỉ khách ngồi khu Omakase được gọi set Omakase. Tại quầy Omakase, khách có thể gọi thêm set Omakase, đồ uống và tráng miệng. Đơn đặt bàn chỉ được xác nhận sau khi thanh toán đủ cọc trong thời gian giữ chỗ **15 phút**.

## 2. Thành viên nhóm

| STT | Mã sinh viên | Họ và tên | GitHub | Vai trò |
|---:|---|---|---|---|
| 1 | DE190147 | Phạm Nguyễn Tiến Đạt | `tiendat2277sg-wq` | Nhóm trưởng |
| 2 | DE190900 | Dương Khang Huy | `khuy17` | Thành viên |
| 3 | DE191003 | Hồ Tấn Phát | `Phat1425` | Thành viên |
| 4 | DE190130 | Nguyễn Đăng Phúc | `ndangphuc-lgtm` | Thành viên |
| 5 | | Duy Hưng | `duyhunggg204` | Thành viên |

## 3. Cấu trúc dự án

Các đường dẫn dưới đây tính từ thư mục chứa `package.json` của dự án (`fuku-ui` trong bản làm việc hiện tại).

```text
frontend/          # React + Vite, giao diện khách và các trang quản trị
backend/src/       # Node.js + Express, API, Socket.IO và tác vụ nền
backend/test/      # Kiểm thử backend và hồi quy tích hợp với SQL Server
frontend/test/     # Kiểm thử frontend
database/          # Schema, dữ liệu mẫu và các tệp cập nhật SQL Server
shared/            # Quy tắc và tiện ích dùng chung
scripts/           # Kiểm tra, build, triển khai, sao lưu và khôi phục
docs/              # Tài liệu kỹ thuật và hồ sơ AI Audit
README.md          # Điểm bắt đầu để chạy dự án
LOCAL-GUIDE.md     # Hướng dẫn chạy bản Windows và khôi phục dữ liệu
vercel.json        # Cấu hình triển khai Vercel
```

## 4. Tài liệu AI Audit cần duy trì

| Tài liệu | Nội dung cần ghi |
|---|---|
| `docs/AI_AUDIT_LOG.md` | Ngày, thành viên, công cụ AI, tác vụ, tệp bị ảnh hưởng, cách kiểm chứng và kết quả. |
| `docs/PROMPTS.md` | Prompt quan trọng, bối cảnh, ràng buộc và phần gợi ý AI được nhóm sử dụng. |
| `docs/REFLECTION.md` | Điều nhóm học được, sai sót trong gợi ý của AI và cách nhóm phát hiện hoặc sửa. |
| `docs/CHANGELOG.md` | Thay đổi theo phiên bản hoặc mốc nộp, kèm issue, pull request hoặc test liên quan. |

## 5. Quy trình làm việc

```text
Issue → Branch → Commit → Pull Request → Review → Merge
```

Tạo issue mô tả yêu cầu hoặc lỗi, điều kiện tái hiện và kết quả mong đợi. Tạo nhánh từ nhánh tích hợp do nhóm thống nhất. Trước khi merge, người review kiểm tra thay đổi mã nguồn, kết quả test và tài liệu AI Audit liên quan. Tránh push trực tiếp lên `main`.

## 6. Quy ước đặt tên nhánh

```text
feature/<studentid>-<task-name>
bugfix/<studentid>-<error-name>
docs/<studentid>-<document-name>
test/<studentid>-<test-case-name>
```

Ví dụ áp dụng cho FUKU:

```text
feature/de190147-omakase-seating
bugfix/de190147-qr-cash-checkout
docs/de190147-update-ai-audit-log
test/de190147-deposit-regression
```

## 7. Quy ước viết commit

```text
[StudentID] type: short description
```

```text
[DE190147] feat: add Omakase seat selection
[DE190147] fix: keep QR sessions open until the final bill is paid
[DE190147] docs: update AI audit log
[DE190147] test: cover late deposit and duplicate callbacks
```

Các loại commit thường dùng gồm `feat`, `fix`, `docs`, `test`, `refactor`, `style` và `chore`.

## 8. Hướng dẫn chạy dự án

### 8.1. Yêu cầu môi trường

| Công cụ | Môi trường đã dùng | Mục đích |
|---|---|---|
| Node.js | 24.x, đã kiểm tra với `24.11.0` | Chạy backend, frontend và test |
| npm | Đã kiểm tra với `11.6.2` | Cài thư viện từ `package-lock.json` |
| SQL Server | Bản local đã dùng SQL Server 2019 | Lưu dữ liệu nghiệp vụ |
| ODBC Driver 18 x64 | Windows | Kết nối SQL Server bằng Windows Authentication |
| `sqlcmd` | Windows | Nạp schema mới và chạy bộ test hồi quy SQL Server |

### 8.2. Thiết lập lần đầu từ mã nguồn

Mở PowerShell tại thư mục chứa `package.json` và `package-lock.json`.

```powershell
node -v
npm -v
npm ci
```

Tạo `.env` ở thư mục gốc nếu chưa có. Ví dụ cấu hình development trên Windows:

```dotenv
LOCAL_ONLY=true
HOST=127.0.0.1
PORT=5001
NODE_ENV=development
DB_SERVER=localhost
DB_DATABASE=System_Restaurant
DB_TRUSTED_CONNECTION=true
APP_URL=http://localhost:5173,http://127.0.0.1:5173
JWT_SECRET=thay_bang_chuoi_ngau_nhien_rieng_it_nhat_24_ky_tu
```

Thay giá trị mẫu của `JWT_SECRET` bằng một chuỗi ngẫu nhiên riêng. Dùng SQL Server local mà tài khoản Windows hiện tại có quyền truy cập.

Chỉ khi thiết lập database mới, nạp schema và dữ liệu mẫu bằng lệnh dưới đây. Nếu đã có dữ liệu, dùng hướng dẫn sao lưu và khôi phục trong `LOCAL-GUIDE.md`.

```powershell
sqlcmd -S localhost -E -C -b -I -f 65001 -i database/System_Restaurant.sql
```

### 8.3. Chạy development

Mở hai terminal tại thư mục gốc dự án.

**Terminal 1 — Backend**

```powershell
npm run dev:backend
```

**Terminal 2 — Frontend**

```powershell
npm run dev:frontend
```

| Điểm truy cập | Địa chỉ |
|---|---|
| Giao diện Vite | `http://127.0.0.1:5173` |
| Backend | `http://127.0.0.1:5001` |
| Kiểm tra backend | `http://127.0.0.1:5001/health` |

Vite chuyển tiếp `/api` và `/socket.io` về backend cổng `5001`. Có thể chạy cả hai tiến trình bằng `npm run dev:full`. Nếu dùng gói Windows đã chuẩn bị sẵn, mở `START-LOCAL.cmd` rồi truy cập `http://127.0.0.1:5001`.

### 8.4. Build và kiểm thử trước khi mở pull request

```powershell
npm run build
npm run test:backend
node --test frontend/test/*.test.mjs
npm run test:staff
npm run test:deploy
```

Khi thay đổi đặt bàn, thanh toán hoặc hoàn tiền, chạy thêm bộ hồi quy tích hợp trên máy có SQL Server local, ODBC Driver 18 và `sqlcmd`. Bộ test tạo database riêng và dùng giao dịch mô phỏng.

```powershell
$env:FUKU_PAYMENT_TEST_SQL = '1'
node --test backend/test/paymentRegression.test.mjs
Remove-Item Env:FUKU_PAYMENT_TEST_SQL
```

### 8.5. Xử lý lỗi thường gặp

| Triệu chứng | Cách xử lý |
|---|---|
| Backend báo thiếu `JWT_SECRET` | Kiểm tra `.env` và đặt một giá trị riêng cho môi trường local. |
| Backend không kết nối được SQL Server | Kiểm tra dịch vụ SQL Server, tên server, quyền tài khoản Windows và ODBC Driver 18. |
| Web mở được nhưng API trả `502` | Kiểm tra `/health` của backend và cổng đích trong `frontend/vite.config.js`. |
| Cổng `5001` hoặc `5173` bị chiếm | Kiểm tra tiến trình đang dùng cổng. Nếu đổi cổng backend, cập nhật cả proxy Vite. |
| Không thấy email hoặc OTP thật ở bản local | Đọc các tệp trong `local-data/mail/`. Bản local lưu thư tại máy. |

### 8.6. Tệp cấu hình và bí mật

| Tệp | Mục đích |
|---|---|
| `.env` hoặc `.env.local` | Cấu hình backend local, SQL Server và JWT. |
| `frontend/.env` | Biến công khai của Vite như `VITE_API_BASE_URL` khi cần ghi đè cấu hình mặc định. |
| `.env.vercel.example` | Mẫu tên biến cho môi trường triển khai. Secret thật được đặt trong cấu hình môi trường của dịch vụ triển khai. |

Không đưa mật khẩu, JWT secret, khóa thanh toán, thông tin SMTP hoặc bản sao lưu chứa dữ liệu thật lên Git. Các biến bắt đầu bằng `VITE_` có thể xuất hiện trong mã frontend gửi tới trình duyệt.

## 9. Quy định sử dụng AI

Nhóm có thể dùng ChatGPT, Gemini, Claude, GitHub Copilot, Cursor, Antigravity hoặc công cụ tương tự để phân tích yêu cầu, hỗ trợ viết mã, rà lỗi và đề xuất kiểm thử. Ghi lại các lần sử dụng AI có ảnh hưởng đến mã nguồn, tài liệu hoặc quyết định kỹ thuật trong `AI_AUDIT_LOG.md`, `PROMPTS.md`, `CHANGELOG.md` và `REFLECTION.md` theo nội dung tương ứng.

Mỗi thành viên chịu trách nhiệm giải thích, kiểm chứng và bảo vệ phần việc đã nộp. Với các luồng như giữ bàn, thanh toán cọc và hoàn tiền, hồ sơ kiểm thử cần ghi rõ điều kiện đầu vào, kết quả mong đợi và kết quả thực tế. Nêu rõ các ca dùng dữ liệu mô phỏng và các ca đã chạy với dịch vụ thật. Không đưa dữ liệu khách hàng hoặc thông tin xác thực vào prompt và nhật ký.
