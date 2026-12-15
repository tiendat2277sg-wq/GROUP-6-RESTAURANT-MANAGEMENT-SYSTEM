# FUKU Omakase – Biên bản đánh giá kiến trúc trước đây

## Đối chiếu ngày 09/12/2026

Phần từ mục 1 trở đi lưu kết quả khảo sát và kế hoạch refactor ở thời điểm biên soạn ban đầu. Các số đếm, giả định và hướng dẫn áp dụng gói cũ phản ánh bối cảnh của lần khảo sát đó.

| Chủ đề | Đối chiếu với mã hiện tại |
|---|---|
| Xác thực | `middleware/auth.js` có bộ đệm và gộp truy vấn tài khoản. `middleware/authRateLimits.js`, `middleware/securityHeaders.js` và `config/env.js` được nối ở `backend/src/index.js`. |
| SQL và transaction | `utils/sqlParams.js` xử lý dấu hỏi trong literal, chú thích và định danh. Kiểm hồi quy dùng SQL Server thử riêng. |
| Tác vụ nền | `index.js` và `cronService.js` dùng `jobScheduler.js` để tránh chạy chồng cùng tên trong một tiến trình. |
| Giữ chỗ và Omakase | Mã quy định 15 phút, 8 ghế một người và cọc theo khu. Sai khác về ngưỡng khách và dữ liệu local ghi ở Issues Report. |
| Kiểm thử | Lượt kiểm backend gần nhất có 36 mục đạt, gồm 8 ca con SQL Server. Test Report lưu hai vòng hoàn chỉnh trước đó. |
| Triển khai | Rà lại trạng thái môi trường trước khi vận hành. Cấu hình workspace và bộ dữ liệu SQL local là hai đối tượng kiểm riêng. |

Tham chiếu hiện hành: `Group6_FUKU_Technical_Doc.docx`, `Group6_FUKU_TestReport.xlsx`, `Group6_FUKU_Issues_Report.xlsx`.

## Nội dung khảo sát gốc

> Phạm vi đã đọc: ~60 file backend (index, db, config, middleware, controllers lớn, routes, services/cron) và cấu trúc + các file lớn nhất của frontend. Một số mục là kết luận từ cấu trúc/đo đếm (ghi rõ "suy ra"), chưa đọc từng dòng.

## 1. Kiến trúc hiện tại

```
React + Vite + Tailwind (features/*)          Express 5 + mssql (ESM)
  ├─ features/<domain>/{pages,components,        ├─ index.js  (bootstrap + middleware + routes + cron)
  │    services,hooks,styles}                    ├─ routes/*  (có route chứa cả logic: staff.js 1.9k dòng)
  ├─ core/i18n (messages.json tự viết)           ├─ controllers/* (staffController 4.0k dòng)
  ├─ socket.io-client (staffStore)               ├─ services/* (billTotals, cron, payos, sepay, vnpay…)
  └─ axios/fetch trong *Api.js                   ├─ db.js  = wrapper "giả MySQL" (?, LIMIT) trên mssql
                                                 └─ socket.io (KDS, staff)
Luồng chính: Khách đặt bàn -> (đặt cọc: PayOS/SePay/VNPay/VietQR) -> check-in -> QR bàn -> gọi món
 -> KDS bếp -> thanh toán/checkout (staffController.checkoutTablePayment) -> loyalty/audit.
```

Điểm mạnh: tách theo feature ở frontend; có middleware phiên (session_version/revoke); có billTotals tập trung; có state machine đặt bàn; dùng transaction ở 26 file.

## 2. Vấn đề nghiêm trọng (xếp theo mức độ)

