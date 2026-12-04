import pool from "../db.js";

// Makes sure the Omakase counter exists: one "Omakase Area" and 8 seats OMK-01..OMK-08
// (one seat = one table, capacity 1). Idempotent: only adds what is missing and fixes
// capacity / area of existing seats. Never deletes anything.
export async function ensureOmakaseSeats() {
  try {
    await pool.query(
      `IF NOT EXISTS (SELECT 1 FROM dbo.RestaurantAreas WHERE area_name = N'Omakase Area')
         INSERT INTO dbo.RestaurantAreas (area_name, area_type, description)
         VALUES (N'Omakase Area', N'Bar', N'Chef counter around an open kitchen; one seat per guest; reserve an Omakase set in advance');`
    );
    for (let i = 1; i <= 8; i += 1) {
      const code = `OMK-${String(i).padStart(2, "0")}`;
      await pool.query(
        `DECLARE @areaId SMALLINT = (SELECT TOP 1 area_id FROM dbo.RestaurantAreas WHERE area_name = N'Omakase Area');
         IF @areaId IS NULL RETURN;
         IF EXISTS (SELECT 1 FROM dbo.RestaurantTables WHERE table_number = ?)
           UPDATE dbo.RestaurantTables
           SET area_id = @areaId, capacity = 1, is_counter = 1, updated_at = SYSDATETIME()
           WHERE table_number = ? AND (area_id <> @areaId OR capacity <> 1 OR is_counter <> 1)
             -- leave a seat alone while it still has an upcoming booking made under the old layout
             AND NOT EXISTS (
               SELECT 1 FROM dbo.ReservationTables rt
               JOIN dbo.Reservations r ON r.reservation_id = rt.reservation_id
               WHERE rt.table_id = dbo.RestaurantTables.table_id
                 AND r.reservation_end_at > SYSDATETIME()
                 AND r.reservation_status NOT IN (N'Completed', N'Cancelled', N'No Show'));
         ELSE
           INSERT INTO dbo.RestaurantTables (area_id, table_number, capacity, table_status, price_tier, static_qr_code, is_counter)
           VALUES (@areaId, ?, 1, N'Available', N'Premium', ?, 1);`,
        [code, code, code, `qr-${code.toLowerCase()}`]
      );
    }
    // Bookings made before the fixed 2h30 seating: give upcoming / current Omakase bookings the full 150 minutes,
    // otherwise the overtime penalty would start too early.
    await pool.query(
      `UPDATE r SET r.reservation_end_at = DATEADD(minute, 150, r.reservation_start_at)
         FROM dbo.Reservations r
         JOIN dbo.RestaurantAreas a ON a.area_id = r.preferred_area_id
        WHERE a.area_name LIKE N'%omakase%'
          AND r.reservation_status NOT IN (N'Completed', N'Cancelled', N'No Show')
          AND r.reservation_end_at > DATEADD(day, -1, SYSDATETIME())
          AND r.reservation_end_at < DATEADD(minute, 150, r.reservation_start_at);`
    );
    console.log("[Omakase] Counter seats OMK-01..OMK-08 are ready.");
  } catch (err) {
    console.warn("[Omakase] Could not prepare counter seats:", err.message);
  }
}
