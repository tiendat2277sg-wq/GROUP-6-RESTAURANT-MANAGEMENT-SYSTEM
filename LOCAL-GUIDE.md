# FUKU — bản local Windows

## Chạy ứng dụng

Mở `START-LOCAL.cmd`, sau đó vào http://localhost:5001. Giữ cửa sổ chạy mở; Ctrl+C để dừng. Nếu một bản đã chạy ở cổng 5001, dùng bản đó hoặc dừng tiến trình trước khi chạy lại.

Gói đã kèm Node.js 24.11.0, npm, node_modules, frontend đã build, ảnh, video và font. Chạy bình thường không cần Internet, Docker, Azure hay tài khoản dịch vụ cloud. SQL Server là dịch vụ cài trên Windows, không nằm trong ZIP. Máy hiện tại đã có SQL Server và ODBC Driver 18.

`START-LOCAL.cmd` và `npm run dev:backend` chỉ nạp cấu hình local từ `backend/.env.local` hoặc `.env.local` ở gốc. Cấu hình SQL Server nội bộ trong file local. Khi thiếu `JWT_SECRET`, backend tạo khóa riêng cho máy trong `local-data`. Backend từ chối cấu hình SQL Server từ xa khi chạy bằng các lệnh này.

Với database mới, dùng `npm run db:init` để nạp dữ liệu mẫu hoặc `npm run db:init:local` để nạp bộ dữ liệu lịch sử. Cả hai lệnh kiểm tra database trống trước khi tạo bảng.

## Đăng nhập dữ liệu mẫu

> Database online dùng chung của nhóm có tài khoản riêng `*@fuku.vn` (xem README.md). Bảng dưới chỉ áp dụng khi nạp database local mới từ `database/System_Restaurant.sql`.

| Vai trò | Email | Mật khẩu ban đầu |
|---|---|---|
| Admin | phuadmin@phurai.vn | Local@2026! |
| Manager | phumanager@phurai.vn | Local@2026! |
| Staff | phustaff1@phurai.vn | Local@2026! |

Đây là dữ liệu mẫu từ `database/System_Restaurant.sql`, không phải bản sao dữ liệu đang chạy trên cloud. Có thể đổi mật khẩu trong ứng dụng.

## Dữ liệu và các chức năng offline

- SQL Server: `localhost`, database `System_Restaurant`, Windows Authentication qua ODBC Driver 18. Tài khoản Windows chạy app phải có quyền với database.
- Backend/frontend cùng cổng 5001, chỉ lắng nghe `127.0.0.1`.
- Email/OTP được lưu thành JSON trong `local-data/mail/`; mở tệp mới nhất để đọc mã hoặc nội dung. Không gửi email thật.
- QR bàn ăn tạo bằng thư viện trên máy. URL localhost chỉ dùng trên chính máy này; điện thoại khác không truy cập được.
- Thanh toán tiền mặt và xác nhận của nhân viên dùng luồng sẵn có. QR chuyển khoản được thay bằng thông báo thanh toán tại quầy, không giả lập giao dịch ngân hàng thành công.
- Google Sign-In, Gemini AI và webhook/xác nhận SePay bị tắt. Dùng đăng nhập email/mật khẩu và báo cáo thông thường.
- Font, ảnh và video giao diện được đóng gói local. CSP chặn nội dung ngoài máy; backend chặn fetch ra Internet. Ảnh URL bên ngoài do người dùng tự nhập sẽ không tải trong chế độ này.

## Sao lưu và tra cứu

Dừng ứng dụng trước khi sao lưu để database và ảnh tải lên cùng một thời điểm. Từ PowerShell tại thư mục dự án:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/backup-local.ps1
```

Gói ZIP mới xuất hiện tại `D:\GROUP-6-RESTAURANT-MANAGEMENT-SYSTEM-main\local-packages` trên máy này (script dùng đường dẫn tương đối nên có thể truyền `-OutputDirectory` khi chuyển máy). Mỗi gói chứa mã nguồn, runtime, thư viện, dist, uploads, thư local và `local-data/backup/System_Restaurant.bak`. Kèm tệp SHA-256 để kiểm tra tính toàn vẹn. Bản SQL được kiểm tra bằng `RESTORE VERIFYONLY ... WITH CHECKSUM`. Gói chứa cấu hình và dữ liệu riêng của bản local.

Bản gốc trước chuyển đổi: `original-2026-11-04.zip` trong thư mục trên. Cấu hình Docker/cloud cũ lưu để tra cứu tại `local-data/legacy-cloud/`, không tham gia khởi động.

## Khôi phục sang máy Windows khác

1. Giải nén ZIP vào thư mục riêng.
2. Cài SQL Server cùng phiên bản chính hoặc mới hơn máy nguồn, ODBC Driver 18 x64 và sqlcmd. Windows x64; tài khoản khôi phục cần quyền tạo database và ghi thư mục backup của SQL Server.
3. Chạy `powershell -ExecutionPolicy Bypass -File scripts/restore-local.ps1`.
4. Mở `START-LOCAL.cmd`.

Script khôi phục dừng nếu đã có database cùng tên để không ghi đè dữ liệu. SQL Server installer/ODBC installer không kèm trong ZIP; muốn cài máy mới hoàn toàn offline cần chuẩn bị sẵn các bộ cài đó.

## Sửa mã và kiểm tra

```powershell
$env:PATH = "$pwd/runtime;$env:PATH"
runtime/npm.cmd run build
runtime/node.exe scripts/verify-local.mjs
```

Chạy ứng dụng trước khi chạy verify. Kết quả lưu ở `local-data/verification.json`. Nếu đổi mật khẩu admin, đặt `LOCAL_TEST_PASSWORD` khi kiểm tra. Xem cấu trúc dự án và danh mục gói ở `PROJECT-INDEX.md`. Không chạy lại script khởi tạo schema trên database đang dùng; schema gốc là script tạo lại dữ liệu.
`SQL Server máy nguồn: 2019 (15.0.2000.5). Script hiện dùng instance mặc định MSSQLSERVER; nếu dùng named instance cần đổi tên server và tài khoản dịch vụ trong script.`

Môi trường máy và lối tắt Desktop: xem WINDOWS-ENVIRONMENT.md. Dùng OPEN-LOCAL.cmd để chạy nền/mở trình duyệt, STOP-LOCAL.cmd để dừng, START-DEV.cmd để lập trình.
