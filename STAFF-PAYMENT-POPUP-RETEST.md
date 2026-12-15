# Kiểm tra popup thanh toán nhân viên

Ngày 08/11/2026.

## Phát hiện

Trang nhân viên dùng thông báo ngắn và phần xác nhận nội bộ QR. Popup dùng ở trang khách
chưa được nối vào phần nhân viên. Khi bàn chuyển Cleaning, hóa đơn đang xem có thể
bị xóa khỏi giao diện trước khi phần QR hoàn tất hiển thị thành công.

## Thay đổi

- Hiển thị PaymentConfirmedDialog độc lập với danh sách bàn đang phục vụ.
- Mở popup sau API checkout thành công, xác nhận tiền mặt thành công hoặc trạng thái
  Paid/Completed được backend trả về khi theo dõi chuyển khoản.
- Giữ hóa đơn đang theo dõi khi bàn rời danh sách đang phục vụ.
- Mỗi hóa đơn chỉ thông báo một lần trong phiên màn hình, không tự mở lại sau khi đóng.
- Dùng callback polling ổn định và bỏ tải lại hóa đơn Occupied sau khi bàn đã Cleaning.

## Kiểm thử trình duyệt

Tạo bàn, phiên QR và đơn riêng qua API gọi món thật.
Đăng nhập tài khoản nhân viên, chọn QR tại trang /staff/payments.

- Đơn còn chờ không có popup.
- Backend ghi nhận payment QR qua API thanh toán, popup xuất hiện với DH100153.
- Bấm nút hoàn tất thanh toán QR trên giao diện nhân viên, popup xuất hiện với DH100155.
- Sau khi bấm Tiếp tục và chờ thêm 4 giây, popup không tự mở lại.
- Không phát hiện lỗi JavaScript trong hai lượt.
- Dữ liệu thử được dọn bằng kiểm tra nhãn QA UI POPUP.

Ảnh được lưu trong local-data/staff-bank-payment-popup.png và local-data/staff-bank-manual-popup.png.

## Giới hạn

Hai ca này kiểm tra popup theo trạng thái thanh toán đã được backend ghi nhận.
Chưa kích hoạt tự xác nhận chuyển tiền MB thật cho các hóa đơn thông thường.
VietQR đang ở Sandbox. Bản ghi thanh toán do nhân viên xác nhận không tự chứng minh
ngân hàng đã báo có. Cần đối chiếu tiền thực nhận trước khi xác nhận thủ công.