| # | Mức | Vấn đề | Bằng chứng | Hậu quả |
|---|-----|--------|-----------|---------|
| 1 | Cao | **God files**: `staffController.js` 4.001 dòng, `routes/staff.js` 1.909 (76 route + 55 query ngay trong route), `routes/reservations.js` 2.011, `managerReservationController` 1.863, `staffReservationController` 1.705; `checkoutTablePayment` dài 492 dòng | wc/awk | Khó review, merge conflict, không test được, lỗi dây chuyền |
| 2 | Cao | **Mỗi request đều query DB** để xác thực (`verifyUserSession`), không cache/coalesce | middleware/auth.js | Dashboard staff/KDS bắn nhiều request song song -> hàng chục query thừa/giây |
| 3 | Cao | **Transaction không an toàn**: `release()` rỗng, `rollback()` ném lỗi nếu gọi lúc chưa begin/đã xong (33 chỗ `getConnection`) | db.js | Lỗi gốc bị che; transaction treo giữ khoá nếu quên commit/rollback |
| 4 | Cao | **`?`→`@param` bằng regex mù**: `?` trong chuỗi/comment làm lệch tham số | db.js `bindParams` | Lỗi SQL khó đoán khi thêm literal chứa `?` |
| 5 | Cao | **DDL/migration chạy lúc app khởi động** (db.js 650 dòng: ALTER/CREATE/trigger Omakase, đổi CHECK constraint) mỗi lần cold start/restart | db.js `getPool` | Khởi động chậm, rủi ro khoá bảng khi nhiều instance, khó rollback |
| 6 | Cao | **Không có phân trang** ở hầu hết endpoint danh sách (chỉ 7 chỗ dùng OFFSET/TOP) | grep | Chậm dần theo dữ liệu, tải lớn cho dashboard manager/admin |
| 7 | Trung bình-Cao | **Bảo mật**: token nhận cả qua `?token=` (rò qua log/referrer); không helmet/rate-limit (login/OTP dễ brute-force); `JWT_SECRET` không được kiểm tra khi khởi động; CSP chỉ bật ở LOCAL_ONLY | auth.js, index.js | Rủi ro bảo mật thật khi deploy |
| 8 | Trung bình | **Hai DB layer song song**: `db.js` (pool + wrapper) và `config/db.js` (pool thứ hai, helper `query` kiểu named-param) – 3 controller dùng cái thứ hai | grep | 2 pool/2 cấu hình/2 kiểu viết query; lệch timezone (db.js ép giờ VN, config/db.js không) |
| 9 | Trung bình | **Bản sao controller/route trùng ý nghĩa**: `manager.controller` vs `managerController`, `menu.controller` vs `menuController`, `review` vs `reviews`, `customer.js` vs `customer.routes.js`, 2 `requireManager` (theo role_id vs theo tên role), `auth.js` vs `authMiddleware.js` | tên file | Sửa 1 nơi quên nơi kia; hành vi phân quyền khác nhau |
| 10 | Trung bình | **Timer rời rạc, không chống chồng lệnh**: 3 `setInterval` ở index.js + 2 ở cronService; SePay poll 5 giây/lần query DB kể cả khi không có giao dịch | index.js, cronService.js | Job chậm bị chạy chồng; tải DB nền cố định; khó tắt khi shutdown |
| 11 | Trung bình | **N+1 và chuỗi query tuần tự** trong vòng lặp (vd. giải phóng từng bàn bằng UPDATE riêng; 107 `await query` trong staffController với 9 vòng `for…of`) | staffController | Độ trễ tăng tuyến tính theo số bàn/món |
| 12 | Trung bình | **Frontend component khổng lồ**: `MyReservationsPage` 2.525 dòng/24 useState, `ReservationsSection` 87KB, `ReservationManagement` 1.792 dòng/31 useState, `StaffTableTab` 1.747 dòng, `ReservationDetails` 55KB, `ProfilePage` 48KB | wc | Re-render rộng, khó bảo trì, dễ lỗi state |
| 13 | Trung bình | **Trùng lặp ở frontend**: `PaymentSuccess/PaymentSuccessPage`, `PaymentFailed/PaymentFailedPage`, `PaymentReturn/PaymentReturnPage`, `ProcessPayment/PaymentProcessPage`; 2 `floorPlanConfig` (config/ và data/); 2 `usePaymentPolling`; `ertConfig` có cả FE và BE; menu tĩnh (86 món) lệch DB (28 món) | file list | Nguồn sự thật không duy nhất |
| 14 | Thấp | Rác trong repo: `test_*.js`, `check_*.js`, `fix_db.js`, `alter.js` ở `src/`, `aiService.js.orig/.rej/.patch`, mock data (`managerDashboardMockData`, `sharedMockReservations`), 416 `console.*` thay logger | ls/grep | Nhiễu, nguy cơ chạy nhầm script phá DB |
| 15 | Thấp | Xử lý lỗi không đồng nhất: `{error}` vs `{success,message}`; bắt lỗi rồi nuốt (`catch {}`); `res.status(500)` rải rác | grep | Frontend phải đoán định dạng lỗi |

## 3. Chiến lược refactor (an toàn, giữ nguyên chức năng)

Nguyên tắc: **strangler** – không viết lại; mỗi bước nhỏ, có test đặc tả hành vi trước, merge được độc lập.

**Giai đoạn 0 – Đã làm trong gói này (rủi ro thấp, không đổi API)**
1. `utils/sqlParams.js` + `db.js`: bind tham số biết bỏ qua `?` trong chuỗi/comment/định danh; `isConnectionLost` gom 4 đoạn lặp; transaction idempotent + `release()` tự rollback nếu quên.
2. `middleware/auth.js`: cache tài khoản 3 giây + gộp truy vấn đồng thời (`AUTH_CACHE_TTL_MS=0` để tắt) + `invalidateUserSession(id)`.
3. `services/jobScheduler.js`: một scheduler duy nhất (không chạy chồng, lỗi không lan, `unref`, dừng được); `index.js` và `cronService.js` chuyển sang dùng.
4. `config/env.js`: kiểm tra biến môi trường khi khởi động (thiếu `JWT_SECRET` là lỗi, các cái khác cảnh báo).
5. 11 unit test (`backend/test/*.test.mjs`) chạy bằng `node --test`.

