import sql from "../sql-driver.js";
import { ACTIVE_RESERVATION_STATUS_SQL, DEPOSIT_HOLD_EXPIRED_SQL } from "../constants/reservationStatus.js";
import { sqlLocalDateTime } from "./sqlLocalDateTime.js";

export async function canHoldReservationTables(transaction, tableIds, start, end, bufferMinutes, excludeReservationId = null) {
  const request = transaction.request()
    .input("startText", sql.VarChar(19), sqlLocalDateTime(start))
    .input("endText", sql.VarChar(19), sqlLocalDateTime(end))
    .input("buffer", sql.Int, bufferMinutes)
    .input("excludeReservationId", sql.Int, excludeReservationId);
  const tableParams = tableIds.map((tableId, index) => {
    const name = `table${index}`;
    request.input(name, sql.SmallInt, tableId);
    return `@${name}`;
  }).join(", ");

  // Lock the selected tables even when no reservations exist for them yet.
  const { recordsets: [tables, conflicts] } = await request.query(`
    DECLARE @start datetime2 = CONVERT(datetime2, @startText, 126);
    DECLARE @end datetime2 = CONVERT(datetime2, @endText, 126);
    SELECT table_id FROM dbo.RestaurantTables WITH (UPDLOCK, HOLDLOCK)
    WHERE table_id IN (${tableParams}) AND table_status <> N'Inactive'
      AND NOT (table_status IN (N'Cleaning', N'Occupied') AND @start <= SYSDATETIME())
      AND NOT EXISTS (
        SELECT 1 FROM dbo.TableOccupancySessions tos
        WHERE tos.table_id = dbo.RestaurantTables.table_id AND tos.released_at IS NULL
          AND (tos.estimated_release_at > @start OR @start <= SYSDATETIME())
      );

    SELECT TOP 1 1 AS conflict
    FROM dbo.ReservationTables rt WITH (UPDLOCK, HOLDLOCK)
    JOIN dbo.Reservations r WITH (UPDLOCK, HOLDLOCK)
      ON r.reservation_id = rt.reservation_id
    WHERE rt.table_id IN (${tableParams})
      AND (@excludeReservationId IS NULL OR r.reservation_id <> @excludeReservationId)
      AND r.reservation_status IN (${ACTIVE_RESERVATION_STATUS_SQL})
      AND NOT (${DEPOSIT_HOLD_EXPIRED_SQL})
      AND r.reservation_start_at < DATEADD(minute, @buffer, @end)
      AND r.reservation_end_at > DATEADD(minute, -@buffer, @start);
  `);
  return tables.length === tableIds.length && conflicts.length === 0;
}
