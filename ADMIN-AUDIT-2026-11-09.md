# Kiểm tra Admin — 09/11/2026

## Kết quả và phạm vi

89 assertion Admin đạt, chạy thêm 45 assertion Manager để hồi quy và đều đạt. Build frontend thành công. Không có chuyển tiền thật hoặc thay đổi mật khẩu tài khoản thật trong lượt kiểm tra.

Đã kiểm tra các API dashboard, tài khoản, chức danh, nhân viên, vai trò, audit log, thống kê đặt bàn/doanh thu/đơn/đánh giá/hiệu suất, cấu hình, báo cáo gửi lên và thiết bị KDS. Mỗi API đọc trong suite được thử bằng Admin (200), Manager (403) và Staff (403). Anonymous bị chặn 401.

Đã thao tác bằng dữ liệu QA riêng: tạo/sửa vai trò tùy chỉnh, khóa/mở một tài khoản QA, đổi vai trò, cấu hình QA độc lập, receipt có tiền thừa, thiết bị KDS và báo cáo QA. Dữ liệu thử được dọn trong finally, không dùng tài khoản/bàn/đơn thật làm đối tượng thay đổi.

## Lỗi đã sửa

1. **Token cũ sống lại sau mở khóa**: khóa tài khoản chỉ đổi is_active; mở lại làm token cũ dùng được. Giờ cập nhật session_version và session_revoked_at khi đổi trạng thái. Đã kiểm tra token cũ vẫn 401 sau mở lại.
2. **Đổi vai trò không thu hồi JWT cũ**: backend xác minh lại vai trò từ DB nên token cũ có thể nhận quyền mới. Giờ tăng session_version khi đổi vai trò; kiểm tra token trước đổi bị từ chối 401.
3. **Đổi vai trò trả 500**: tạo StaffProfiles thiếu has_system_account=1, vi phạm CK_StaffProfiles_sys_acct. Đã sửa tạo/cập nhật hồ sơ; QA Staff → Manager thành công và hồ sơ đúng trạng thái.
4. **Doanh thu cộng tiền thừa**: dashboard Admin, revenue analytics và tổng doanh thu 30 ngày/toàn kỳ giờ trừ change_given. Kiểm tra đối chiếu tổng DB trên receipt QA nhận 20.000đ, trả lại 10.000đ.
5. **Thiếu ngày cuối trong analytics**: điều kiện <= endDate loại giao dịch sau 00:00 của ngày cuối. Đã dùng khoảng nửa mở đến đầu ngày kế tiếp cho thống kê đặt bàn, doanh thu, đơn và đánh giá. Kiểm tra doanh thu cùng ngày trả đủ dữ liệu.
6. **Ngày/ID không hợp lệ trả 500**: kiểm tra định dạng, ngày thực tế, thứ tự khoảng ngày và role ID trước khi query; trả 400.
7. **Cấu hình malformed trả 500, thiếu audit**: kiểm tra cả mảng trước khi ghi; cập nhật cấu hình và audit nằm cùng transaction. Audit chỉ lưu tên khóa, không lưu giá trị cấu hình có thể nhạy cảm.
8. **Cập nhật trạm KDS malformed trả 500**: kiểm tra mảng số nguyên dương/null trước map, trả 400 khi sai.
9. **Dashboard dùng số mẫu**: bỏ card yêu cầu cấp quyền chưa có workflow, bỏ tỷ lệ tăng/số fallback giả, tính cảnh báo hiệu suất từ đánh giá gần nhất của nhân sự đang hoạt động. Sửa nhãn đánh giá thấp và số nhân viên hoạt động; lỗi tải dashboard có thông báo thay vì hiển thị số mẫu.

## Đã xác minh thêm

- Admin không tự khóa tài khoản hoặc đổi vai trò của mình qua các API đang thử; không đổi tên role hệ thống.
- Danh sách tài khoản không trả password_hash; danh sách thiết bị không trả device_pin_hash.
- PIN sai định dạng bị từ chối. Thiết bị KDS QA kích hoạt được bằng PIN đúng, đọc queue được, token KDS không vào Admin được. Khi Admin tắt thiết bị, token KDS bị chặn ngay.
- Manager không duyệt báo cáo của chính mình qua Admin API. Admin duyệt báo cáo QA thành công, duyệt lần hai nhận 409, tệp không tồn tại nhận 404.
- Trình duyệt đăng nhập Admin local, tải /admin, /admin/accounts và /admin/analytics/revenue. Dashboard hiển thị dữ liệu thật và không còn card yêu cầu cấp quyền giả. Ảnh local-data/admin-audit-ui.png.

## Giới hạn còn lại

- Đây là kiểm tra các nhánh đã liệt kê, không phải bằng chứng mọi tổ hợp chức năng đều sạch lỗi.
- Chưa thử xóa khách có đầy đủ lịch sử thanh toán/loyalty, phân quyền khi nhiều Admin thao tác đồng thời, hoặc thay đổi tất cả cấu hình nghiệp vụ trên dữ liệu thật.
- Đã kiểm tra tải tệp không tồn tại; chưa kiểm tra toàn bộ luồng upload → xem/tải tài liệu thật và lưu trữ cloud.
- Chưa thử máy in vật lý, KDS phần cứng thật, tải cao hoặc Vercel production. KDS dùng thiết bị logic QA qua API.
- Một số nội dung phụ có thể còn tiếng Anh. Custom role có thể tạo/sửa metadata nhưng quyền API hiện vẫn theo role hệ thống 1–4; chưa có bộ quyền động cho custom role.

## Chạy lại và bằng chứng

Từ phurai-ui, backend local đang chạy:

```powershell
.\runtime\node.exe scripts/test-admin-audit.mjs
.\runtime\node.exe scripts/test-manager-audit.mjs
.\runtime\node.exe scripts/build-vercel.mjs
```

Kết quả: local-data/admin-audit-results.json. Log: local-data/logs/admin-audit.log và admin-manager-regression.log. Build: local-data/logs/admin-audit-build.log. Các file này không ghi mật khẩu/PIN hay khóa API.