**Giai đoạn 1 – Dọn rủi ro (1–2 ngày)**
- Gỡ `?token=` khỏi `authMiddleware` (hoặc chỉ cho GET tải file có token ngắn hạn); thêm `helmet` + rate-limit cho `/api/auth/*`, OTP, đặt bàn công khai.
- Gộp `config/db.js` vào `db.js` (đổi 3 controller sang `pool.query`), xoá file thứ hai.
- Chọn **một** `requireManager`/`requireRole`; xoá bản còn lại.
- Xoá `*.orig/.rej/.patch`, đưa `test_*.js/check_*.js/fix_db.js/alter.js` vào `scripts/dev/` (hoặc xoá).
- Chuẩn hoá lỗi: middleware `errorHandler` + `AppError(status, code, message)`; mọi API trả `{success:false, message, code}`.

**Giai đoạn 2 – Tách god files (theo module, mỗi PR một module)**
```
src/modules/<domain>/{routes.js, controller.js, service.js, repository.js, schema.js}
domains: reservations | tables | orders | payments | kitchen | staff | manager | admin | loyalty
```
- Thứ tự: `checkoutTablePayment` (492 dòng) -> `payments` service; rồi `orders`, `tables`; cuối cùng `reservations`.
- Route chỉ: parse/validate -> gọi service -> trả response. SQL chuyển vào repository.
- Trước khi tách: viết test đặc tả (golden test) cho billTotals/checkout/state machine bằng SQL Server container.

**Giai đoạn 3 – Dữ liệu & hiệu năng**
- Chuyển migration khỏi `getPool()` sang thư mục `migrations/NNN_*.sql` chạy bởi `npm run migrate` (bảng `SchemaMigrations`). App chỉ kiểm tra phiên bản.
- Phân trang bắt buộc (`limit ≤ 100`, `cursor`/`page`) cho: reservations, orders, audit logs, reviews, staff, notifications.
- Gom N+1: `UPDATE … WHERE table_id IN (…)` / TVP thay vòng lặp; thêm index theo các truy vấn nóng (`Reservations(status, reservation_start_at)`, `Orders(status, created_at)`, `ReservationTables(table_id)`).
- SePay poll: chuyển sang webhook là chính; poll chỉ là dự phòng và chạy thưa (30–60s) khi có đơn Pending.
- Bỏ regex ép giờ VN trên mọi câu SQL: lưu UTC (`SYSUTCDATETIME`) và format theo múi giờ ở lớp trình bày (thay đổi lớn, làm cuối).

**Giai đoạn 4 – Frontend**
- Tách `MyReservationsPage`, `ReservationManagement`, `StaffTableTab`, `ReservationDetails`, `ProfilePage` thành: container (data) + hook (`useXxx`) + component thuần; mục tiêu < 400 dòng/file.
- Bỏ trùng: giữ 1 bộ `Payment*Page`, 1 `floorPlanConfig`, 1 `usePaymentPolling`; menu lấy từ API (bỏ menuData tĩnh hoặc chỉ làm fallback).
- Một `apiClient` duy nhất (base URL, token, refresh, định dạng lỗi, huỷ request) thay các `*Api.js` tự fetch.
- Dùng React Query/SWR (cache, dedupe, refetch) thay polling thủ công; socket chỉ để invalidate cache.
- Lazy-load nặng (Analytics 35KB, SystemSettings 38KB, charts); kiểm tra bundle bằng `vite-bundle-visualizer`.

## 4. Cách áp dụng gói code
1. Sao chép các file trong `refactor/backend/src/**` đè lên `phurai-ui/backend/src/**` (cùng đường dẫn); `refactor/backend/test/**` -> `phurai-ui/backend/test/**`.
2. `cd backend && node --test test/sqlParams.test.mjs test/jobScheduler.test.mjs test/env.test.mjs`
3. Khởi động lại backend; kiểm tra: đăng nhập, đặt bàn, mở bill, thanh toán, KDS.
4. Rollback: `git revert` — không đổi schema hay API nên không cần migrate ngược.

