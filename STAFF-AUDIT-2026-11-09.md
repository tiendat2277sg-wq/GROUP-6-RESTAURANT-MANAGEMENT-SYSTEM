# Kiểm tra nhân viên — 09/11/2026

## Kết quả

122 kiểm tra đạt trên môi trường local và kiểm tra trình duyệt các trang đặt bàn, thanh toán, ca làm. Frontend build thành công; backend đã khởi động lại với bản sửa. Đây là số assertion, không phải 122 chức năng riêng biệt. Không khẳng định mọi nhánh nghiệp vụ đã được kiểm tra.

| Bộ kiểm tra | Số đạt | Nội dung |
|---|---:|---|
| scripts/test-staff-audit.mjs | 35 | API đọc, xác thực, phân quyền báo cáo/lương, lương và chấm công |
| scripts/test-staff-operations.mjs | 14 | Khách vãng lai, sức chứa, trùng bàn, QR, gọi món, tách hóa đơn |
| scripts/test-payment-flow.mjs | 43 | Đặt món QR, giá DB, tiền mặt, tiền thừa, promo, đóng phiên |
| scripts/test-payos.mjs | 20 | API payOS mô phỏng nhà cung cấp, chữ ký, dữ liệu sai, trùng webhook, ledger |
| scripts/test-kitchen-status.mjs | 10 | Trạng thái món, xung đột, vai trò quản lý, audit actor, quyền hủy |

## Lỗi đã sửa trong đợt này

1. Khách hàng đăng nhập đọc được hàng chờ bếp do requireAny gồm vai trò khách. Đã giới hạn API kitchen cho vai trò 2/3/4; kiểm tra khách nhận 403.
2. Vai trò quản lý 3 bị nhận sai trong FSM bếp. Đã sửa ánh xạ quản lý/admin 3/4 và thử chuyển trạng thái bằng quản lý.
3. Client gửi actor_id/triggered_by có thể giả danh người thao tác trong audit. Handler giờ chỉ dùng danh tính session/device đã xác minh. Đã thử actor_id giả và đối chiếu audit ghi đúng nhân viên.
4. Nhân viên gọi món số lượng 1,5 vẫn được nhận, gây số lượng không nhất quán. API hiện yêu cầu số nguyên dương; kiểm tra nhận 400 với số lẻ và số âm.
5. API cho nhân viên hủy món đang Preparing trái quy tắc đã ghi trong controller. Giờ chỉ manager/admin có quyền hủy sau khi bắt đầu chế biến. Staff vẫn gửi bếp và cập nhật tiến độ như trước.
6. Một số nhãn đã có bản dịch nhưng component không gọi translateLabel: bộ lọc trạng thái, gợi ý trạng thái rỗng, mô tả phương thức thanh toán. Đã nối lại và bổ sung bản dịch tiêu đề đặt bàn.

Lỗi timestamp/rollback của KDS đã sửa ở lượt trước tiếp tục vượt kiểm tra hồi quy.

## Quy tắc đã xác minh

- Nhân viên không truy cập báo cáo doanh thu toàn kỳ, xuất báo cáo quản lý hoặc lương cả nhóm. Truyền user_id khác không đổi người được xem lương.
- Báo cáo ca lấy tổng Payments trong khung ca của bản chấm công gần nhất; không lọc người thu tiền. Đã kiểm tra API đọc và rà SQL; chưa giả lập đồng thời hai nhân viên trên cùng ca có doanh thu riêng để đối chiếu UI hai máy.
- 30.000đ/giờ; ca đủ 4 giờ có 30.000đ phụ cấp. Hai khoảng làm trong cùng ca gộp thành một công. Dưới 4 giờ không có phụ cấp.
- 28 ca, 140 giờ được thưởng 500.000đ; 27 ca không thưởng; đúng 130 giờ không thưởng.
- Chấm công, chấm công trùng, checkout trùng, quay lại cùng ca đã kiểm tra bằng tài khoản QA riêng, không chấm công thay tài khoản nhân viên thật.
- Thêm khách vãng lai tạo Dining, bàn Occupied và QR Active; bàn đã nhận khách không nhận lần hai; vượt sức chứa bị chặn.
- Tách số tiền phải đúng tổng; không đánh dấu thu trùng, không sửa lại các phần đã có phần thu.
- Ghi nhận tiền mặt, promo và số tiền thừa, đóng bàn/QR qua bộ hồi quy thanh toán.

## Bất cập / giới hạn còn lại

- payOS hiện tạo QR cho phần còn lại của cả hóa đơn, chưa có QR riêng cho từng phần tách. Nút ghi đã thu của phần tách là theo dõi thu tiền; vẫn cần hoàn tất hóa đơn để ghi nhận và đóng bàn.
- Một số nội dung phụ còn chưa Việt hóa hết, ví dụ Require Update ở ô email thiếu. Không gây lỗi nghiệp vụ.
- URL webhook dùng quick tunnel tạm thời. Tunnel đổi URL phải cập nhật trên payOS để tiếp tục nhận callback.
- Chưa thử đầy đủ hoàn tiền, tranh chấp, in máy in vật lý, thiết bị KDS riêng, mọi kích thước điện thoại hay stress test nhiều thu ngân cùng thao tác.
- Bộ payOS mô phỏng không tạo giao dịch tiền thật. Khi kiểm tra trình duyệt đã quan sát thông báo đóng phiên K-01 và truy vấn thấy một Payment payOS Completed trong dữ liệu thực tế; không tự chuyển tiền trong lượt kiểm tra này.

## Dữ liệu và bằng chứng

Tài khoản/chấm công/bàn/đơn QA do các script tạo đã dọn. Không xóa dữ liệu cũ của người dùng. Kết quả JSON: local-data/staff-audit-results.json, staff-operations-results.json, payment-flow-results.json. Log: local-data/logs/staff-audit.log, staff-kitchen-audit.log, staff-payos-audit.log, staff-payment-audit.log. Ảnh UI: local-data/staff-audit-ui.png.
