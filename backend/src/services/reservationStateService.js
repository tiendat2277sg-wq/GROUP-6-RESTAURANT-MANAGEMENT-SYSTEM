import { releaseUnpaidReservationVouchersSql } from './reservationVoucherRelease.js';
import { canTransition } from '../constants/reservationStatus.js';
import sql from '../sql-driver.js';
import { getIO } from '../socket.js';

/**
 * Validates and transitions a reservation to a new status securely using UPDLOCK.
 * Also logs the action to AuditLogs.
 * Requires an existing transaction connection to be passed in.
 */
export async function updateReservationStatus({
  connection,
  reservationId,
  toStatus,
  staffId,
  auditAction,
  cancelReason = null,
  notes = null,
  allowSameStatus = false,
  expectedStatus = null,
  emitRealtime = true,
  extraUpdates = ""
}) {
  // Determine if it's the custom db.js wrapper or a raw mssql Transaction
  const isWrapper = typeof connection.query === 'function';

  async function execQuery(queryStr, paramsArr) {
    if (isWrapper) {
      return await connection.query(queryStr, paramsArr);
    } else {
      const req = new sql.Request(connection);
      if (paramsArr) {
        paramsArr.forEach((val, i) => {
          req.input(`stateArg${i}`, val);
        });
        let i = 0;
        queryStr = queryStr.replace(/\?/g, () => `@stateArg${i++}`);
      }
      const res = await req.query(queryStr);
      return [res.recordset || [], res];
    }
  }

  // 1. Lock the row and check current status
  const [rows] = await execQuery(
    `SELECT reservation_status FROM dbo.Reservations WITH (UPDLOCK, ROWLOCK) WHERE reservation_id = ?`,
    [reservationId]
  );

  if (!rows || rows.length === 0) {
    throw Object.assign(new Error(`Reservation #${reservationId} not found`), {status:404});
  }

  const fromStatus = rows[0].reservation_status;
  if (expectedStatus !== null && fromStatus !== expectedStatus) {
    throw Object.assign(new Error('Reservation status changed.'), {status:409});
  }

  // 2. State machine validation
  if (!(allowSameStatus && fromStatus === toStatus) && !canTransition(fromStatus, toStatus)) {
    throw Object.assign(new Error(`INVALID_TRANSITION: Cannot transition from '${fromStatus}' to '${toStatus}'`), {status:409});
  }

  // Build params and query string for UPDATE
  let updateSql = `UPDATE dbo.Reservations SET reservation_status = ?, updated_at = SYSDATETIME()`;
  const updateParams = [toStatus];

  if (cancelReason) {
    updateSql += `, cancelled_at = SYSDATETIME(), cancel_reason = ?`;
    updateParams.push(cancelReason);
  }

  if (extraUpdates) {
    updateSql += ` ${extraUpdates}`;
  }

  updateSql += ` WHERE reservation_id = ?`;
  updateParams.push(reservationId);

  // 3. Execute update
  await execQuery(updateSql, updateParams);
  if (toStatus === 'Cancelled') {
    await execQuery(releaseUnpaidReservationVouchersSql + ' AND r.reservation_id = ?', [reservationId]);
  }

  // 4. Log the audit action and Reservation Timelines
  const timelineNote = notes || cancelReason || `Status transitioned to ${toStatus} via system`;
  if (auditAction && staffId) {
    await execQuery(
      `INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, old_value_json, new_value_json)
       VALUES (?, ?, N'Reservations', ?, ?, ?);
       INSERT INTO dbo.ReservationTimelines (reservation_id, event_type, performed_by, notes, created_at)
       VALUES (?, ?, ?, ?, SYSDATETIME());`,
      [
        staffId,
        auditAction,
        reservationId,
        JSON.stringify({ reservation_status: fromStatus }),
        JSON.stringify({ reservation_status: toStatus }),
        reservationId,
        auditAction,
        staffId,
        timelineNote
      ]
    );
  }

  // 5. Emit Real-time Socket Event
  const io = emitRealtime ? getIO() : null;
  if (io && fromStatus !== toStatus) {
    io.to("room:manager").to("room:staff").emit("RESERVATION_STATUS_CHANGED", {
      reservation_id: reservationId,
      old_status: fromStatus,
      new_status: toStatus,
      timestamp: new Date().toISOString()
    });
  }

  return { success: true, fromStatus, toStatus };
}
