import pool from "../db.js";
import { RESERVATION_STATUS } from '../constants/reservationStatus.js';
import { updateReservationStatus } from "./reservationStateService.js";
import { getIO } from "../socket.js";

async function releaseUnseatedReservationTables(connection, reservationId) {
  const [released] = await connection.query(`
    UPDATE t SET table_status=N'Available', updated_at=SYSDATETIME()
    OUTPUT inserted.table_id
    FROM dbo.RestaurantTables t
    JOIN dbo.ReservationTables assigned ON assigned.table_id=t.table_id AND assigned.reservation_id=?
    WHERE t.table_status=N'Reserved'
      AND NOT EXISTS (SELECT 1 FROM dbo.TableOccupancySessions s
        WHERE s.table_id=t.table_id AND s.released_at IS NULL)
      AND NOT EXISTS (
        SELECT 1 FROM dbo.ReservationTables rt
        JOIN dbo.Reservations r ON r.reservation_id=rt.reservation_id
        WHERE rt.table_id=t.table_id AND r.reservation_id<>assigned.reservation_id
          AND r.reservation_status IN (N'Await Check-in', N'Dining', N'Pending Payment')
      );`, [reservationId]);
  return released.map(row => Number(row.table_id));
}

export const sweepNoShows = async () => {
  const [rows] = await pool.query(`
    SELECT reservation_id, reservation_status FROM dbo.Reservations
    WHERE reservation_status IN (N'Await Check-in', N'Pending Request', N'Awaiting Deposit')
      AND DATEADD(minute, COALESCE(NULLIF(no_show_grace_minutes, 0), 15), reservation_start_at) < SYSDATETIME();
  `);

  const failures = [];
  for (const {reservation_id: reservationId, reservation_status: fromStatus} of rows) {
    const toStatus = fromStatus === RESERVATION_STATUS.AWAIT_CHECK_IN
      ? RESERVATION_STATUS.NO_SHOW : RESERVATION_STATUS.CANCELLED;
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [[due]] = await connection.query(`
        SELECT reservation_id FROM dbo.Reservations WITH (UPDLOCK, ROWLOCK)
        WHERE reservation_id=? AND reservation_status=?
          AND DATEADD(minute, COALESCE(NULLIF(no_show_grace_minutes, 0), 15), reservation_start_at) < SYSDATETIME();`,
        [reservationId, fromStatus]);
      if (!due) {
        await connection.rollback();
        continue;
      }
      await updateReservationStatus({
        connection, reservationId, toStatus, expectedStatus:fromStatus, staffId:null, emitRealtime:false,
        cancelReason:toStatus === RESERVATION_STATUS.CANCELLED ? 'Check-in grace period expired' : null,
      });
      const releasedTableIds = await releaseUnseatedReservationTables(connection, reservationId);
      await connection.commit();

      const audience = getIO()?.to("room:manager").to("room:staff");
      for (const tableId of releasedTableIds) {
        audience?.emit("table:status_changed", {
          table_id:tableId, table_status:"Available", reason:"no_show_release", reservation_id:reservationId,
          timestamp:new Date().toISOString(),
        });
      }
      audience?.emit("RESERVATION_STATUS_CHANGED", {
        reservation_id:reservationId, old_status:fromStatus, new_status:toStatus, timestamp:new Date().toISOString(),
      });
      audience?.emit("reservation:status_changed", {
        reservation_id:reservationId, reservation_status:toStatus, status:toStatus,
        released_table_ids:releasedTableIds, reason:"no_show_sweeper", timestamp:new Date().toISOString(),
      });
    } catch (error) {
      await connection.rollback();
      failures.push(new Error(`Reservation #${reservationId}: ${error.message}`, {cause:error}));
    } finally {
      connection.release();
    }
  }
  if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join("; "));
};
