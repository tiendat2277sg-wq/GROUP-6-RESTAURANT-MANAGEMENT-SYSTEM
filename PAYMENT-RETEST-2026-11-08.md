# Kiểm tra thanh toán và mã giảm giá

Ngày 08/11/2026. Kiểm tra bằng API đang chạy tại localhost:5001 và trình duyệt tại localhost:5173.

## Kết quả

43/43 ca kiểm tra API trong scripts/test-payment-flow.mjs đạt.
Danh sách chi tiết lưu ở local-data/payment-flow-results.json.

Đã kiểm tra

- Đăng nhập nhân viên và quản lý.
- Khách gửi đơn QR với BLACK COD WITH MISO và GRILLED SALMON.
- Backend lấy giá database, bỏ qua giá giả gửi từ client.
- Chặn đọc trạng thái khi thiếu quyền hoặc sai token bàn.
- Hóa đơn nhân viên vẫn tính các món chưa được bếp xử lý.
- Màn hình khách và nhân viên thống nhất số tiền còn phải trả, gồm phí phục vụ.
- Quản lý xác nhận tiền mặt, tạo đúng một payment, bàn Cleaning, phiên QR Closed.
- Khách đọc được Paid sau khi phiên đóng.
- Chặn xác nhận tiền mặt lặp, thiếu tiền, chấp nhận tiền dư và tính tiền thừa đúng.
- Quản lý thanh toán trực tiếp đóng phiên QR.
- Hai lượt gọi món trong cùng phiên QR cộng vào cùng hóa đơn.
- Nhân viên và quản lý áp dụng được mã khuyến mãi có sẵn.
- Mã sai bị từ chối, mã hết hạn và chưa đủ giá trị hóa đơn bị từ chối.
- Không cộng dồn giảm giá khi bấm áp dụng lại.
- Tải lại hóa đơn vẫn giữ mã và số tiền giảm.
- Checkout lấy mã gắn với hóa đơn, từ chối promo_code_id giả, ghi nhận sử dụng mã một lần.

Kiểm tra trình duyệt thực

- Đăng nhập nhân viên, mở Thanh toán, chọn bàn thử.
- Nhập WEEKEND10 và bấm Áp dụng mã nhận HTTP 200.
- Tạm tính 747.000đ, phí phục vụ 5% là 37.350đ.
- WEEKEND10 giảm 10% nhưng giới hạn tối đa 50.000đ theo dữ liệu hiện có.
- Tổng còn lại 734.350đ. Reload vẫn hiển thị mã đã áp dụng.
- Ảnh được lưu tại local-data/payment-promo-ui.png.
- Sandbox VietQR chạy lại thành công, hóa đơn DH100152 Paid và hiện popup trong trình duyệt.
- Gửi Test Callback lại không tạo thêm payment.

## Những lỗi đã sửa trong lượt này

- Mở hóa đơn khi món chưa Ready/Served làm subtotal và total_amount về 0.
- Tạo đơn chưa tính phí phục vụ, lịch sử khách bỏ qua phí và giảm giá.
- Mỗi lượt gọi món QR tạo một hóa đơn riêng nhưng màn hình nhân viên chỉ lấy hóa đơn mới nhất.
- Thanh toán trực tiếp của quản lý không đóng phiên QR.
- Áp mã khuyến mãi chỉ chấp nhận role admin mặc dù màn hình nhân viên có ô nhập mã.
  Đã cho phép Staff/Manager/Admin áp dụng mã có sẵn. Quản lý chương trình khuyến mãi vẫn thuộc các API quản lý.
- Không lưu mã đã áp dụng khi tải lại hóa đơn.
- So sánh hạn mã bằng Date của Node bị lệch múi giờ với SQL datetime. Đã dùng đồng hồ SQL.
- Checkout tin promo_code_id từ client. Đã gắn với mã lưu trên hóa đơn và khóa khi sử dụng.

## Phạm vi và dữ liệu

Các bàn, hóa đơn, mã khuyến mãi và payment tạo cho kiểm thử đã được dọn theo nhãn QA.
Database kiểm tra không còn bàn QA PAYMENT FLOW, QA UI PROMO hoặc VietQR Sandbox fixture.
Không thực hiện chuyển tiền thật.

Chưa kiểm tra trong lượt này

- VNPAY và thanh toán chuyển khoản Production.
- Tách hóa đơn, hoàn tiền, tổng hợp các hóa đơn cũ đã tồn tại riêng trước bản sửa.
- Toàn bộ kết hợp đặt cọc, đổi bàn, nâng cấp đặt bàn và voucher thành viên cá nhân.

## Hướng dẫn người dùng áp mã

Mở /staff/payments, chọn bàn đang phục vụ, nhập mã rồi bấm Áp dụng mã.
Xác nhận nhãn đã áp dụng và dòng Mã giảm giá trên hóa đơn trước khi thanh toán.
Với mã có sẵn, WEEKEND10 yêu cầu tạm tính ít nhất 200.000đ, giảm 10% tối đa 50.000đ.
Ngày hết hạn và lượt dùng phụ thuộc dữ liệu trong trang quản lý khuyến mãi.
