# VNPAY Sandbox

## Kiểm thử lại độc lập — 08/11/2026 17:36

- 19/19 ca hồi quy đạt; log local-data/logs/vnpay-retest-latest.log.
- Hóa đơn QA 100168 ban đầu 50.724,40đ, URL VNPAY gửi 5072400 (50.724đ).
- Thanh toán bằng thẻ NCB Sandbox và OTP thử trong chính tab có phiên nhân viên; VNPAY tự chuyển về /staff/payments, popup “Đã thanh toán thành công · DH100168” hiển thị, không cần mở lại Return URL thủ công.
- Đối chiếu DB: Paid, total_amount=amount_paid=50724; đúng một Payment phương thức VNPAY; attempt Completed.
- Bằng chứng: local-data/vnpay-retest-evidence.json, local-data/vnpay-retest-latest-popup.png.
- Đã dọn toàn bộ fixture QA và Payment mô phỏng, không sửa hóa đơn thật.

## Đính chính và sửa nguyên nhân thực tế — 08/11/2026 17:24

Nhận định trước đó về thiếu kích hoạt IPN là chưa chính xác. Backend đã nhận callback của giao dịch `DH100154X5358dc424babfdf0` nhưng trả `04 Invalid amount`.

Đã tái hiện độc lập trên hóa đơn QA 100163: tạo URL với `vnp_Amount=5072440` (50.724,40đ); VNPAY Sandbox trả callback có chữ ký hợp lệ với `vnp_Amount=5072400` (50.724đ). Backend trước đây so sánh hai số khác nhau nên chặn thanh toán.

Đã sửa:
- Tạo URL/attempt mới bằng số tiền VND làm tròn đến đồng nguyên trước khi nhân 100.
- Hỗ trợ attempt cũ có phần lẻ bị Sandbox cắt xuống đồng nguyên; chỉ chấp nhận đúng số tiền đó, chữ ký hợp lệ, hóa đơn chưa đổi.
- Dưới khóa giao dịch, kiểm tra lại số tiền; chỉ cho phép điều chỉnh phần làm tròn nhỏ hơn 1đ trên luồng VNPAY đã xác minh. Hóa đơn và Payment lưu cùng số tiền thực nhận. Không nới kiểm tra tiền cho các phương thức khác.
- Kiểm thử 19 ca đạt, gồm attempt mới/cũ, sai chữ ký, thiếu 1đ vẫn bị từ chối, gửi trùng và đối chiếu tổng hóa đơn/ledger.

Kiểm chứng bên ngoài sau sửa: giao dịch Sandbox `DH100163Xb5a32ba2f9a86ead`, VNPAY TransactionNo `15729455`, tự gửi IPN; backend trả `00 Confirm Success`; đúng một Payment 50.724đ, hóa đơn Paid/total_amount=amount_paid=50724; popup “Đã thanh toán thành công · DH100163” hiển thị trên trang staff.

Lúc 17:25:13 hóa đơn khách 100154 đã được xác nhận qua phương thức Cash (Payment 100099, transaction_ref NULL), không phải do callback VNPAY. Đã giữ nguyên bản ghi này và không tạo Payment VNPAY thứ hai. Nếu IPN cũ gửi lại, backend sẽ trả 02 vì hóa đơn đã Paid. Công cụ SIT search và API QUERYDR trả HTTP 403 trong lần tra cứu, nhưng đây không phải nguyên nhân lỗi số tiền.

Đã dọn hóa đơn QA 100163 và Payment thử sau khi lưu bằng chứng để không làm tăng doanh thu. Ảnh popup sau sửa: local-data/vnpay-rounding-fixed-popup.png. Log tái hiện trước sửa: local-data/logs/vnpay-rounding-before-fix.log. Log 19 ca hồi quy: local-data/logs/vnpay-rounding-regression.log.

Các nhận định “cần kích hoạt IPN” ở phần lịch sử dưới đây đã được thay thế bằng kết luận dựa trên lỗi tiền lẻ này.

## Kiểm tra ngày 08/11/2026 — IPN và popup

- Bộ kiểm thử chính thức VNPAY SIT giao dịch 5571828: cả 6 ca Đạt (00 thành công, 00 ghi nhận thất bại, 01 không tìm thấy, 02 gửi trùng, 04 sai số tiền, 97 sai chữ ký).
- Dùng hai hóa đơn QA độc lập 100159 và 100160, dừng ở OTP theo hướng dẫn SIT. IPN từ VNPAY ghi nhận đúng một Payment VNPAY 10.000đ cho hóa đơn QA thành công.
- Return URL hợp lệ trên phiên nhân viên đã hiển thị popup “Đã thanh toán thành công · DH100159”.
- Ảnh kết quả SIT: local-data/vnpay-sit-results.png (không đưa khóa bí mật vào báo cáo).
- Cấu hình IPN trong công cụ SIT và vượt qua bộ test chưa đủ để kết luận cổng Sandbox tự gửi callback cho mọi giao dịch. Hóa đơn khách 100154 vẫn Billed/amount_paid=0 lúc kiểm tra; không xác nhận thủ công thay VNPAY.
- Cần VNPAY xác nhận đăng ký/kích hoạt IPN tự động cho merchant STNPO0GN bằng URL đường hầm đã lưu. Đường hầm phải còn hoạt động. API QUERYDR được thử chẩn đoán chỉ đọc nhưng phía VNPAY trả HTTP 403, nên không dùng làm đường xác nhận dự phòng.
- UI giữ hóa đơn VNPAY đang chờ trong sessionStorage theo tài khoản, tiếp tục poll sau reload; hiển thị cảnh báo không thanh toán lại khi chưa nhận xác nhận. Chỉ hiện popup khi backend xác nhận Paid.
- Backend ghi log an toàn [VNPAY return]/[VNPAY IPN] với mã tham chiếu và mã kết quả, không ghi khóa ký/chữ ký/URL đầy đủ.
- Build frontend và 14 ca kiểm thử hồi quy VNPAY đều đạt.
- Sau khi lưu bằng chứng, đã dọn hai hóa đơn QA 100159/100160 và Payment mô phỏng để không làm tăng doanh thu. Không thay đổi hóa đơn 100154 của khách. Vì dữ liệu QA đã dọn, không chạy lại SIT trên các mã QA cũ; tạo bộ QA mới nếu cần.
- Ảnh popup đã xác minh: local-data/vnpay-popup-confirmed.png. Ảnh trạng thái chờ giữ sau reload cho hóa đơn 100154: local-data/vnpay-pending-confirmation.png.

