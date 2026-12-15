# FUKU — Giao diện đăng nhập và đăng ký, 10/11/2026

Thiết kế theo hai ảnh người dùng cung cấp: nền kem, bảng thương hiệu đen với chữ 福 và viền đôi, tiêu đề serif Playfair Display tự host, trường nhập dạng gạch chân. Đăng nhập có bảng thương hiệu bên phải; đăng ký bên trái và form hai cột. Điện thoại dùng form một cột có cuộn.

Giữ các callback đăng nhập, đăng ký, Google, OTP, quên mật khẩu và validation hiện có. Chỉ mount form đang dùng để tránh trường ẩn nhận focus. Bổ sung placeholder, nhãn hỗ trợ truy cập cho lỗi và bản dịch tiếng Việt của lỗi nhập liệu.

Đã kiểm tra: giao diện 1440×1000 và 390×844, chuyển hai form, validation khi submit rỗng (không gọi đăng ký), hiện/ẩn mật khẩu, chuyển tới quên mật khẩu, phiên bản tiếng Anh. Build production thành công, log local-data/logs/auth-redesign-build.log.

Không tạo tài khoản mới hoặc gửi OTP trong lần kiểm tra giao diện này. Tích hợp Google và OTP giữ nguyên, chưa kiểm thử lại với tài khoản thật.

Ảnh: local-data/fuku-login-redesign.png và local-data/fuku-register-redesign.png.
