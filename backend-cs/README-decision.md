# Duyet / tu choi yeu cau sua dat ban (C#) - ghi chu ban giao

Bat bang `ReservationNativeDecision=true` (mac dinh TAT). Chua bien dich, chua chay boi Claude.

## Route C# (khi bat co)
- POST /api/staff/reservation-requests/:id/resolve, POST /api/staff/reservations/:id/resolve-change
- POST /api/manager/reservations/:id/resolve-edit (nay co ca yeu cau huy, truoc la 501)
- POST /api/manager/reservation-requests/:id/approve | reject (can `reason`)
- PATCH /api/manager/reservations/:id/resolve-cancel (decision process|reject)

## Quyet dinh nghiep vu (khac Node b3a16c6, co chu y)
1. Staff duyet thay doi lam tang coc ma chua co thanh toan: 409 DEPOSIT_CHANGED, giu nguyen (Node duyet).
2. Manager resolve-edit ap dung contact_phone (Node bo qua - loi).
3. /manager/reservation-requests/:id/approve (khong phai huy) kiem tra lai Omakase, suc chua, ban dich con trong; loi 409 SLOT_CONFLICT (Node khong kiem tra). Yeu cau co upgrade_payment bi 409 USE_RESOLVE_EDIT.
4. Huy qua resolve-edit: khong gui email "da xac nhan sua" (Node gui nham); phat edit_confirmed voi reservation_status 'Cancelled'.
5. Huy qua request-id: ly do "Manager approved cancellation: <reason>", hoan coc xep hang cho REFUND-PENDING:<requestId> (so tien <= coc da thu, `refund_amount` tuy chon).

## Outbox (RealtimeOutbox)
- Bang dbo.RealtimeOutbox tu tao luc khoi dong (chi khi bat ReservationNativeDecision).
- Thong bao duoc ghi CUNG giao dich voi quyet dinh; sau commit gui ngay; neu cau noi loi, worker thu lai moi 10 giay voi backoff 15s,30s,60s... toi da 10 phut, 25 lan; hang ket thuc de lai sent_at NULL de dieu tra.
- Gui "it nhat mot lan": email da gui se khong gui lai trong cung tien trinh Node (bo nho); neu Node khoi dong lai giua chung co the trung 1 email.
- Chi cover thong bao quyet dinh; `created` va `edit-requested` van gui kieu cu.
- Khi cau noi chua cau hinh: khong ghi outbox, hanh vi nhu truoc (khong co thong bao).

## Lenh cho Codex
git diff --check
dotnet build backend-cs/Fuku.Api --no-restore
node backend-cs/test-edit-decision.cjs --baseline <checkout b3a16c6>   (them Q01-Q06, M08, M09)
node backend-cs/test-abort-payment.cjs --hold-race ; them --mock-gateway

## Da viet nhung chua chay / chua viet
- Toan bo code trong goi nay chua duoc bien dich hay chay.
- Test outbox (tat cau noi -> duyet -> bat lai -> thong bao toi) CHUA viet.
- Chua kiem tra CORS "native" co cho phep PATCH (resolve-cancel).