Đã nối nút VNPAY trên trang nhân viên với API tạo URL và callback xác thực.
Chỉ dùng cổng https://sandbox.vnpayment.vn/paymentv2/vpcpay.html.

## Người dùng chuẩn bị

Đăng ký merchant test tại https://sandbox.vnpayment.vn/devreg/.
Lấy vnp_TmnCode và vnp_HashSecret do VNPAY gửi về.
Điền vào .env.local

```dotenv
VNPAY_TMN_CODE=
VNPAY_HASH_SECRET=
VNPAY_FRONTEND_URL=http://localhost:5173
VNPAY_RETURN_URL=http://localhost:5173/api/payments/vnpay_return
```

Thông tin merchant và secret do VNPAY cấp đã được lưu riêng trong .env.local.
Không lưu khóa trong frontend hoặc Git.
Sau khi điền, khởi động lại backend.

IPN URL khi thử trên máy qua đường hầm hiện tại

```text
https://attention-fundamental-shareholders-solving.trycloudflare.com/api/payments/vnpay_ipn
```

Nếu VNPAY yêu cầu Return URL công khai, có thể đăng ký đường dẫn dưới đây và
đặt VNPAY_RETURN_URL trùng với địa chỉ đã đăng ký

```text
https://attention-fundamental-shareholders-solving.trycloudflare.com/api/payments/vnpay_return
```

Gateway local cổng 5002 đã hỗ trợ hai endpoint GET này.
Đường hầm phải hoạt động và URL phải khớp đăng ký khi thực hiện thanh toán thử.
Return URL chuyển về frontend localhost:5173 để giữ phiên đăng nhập nhân viên.

## Luồng xử lý

- POST /api/payments/create_vnpay_url kiểm tra quyền trên hóa đơn, lấy tiền còn phải trả từ database,
  lưu VnpayPaymentAttempts, tạo URL có chữ ký HMAC-SHA512.
- GET /api/payments/vnpay_return xác minh chữ ký và chuyển về màn hình nhân viên.
  Endpoint này không đánh dấu thanh toán thành công.
- GET /api/payments/vnpay_ipn xác minh chữ ký, merchant, mã giao dịch, số tiền và trạng thái.
  IPN thành công đi qua bộ xử lý thanh toán chung, đóng phiên QR và đưa bàn sang Cleaning.
- Trang nhân viên theo dõi Paid và mở popup sau khi VNPAY chuyển người dùng về.
- Chặn việc xác nhận thủ công phương thức ledger VNPAY qua API checkout nhân viên.

## Kiểm tra đã thực hiện

scripts/test-vnpay.mjs chạy trong local với khóa giả chỉ nằm trong tiến trình kiểm thử,
không gửi yêu cầu thanh toán đến cổng VNPAY.

14 ca đạt, gồm thiếu cấu hình, tạo URL đúng Sandbox, số tiền lấy từ database,
sai chữ ký, sai số tiền, Return URL không đánh dấu Paid, IPN hợp lệ, gửi lại,
trạng thái Paid/Cleaning và đúng một bản ghi Payment có phương thức VNPAY.

Đã kiểm tra trình duyệt staff/payments có nút VNPAY và hiển thị thông báo
thiếu cấu hình khi chưa có tài khoản.

Đã mở cổng VNPAY bằng thông tin Sandbox được cấp và thanh toán bằng thẻ NCB thử
trong email ngày 08/11/2026. OTP thử được VNPAY chấp nhận.
Return URL có chữ ký hợp lệ trả vnp_ResponseCode=00 và vnp_TransactionStatus=00.
Đã quay về trang nhân viên FUKU.

Backend chưa nhận IPN từ VNPAY trong lượt thử này. Hóa đơn thử QA-VNPAY-LIVE
được giữ Pending để kiểm tra sau khi cấu hình IPN trong cổng SIT.
Đăng nhập https://sandbox.vnpayment.vn/vnpaygw-sit-testing/user/login
bằng email và mật khẩu đăng ký merchant để khai báo URL IPN ở trên.
Chưa xác minh toàn bộ luồng cập nhật Paid bằng IPN thực từ VNPAY.
Chưa cấu hình Production.

Tài liệu chính thức

- https://sandbox.vnpayment.vn/apis/docs/thanh-toan-pay/pay.html
- https://sandbox.vnpayment.vn/apis/docs/gioi-thieu/
