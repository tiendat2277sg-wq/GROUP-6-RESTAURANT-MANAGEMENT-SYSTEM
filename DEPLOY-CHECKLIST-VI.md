# FUKU — hướng dẫn chuẩn bị deploy Vercel

Cập nhật 10/11/2026. Đã chuẩn bị cấu hình trên máy; chưa deploy, chưa tạo dịch vụ trả phí hoặc chuyển database.

## Đã làm sẵn

- vercel.json: Vite + Express cùng domain, mặc định cho Hobby; không khai báo cron mỗi phút để tránh lỗi giới hạn gói.
- vercel.pro.json: cùng ứng dụng, thêm cron mỗi phút cho Pro; dùng --local-config vercel.pro.json.
- npm run prepare:deploy: đồng bộ profile, tạo .env.vercel.local nếu chưa có, sinh JWT_SECRET và CRON_SECRET riêng. Không lấy hoặc ghi đè .env local.
- npm run check:deploy: chỉ báo tên biến còn thiếu, không in bí mật.
- npm run check:deploy -- --probe: SELECT SQL/PING Redis, không migrate, seed, gửi email hay tạo thanh toán.
- File private, uploads, runtime, local-data và backup không được upload.

## 1. Bạn đăng nhập và tạo/link project

Mở PowerShell tại thư mục có package.json và vercel.json:

```powershell
cd "D:\GROUP-6-RESTAURANT-MANAGEMENT-SYSTEM-main\GROUP-6-RESTAURANT-MANAGEMENT-SYSTEM-main\phurai-ui"
$env:Path = "$(Resolve-Path .\runtime);$env:Path"
npx vercel login
npx vercel link
```

Chọn đúng tài khoản/team, tạo hoặc chọn project FUKU, thư mục ./ . Bước link chỉ tạo .vercel/project.json, chưa deploy. Máy hiện chưa đăng nhập/link; kết nối Vercel trong ứng dụng cũng chưa trả về team.

Trong project: Node 24.x, bật Fluid Compute. Giữ cấu hình service hiện có, không đổi root sang riêng frontend. Nếu Git import, chọn thư mục chứa package.json/vercel.json trong repo, không dùng đường dẫn ổ D.

## 2. Bạn chuẩn bị SQL Server online

Cần host SQL Server truy cập được từ Vercel, SQL authentication và TLS với chứng chỉ hợp lệ. Không dùng Windows Authentication hoặc localhost.

- Sao lưu DB local trước. Để giữ toàn bộ chỉnh sửa hiện tại, chuyển bản sao database đang chạy thay vì seed cũ.
- SQL Server tương thích có thể restore .bak theo host. Azure SQL cần quy trình import tương thích như BACPAC; không restore .bak trực tiếp như SQL Server thông thường.
- Sau khi khôi phục database, chạy `npm run db:migrate:prod` với cấu hình `.env.vercel.local`. Lệnh áp dụng migration tăng dần và giữ bảng, dữ liệu đang có. Các lệnh `db:init` chỉ dùng cho database local trống.
- Cloud bỏ qua phần bootstrap DB tự động của local. Kiểm tra schema chuyển sang đã có các thay đổi hiện hành: UserAccounts.session_version, force_password_reset, OTP, payment intents, chấm công, payOS.
- File `database/System_Restaurant.sql` dùng khi tạo database mới. Với các nhãn QR đời cũ, áp dụng riêng `database/RotateLegacyTableQr.sql` và in lại các nhãn được liệt kê trước khi chuyển backend.
- Cấu hình firewall theo host. Không cần mở SQL Server local ra Internet.

LƯU Ý GIỜ: code hiện dùng nhiều GETDATE()/SYSDATETIME() và giả định SQL server là UTC+7. Azure SQL thường trả UTC. Nếu host trả UTC, cần sửa/kiểm tra luồng thời gian trước release; đặt TZ trên Vercel không đổi giờ SQL server. Lệnh --probe sẽ báo nếu độ lệch khác +420 phút. Cần xác minh trên database thật trước khi dùng ca/doanh thu/lương.

## 3. Bạn tạo Redis và Private Blob

