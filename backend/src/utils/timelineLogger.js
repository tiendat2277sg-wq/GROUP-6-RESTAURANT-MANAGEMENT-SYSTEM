import { getRawPool } from "../db.js";
import sql from '../sql-driver.js';

export const getReservationTimeline = async (req, res) => {
  const reservationId = Number(req.params.id);

  if (!Number.isInteger(reservationId) || reservationId < 1 || reservationId > 2147483647) {
    return res.status(400).json({ success: false, message: 'Invalid reservation ID' });
  }

  try {
    const pool = await getRawPool();
    const staff = [2, 3, 4].includes(req.user?.role_id);
    const result = await pool.request()
      .input('resId', sql.Int, reservationId)
      .input('userId', sql.Int, req.userId)
      .input('staff', sql.Bit, staff)
      .query(`
        SELECT 
          al.action_name,
          al.new_value_json,
          al.created_at,
          ISNULL(u.full_name, N'System') AS actor_name,
          al.user_id
        FROM dbo.Reservations r
        LEFT JOIN dbo.AuditLogs al ON al.target_id=r.reservation_id AND al.target_table=N'Reservations'
        LEFT JOIN dbo.UserAccounts u ON al.user_id = u.user_id
        WHERE r.reservation_id=@resId AND (@staff=1 OR r.customer_id=@userId)
        ORDER BY al.created_at ASC
      `);

    if (!result.recordset.length) return res.status(404).json({success:false, message:"Reservation not found."});
    const events = result.recordset.filter(row => row.action_name);
    return res.json({
      success: true,
      timeline: staff ? events : events.map(({action_name, created_at}) => ({action_name, created_at}))
    });
  } catch (error) {
    console.error('[timelineLogger] Error fetching reservation timeline:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch timeline logs' });
  }
};
