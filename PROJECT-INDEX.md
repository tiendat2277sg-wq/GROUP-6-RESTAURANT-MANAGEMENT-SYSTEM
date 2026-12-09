# Chỉ mục tra cứu

- `LOCAL-GUIDE.md`: cách chạy, tài khoản mẫu, giới hạn offline, sao lưu/khôi phục.
- `.env`: cấu hình local và JWT secret riêng cho bản cài.
- `START-LOCAL.cmd`: điểm khởi động Windows.
- `backend/src/index.js`: Express, static frontend, QR local, chặn tích hợp online.
- `backend/src/config.js`: nạp cấu hình và kiểm soát kết nối ngoài máy.
- `backend/src/sql-driver.js`: chọn driver SQL; Windows Authentication dùng msnodesqlv8.
- `backend/src/db.js`, `backend/src/config/db.js`: pool SQL, truy vấn và transaction.
- `backend/src/routes/`, `controllers/`, `services/`: nghiệp vụ nhà hàng.
- `backend/src/email.js`: email/OTP vào local-data/mail trong bản local.
- `backend/src/uploads/`: dữ liệu ảnh người dùng tải lên.
- `frontend/src/`: React; `frontend/public/fonts/`: font đã lưu local.
- `database/System_Restaurant.sql`: schema và seed gốc; không dùng để cập nhật database đã có dữ liệu.
- `dist/`: giao diện đã build; `runtime/`: Node và npm; `node_modules/`: thư viện đã cài cho Windows x64.
- `scripts/backup-local.ps1`, `scripts/restore-local.ps1`: backup SQL và gói tự chạy; restore không ghi đè database tồn tại.
- `scripts/verify-local.mjs`, `local-data/verification.json`: kiểm chứng API, đăng nhập, QR, email và SQL transaction.
- `local-data/legacy-cloud/`: cấu hình cloud cũ, chỉ giữ để tra cứu.
- `package-lock.json`: phiên bản thư viện chính xác. Không cần npm install để chạy gói hiện có.

## Những thay đổi chính ngày 04/11/2026

Chuyển Azure/URL production sang localhost; dùng SQL Server có sẵn với Windows Authentication; thống nhất driver SQL trong mọi module để hỗ trợ transaction; đổi tiền tố tham số truy vấn tránh xung đột ODBC. Tắt Google/Gemini/SePay, lưu email vào file, tạo QR nội bộ, tải font về máy, chặn tài nguyên ngoài máy, thêm runtime Windows và bộ sao lưu/khôi phục. Bản gốc được đóng gói trước khi chỉnh sửa.

- WINDOWS-ENVIRONMENT.md, local-data/environment/: hồ sơ môi trường máy; scripts/setup-windows.ps1: cài Node/PATH và lối tắt từ runtime đi kèm.

- ENVIRONMENT-AUDIT.md: phần còn thiếu đã bổ sung, kết quả kiểm chứng và các vấn đề mã nguồn chưa nằm trong phạm vi setup.

- VERCEL-DEPLOY.md: hướng dẫn triển khai sau này, dịch vụ cần tạo và giới hạn kiểm chứng.
- vercel.json, .env.vercel.example, .vercelignore: cấu hình cloud và mẫu biến môi trường không có bí mật.
- scripts/build-vercel.mjs, scripts/check-vercel.mjs: build cloud và kiểm tra chuẩn bị.
- backend/src/storage.js, redis.js, routes/cron.js: Blob, realtime đa instance và tác vụ định kỳ trên cloud.
