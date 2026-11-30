# Đối chiếu tích hợp VietQR ngày 08/11/2026

## Phạm vi

Đối chiếu năm API do hỗ trợ VietQR gửi và chạy lại giao dịch Sandbox qua HTTPS
đăng ký merchant FUKU. Việc kiểm thử dùng API VietQR thật trên môi trường dev.

| API | Đối chiếu và kết quả |
| --- | --- |
| Backend POST /vqr/api/token_generate | Basic Authentication, phản hồi access_token/token_type/expires_in=300. Hợp lệ trả 200, sai thông tin trả 401. |
| Backend POST /vqr/bank/api/transaction-sync | Bearer JWT có kiểm tra thuật toán, issuer, audience, hạn dùng. Phản hồi error/errorReason/toastMessage/object.reftransactionid. |
| VietQR dev POST /vqr/api/token_generate | Dùng cặp thông tin hệ thống được VietQR cấp. Đã nhận Bearer token thành công. |
| VietQR dev POST /vqr/api/qr/generate-customer | QR động qrType=0, bankCode=MB, amount nguyên, mã DH ngắn hơn giới hạn content=23 và orderId=13 ký tự. |
| VietQR dev POST /vqr/bank/api/test/transaction-callback | Dùng content do Generate QR trả về gồm tiền tố VQR, amount và bankAccount của response. Đã trả SUCCESS và callback về máy. |

## Sửa bổ sung

- Kiểm tra transactiontime, referencenumber, kiểu orderId và sự thống nhất mã hóa đơn trong callback.
- Quan sát Sandbox thực tế gửi orderId rỗng ở lần gửi lại. Chấp nhận trường hợp này khi
  nội dung chứa duy nhất một mã hợp lệ. Nếu có orderId thì bắt buộc phải khớp.
- Khi VIETQR_ENVIRONMENT khác production, chỉ cho phép ghi nhận hóa đơn thử trong
  local-data/vietqr-sandbox.json với đúng amount và content do provider trả về.
- Chặn callback ghi nhận tiền vào đơn Cancelled trong bộ xử lý thanh toán dùng chung.
- Mặc định callback hoạt động theo giới hạn Sandbox. Thiếu file giao dịch thử trả 409.

## Bằng chứng kiểm tra

- DH100118 chuyển sang Paid và popup xuất hiện trong trình duyệt, không phát hiện lỗi JavaScript.
- Lượt gửi lại ban đầu lộ trường orderId rỗng từ Sandbox. Đã bổ sung tương thích và chạy lại.
- DH100119 callback đầu và gửi lại sau bản sửa đều SUCCESS, database vẫn có đúng
  một payment 10.000đ, amount_paid vẫn bằng 10.000đ.
- DH100120 đã Cancelled, callback bị từ chối, amount_paid=0 và số payment=0.
- Sai token, token hết hạn trả 401. Sai tài khoản, thiếu timestamp, orderId không khớp trả 400.
- Giao dịch cho hóa đơn khác trong chế độ Sandbox và sai amount trả 409.
- Ghi nợ được bỏ qua, không tạo thanh toán.
- Các bàn, phiên QR, hóa đơn và payment thử đã được dọn có kiểm tra nhãn.
- Build frontend và kiểm tra cú pháp backend thành công.

## Phần còn lại trước khi thanh toán thật

- QR API hiện được nối cho hóa đơn Sandbox thử qua script. Các hóa đơn thông thường
  vẫn tạo QR local. Chưa tích hợp API Generate QR vào toàn bộ luồng thanh toán đơn hàng,
  đặt cọc, nâng cấp đặt bàn và thẻ quà tặng.
- Chưa có URL HTTPS cố định, thông tin production, nghiệm thu production và giao dịch thật.
- Cần cơ chế lưu giao dịch QR tạo ra để đối soát content/amount/orderId và lịch sử
  callback cho các luồng production. File fixture chỉ phục vụ kiểm thử local.
- Script lấy token cho mỗi thao tác kiểm thử. Khi triển khai cần quản lý cache token
  và việc hết hạn/khởi tạo lại QR trong luồng nghiệp vụ.
- Chưa kiểm chứng retry tự động do nhà cung cấp thực hiện khi backend mất kết nối.
  Ca đã kiểm chứng là chủ động gửi lại Test Callback.

Không còn căn cứ kỹ thuật để yêu cầu người dùng chờ cấp tài khoản UAT trước khi
thực hiện bộ API Sandbox này. Dù giao diện web từng báo không có tài khoản UAT,
token, tạo QR và callback Sandbox đã được xác minh hoạt động.

## Tài liệu đã mở và đối chiếu

- https://api.vietqr.vn/vi/api-vietqr-callback/api-get-token
- https://api.vietqr.vn/vi/api-vietqr-callback/api-transaction-sync
- https://api.vietqr.vn/vi/api-vietqr-callback/goi-api-get-token
- https://api.vietqr.vn/vi/api-vietqr-callback/goi-api-generate-vietqr-code
- https://api.vietqr.vn/vi/api-vietqr-callback/goi-api-test-callback
