# Kết nối VietQR

Backend cung cấp POST /vqr/api/token_generate và POST /vqr/bank/api/transaction-sync.
Thông tin VIETQR_USERNAME, VIETQR_PASSWORD, VIETQR_TOKEN_SECRET được lưu trong .env.local đã gitignore.
Không dùng mật khẩu MB hoặc thông tin đăng nhập web cho API này.

Chạy scripts/start-vietqr-test.ps1 để mở gateway local cổng 5002 và tunnel HTTPS.
Gateway chỉ chuyển tiếp hai API VietQR tới backend 5001.
Lấy domain HTTPS trong local-data/logs/vietqr-tunnel-error.log.
Domain này thay đổi khi tạo tunnel mới. Máy và server phải hoạt động trong thời gian kiểm thử.

Trong VietQR API Service, đặt URL kết nối là domain HTTPS gốc, URL Path là vqr.
Username/password dùng các giá trị VIETQR_USERNAME và VIETQR_PASSWORD trong .env.local.
Sau đó Test Get Token và tiếp tục đăng ký.
local-data/vietqr-registration.txt lưu bản điền riêng tư của lần thiết lập hiện tại.

Callback được xác thực bằng JWT riêng có hạn 300 giây, kiểm tra tài khoản MB, chiều ghi có,
số tiền nguyên dương và một mã tham chiếu hợp lệ. Bộ xử lý thanh toán dùng khóa giao dịch
SQL và transaction_ref có tiền tố VQR để chống ghi nhận trùng. Sai dữ liệu trả lỗi.
Frontend theo dõi trạng thái thanh toán từ database để hiển thị popup.

Đã kiểm thử trọn luồng Sandbox qua dev.vietqr.org ngày 08/11/2026.
Xem VIETQR-UAT-RESULTS.md để tra kết quả và bằng chứng.
Thông tin VietQR cấp lưu trong VIETQR_SYSTEM_USERNAME và VIETQR_SYSTEM_PASSWORD của .env.local.
VIETQR_SANDBOX_ENABLED=true cho phép đúng ba API Sandbox trong chế độ local.

Lặp lại kiểm thử bằng runtime/node.exe scripts/vietqr-sandbox.mjs với các lệnh sau

- prepare tạo bàn, phiên QR, hóa đơn thử 10.000đ và gọi API tạo QR Sandbox.
- status đọc trạng thái hóa đơn và bản ghi thanh toán.
- callback yêu cầu VietQR giả lập thanh toán và gọi callback thật về backend.
- refresh tạo lại QR khi mã thử hết hạn.
- cleanup xóa dữ liệu thử có đúng nhãn Sandbox và lưu hồ sơ vào local-data/vietqr-sandbox-completed.json.

QR của hóa đơn thử được phục vụ qua đường dẫn thanh toán hiện có.
Các hóa đơn khác tiếp tục dùng QR chuyển khoản local.
Cần nghiệm thu và cấu hình môi trường production trước khi dùng API VietQR cho thanh toán thật.

Tài liệu chính thức

- https://api.vietqr.vn/vi/api-vietqr-callback/api-get-token
- https://api.vietqr.vn/vi/api-vietqr-callback/api-transaction-sync
