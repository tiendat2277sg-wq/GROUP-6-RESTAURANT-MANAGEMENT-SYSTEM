# Chọn bàn khách hàng — cập nhật 10/11/2026

- Bỏ số chỗ trên hình bàn; giữ hình ghế để thể hiện sức chứa. Thông tin sức chứa vẫn có trong cửa sổ xem bàn và chân modal.
- Đưa tên bàn xuống dưới mép ghế, cỡ chữ 20 đơn vị SVG, không đè lên mặt bàn hoặc ghế.
- Sơ đồ mặc định vừa khung, dùng ResizeObserver theo kích thước khung thực tế. Có chế độ phóng rộng, tăng/giảm zoom và cuộn/kéo khi phóng to.
- Bố cục thích ứng máy tính, điện thoại dọc và điện thoại ngang. Điện thoại ngang đặt thanh công cụ bên cạnh sơ đồ để giữ chiều cao xem bản đồ.
- Bàn không thể chọn dùng màu xám và biểu tượng khóa; bàn trống màu kem, bàn đang chọn màu nâu.
- Tên khu thống nhất giữa chip, bản đồ và cửa sổ xem bàn; ngôn ngữ theo website.
- Bộ lọc Chỉ bàn trống riêng, không còn dropdown trạng thái trùng lặp. Nút Áp dụng nền đặc, chân modal hiện bàn đang chọn.

Kiểm tra: build frontend thành công; kiểm tra trực quan 1440×900, 390×844 và 844×390; trước đó đã kiểm tra xem/chọn/áp dụng PR-01 và bộ lọc bàn trống. Không tạo đặt bàn hoặc thanh toán.

Ảnh kiểm tra: local-data/table-picker-desktop-responsive.png và local-data/table-picker-phone-responsive.png.

File chính: TableBoard.jsx, FloorPlanSVG.jsx, TableUnit.jsx, TablePreviewModal.jsx, tablePresentation.js và table-board.css trong frontend/src/features/reservations.
