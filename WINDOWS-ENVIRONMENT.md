# Môi trường Windows — 04/11/2026

Đã cấu hình cho tài khoản Admin:

- Node.js 24.11.0, npm/npx 11.6.2 ở `%LOCALAPPDATA%\Programs\PhuraiNode`, thêm vào PATH của người dùng. Bản runtime đi kèm dự án vẫn hoạt động độc lập.
- Git for Windows 2.56.0.windows.4 cài bằng WinGet, tại C:\Program Files\Git.
- VS Code đã có sẵn; thêm tasks Open local, Development, Build và Verify trong `.vscode/tasks.json`.
- SQL Server 2019: dịch vụ MSSQLSERVER đang chạy, chế độ Automatic. Kết nối bằng tài khoản Windows hiện tại.
- ODBC Driver 18 (64-bit), sqlcmd đã có sẵn và được kiểm tra với database local.

## Sử dụng hằng ngày

Trên Desktop có bốn lối tắt:

1. **Phurai - Mo ung dung**: khởi động backend ẩn nếu chưa chạy rồi mở http://localhost:5001. Nếu ứng dụng đã chạy, dùng lại phiên đó.
2. **Phurai - Dung ung dung**: dừng đúng tiến trình backend do script quản lý; kiểm tra đường dẫn chương trình trước khi dừng.
3. **Phurai - Lap trinh**: dừng bản chạy nền, mở backend + Vite. Giao diện phát triển: http://localhost:5173. Giữ cửa sổ này mở; Ctrl+C để dừng cả hai.
4. **Phurai - VS Code**: mở thư mục mã nguồn.

Sau khi sửa frontend, chạy `npm run build` rồi mở bản local để xem bản build mới. Trong chế độ lập trình Vite tự cập nhật frontend; sửa backend cần khởi động lại chế độ lập trình.

Mở terminal/VS Code mới để nhận PATH mới. Kiểm tra:

```powershell
node -v
npm -v
git --version
sqlcmd -S localhost -E -C -Q "SELECT DB_NAME()"
```

Không cần đổi ExecutionPolicy toàn máy. Các lối tắt chỉ dùng Bypass cho phiên PowerShell của script. Ứng dụng không tự khởi động cùng Windows; chỉ SQL Server tự khởi động.

## Hồ sơ và đóng gói

- `local-data/environment/before-setup.json`: PATH người dùng trước khi thêm Node.
- `local-data/environment/machine.json`: phiên bản, vị trí công cụ và trạng thái dịch vụ sau cài đặt.
- `scripts/setup-windows.ps1`: thiết lập lại Node/PATH và lối tắt trên máy Windows từ bộ runtime đi kèm. Git/SQL/ODBC/VS Code là phần mềm cài riêng.
- `scripts/backup-local.ps1`: tạo gói mới chứa thay đổi môi trường của dự án và database; không phải bản sao toàn bộ hệ điều hành.

Đã kiểm tra npm run dev:full trên Windows: Vite cổng 5173 trả HTTP 200, proxy API lấy được 20 món từ database. Bộ kiểm chứng local tiếp tục lưu ở local-data/verification.json.

Rà soát bổ sung: xem ENVIRONMENT-AUDIT.md; đã cài extension ESLint/Microsoft SQL Server và thêm CHECK-ENVIRONMENT.cmd.
