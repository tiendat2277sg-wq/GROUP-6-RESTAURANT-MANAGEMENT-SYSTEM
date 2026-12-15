-- Giu ban 15 phut (chay 1 lan tren database cua he thong)
-- 1) Doi mac dinh cho dat ban moi
ALTER TABLE dbo.Reservations DROP CONSTRAINT DF_Reservations_NoShowGrace;
ALTER TABLE dbo.Reservations ADD CONSTRAINT DF_Reservations_NoShowGrace DEFAULT 15 FOR no_show_grace_minutes;
-- 2) Cap nhat cai dat he thong
UPDATE dbo.SystemSettings SET setting_value = N'15' WHERE setting_key = N'no_show_grace_default_min';
-- 3) Cap nhat cac don dat ban chua toi gio (chua check-in)
UPDATE dbo.Reservations SET no_show_grace_minutes = 15
WHERE no_show_grace_minutes = 20
  AND reservation_status IN (N'Await Check-in', N'Pending Request', N'Awaiting Deposit', N'Confirmed');
