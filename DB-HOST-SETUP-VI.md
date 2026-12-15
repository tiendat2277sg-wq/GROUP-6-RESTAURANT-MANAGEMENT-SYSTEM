# Tạo SQL online để chuyển database FUKU

Cập nhật 10/11/2026. Chưa upload database lên bên thứ ba.

## Bản sao đã chuẩn bị

Đã BACKUP DATABASE System_Restaurant WITH COPY_ONLY, CHECKSUM và RESTORE VERIFYONLY thành công.
Bản dùng để chuyển: local-data/db-transfer/FUKU-before-cloud-20261110-210515.bak.
Manifest có SHA256: local-data/db-transfer/backup-manifest.json. 41 bảng; SQL Server 2019; giờ server hiện +420 phút (UTC+7). Backup này là snapshot; nếu tiếp tục sửa dữ liệu local, cần backup lại trước lần chuyển cuối.

## Bạn tạo host

1. Mở https://www.monsterasp.net/ và chọn Start for FREE. Tự đăng ký tài khoản, xác nhận email và điều khoản.
2. Vào https://admin.monsterasp.net/ → Databases → Add database.
3. Chọn Select FREE database, SQL Server 2025; không chọn MySQL/PostgreSQL.
4. Chọn collation khớp database gốc nếu wizard cho phép, chọn EU datacenter cho gói Free.
5. Create Database và chờ hoàn tất. Theo hướng dẫn chính thức, không cần tạo website để có database.
6. Gửi ảnh trang Overview/Connection sau khi tạo, che mật khẩu. Chưa upload/restore đến khi xác nhận đúng database đích trống.

Free plan có 1 database/1 GB, không có automatic backup. Remote access và TLS phải kiểm tra trước khi dùng Vercel.

## Sau khi có host

- Điền DB_SERVER (public endpoint), DB_PORT, DB_DATABASE, DB_USER, DB_PASSWORD vào .env.vercel.local trên máy; không gửi password vào chat. Tên DB/user do host cấp có thể khác System_Restaurant.
- Kiểm tra kết nối từ máy, cấu hình Remote access chỉ cho các nguồn cần thiết và kết nối từ Vercel.
- Chuyển bản .bak vào Databases → database mới → Backups → Upload BAK file; restore chỉ vào database đích đã xác nhận trống. Restore thay nội dung database đích.
- Đối chiếu đủ bảng, số lượng bản ghi theo bảng, khóa ngoại, schema auth/payment/chấm công; không chạy db:init hoặc seed gốc.
- Database host EU dùng giờ Berlin, không chỉnh riêng thành UTC+7 được. Cần sửa và test xử lý thời gian của ứng dụng trước release; đổi TZ trong Node không thay GETDATE của SQL server. Check-deploy --probe hiện sẽ cảnh báo để tránh phát hành nhầm.
- Sau kiểm thử mới cập nhật Environment Variables trên Vercel; local vẫn dùng DB local.

## Điều chỉnh khuyến nghị Azure

Azure SQL free tier hiện không hỗ trợ restore/convert database cũ vào free tier theo FAQ mới. Không dùng hướng dẫn tạo Free Azure SQL rồi restore .bak cho dự án này. Azure SQL gói phù hợp khác cần kiểm tra tương thích và chi phí riêng.

Nguồn:
- https://help.monsterasp.net/databases/mssql/create-database
- https://help.monsterasp.net/databases/mssql/restore
- https://help.monsterasp.net/databases/mssql/time-zones
- https://www.monsterasp.net/MSSQL-2025-Hosting/
- https://learn.microsoft.com/en-us/azure/azure-sql/database/free-tier-faq?view=azuresql-db
