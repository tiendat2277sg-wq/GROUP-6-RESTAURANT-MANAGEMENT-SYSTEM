# Nhận khách vãng lai — kiểm tra 08/11/2026

## Phát hiện và sửa

- Nút “Thêm chỗ ảo (khách vãng lai)” chỉ tạo/ghép bàn phụ, không tạo lượt khách hay phiên QR. Đổi tên thành “Thêm bàn phụ / ghép thêm chỗ”, có hướng dẫn phân biệt.
- Đưa nút “Nhận khách vãng lai” lên đầu chi tiết bàn Available và đổi nhãn nút ở chân hộp thoại để dễ tìm.
- AddWalkInModal lọc bỏ is_counter, khiến bàn Kitchen View đã chọn không xuất hiện trong biểu mẫu. Bỏ bộ lọc này trong luồng nhân viên; backend vẫn kiểm tra trạng thái/sức chứa của bàn.
- Thông báo nhận khách thành công có bản dịch tiếng Việt.

## Đã kiểm tra

- Tạo bàn QA-WALKIN-TEST riêng ở Kitchen View (table_id 88).
- Qua UI: mở bàn QA → Nhận khách vãng lai → điền thông tin QA → xác nhận. Bàn chọn hiển thị đúng; toast thành công; bàn đổi sang Có khách.
- Database: reservation 100128 Dining/Walk-in, bàn Occupied, QROrderSessions Active, TableOccupancySessions mở.
- Gọi nhận khách lần hai trên cùng bàn bị chặn HTTP 409, không tạo trùng.
- Build frontend thành công. Rà soát thay đổi React: không thêm hook có điều kiện; thao tác dùng button, không sửa API nhận khách hay quyền truy cập.
- Đã dọn dữ liệu QA sau kiểm tra. Không sửa/xóa các bàn phụ do người dùng đã tạo trước đó.
- Bằng chứng riêng trên máy: local-data/walkin-created-proof.png, local-data/walkin-test-evidence.json; log build: local-data/logs/walkin-fix-build.log.

## Cách dùng

1. Vào /staff/tables, chọn một bàn Có sẵn.
2. Bấm Nhận khách vãng lai ở đầu hộp chi tiết.
3. Điền họ tên, số điện thoại, email, số khách; bàn hiện tại được chọn sẵn, có thể đổi bàn.
4. Bấm Xác nhận khách vãng lai. Bàn chuyển sang Có khách và phiên QR gọi món được kích hoạt.

Nút Thêm bàn phụ / ghép thêm chỗ dùng để bổ sung chỗ, không dùng để nhận một đoàn khách mới.