- Redis có TCP/TLS, URL rediss://... và pub/sub. REST URL/token không thay được REDIS_URL.
- Vercel Storage: tạo Private Blob và kết nối project; dùng BLOB_READ_WRITE_TOKEN hoặc BLOB_STORE_ID phù hợp.
- Ảnh/file upload cũ chuyển riêng, giữ key uploads/avatars/..., uploads/dishes/... và uploads/reports/... theo DB. Không công khai báo cáo.
- Ảnh menu mặc định được build. Source package không chứa upload/database.
- Tách tài nguyên Preview và Production nếu dùng cả hai; không cho bản thử sửa dữ liệu thật.

## 4. Điền cấu hình private và Vercel Environment Variables

Mở .env.vercel.local trên máy. JWT_SECRET/CRON_SECRET đã được tạo mới. Email, Google và payOS đang dùng đã được sao chép riêng từ cấu hình local trên máy; domain, SQL online, Redis và Blob còn chờ bạn điền. Không gửi nội dung file vào chat/GitHub.

| Nhóm | Các biến |
|---|---|
| Domain | APP_URL: một HTTPS origin không path, lấy tại Settings → Domains |
| SQL | DB_SERVER, DB_PORT, DB_DATABASE, DB_USER, DB_PASSWORD; giữ DB_ENCRYPT=true và DB_TRUST_SERVER_CERTIFICATE=false |
| Redis | REDIS_URL |
| Blob | BLOB_READ_WRITE_TOKEN hoặc BLOB_STORE_ID |
| OTP email | SMTP_HOST/PORT/USER/PASS/FROM; Gmail dùng App Password |
| Google tùy chọn | GOOGLE_CLIENT_ID và VITE_GOOGLE_CLIENT_ID giống nhau |
| payOS | PAYOS_CLIENT_ID, PAYOS_API_KEY, PAYOS_CHECKSUM_KEY, PAYOS_FRONTEND_URL |

PAYOS_FRONTEND_URL phải bằng APP_URL, tránh quay về localhost sau thanh toán. Khóa đã từng chia sẻ công khai cần đổi tại nhà cung cấp trước khi dùng cho môi trường public. Không đặt password/API key/checksum key trong VITE_*.

```powershell
npm run check:deploy
npm run check:deploy -- --probe
```

Kiểm tra sẽ báo chưa đủ cho đến khi bạn điền cấu hình và link project. Kết quả không chứa secret ở local-data/environment/deploy-readiness.json.

Sau đó nhập biến vào Project → Settings → Environment Variables cho môi trường bạn deploy (có thể dùng Import .env nếu dashboard có). File private trên máy KHÔNG tự lên Vercel. Không dùng env pull ghi đè .env.local đang chạy local.

## 5. Chọn lịch bảo trì

Hobby: dùng vercel.json mặc định, cấu hình scheduler HTTPS ngoài gọi mỗi phút:

```text
GET https://DOMAIN/api/cron/maintenance
Authorization: Bearer <CRON_SECRET>
```

Nhập secret trực tiếp vào header riêng của scheduler; không gắn vào URL. Kiểm tra response {ok:true} hoặc {skipped:true}; endpoint dùng Redis để chống chạy đồng thời. Dọn phiên được chạy mỗi 30 phút, no-show mỗi 5 phút. Nếu deployment có Vercel Authentication/Protection, scheduler cần cơ chế truy cập hợp lệ hoặc dùng production domain với endpoint có Bearer auth.

Pro: dùng vercel.pro.json khi deploy. Vercel Cron gọi mỗi phút; CRON_SECRET vẫn phải có ở Production. Không bật hai scheduler nếu không cần.

Không đổi lịch thành mỗi ngày để bỏ qua lỗi deploy: thời gian hết hạn/nhắc lịch/no-show sẽ sai. Bỏ mục cron mới giải quyết giới hạn deploy, chưa thay việc cài scheduler.

## 6. Chọn cách upload source và deploy thử

Source hiện khoảng 450 MB ở dạng gói ZIP, lớn hơn giới hạn upload CLI 100 MB của Hobby. Pro CLI cho tối đa 1 GB theo tài liệu hiện tại. Vì vậy:

