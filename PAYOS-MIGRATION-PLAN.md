# Kế hoạch chuyển thanh toán sang payOS

Ngày cập nhật: 09/11/2026. Đã chuyển giao diện QR ngân hàng và VNPAY sang payOS; giữ tiền mặt. Đã lưu cấu hình riêng, xác nhận webhook với payOS và kiểm thử API. Xem PAYOS-SETUP.md để chạy và kiểm tra. Chưa thực hiện chuyển tiền thật để xác nhận toàn bộ luồng popup.

## Người dùng chuẩn bị

1. Tạo tài khoản tại https://my.payos.vn, xác minh cá nhân/doanh nghiệp trên hệ thống của payOS.
2. Liên kết ngân hàng nhận tiền và tạo kênh thanh toán.
3. Lưu PAYOS_CLIENT_ID, PAYOS_API_KEY, PAYOS_CHECKSUM_KEY vào .env.local trên máy (không đưa vào frontend, Git hoặc chat).
4. Đăng ký webhook HTTPS sau khi backend đã được triển khai và kiểm thử xác minh chữ ký.

Tài liệu hiện tại xác nhận payOS không cung cấp Sandbox riêng; API là production. Không dùng thẻ NCB/OTP Sandbox VNPAY để thử payOS. Người dùng tự thực hiện giao dịch thật sau khi xem số tiền và tài khoản nhận tiền.

## Thay đổi dự kiến sau khi xác định phạm vi

- Dùng SDK chính thức @payos/node; SDK tạo link và xác minh webhook.
- Backend tạo payment attempt lưu orderCode riêng, liên kết order_id, số tiền đồng nguyên, paymentLinkId và trạng thái; lấy số tiền từ database và kiểm tra quyền hóa đơn.
- Dùng mô tả ngắn phù hợp giới hạn kênh ngân hàng; không dùng mô tả để tự tìm một hóa đơn khác.
- Webhook xác minh chữ ký bằng checksum key, đối chiếu paymentLinkId/orderCode/số tiền/tiền tệ/trạng thái trước khi ghi nhận.
- Xử lý dữ liệu mẫu khi xác nhận webhook mà không tạo Payment hoặc doanh thu; chống ghi trùng theo giao dịch, cập nhật dưới khóa database và giữ đúng một Payment.
- Trạng thái thanh toán đi qua luồng chung để đóng QR, giải phóng bàn, cập nhật hóa đơn và thông báo. Giữ quy tắc chuẩn hóa đồng nguyên đã sửa cho VNPAY.
- Redirect/return/cancel không tự xác nhận thanh toán. Khi quay về, frontend lấy trạng thái từ backend để hiện popup; hỗ trợ đối soát qua API payOS nếu webhook chậm.
- Bổ sung payOS webhook vào gateway local cổng 5002. Quick tunnel đổi URL sau khi khởi động lại; dùng domain cố định khi triển khai lâu dài.
- UI giữ tiền mặt. Phạm vi thay QR/VNPAY sẽ theo lựa chọn người dùng. Không thay phương thức trên các Payment lịch sử.
- Không cho xác nhận thủ công phương thức ledger payOS bằng API checkout nhân viên.

## Kiểm thử cần hoàn tất

- Cấu hình thiếu; xác thực/quyền truy cập; số tiền lấy từ DB; chuẩn hóa tiền lẻ.
- Chữ ký sai; số tiền sai; sai đơn/link; callback mẫu; callback trùng; webhook và polling cùng xác nhận; hóa đơn đã Paid/Cancelled; hóa đơn thay đổi số tiền.
- Cancel/return giả không đánh dấu Paid; webhook thật hoặc truy vấn API đã xác minh mới cập nhật thanh toán.
- Trên tài khoản thật: tạo link, người dùng xem/chuyển khoản giá trị nhỏ, nhận webhook, kiểm tra đúng một Payment, trạng thái bàn/QR và popup.

## Tài liệu chính thức đã đọc

- https://payos.vn/docs/api/
- https://payos.vn/docs/sdks/back-end/node/
- https://payos.vn/docs/du-lieu-tra-ve/webhook/
- https://payos.vn/docs/moi-truong-test/
- https://github.com/payOSHQ/payos-lib-node
