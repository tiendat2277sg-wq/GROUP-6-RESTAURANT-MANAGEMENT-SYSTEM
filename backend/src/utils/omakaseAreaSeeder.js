export const OMAKASE_SEAT_CODES = Object.freeze(
  Array.from({ length: 8 }, (_, index) => `OMK-${String(index + 1).padStart(2, "0")}`),
);

export async function ensureOmakaseSeats(pool) {
  const codes = OMAKASE_SEAT_CODES.map((code) => `(N'${code}')`).join(", ");
  const transaction = pool.transaction();
  await transaction.begin();
  try {
    const { recordset: [changes] } = await transaction.request().query(`
    DECLARE @areaId smallint = (
      SELECT area_id FROM dbo.RestaurantAreas WITH (UPDLOCK, HOLDLOCK)
      WHERE area_name = N'Omakase Area'
    );
    IF @areaId IS NULL
    BEGIN
      INSERT INTO dbo.RestaurantAreas (area_name, area_type, description)
      VALUES (N'Omakase Area', N'Bar', N'Dedicated chef counter; one seat per guest.');
      SET @areaId = SCOPE_IDENTITY();
    END;

    DECLARE @seats TABLE (table_number nvarchar(20) PRIMARY KEY);
    INSERT INTO @seats VALUES ${codes};

    UPDATE t
      SET area_id = @areaId, capacity = 1, is_counter = 1, updated_at = SYSDATETIME()
      FROM dbo.RestaurantTables t
      JOIN @seats s ON s.table_number = t.table_number
      WHERE t.area_id <> @areaId OR t.capacity <> 1 OR t.is_counter <> 1;
    DECLARE @updated int = @@ROWCOUNT;

    INSERT INTO dbo.RestaurantTables (area_id, table_number, capacity, table_status, price_tier, static_qr_code, is_counter)
    SELECT @areaId, s.table_number, 1, N'Available', N'Premium', CONVERT(varchar(64), CRYPT_GEN_RANDOM(32), 2), 1
    FROM @seats s
    WHERE NOT EXISTS (SELECT 1 FROM dbo.RestaurantTables t WHERE t.table_number = s.table_number);
    DECLARE @added int = @@ROWCOUNT;

    SELECT @added AS added, @updated AS updated;
    `);
    await transaction.commit();
    return changes;
  } catch (error) {
    await transaction.rollback().catch(() => {});
    throw error;
  }
}

export async function normalizeOmakaseReservationDurations(pool) {
  try {
    await pool.query(`
      UPDATE r SET r.reservation_end_at = DATEADD(minute, 150, r.reservation_start_at)
      FROM dbo.Reservations r
      JOIN dbo.RestaurantAreas a ON a.area_id = r.preferred_area_id
      WHERE a.area_name LIKE N'%omakase%'
        AND r.reservation_status NOT IN (N'Completed', N'Cancelled', N'No Show')
        AND r.reservation_end_at > DATEADD(day, -1, SYSDATETIME())
        AND r.reservation_end_at < DATEADD(minute, 150, r.reservation_start_at);
    `);
  } catch (err) {
    console.warn("[Omakase] Could not normalize reservation durations:", err.message);
  }
}