- Hobby: dùng Git import. Repo GitHub/private repo phải chứa đủ frontend, backend, scripts, package.json/lockfile, vercel.json và mẫu env không có khóa. Repo chỉ có setup không thể build cả ứng dụng. Máy hiện không có remote.origin, chưa đẩy các thay đổi này lên GitHub. Bạn chọn repo để đưa source đã rà soát vào; không commit .env.vercel.local, database, uploads hoặc backup.
- Sau khi source lên repo, vào https://vercel.com/new → Import repo → chọn root chứa vercel.json. Nếu repo giữ nguyên cấu trúc project này, root là ./; nếu có thư mục bọc, chọn đúng thư mục phurai-ui trong repo. Nhập Environment Variables trước Deploy. Preview được tạo qua nhánh không phải Production Branch; cấu hình Production Branch theo repo.
- Pro: có thể dùng CLI từ thư mục hiện tại, với --local-config vercel.pro.json.
- Nếu muốn Hobby qua CLI, cần tối ưu/chuyển assets ra storage để source dưới 100 MB trước; chưa tự đổi ảnh/video trong lần setup này.

Chỉ deploy sau khi tài nguyên/cấu hình đã đủ:

```powershell
npm run build:vercel
npm run check:vercel
# Pro CLI: Preview
npx vercel deploy --local-config vercel.pro.json
# Hobby: dùng Git import theo hướng dẫn bên trên
```

Preview dùng biến Preview và domain thử tương ứng APP_URL/PAYOS_FRONTEND_URL. Nếu URL Preview đổi, cập nhật rồi redeploy trước khi test callback; nên dùng domain Preview ổn định. /health=200 chưa chứng minh database/realtime hoạt động.

## 7. Google, payOS và kiểm thử

- Google Cloud → OAuth client → Authorized JavaScript origins: thêm domain chính thức/domain thử được dùng.
- payOS → kênh thanh toán → webhook: https://DOMAIN/api/payments/payos/webhook. Dùng kênh thử riêng cho Preview; không đổi webhook kênh đang hoạt động thật qua lại.
- Không dùng URL Cloudflare tạm/localhost cho webhook public.
- Test đăng nhập/OTP, ngôn ngữ, phân quyền khách/staff/manager/admin, đặt bàn, QR bàn/gọi món, bếp nhận đơn, tiền mặt, payOS và popup sau backend xác nhận.
- Mở hai trình duyệt để test realtime/reconnect; kiểm tra upload, báo cáo riêng tư và cron logs.
- Kiểm tra giờ đặt bàn, ca 10–15h/17–22h, doanh thu và lương đúng múi giờ.
- Bạn chủ động thực hiện giao dịch thử thật; trang return chưa chứng minh backend đã xác nhận thanh toán.

Khi kiểm thử đạt:

```powershell
# Pro CLI
npx vercel deploy --prod --local-config vercel.pro.json
# Hobby: merge/push bản đã test vào Production Branch của repo kết nối
```

## Gói source và kết quả kiểm tra

Chạy npm run package:deploy để lưu ZIP source kèm SOURCE-MANIFEST.json (hash từng file) trong local-data/packages. Không có database, env private, uploads, runtime hoặc node_modules. Đây là bản lưu để tra cứu/khôi phục, không phải build artifact upload sẵn hay file ZIP có thể import trực tiếp vào Vercel.

## Bạn báo lại để tiếp tục

1. Đã đăng nhập Vercel chưa; tên project/team, Hobby hay Pro.
2. Đã có SQL online chưa; loại host và múi giờ DB. Không gửi mật khẩu.
3. Đã có Redis/Private Blob chưa.
4. Đã điền file private và biến trên dashboard chưa.

## Tài liệu đối chiếu

- https://vercel.com/docs/services
- https://vercel.com/docs/functions/websockets
- https://vercel.com/docs/cron-jobs/usage-and-pricing
- https://vercel.com/docs/cli/deploy
- https://vercel.com/docs/limits#static-file-uploads

Chuẩn bị offline và build đạt chưa thay thế kiểm thử deployment thật.
