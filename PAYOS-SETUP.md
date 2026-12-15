# payOS — cấu hình và kiểm tra FUKU

Cập nhật 09/11/2026. Giao diện dùng tiền mặt và payOS, giữ API cũ để tiếp nhận giao dịch lịch sử.

## Cấu hình riêng

Ba biến PAYOS_CLIENT_ID, PAYOS_API_KEY, PAYOS_CHECKSUM_KEY đã lưu trong .env.local được Git bỏ qua. Chỉ backend đọc khóa; không sao chép vào frontend hoặc tài liệu. PAYOS_FRONTEND_URL=http://localhost:5173 là địa chỉ quay lại FUKU trên máy hiện tại.

Frontend: http://localhost:5173. Backend: http://localhost:5001/health. Trang thu ngân: http://localhost:5173/staff/payments.

Webhook đã được payOS xác nhận:

https://discussed-speaking-love-probability.trycloudflare.com/api/payments/payos/webhook

Đây là quick tunnel tạm thời qua gateway cổng 5002. Khi tunnel đổi URL phải đăng ký lại webhook; không dùng địa chỉ cũ. Để dùng lâu dài cần backend HTTPS/domain cố định. START-DEV.cmd chạy môi trường phát triển; scripts/start-vietqr-test.ps1 quản lý gateway/tunnel dùng chung. Không tắt backend/gateway/tunnel trong khi chờ thanh toán.

## Cách kiểm tra bằng tài khoản nhân viên

1. Đăng nhập, nhận khách và thêm món vào bàn; hoàn tất trạng thái món để hóa đơn có số tiền cần thu.
2. Mở Thanh toán, chọn đúng bàn. Áp dụng mã khuyến mãi trước khi tạo QR.
3. Chọn payOS QR rồi Tạo mã thanh toán payOS. Kiểm tra số tiền, chủ tài khoản và tài khoản nhận trên màn hình.
4. Người dùng tự quét QR bằng ứng dụng ngân hàng và xác nhận chuyển tiền. payOS không có Sandbox riêng; đây là giao dịch thật.
5. Giữ trang FUKU mở. Khi backend xác minh webhook, hệ thống cập nhật hóa đơn và hiện thông báo thanh toán thành công. Nếu webhook chậm, bấm Kiểm tra thanh toán để backend đối soát API payOS.
6. Kiểm tra hóa đơn Paid, chỉ có một bản ghi thu tiền và bàn chuyển sang dọn bàn. Không chuyển lần hai nếu đã trả tiền nhưng chưa thấy thông báo.

Quay về từ trang payOS tự nó không chứng minh đã trả tiền. Backend phải xác minh chữ ký, số tiền và đúng mã/link giao dịch trước khi ghi nhận. Lịch sử VNPAY không đổi phương thức.

## Kết quả kiểm tra

- scripts/test-payos.mjs: 20 kiểm tra đạt. Bao gồm quyền truy cập, cấu hình thiếu, lấy tiền từ DB, làm tròn VND, tái sử dụng link chờ, chữ ký sai, thiếu tiền, sai link, sai tiền tệ, callback mẫu, webhook hợp lệ, webhook trùng, một Payment, Paid, dọn bàn và trạng thái Completed. Suite này giả lập phía nhà cung cấp, không chuyển tiền thật.
- SDK thật tạo thành công link 2.000đ; thông tin trả về đúng MB và chủ tài khoản đã cấu hình. Đã kiểm tra amountPaid=0, hủy link thành công và dọn dữ liệu QA. Không dùng lại link QA.
- Webhook confirm của payOS trả thành công; callback mẫu không tạo doanh thu.
- Đã kiểm tra UI thu ngân hiển thị tiền mặt/payOS và thẻ tạo QR. Chặn tạo QR khi số tiền bằng 0.
- Frontend build thành công; còn cảnh báo kích thước chunk của ứng dụng.
- Chưa kiểm chứng chuyển tiền thật → callback thật → popup trên trình duyệt bằng một giao dịch có tiền. Các luồng đặt cọc, thẻ quà tặng và nâng cấp đã nối payOS nhưng chưa kiểm tra thanh toán thật từng luồng.

## Lệnh kiểm tra

Chạy từ thư mục phurai-ui:

```powershell
.\runtime\node.exe scripts/test-payos.mjs
.\runtime\node.exe scripts/build-vercel.mjs
```

Tài liệu chính thức: https://payos.vn/docs/api/ và https://payos.vn/docs/moi-truong-test/.