## 5. Rủi ro còn lại / chưa kiểm chứng
- Cache xác thực làm việc khoá/đổi quyền tài khoản có hiệu lực trễ tối đa 3 giây; gọi `invalidateUserSession(id)` sau các UPDATE ở `adminController`, `employeeController`, `adminRoleController`, `routes/auth.js` (đổi mật khẩu) nếu cần tức thì.
- `release()` tự rollback transaction chưa commit: đúng với mọi chỗ gọi `release()` trong `finally`; nếu có chỗ gọi `release()` rồi mới `commit()` (chưa thấy) thì cần sửa chỗ đó.
- Chưa chạy được test tích hợp với SQL Server thật trong môi trường này; test hiện chỉ phủ phần thuần (parser tham số, scheduler, env). Cần chạy luồng thủ công như mục 4.

## 6. Tiến độ

**Giai đoạn 0 – xong.** (mục 3)

**Giai đoạn 1 – xong phần code (đang chờ bạn test tay):**
- Gỡ `?token=` khỏi `middleware/auth.js` và `authMiddleware.js` (frontend không dùng).
- `middleware/rateLimit.js` + `authRateLimits.js`: đăng nhập sai quá 10 lần/10 phút (theo IP + tài khoản), nhập sai mã OTP quá 15 lần, xin mã OTP quá 8 lần, các endpoint tài khoản khác quá 30 lần lỗi -> trả 429 + `Retry-After`. Đăng nhập đúng không bao giờ bị tính. Tắt bằng `RATE_LIMIT_DISABLED=true`; tự tắt khi `LOCAL_ONLY=true`.
- `middleware/securityHeaders.js`: nosniff, X-Frame-Options, Referrer-Policy, Permissions-Policy, HSTS (chỉ production + https); bỏ `X-Powered-By`. Chưa bật CSP (cần chạy report-only trước).
- `utils/AppError.js` + error handler trung tâm trong `index.js`: lỗi 4xx (vd. body quá lớn 413) giữ đúng mã thay vì 500; lỗi 500 không lộ chi tiết.
- `config/db.js` thành adapter mỏng trên pool chung của `db.js` (API `query`/`withTransaction`/`sql` giữ nguyên). **Thay đổi hành vi có chủ đích:** 3 controller (customer, manager, menu) giờ dùng chung cách xử lý giờ Việt Nam như phần còn lại của app; trước đây pool riêng đọc ngày giờ theo UTC.
- Hai `requireManager`: bản trong `middleware/managerMiddleware.js` không có nơi nào import nên được chuyển vào `_to_delete`; bản trong `auth.js` giữ nguyên.
- `CLEANUP-BEFORE-DEPLOY.cmd` được mở rộng: chuyển (không xoá) file debug/test/`.orig/.rej/.patch` trong `backend/src` vào `_to_delete\backend-src`. Bạn tự chạy khi sẵn sàng.

**Chưa làm (cần quyết định/làm tay):** gom bộ dữ liệu menu, tách god files (giai đoạn 2), migration ra file riêng (giai đoạn 3), frontend (giai đoạn 4).

## 7. Giai đoạn 2–4 – phần đã làm được an toàn

- **Checkout (giai đoạn 2):** quy tắc thuần của `checkoutTablePayment` (kiểm tra đầu vào, tính tổng bill, tiền thối, các thông báo lỗi) được tách ra `services/checkoutRules.js` kèm test; controller gọi lại, hành vi và thông báo lỗi giữ nguyên. Phần còn lại của hàm (transaction + SQL) **chưa tách** vì không có test tích hợp với SQL Server để bảo vệ.
- **N+1:** huỷ đặt bàn từ staff giải phóng bàn bằng một câu `UPDATE … IN (…)` thay vì mỗi bàn một câu.
- **Index (giai đoạn 3):** `database/migrations/001_performance_indexes.sql` (chạy tay trong SSMS, chạy lại nhiều lần vẫn an toàn): `ReservationTables(table_id)`, `Orders(reservation_id)`, `Payments(reservation_id)`, `Reservations(order_code)`, `Reservations(reservation_status, created_at)`, `Notifications(user_id, sent_at)`.
- **Frontend (giai đoạn 4):** `scripts/find-unused-frontend.mjs` (`npm run find:unused`) quét từ `main.jsx` và liệt kê file không ai import — chỉ đọc, không xoá. Nghi ngờ trùng: `shared/reservationStatus.js` ≈ `shared/resStatus.js`, bộ `Payment*Page` trong `features/reservations/pages`, `floorPlanConfig` ở `config/` và `data/`, các file shim `pages/admin/*.jsx`.
- `npm run test:backend` chạy 21 test.

**Chưa làm (cố ý, cần test tích hợp hoặc quyết định của bạn):** tách `staffController`/`routes/staff.js` theo module, đưa migration khỏi `db.js`, phân trang các endpoint danh sách (đổi hợp đồng API với frontend), tách các trang frontend 1.700–2.500 dòng, `apiClient` chung, React Query, giảm tần suất SePay poll (cần webhook chạy ổn trước).
