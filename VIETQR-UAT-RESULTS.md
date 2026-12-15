# Kết quả kiểm thử VietQR Sandbox

Ngày kiểm thử 08/11/2026, giờ Việt Nam.

## Kết quả

- Lấy token từ dev.vietqr.org thành công HTTP 200, Bearer, 300 giây.
- API generate-customer trả QR động, tài khoản MB đúng cấu hình và nội dung có tiền tố VietQR.
- Tạo riêng bàn UAT-VIETQR, phiên QR và hóa đơn thử DH100117, số tiền 10.000đ.
- Trình duyệt mở trang checkout thật và đọc dữ liệu từ API/database, không giả lập API thanh toán.
- Gọi API test/transaction-callback của VietQR trả SUCCESS.
- VietQR gọi token_generate và transaction-sync qua HTTPS công khai, cả hai trả HTTP 200.
- Database chuyển hóa đơn sang Paid, amount_paid bằng 10000, tạo một Payments.
- Popup tiếng Việt hiển thị mã DH100117. Không phát hiện lỗi JavaScript trong lượt kiểm thử.
- Gửi callback lần hai trả SUCCESS, vẫn chỉ có một Payments và amount_paid bằng 10000.
- Build frontend thành công. Vite còn cảnh báo bundle lớn.

Ảnh chứng minh được lưu tại local-data/vietqr-sandbox-success.png.
Chi tiết QR và phiên thử được lưu riêng tại local-data/vietqr-sandbox-completed.json, đã gitignore.

## Kết thúc kiểm thử

Đã xóa hóa đơn, payment, phiên QR và bàn thử bằng lệnh cleanup có kiểm tra nhãn.
Database xác nhận không còn hóa đơn DH100117 và payment thuộc hóa đơn này.
Luồng sử dụng giao dịch giả lập Sandbox. Chưa thực hiện chuyển tiền thật hoặc nghiệm thu production.

## Sửa lỗi phát hiện

Giữ token phiên bàn trong suốt checkout để callback đóng phiên không làm mất quyền đọc
trạng thái cuối và mở biểu mẫu đánh giá.
