# Kiểm tra luồng API FUKU

**Kết quả sau sửa:** 20 ca API tập trung và đối chiếu SQL đã đạt trên database QA riêng. Khách ẩn danh nhận 401, khách khác nhận 404, chủ đặt bàn chỉ thấy loại sự kiện và thời điểm. Đọc tất cả và xóa tất cả thông báo trả đúng số dòng. Hai đơn tranh lượt khuyến mãi cuối chỉ một đơn được giảm 10.000đ, SQL ghi một lượt dùng. Cả 24 URL ảnh trả dữ liệu ảnh, số bản ghi lịch sử gợi ý tăng đúng bằng số món trả về. Chrome đã hiển thị lỗi khi yêu cầu tổng quan thất bại và tải lại được KPI khi bấm Thử lại. Chạy lại 114 lượt GET có 89 phản hồi 200, 10 phản hồi 400, 4 phản hồi 403 và 11 phản hồi 404. Chỉ lịch sử đặt bàn ngoài quyền chuyển từ 200 sang 404.

Các phát hiện và nhật ký dưới đây thuộc lần kiểm tra **trước khi sửa**.

Kiểm tra trên backend local riêng và cơ sở dữ liệu QA tạo từ schema của dự án. [Nhật ký HTTP](./QA-API-FLOW-results.json) gồm 125 yêu cầu ở lượt tổng hợp. Các lần thăm dò trước đó không cộng vào con số này.

| Ưu tiên đề xuất | Luồng | Kết quả và tiêu chí sửa |
|---|---|---|
| Khẩn cấp | GET /api/reservations/:id/timeline | Cả khách ẩn danh và khách khác chủ đặt bàn nhận 200 và một dòng audit có new_value_json, actor_name, user_id. Router khai báo hai lần, handler đầu không kiểm tra quyền sở hữu. Cần kiểm tra quyền trước khi đọc, giới hạn trường theo vai trò, kiểm tra lại với khách đúng chủ và nhân viên. |
| Cao | DELETE /api/notifications/:id | Thông báo thử thuộc đúng người gọi đã bị xóa trong SQL nhưng API trả 500. Xóa ID không tồn tại cũng trả 500. Controller đọc rowsAffected từ phần recordset của kết quả. Cần phân biệt xóa thành công và không tìm thấy, kiểm tra lại bộ đếm ở read-all và clear-all. |
| Cao | POST /api/public/qr-order/session/:token/apply-promo | Token thử bị trả 500 vì truy vấn dbo.QRSessions, bảng không có trong schema QA. Cần dùng QROrderSessions, liên kết đúng đơn của phiên và thử lại hạn mức khi áp mã đồng thời. |
| Trung bình | ID không tồn tại | Reject/cancel đặt bàn của quản lý, toggle khuyến mãi, POST và PATCH extend-hold của nhân viên đều trả 500. Backend cần trả 404 cho tài nguyên không tồn tại và client cần hiển thị thông báo tương ứng. |
| Trung bình | Gợi ý món | Phản hồi đọc thành công nhưng log server báo không ghi được lịch sử. Controller ghi recommended_at và source, trong khi bảng định nghĩa shown_at và reason. |
| Trung bình | Ảnh món trên API /api/menu | Cả 24 món QA đều có image_url rỗng. SELECT không lấy cột ảnh và hàm ánh xạ mặc định trả chuỗi rỗng. Kết quả này áp dụng cho API, giao diện có thể có ảnh dự phòng. |
| Cần kiểm tra giao diện | Dashboard quản lý | Theo mã nguồn, managerGet có thể trả dữ liệu mẫu khi API lỗi. fetchOverview giữ lại Promise từ lần gọi đầu trong suốt vòng đời module, kể cả khi kết quả là dữ liệu mẫu. Chưa tái hiện thao tác mất mạng trên trình duyệt. |

Trong 114 lượt GET theo các vai trò, 90 trả 200, 10 trả 400, 4 trả 403, 10 trả 404. Một số truy vấn không có đủ tham số nghiệp vụ hoặc dùng ID mẫu, nên số phản hồi 4xx không tương đương số lỗi. 11 lượt còn lại thăm dò quyền đọc, dữ liệu ảnh và các đường ghi cụ thể. Đây là kiểm tra API và đối chiếu mã giao diện, chưa phải kiểm thử mọi thao tác trình duyệt hay các dịch vụ trực tuyến.
