# Chuẩn bị triển khai FUKU lên Vercel

Cập nhật 10/11/2026. Hướng dẫn hiện hành: [DEPLOY-CHECKLIST-VI.md](DEPLOY-CHECKLIST-VI.md).

- vercel.json: frontend Vite + backend Express, mặc định cho Hobby; cần scheduler HTTPS ngoài mỗi phút.
- vercel.pro.json: thêm Vercel Cron mỗi phút; CLI dùng --local-config vercel.pro.json.
- .env.vercel.example: mẫu biến cloud không có khóa, đã bao gồm payOS.
- .env.vercel.local: file private riêng, không tự lấy hoặc ghi đè Windows/local env, bị loại khỏi Git/upload.
- npm run prepare:deploy: chuẩn bị profile và file private, không deploy.
- npm run check:deploy: chỉ liệt kê tên biến còn thiếu.
- npm run check:deploy -- --probe: SELECT SQL/PING Redis, không migrate/seed.
- npm run build:vercel và npm run check:vercel: build và kiểm tra bootstrap/routing/guard cloud.
- npm run test:deploy: kiểm tra validator, không kết nối dịch vụ thật.

Cloud cần SQL Server online qua TLS/SQL authentication, Redis TCP/TLS pub/sub, Private Blob, SMTP và payOS. Google/Gemini tùy chọn. Socket.IO cần Fluid Compute và phải test reconnect/nhiều instance sau deploy.

Không chạy db:init* lên DB hiện có: script DROP bảng. Chuyển bản sao DB đang chạy và xác minh schema. Code thời gian giả định SQL server UTC+7; host UTC cần xử lý trước khi dùng ca/doanh thu/lương.

Hướng dẫn thanh toán SePay/VNPAY/VietQR cũ không áp dụng cho bản checkout hiện hành: dùng payOS và tiền mặt.

Chưa đăng nhập/link Vercel trên máy, chưa tạo tài nguyên cloud, chuyển DB hoặc deploy. Xem checklist để hoàn tất và kiểm thử release.

Source hiện vượt 100 MB của Hobby CLI. Dùng Git import cho Hobby (repo phải có đủ ứng dụng); Pro CLI có giới hạn 1 GB theo tài liệu hiện tại. Xem checklist trước khi upload.
