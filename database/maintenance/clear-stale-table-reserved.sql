-- Dọn cờ "Reserved" bị kẹt: bàn đang để Reserved nhưng không còn đặt bàn "Await Check-in" nào.
-- Chạy trên database db_ad0f77_fuku (an toàn, chỉ đổi Reserved -> Available).
UPDATE rt
SET rt.table_status = N'Available', rt.updated_at = SYSDATETIME()
FROM dbo.RestaurantTables rt
WHERE rt.table_status = N'Reserved'
  AND NOT EXISTS (
    SELECT 1
    FROM dbo.Reservations r
    JOIN dbo.ReservationTables x ON x.reservation_id = r.reservation_id
    WHERE x.table_id = rt.table_id
      AND r.reservation_status = N'Await Check-in'
      AND r.reservation_start_at >= CAST(SYSDATETIME() AS DATE)
  );
SELECT @@ROWCOUNT AS so_ban_da_don;
