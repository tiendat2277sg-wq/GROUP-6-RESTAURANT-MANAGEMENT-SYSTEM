# Rà soát môi trường — 04/11/2026

## Kết luận

Các thành phần cần để chạy và phát triển bản Windows local đã có: Node 24, npm, Git, VS Code, SQL Server 2019, ODBC Driver 18 x64, sqlcmd và thư viện JavaScript. Không cần MySQL, Docker, Python hoặc Visual Studio C++ Build Tools để chạy bản đã đóng gói hiện tại; native driver SQL đã nạp và kết nối thành công.

## Đã bổ sung và sửa

- Khai báo trực tiếp jsonwebtoken 9.0.3 và zod 4.4.3 trong dependencies, tránh phụ thuộc tình cờ vào thư viện con của package khác.
- Cài opentype.js cho công cụ tạo chữ SVG; đổi đường dẫn font Mac sang font local và cập nhật cách đọc font. Kiểm tra tạo được Hello, Welcome, To vào tệp kiểm thử, không ghi đè thiết kế hiện có.
- Sửa npm run lint để dùng cấu hình có sẵn trong frontend, thêm cấu hình thư mục ESLint cho VS Code.
- Cài extension ESLint và Microsoft SQL Server; SQL Tools Service đã nằm trong extension. Thêm profile Phurai Local dùng Windows Authentication, không lưu mật khẩu.
- Sửa script khởi tạo schema dùng thư mục temp Windows và tên DB_DATABASE thống nhất. Chỉ kiểm tra cú pháp, không chạy thao tác xóa/tạo lại database đang dùng.
- Thêm CHECK-ENVIRONMENT.cmd và scripts/check-environment.mjs; kết quả máy lưu vào local-data/environment/audit.json.

## Kiểm chứng

- Build frontend thành công.
- Kết nối SQL Windows Authentication thành công; database có 20 món từ seed hiện tại.
- API/menu/đăng nhập/OTP local/QR và transaction: bộ kiểm tra local thành công.
- Socket.IO kết nối WebSocket thành công.
- Tạo buffer Excel đọc lại được; tạo buffer PDF thành công. Kiểm tra này không chứng nhận bố cục và toàn bộ ký tự tiếng Việt của mọi báo cáo.
- SQL Tools Service, Node/native SQL driver và các dependencies có mặt. VS Code SQL profile đã cấu hình; chưa thao tác toàn bộ giao diện extension.

## Những điểm còn lại thuộc mã nguồn, không phải thiếu môi trường

- ESLint: 591 errors, 36 warnings trong frontend. Log tại local-data/logs/lint-check.log. Không tắt quy tắc hoặc sửa hàng loạt ngoài phạm vi setup.
- npm audit báo 37 vấn đề từ cây thư viện hiện có (20 moderate, 15 high, 2 critical). Chưa chạy audit fix --force vì có thể đổi phiên bản và hành vi ứng dụng.
- Các tính năng Google/Gemini/SePay vẫn tắt theo yêu cầu bản local. Không cần bổ sung API key cho chế độ này.
- SQL Server/ODBC/VS Code/Git là phần mềm cài trên máy, không được đóng gói như một hệ điều hành. Runtime Node và thư viện dự án vẫn có trong gói dự án.

Mở lại VS Code để nhận extension mới. Vào thanh SQL Server, chọn profile **Phurai Local - Windows Authentication** để xem database. Chạy CHECK-ENVIRONMENT.cmd khi cần tự kiểm tra lại máy.
