# Kiểm tra quản lý — 09/11/2026

## Phạm vi và kết quả

103 assertion đạt: test-manager-audit.mjs (45), test-manager-operations.mjs (15), test-payment-flow.mjs (43). Đây là số kiểm tra, không phải 103 chức năng độc lập. Build frontend thành công. Backend đã chạy lại; frontend chạy cổng 5173.

Đã đọc và kiểm tra API tổng quan, doanh thu, bàn/khu vực/sơ đồ, đặt bàn, gọi món/bếp, khuyến mãi, nhân viên, lương nhóm, nhật ký, yêu cầu đổi đặt bàn và hóa đơn tiền mặt. Các API đọc trong bộ kiểm tra trả HTTP 200. Nhân viên/khách bị chặn dữ liệu quản lý theo vai trò; endpoint danh sách đặt bàn dùng chung cho nhân viên vẫn được đọc.

Đã thao tác trên dữ liệu QA riêng: tạo/sửa món, tạo/bật-tắt khuyến mãi, kiểm tra ngày và phần trăm giảm, trùng mã, tạo/sửa/ngưng nhân viên, đánh giá hiệu suất, tạo tài khoản theo API cũ. Các fixture đã dọn sau kiểm tra.

## Lỗi xác nhận và đã sửa

1. **Nâng quyền qua API cũ**: quản lý PUT /manager/staff/:id với role_name=Admin trước sửa trả 200. Giờ trả 403; cùng chính sách với registry mới. Quản lý chỉ quản lý quyền Staff; Admin có thể quản lý Staff/Manager, tài khoản Admin dùng API quản trị riêng.
2. **Tự cấp quyền qua chức danh**: chức danh yêu cầu system access tự tạo tài khoản nhưng chưa theo chính sách cấp quyền. Middleware giờ kiểm tra vai trò mặc định của chức danh trước mọi mutation; chặn tạo Admin/Manager từ tài khoản quản lý. Đồng thời chặn sửa/ngưng/thu hồi quyền tài khoản quản lý hoặc Admin vượt quyền.
3. **Nguy cơ nhận tài khoản khác khi đổi chức danh**: nhánh tự tạo tài khoản của updateEmployee từng nhận UserAccounts có cùng email rồi đặt lại mật khẩu. Giờ trả 409 nếu tài khoản tìm thấy không phải tài khoản đã liên kết của hồ sơ.
4. **Xác nhận trực tiếp tiền ngân hàng**: force-settle từng chấp nhận method 2/3, ghi Paid mà không có xác nhận gateway. Giờ chỉ nhận tiền mặt method 1. UI tương ứng chỉ còn Cash. Bộ hồi quy xác nhận tiền mặt quản lý vẫn đạt.
5. **Mật khẩu cố định ở API tạo Staff cũ**: bỏ mật khẩu chung, tạo mật khẩu tạm ngẫu nhiên, đặt force_password_reset. Trả temporary_password một lần cho caller đã xác thực, không ghi khóa/mật khẩu vào log kiểm thử. has_system_account trong hồ sơ cũng được đặt đúng. Không thay mật khẩu tài khoản đã tồn tại.
6. **Doanh thu cộng cả tiền thừa**: /staff/overview (hôm nay/hôm qua) và /staff/reports/revenue từng SUM amount_paid. Giờ SUM(amount_paid - COALESCE(change_given,0)). Kiểm tra bằng receipt QA nhận 20.000đ, trả lại 10.000đ và đối chiếu tổng từ DB: dashboard/series đều đúng.
7. **Nhãn KPI không khớp kỳ**: chọn nhiều ngày nhưng ô vẫn ghi đặt bàn hôm nay và so sánh hôm qua. Giờ hiển thị đặt bàn/tổng trong kỳ đã chọn, không gắn phần trăm hôm qua vào tổng nhiều ngày.
8. **UI gợi ý thao tác vượt quyền**: khóa option chức danh Admin/Manager ngoài quyền người đăng nhập, khóa sửa hồ sơ được bảo vệ; so sánh ID tự thân thống nhất dạng số để tránh string/number khiến nút vẫn bật.

## Kiểm tra trình duyệt

Đăng nhập tài khoản quản lý local, mở /manager/dashboard và /manager/staff. Dashboard tải số liệu, bảng nhân sự/lương tải được; chức danh vượt quyền và nút sửa hồ sơ quản lý bị disable. Sau sửa, tổng doanh thu trong kỳ khớp biểu đồ, nhãn là kỳ đã chọn. Ảnh local-data/manager-audit-ui.png.

## Phần chưa kết luận hoàn tất

- Chưa thử đủ các nhánh duyệt/hoàn tiền cho thay đổi đặt bàn, hoàn tiền thực tế hoặc tranh chấp. Không thực hiện chuyển tiền/hoàn tiền trong lượt này.
- Chưa stress test nhiều quản lý chỉnh sửa cùng lúc hoặc chạy trên SQL/Vercel production. Trong quá trình mở nhiều kết nối test có một cảnh báo deadlock ở tác vụ đồng bộ tài khoản Admin lúc khởi tạo DB; các suite chạy lại đạt. Cần kiểm tra riêng cơ chế khởi tạo DB nếu triển khai nhiều instance.
- Chưa thử máy in vật lý, mọi kích thước màn hình hoặc AI chat/xuất báo cáo dựa vào dịch vụ ngoài.
- API tạo tài khoản cũ trả mật khẩu tạm cho caller API; UI registry hiện tại dùng luồng tạo/cấp quyền mới. Nếu có client ngoài còn gọi API cũ, client phải hiển thị/lưu mật khẩu tạm an toàn một lần; không còn dựa vào mật khẩu chung.
- Những tài khoản cũ từng dùng mật khẩu mặc định không được đổi tự động trong lượt này.
- Một số chuỗi phụ còn tiếng Anh; webhook thanh toán vẫn cần tunnel/domain ổn định như báo cáo Staff.

## Chạy lại

Từ phurai-ui, với backend local đang chạy:

```powershell
.\runtime\node.exe scripts/test-manager-audit.mjs
.\runtime\node.exe scripts/test-manager-operations.mjs
.\runtime\node.exe scripts/test-payment-flow.mjs
.\runtime\node.exe scripts/build-vercel.mjs
```

Kết quả JSON nằm trong local-data/manager-audit-results.json, manager-operations-results.json và payment-flow-results.json. Báo cáo không chứa mật khẩu hay khóa tích hợp.
