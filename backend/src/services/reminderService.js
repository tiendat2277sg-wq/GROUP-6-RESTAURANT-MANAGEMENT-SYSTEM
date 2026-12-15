import pool from "../db.js";
import { sendReservationReminderEmail } from "../email.js";

const eligibleForReminder = `r.reservation_status = N'Await Check-in'
  AND r.reminder_sent = 0
  AND r.reservation_start_at > SYSDATETIME()
  AND r.reservation_start_at <= DATEADD(hour,2,SYSDATETIME())`;

/**
 * Run a cron job to send reservation reminders.
 * Finds 'Await Check-in' reservations starting in the next 2 hours where reminder_sent = 0.
 */
export async function runReservationReminders({ sendEmail = sendReservationReminderEmail } = {}) {
  try {
    const [rows] = await pool.query(`SELECT r.reservation_id FROM dbo.Reservations r WHERE ${eligibleForReminder};`);
    for (const { reservation_id: id } of rows) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        // The database lock also coordinates workers in other Node processes.
        const [[{ lock_result: lock }]] = await connection.query(`
          DECLARE @result int, @resource nvarchar(255) = ?;
          EXEC @result=sp_getapplock @Resource=@resource, @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=0;
          SELECT @result AS lock_result;`, [`FUKU:REMINDER:${id}`]);
        if (lock < 0) continue;
        const [[r]] = await connection.query(`
          SELECT r.reservation_start_at,
            COALESCE(ua.email,r.contact_email,'') AS recipient_email,
            COALESCE(ua.full_name,r.contact_name,N'Guest') AS recipient_name
          FROM dbo.Reservations r LEFT JOIN dbo.UserAccounts ua ON ua.user_id=r.customer_id
          WHERE r.reservation_id=? AND ${eligibleForReminder};`, [id]);
        if (!r?.recipient_email) continue;
        const dateObj = new Date(r.reservation_start_at);
        const delivery = await sendEmail({
          toEmail: r.recipient_email,
          customerName: r.recipient_name,
          reservationId: id,
          reservationDate: dateObj.toLocaleDateString("en-GB"),
          reservationTime: dateObj.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }),
        });

        if (!delivery?.sent) {
          console.warn(`[runReservationReminders] Reminder not sent for reservation #${id}:`, delivery?.error || delivery?.reason || "Email delivery unavailable");
          continue;
        }

        await connection.query(
          `UPDATE dbo.Reservations SET reminder_sent = 1 WHERE reservation_id = ?`,
          [id]
        );
        await connection.commit();
      } catch (err) {
        console.error(`[runReservationReminders] Failed to remind reservation #${id}:`, err);
      } finally {
        try {
          await connection.rollback();
        } finally {
          connection.release();
        }
      }
    }
  } catch (err) {
    console.error("[runReservationReminders] Error running reminder cron:", err);
  }
}
