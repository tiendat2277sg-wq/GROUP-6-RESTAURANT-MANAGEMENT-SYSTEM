-- 001_performance_indexes.sql  (idempotent – safe to run more than once)
-- Adds the indexes the hot queries need but the master schema lacks.
-- Run in SSMS against System_Restaurant. Online index builds are not required: the
-- tables are small; run outside opening hours anyway.

-- Table availability / "which reservations hold this table" (PK leads with reservation_id).
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ReservationTables_table' AND object_id = OBJECT_ID(N'dbo.ReservationTables'))
  CREATE INDEX IX_ReservationTables_table ON dbo.ReservationTables(table_id) INCLUDE (reservation_id);

-- Checkout / bill lookups by reservation.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Orders_reservation' AND object_id = OBJECT_ID(N'dbo.Orders'))
  CREATE INDEX IX_Orders_reservation ON dbo.Orders(reservation_id);

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Payments_reservation' AND object_id = OBJECT_ID(N'dbo.Payments'))
  CREATE INDEX IX_Payments_reservation ON dbo.Payments(reservation_id);

-- Payment gateway / SePay webhook matching by order code.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Reservations_order_code' AND object_id = OBJECT_ID(N'dbo.Reservations'))
  CREATE INDEX IX_Reservations_order_code ON dbo.Reservations(order_code);

-- Background sweeps (deposit expiry, payment polling) filter by status + created_at.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Reservations_status_created' AND object_id = OBJECT_ID(N'dbo.Reservations'))
  CREATE INDEX IX_Reservations_status_created ON dbo.Reservations(reservation_status, created_at);

-- Notification list per user, newest first.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Notifications_user_sent' AND object_id = OBJECT_ID(N'dbo.Notifications'))
  CREATE INDEX IX_Notifications_user_sent ON dbo.Notifications(user_id, sent_at DESC);
GO
