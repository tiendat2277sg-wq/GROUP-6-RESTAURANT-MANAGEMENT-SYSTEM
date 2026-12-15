# FUKU Omakase — Restaurant Management System

Mở **START-LOCAL.cmd**, truy cập http://localhost:5001.

Đọc [LOCAL-GUIDE.md](LOCAL-GUIDE.md) để xem tài khoản mẫu, dữ liệu, sao lưu và khôi phục.
Đọc [PROJECT-INDEX.md](PROJECT-INDEX.md) để tra cứu mã nguồn và những thay đổi.

Bản này chạy SQL Server local, email lưu vào file, QR tạo trên máy; Google/Gemini/SePay đã tắt. Gói kèm Node.js, thư viện và giao diện đã build. SQL Server và ODBC Driver 18 cần có trên máy.

## Tài khoản dùng chung của nhóm (database online)

Mật khẩu ban đầu: `Local@2026!` (đổi sau khi đăng nhập).

| Vai trò | Email |
|---|---|
| Admin | datadmin, huyadmin, phucadmin, hungadmin, phatadmin `@fuku.vn` |
| Manager | datmanager, huymanager, phucmanager, hungmanager, phatmanager `@fuku.vn` |
| Staff | datstaff, huystaff, phucstaff, hungstaff, phatstaff `@fuku.vn` |

Nếu tài khoản chưa tồn tại trong database, chạy các file SQL tạo tài khoản của nhóm trước khi đăng nhập.

## Chạy nhanh khi phát triển

```
npm install
npm run dev:full     # backend + frontend (http://127.0.0.1:5173)
npm run test:backend
```
