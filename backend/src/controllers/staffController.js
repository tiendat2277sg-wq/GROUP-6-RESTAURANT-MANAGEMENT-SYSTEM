import { consumePromoCode } from '../services/reservationPromoQuota.js';
import { countOtherUnpaidBills, lockPaymentParty } from '../services/tableReleaseService.js';
import {roundMoney, getServiceChargePercent, computeBillTotals, computeTotalsWithOvertime} from '../services/billTotals.js';
import { parseCheckoutInput, evaluatePayment } from '../services/checkoutRules.js';
import { shiftClock, attendanceWindow } from "../utils/shiftWindow.js";
import pool from "../db.js";
import { assertItemsAllowedForTables, PolicyError, sendPolicyError } from "../utils/areaDishPolicy.js";

import {
  notifyCustomerStaffAction,
  notifyStaffNewCustomerAction,
} from "../services/notificationService.js";
import { getIO } from "../socket.js";
import { updateReservationStatus } from "../services/reservationStateService.js";
import { RESERVATION_STATUS } from '../constants/reservationStatus.js';
import { handlePostCheckoutSuccess } from "../services/checkoutHelper.js";

function jsonOk(res, data, status = 200) {
  return res.status(status).json({ success: true, data });
}

function jsonError(res, message, status = 500) {
  return res.status(status).json({ success: false, message });
}

function slugStatus(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function parseDbDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatTimePart(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  // SQL DATETIME values represent the restaurant's local wall-clock time.
  // The SQL driver serializes them as UTC Dates, so local getters add the
  // browser/server offset and move evening reservations into the next day.
  return `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
}

function mapTodayReservationRow(row, tablesByReservation, preordersByReservation = {}) {
  const start = parseDbDate(row.reservation_start_at);
  const end = parseDbDate(row.reservation_end_at);
  const assigned = tablesByReservation[row.reservation_id] || [];
  const primary = assigned[0] || null;
  const assignedAreaName = primary?.area_name || assigned.find((table) => table.area_name)?.area_name || null;
  const specialRequest = row.special_request || "";
  const holdMatch = String(specialRequest).match(/\[Hold:\s*(\d+)m\]/i);
  const holdDurationMinutes = holdMatch ? Number(holdMatch[1]) : null;
  let durationMinutes = null;

  if (start && end) {
    durationMinutes = Math.max(0, Math.round((end.getTime() - start.getTime()) / 60000));
  }

  return {
    reservation_id: row.reservation_id,
    customer_id: row.customer_id ?? null,
    customer_name: row.customer_name || "Walk-in guest",
    email: row.email || "",
    phone: row.phone || "",
    reservation_start_at: start ? start.toISOString() : null,
    reservation_end_at: end ? end.toISOString() : null,
    reservation_date: start
      ? `${start.getFullYear()}-${pad2(start.getMonth() + 1)}-${pad2(start.getDate())}`
      : null,
    start_time: formatTimePart(start),
    party_size: row.guest_count,
    guest_count: row.guest_count,
    assigned_area_name: assignedAreaName,
    preferred_area: row.area_name || null,
    area_name: assignedAreaName || row.area_name || "Unassigned",
    table_id: primary?.table_id ?? null,
    table_number: primary?.table_number ?? null,
    table_label: assigned.map((t) => t.table_number).join(", ") || "—",
    assigned_tables: assigned,
    status: row.reservation_status,
    reservation_status: row.reservation_status,
    source: row.reservation_source,
    special_request: specialRequest,
    duration_minutes: durationMinutes,
    hold_duration_minutes: holdDurationMinutes,
    preorders: preordersByReservation[row.reservation_id] || [],
  };
}

function mapTableRow(row) {
  const rawStatus = row.table_status || "Available";
  let displayStatus = rawStatus;

  if (rawStatus === "Reserved" && !row.active_reservation_id) {
    displayStatus = "Available";
  } else if (rawStatus === "Available" && row.active_reservation_id) {
    displayStatus = "Reserved";
  }

  return {
    table_id: row.table_id,
    table_number: row.table_number,
    area_id: row.area_id ?? null,
    area_name: row.area_name,
    capacity: row.capacity,
    table_status: displayStatus,
    status: displayStatus,
    raw_table_status: rawStatus,
    qr_code: row.static_qr_code || null,
    merged_into_table_id: row.merged_into_table_id ?? null,
    is_counter: Boolean(row.is_counter),
    active_session_id: row.active_session_id ?? null,
    active_reservation_id: row.active_reservation_id ?? null,
    active_reservation_customer_name: row.active_reservation_customer_name ?? null,
    next_reservation_guest_count: row.next_reservation_guest_count ?? null,
    next_reservation_start_at: row.next_reservation_start_at ?? null,
    active_occupancy_reservation_id: row.active_occupancy_reservation_id ?? null,
    occupied_since: row.occupied_since ?? null,
    estimated_duration_min: row.estimated_duration_min ?? null,
    buffer_min: row.buffer_min ?? null,
    // EstimatedReleaseTime from TableOccupancySessions (null when table is not Occupied)
    estimated_release_at: row.estimated_release_at ?? null,
    overrun_alerted: Boolean(row.overrun_alerted),
    upcoming_count: Number(row.upcoming_count ?? 0),
    active_order_id: row.active_order_id ?? null,
    active_order_status: row.active_order_status ?? null,
    active_order_item_count: Number(row.active_order_item_count ?? 0),
    course_stage: row.course_stage ?? null,
    course_stage_detail: row.course_stage_detail ?? null,
  };
}

function buildSessionToken(tableNumber, tableId) {
  const slug = String(tableNumber || `t${tableId}`)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  return `qr-session-${slug}-${stamp}`;
}

/**
 * GET /api/staff/tables
 * Floor map payload for staff table management.
 */
export async function listStaffTables(_req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT
         t.table_id,
         t.area_id,
         t.table_number,
         t.capacity,
         t.table_status,
         t.static_qr_code,
         t.merged_into_table_id,
         t.is_counter,
         a.area_name,
         (
           SELECT TOP 1 qs.qr_session_id
           FROM dbo.QROrderSessions AS qs
           WHERE qs.table_id = t.table_id
             AND qs.session_status = N'Active'
             AND (qs.expires_at IS NULL OR qs.expires_at > SYSDATETIME())
           ORDER BY qs.generated_at DESC
         ) AS active_session_id,
         (
           SELECT TOP 1 r.reservation_id
           FROM dbo.Reservations AS r
           INNER JOIN dbo.ReservationTables AS rt ON r.reservation_id = rt.reservation_id
           WHERE rt.table_id = t.table_id
             AND r.reservation_status IN (N'Await Check-in')
             AND CAST(r.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)
           ORDER BY r.reservation_start_at ASC
         ) AS active_reservation_id,
         (
           SELECT TOP 1 COALESCE(ua.full_name, r.contact_name, N'Guest')
           FROM dbo.Reservations AS r
           LEFT JOIN dbo.UserAccounts AS ua ON r.customer_id = ua.user_id
           INNER JOIN dbo.ReservationTables AS rt ON r.reservation_id = rt.reservation_id
           WHERE rt.table_id = t.table_id
             AND r.reservation_status IN (N'Confirmed', N'Await Check-in', N'Pending')
             AND r.reservation_start_at >= SYSDATETIME()
             AND CAST(r.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)
           ORDER BY r.reservation_start_at ASC
         ) AS active_reservation_customer_name,
         (
           SELECT TOP 1 r.guest_count
           FROM dbo.Reservations AS r
           INNER JOIN dbo.ReservationTables AS rt ON r.reservation_id = rt.reservation_id
           WHERE rt.table_id = t.table_id
             AND r.reservation_status IN (N'Confirmed', N'Await Check-in', N'Pending')
             AND r.reservation_start_at >= SYSDATETIME()
             AND CAST(r.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)
           ORDER BY r.reservation_start_at ASC
         ) AS next_reservation_guest_count,
         (
           SELECT TOP 1 r.reservation_start_at
           FROM dbo.Reservations AS r
           INNER JOIN dbo.ReservationTables AS rt ON r.reservation_id = rt.reservation_id
           WHERE rt.table_id = t.table_id
             AND r.reservation_status IN (N'Confirmed', N'Await Check-in', N'Pending')
             AND r.reservation_start_at >= SYSDATETIME()
             AND CAST(r.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)
           ORDER BY r.reservation_start_at ASC
         ) AS next_reservation_start_at,
         (
           SELECT TOP 1 tos.reservation_id
           FROM dbo.TableOccupancySessions AS tos
           WHERE tos.table_id = t.table_id
             AND tos.released_at IS NULL
           ORDER BY tos.check_in_at DESC
         ) AS active_occupancy_reservation_id,
         (
           SELECT TOP 1 COALESCE(r.seated_at, r.checked_in_at, tos.check_in_at)
           FROM dbo.TableOccupancySessions AS tos
           LEFT JOIN dbo.Reservations AS r ON r.reservation_id = tos.reservation_id
           WHERE tos.table_id = t.table_id
             AND tos.released_at IS NULL
           ORDER BY tos.check_in_at DESC
         ) AS occupied_since,
         (
           SELECT TOP 1 tos.estimated_duration_min
           FROM dbo.TableOccupancySessions AS tos
           WHERE tos.table_id = t.table_id
             AND tos.released_at IS NULL
           ORDER BY tos.check_in_at DESC
         ) AS estimated_duration_min,
         (
           SELECT TOP 1 tos.buffer_min
           FROM dbo.TableOccupancySessions AS tos
           WHERE tos.table_id = t.table_id
             AND tos.released_at IS NULL
           ORDER BY tos.check_in_at DESC
         ) AS buffer_min,
         (
           SELECT TOP 1 COALESCE(r.reservation_end_at, tos.estimated_release_at)
           FROM dbo.TableOccupancySessions AS tos
           LEFT JOIN dbo.Reservations AS r ON r.reservation_id = tos.reservation_id
           WHERE tos.table_id = t.table_id
             AND tos.released_at IS NULL
           ORDER BY tos.check_in_at DESC
         ) AS estimated_release_at,
         (
           SELECT TOP 1 tos.overrun_alerted
           FROM dbo.TableOccupancySessions AS tos
           WHERE tos.table_id = t.table_id
             AND tos.released_at IS NULL
           ORDER BY tos.check_in_at DESC
         ) AS overrun_alerted,
         (
           SELECT COUNT(1)
           FROM dbo.Reservations AS r_up
           INNER JOIN dbo.ReservationTables AS rt_up ON r_up.reservation_id = rt_up.reservation_id
           WHERE rt_up.table_id = t.table_id
             AND r_up.reservation_status IN (N'Confirmed', N'Await Check-in', N'Pending')
             AND r_up.reservation_start_at >= SYSDATETIME()
             AND CAST(r_up.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)
         ) AS upcoming_count,
         active_order.order_id AS active_order_id,
         active_order.order_status AS active_order_status,
         ISNULL(order_stage.item_count, 0) AS active_order_item_count,
         CASE
           WHEN t.table_status <> N'Occupied' THEN NULL
           WHEN active_order.order_id IS NULL THEN N'Dining'
           WHEN active_order.order_status = N'Billed' THEN N'Bill Requested'
           WHEN ISNULL(order_stage.item_count, 0) = 0 THEN N'Dining'
           WHEN active_order.order_status = N'Served'
             OR ISNULL(order_stage.item_count, 0) = ISNULL(order_stage.served_count, 0) THEN N'Served'
           WHEN ISNULL(order_stage.ready_count, 0) > 0
             OR ISNULL(order_stage.kitchen_ready_count, 0) > 0 THEN N'Ready'
           WHEN ISNULL(order_stage.preparing_count, 0) > 0
             OR ISNULL(order_stage.kitchen_preparing_count, 0) > 0 THEN N'Preparing'
           WHEN ISNULL(order_stage.sent_count, 0) > 0
             OR active_order.order_status = N'Sent To Kitchen' THEN N'Sent to Kitchen'
           WHEN ISNULL(order_stage.pending_count, 0) > 0
             OR active_order.order_status = N'Open' THEN N'Order Placed'
           ELSE N'Dining'
         END AS course_stage,
         CASE
           WHEN t.table_status <> N'Occupied' THEN NULL
           WHEN active_order.order_id IS NULL THEN N'Waiting for order'
           WHEN active_order.order_status = N'Billed' THEN N'Bill requested; awaiting payment'
           WHEN ISNULL(order_stage.item_count, 0) = 0 THEN N'Waiting for order'
           WHEN active_order.order_status = N'Served'
             OR ISNULL(order_stage.item_count, 0) = ISNULL(order_stage.served_count, 0) THEN N'All active items served'
           WHEN ISNULL(order_stage.ready_count, 0) > 0
             OR ISNULL(order_stage.kitchen_ready_count, 0) > 0 THEN N'Kitchen item ready for service'
           WHEN ISNULL(order_stage.preparing_count, 0) > 0
             OR ISNULL(order_stage.kitchen_preparing_count, 0) > 0 THEN N'Kitchen is preparing items'
           WHEN ISNULL(order_stage.sent_count, 0) > 0
             OR active_order.order_status = N'Sent To Kitchen' THEN N'Order sent to kitchen'
           WHEN ISNULL(order_stage.pending_count, 0) > 0
             OR active_order.order_status = N'Open' THEN N'Order placed; not yet cooking'
           ELSE N'Dining'
         END AS course_stage_detail
       FROM dbo.RestaurantTables AS t
       INNER JOIN dbo.RestaurantAreas AS a ON a.area_id = t.area_id
       OUTER APPLY (
         SELECT TOP 1
           o.order_id,
           o.order_status,
           o.reservation_id,
           o.customer_id,
           o.created_by_staff_id,
           o.created_at
         FROM dbo.Orders AS o
         WHERE o.table_id = t.table_id
           AND o.order_status NOT IN (N'Paid', N'Cancelled')
           AND (
                        o.qr_session_id IS NULL
                        OR EXISTS (
                          SELECT 1 FROM dbo.QROrderSessions AS qs
                          WHERE qs.qr_session_id = o.qr_session_id
                            AND qs.session_status IN (N'Active', N'Pending')
                        )
                      )
         ORDER BY o.updated_at DESC, o.created_at DESC
       ) AS active_order
       OUTER APPLY (
         SELECT
           COUNT(1) AS item_count,
           SUM(CASE WHEN oi.item_status = N'Pending' THEN 1 ELSE 0 END) AS pending_count,
           SUM(CASE WHEN oi.item_status = N'Sent To Kitchen' THEN 1 ELSE 0 END) AS sent_count,
           SUM(CASE WHEN oi.item_status = N'Preparing' THEN 1 ELSE 0 END) AS preparing_count,
           SUM(CASE WHEN oi.item_status = N'Ready' THEN 1 ELSE 0 END) AS ready_count,
           SUM(CASE WHEN oi.item_status = N'Served' THEN 1 ELSE 0 END) AS served_count,
           SUM(CASE WHEN kt.kitchen_status = N'Preparing' THEN 1 ELSE 0 END) AS kitchen_preparing_count,
           SUM(CASE WHEN kt.kitchen_status = N'Ready' THEN 1 ELSE 0 END) AS kitchen_ready_count
         FROM dbo.OrderItems AS oi
         LEFT JOIN dbo.KitchenTickets AS kt ON kt.order_item_id = oi.order_item_id
         WHERE oi.order_id = active_order.order_id
           AND oi.item_status <> N'Cancelled'
       ) AS order_stage
       WHERE a.is_active = 1
       ORDER BY a.area_name ASC, t.table_number ASC;`
    );

    return jsonOk(res, rows.map(mapTableRow));
  } catch (error) {
    console.error("GET /api/staff/tables failed:", error);
    return jsonError(res, "Could not load restaurant tables.");
  }
}

/**
 * GET /api/staff/reservations/today
 * Today's bookings for host/reception check-in queue.
 * Managers/Admins receive all shifts; floor staff receive their mapped shift only.
 */
export async function listTodayReservations(req, res) {
  try {
    let shiftFilterSql = "";


    const [rows] = await pool.query(
      `SELECT
         r.reservation_id,
         r.customer_id,
         r.reservation_start_at,
         r.reservation_end_at,
         r.guest_count,
         r.special_request,
         r.reservation_status,
         r.reservation_source,
         COALESCE(ua.full_name, N'Walk-in guest') AS customer_name,
         COALESCE(ua.email, N'') AS email,
         COALESCE(ua.phone, N'') AS phone,
         cp.username AS customer_username,
         a.area_name
       FROM dbo.Reservations AS r
       LEFT JOIN dbo.UserAccounts AS ua ON r.customer_id = ua.user_id
       LEFT JOIN dbo.CustomerProfiles AS cp ON cp.user_id = ua.user_id
       LEFT JOIN dbo.RestaurantAreas AS a ON r.preferred_area_id = a.area_id
       WHERE r.reservation_status IN (
         N'Pending Request',
         N'Awaiting Deposit',
         N'Await Check-in',
         N'Dining',
         N'Completed',
         N'Cancelled',
         N'No Show'
       )
       AND r.reservation_start_at >= DATEADD(day, -120, CAST(SYSDATETIME() AS DATE))${shiftFilterSql}
       ORDER BY r.reservation_start_at DESC;`
    );

    const ids = rows.map((r) => r.reservation_id);
    // Tables and pre-orders are independent lookups: start both at once.
    let tableQuery = null;
    let preorderQuery = null;
    if (ids.length > 0) {
      const placeholders = ids.map(() => "?").join(", ");
      tableQuery = pool.query(
        `SELECT
           rt.reservation_id,
           rt.table_id,
           t.table_number,
           t.capacity,
           t.area_id,
           a.area_name
         FROM dbo.ReservationTables rt
         INNER JOIN dbo.RestaurantTables t ON rt.table_id = t.table_id
         LEFT JOIN dbo.RestaurantAreas a ON t.area_id = a.area_id
         WHERE rt.reservation_id IN (${placeholders});`,
        ids
      );
      preorderQuery = pool.query(
        `SELECT
           p.reservation_id,
           p.dish_id,
           p.quantity,
           p.unit_price,
           d.dish_name
         FROM dbo.PreorderItems p
         INNER JOIN dbo.Dishes d ON d.dish_id = p.dish_id
         WHERE p.reservation_id IN (${placeholders});`,
        ids
      );
      [tableQuery, preorderQuery].forEach((q) => q.catch(() => {}));
    }
    let tablesByReservation = {};

    if (ids.length > 0) {
      const placeholders = ids.map(() => "?").join(", ");
      const [tableRows] = await tableQuery;

      tablesByReservation = tableRows.reduce((acc, row) => {
        if (!acc[row.reservation_id]) acc[row.reservation_id] = [];
        acc[row.reservation_id].push({
          table_id: row.table_id,
          table_number: row.table_number,
          capacity: row.capacity,
          area_id: row.area_id ?? null,
          area_name: row.area_name ?? null,
        });
        return acc;
      }, {});
    }

    let preordersByReservation = {};

    if (ids.length > 0) {
      const placeholders = ids.map(() => "?").join(", ");
      const [preorderRows] = await preorderQuery;

      preordersByReservation = preorderRows.reduce((acc, row) => {
        if (!acc[row.reservation_id]) acc[row.reservation_id] = [];
        acc[row.reservation_id].push({
          dish_id: row.dish_id,
          dish_name: row.dish_name,
          quantity: row.quantity,
          unit_price: Number(row.unit_price),
        });
        return acc;
      }, {});
    }

    return jsonOk(
      res,
      rows.map((row) =>
        mapTodayReservationRow(row, tablesByReservation, preordersByReservation)
      )
    );
  } catch (error) {
    console.error("GET /api/staff/reservations/today failed:", error);
    return jsonError(res, "Could not load today's reservations.");
  }
}

/**
 * POST /api/staff/reservations/:id/check-in
 * Seat an arriving guest: link reservation, table, and QR session.
 */
export async function checkInReservation(req, res) {
  const reservationId = Number(req.params.id);
  const tableId = Number(req.body?.table_id);
  const staffId = req.userId ?? null;

  if (!Number.isFinite(reservationId) || reservationId <= 0) {
    return jsonError(res, "Invalid reservation id.", 400);
  }
  if (!Number.isFinite(tableId) || tableId <= 0) {
    return jsonError(res, "table_id is required.", 400);
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [reservationRows] = await connection.query(
      `SELECT TOP 1
         reservation_id,
         customer_id,
         reservation_status,
         guest_count
       FROM dbo.Reservations
       WHERE reservation_id = ?;`,
      [reservationId]
    );

    const reservation = reservationRows[0];
    if (!reservation) {
      await connection.rollback();
      return jsonError(res, "Reservation not found.", 404);
    }

    // Replaced manual check with state machine validation in updateReservationStatus later,
    // but doing a quick preview check here:
    if (!["Pending Request", "Awaiting Deposit", "Await Check-in", "Pending"].includes(reservation.reservation_status)) {
      await connection.rollback();
      return jsonError(
        res,
        "Only pending, awaiting deposit, or await check-in reservations can be checked in.",
        409
      );
    }

    const [tableRows] = await connection.query(
      `SELECT TOP 1
         t.table_id,
         t.table_number,
         t.table_status,
         t.capacity,
         a.area_name
       FROM dbo.RestaurantTables AS t
       INNER JOIN dbo.RestaurantAreas AS a ON a.area_id = t.area_id
       WHERE t.table_id = ?
         AND a.is_active = 1;`,
      [tableId]
    );

    const table = tableRows[0];
    if (!table) {
      await connection.rollback();
      return jsonError(res, "Table not found.", 404);
    }

    // The reservation's pre-ordered items must be allowed at the table it is being seated at.
    try {
      const [preorderRows] = await connection.query(
        `SELECT dish_id FROM dbo.PreorderItems WHERE reservation_id = ?`,
        [reservationId]
      );
      await assertItemsAllowedForTables([tableId], preorderRows.map((r) => r.dish_id));
    } catch (policyError) {
      await connection.rollback();
      if (policyError instanceof PolicyError) return sendPolicyError(res, policyError);
      throw policyError;
    }

    const [assignmentRows] = await connection.query(
      `SELECT TOP 1 table_id
       FROM dbo.ReservationTables
       WHERE reservation_id = ?
         AND table_id = ?;`,
      [reservationId, tableId]
    );
    const isAssignedToReservation = Boolean(assignmentRows[0]);

    const tableAvailable =
      table.table_status === "Available" ||
      (table.table_status === "Reserved" && isAssignedToReservation);

    if (!tableAvailable) {
      await connection.rollback();
      return jsonError(res, "Selected table is not available for check-in.", 409);
    }

    const [activeSessionRows] = await connection.query(
      `SELECT TOP 1 qr_session_id
       FROM dbo.QROrderSessions
       WHERE table_id = ?
         AND session_status = N'Active'
         AND (expires_at IS NULL OR expires_at > SYSDATETIME());`,
      [tableId]
    );

    if (activeSessionRows[0]) {
      await connection.rollback();
      return jsonError(res, "This table already has an active session.", 409);
    }

    const token = buildSessionToken(table.table_number, tableId);

    const [insertRows] = await connection.query(
      `INSERT INTO dbo.QROrderSessions
         (table_id, reservation_id, customer_id, token, session_status, generated_by_staff_id, generated_at, expires_at)
       OUTPUT
         INSERTED.qr_session_id AS session_id,
         INSERTED.table_id,
         INSERTED.reservation_id,
         INSERTED.token,
         INSERTED.session_status
       VALUES
         (?, ?, ?, ?, N'Active', ?, SYSDATETIME(), DATEADD(hour, 4, SYSDATETIME()));`,
      [tableId, reservationId, reservation.customer_id, token, staffId]
    );

    await updateReservationStatus({
      connection,
      reservationId,
      toStatus: RESERVATION_STATUS.DINING,
      staffId,
      auditAction: "STAFF_CHECK_IN_RESERVATION",
      extraUpdates: ", checked_in_at = SYSDATETIME()"
    });

    await connection.query(
      `UPDATE dbo.RestaurantTables
       SET table_status = N'Available',
           updated_at = SYSDATETIME()
       WHERE table_id IN (
         SELECT rt.table_id
         FROM dbo.ReservationTables rt
         WHERE rt.reservation_id = ?
           AND rt.table_id <> ?
       )
       AND table_status = N'Reserved';`,
      [reservationId, tableId]
    );

    await connection.query(
      `DELETE FROM dbo.ReservationTables
       WHERE reservation_id = ?
         AND table_id <> ?;`,
      [reservationId, tableId]
    );

    await connection.query(
      `UPDATE dbo.RestaurantTables
       SET table_status = N'Occupied',
           updated_at = SYSDATETIME()
       WHERE table_id = ?;`,
      [tableId]
    );

    if (!isAssignedToReservation) {
      await connection.query(
        `INSERT INTO dbo.ReservationTables
           (reservation_id, table_id, assigned_by_staff_id)
         VALUES
           (?, ?, ?);`,
        [reservationId, tableId, staffId]
      );
    }

    await connection.commit();

    const session = insertRows[0];

    notifyCustomerStaffAction({
      customerId: reservation.customer_id,
      sessionId: session.session_id,
      notificationType: "Booking Confirmed",
      title: "Your table is ready",
      message: `Table ${table.table_number} is ready. You can start ordering from your menu.`,
      payload: {
        action: "check_in",
        reservation_id: reservationId,
        table_id: tableId,
        table_number: table.table_number,
        session_id: session.session_id,
      },
    }).catch((err) => console.error("Reservation check-in notification failed:", err));

    return jsonOk(
      res,
      {
        reservation_id: reservationId,
        table_id: tableId,
        table_number: table.table_number,
        area_name: table.area_name,
        table_status: "Occupied",
        reservation_status: RESERVATION_STATUS.DINING,
        session_id: session.session_id,
        token: session.token,
        session_status: session.session_status,
      },
      201
    );
  } catch (error) {
    await connection.rollback();
    console.error("POST /api/staff/reservations/:id/check-in failed:", error);
    return jsonError(res, "Could not check in reservation.");
  } finally {
    connection.release();
  }
}

/**
 * PATCH /api/staff/reservations/:id/reject
 * Cancel invalid / fake / no-show reservations and free reserved tables.
 */
export async function rejectReservation(req, res) {
  const reservationId = Number(req.params.id);
  const staffId = req.userId ?? null;
  const reason = String(
    req.body?.reason || "Rejected by staff at check-in"
  ).slice(0, 255);

  if (!Number.isFinite(reservationId) || reservationId <= 0) {
    return jsonError(res, "Invalid reservation id.", 400);
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [reservationRows] = await connection.query(
      `SELECT TOP 1
         reservation_id,
         reservation_status,
         customer_id
       FROM dbo.Reservations
       WHERE reservation_id = ?;`,
      [reservationId]
    );

    const reservation = reservationRows[0];
    if (!reservation) {
      await connection.rollback();
      return jsonError(res, "Reservation not found.", 404);
    }

    if (!["Pending Request", "Awaiting Deposit", "Await Check-in", "Pending"].includes(reservation.reservation_status)) {
      await connection.rollback();
      return jsonError(
        res,
        "Only pending, awaiting deposit, or await check-in reservations can be rejected.",
        409
      );
    }

    const [tableRows] = await connection.query(
      `SELECT
         rt.table_id,
         t.table_status
       FROM dbo.ReservationTables AS rt
       INNER JOIN dbo.RestaurantTables AS t ON t.table_id = rt.table_id
       WHERE rt.reservation_id = ?;`,
      [reservationId]
    );

    await updateReservationStatus({
      connection,
      reservationId,
      toStatus: RESERVATION_STATUS.CANCELLED,
      staffId,
      auditAction: "STAFF_REJECT_CHECK_IN", // or STAFF_REJECT_REQUEST
      extraUpdates: `, cancelled_at = SYSDATETIME()`
    });

    await connection.query(
      `UPDATE dbo.Reservations
       SET cancel_reason = ?
       WHERE reservation_id = ?`,
      [reason, reservationId]
    );

    // One statement instead of one UPDATE per table.
    const freedTableIds = tableRows
      .filter((row) => row.table_status === "Reserved")
      .map((row) => Number(row.table_id));

    if (freedTableIds.length > 0) {
      await connection.query(
        `UPDATE dbo.RestaurantTables
         SET table_status = N'Available',
             updated_at = SYSDATETIME()
         WHERE table_id IN (${freedTableIds.map(() => "?").join(",")});`,
        freedTableIds
      );
    }

    await connection.commit();

    if (reservation.customer_id) {
      notifyCustomerStaffAction({
        customerId: reservation.customer_id,
        notificationType: "Booking Cancelled",
        title: "Reservation cancelled",
        message: "Your reservation was cancelled by the restaurant.",
        payload: {
          action: "reject",
          reservation_id: reservationId,
          reason,
        },
      }).catch((err) => console.error("Reject reservation notification failed:", err));
    }

    return jsonOk(res, {
      reservation_id: reservationId,
      reservation_status: RESERVATION_STATUS.CANCELLED,
      freed_table_ids: freedTableIds,
      message: "Reservation rejected and cancelled.",
    });
  } catch (error) {
    await connection.rollback();
    console.error("PATCH /api/staff/reservations/:id/reject failed:", error);
    return jsonError(res, "Could not reject reservation.");
  } finally {
    connection.release();
  }
}

/**
 * POST /api/staff/tables/:tableId/check-in
 * Marks table Occupied and opens a new QR order session.
 */
export async function checkInTable(req, res) {
  const tableId = Number(req.params.tableId);
  const staffId = req.userId ?? null;

  if (!Number.isFinite(tableId) || tableId <= 0) {
    return jsonError(res, "Invalid table id.", 400);
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [tableRows] = await connection.query(
      `SELECT TOP 1
         t.table_id,
         t.table_number,
         t.table_status,
         a.area_name
       FROM dbo.RestaurantTables AS t
       INNER JOIN dbo.RestaurantAreas AS a ON a.area_id = t.area_id
       WHERE t.table_id = ?
         AND a.is_active = 1;`,
      [tableId]
    );

    const table = tableRows[0];
    if (!table) {
      await connection.rollback();
      return jsonError(res, "Table not found.", 404);
    }

    if (!["Available", "Reserved"].includes(table.table_status)) {
      await connection.rollback();
      return jsonError(res, "Only available or reserved tables can be checked in.", 409);
    }

    const [activeSessionRows] = await connection.query(
      `SELECT TOP 1 qr_session_id
       FROM dbo.QROrderSessions
       WHERE table_id = ?
         AND session_status = N'Active'
         AND (expires_at IS NULL OR expires_at > SYSDATETIME());`,
      [tableId]
    );

    if (activeSessionRows[0]) {
      await connection.rollback();
      return jsonError(res, "This table already has an active session.", 409);
    }

    const token = buildSessionToken(table.table_number, tableId);

    const [insertRows] = await connection.query(
      `INSERT INTO dbo.QROrderSessions
         (table_id, reservation_id, customer_id, token, session_status, generated_by_staff_id, generated_at, expires_at)
       OUTPUT
         INSERTED.qr_session_id AS session_id,
         INSERTED.table_id,
         INSERTED.token,
         INSERTED.session_status
       VALUES
         (?, NULL, NULL, ?, N'Active', ?, SYSDATETIME(), DATEADD(hour, 4, SYSDATETIME()));`,
      [tableId, token, staffId]
    );

    await connection.query(
      `UPDATE dbo.RestaurantTables
       SET table_status = N'Occupied',
           updated_at = SYSDATETIME()
       WHERE table_id = ?;`,
      [tableId]
    );

    await connection.commit();

    const session = insertRows[0];

    return jsonOk(
      res,
      {
        table_id: tableId,
        table_number: table.table_number,
        area_name: table.area_name,
        table_status: "Occupied",
        session_id: session.session_id,
        token: session.token,
        session_status: session.session_status,
      },
      201
    );
  } catch (error) {
    await connection.rollback();
    console.error("POST /api/staff/tables/:tableId/check-in failed:", error);
    return jsonError(res, "Could not check in table.");
  } finally {
    connection.release();
  }
}

/**
 * POST /api/staff/tables/:tableId/reset
 * Closes active QR sessions and returns table to Available.
 */
export async function resetTable(req, res) {
  const tableId = Number(req.params.tableId);

  if (!Number.isFinite(tableId) || tableId <= 0) {
    return jsonError(res, "Invalid table id.", 400);
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [tableRows] = await connection.query(
      `SELECT TOP 1 table_id, table_number, table_status
       FROM dbo.RestaurantTables
       WHERE table_id = ?;`,
      [tableId]
    );

    const table = tableRows[0];
    if (!table) {
      await connection.rollback();
      return jsonError(res, "Table not found.", 404);
    }

    if (!["Occupied", "Cleaning"].includes(table.table_status)) {
      await connection.rollback();
      return jsonError(
        res,
        "Only occupied or cleaning tables can be reset.",
        409
      );
    }

    // Refuse to release a table that still has an unpaid order with items, unless the
    // caller explicitly confirms (force). Otherwise the order stays open and revenue is lost.
    if (table.table_status === "Occupied" && req.body?.force !== true) {
      const [unpaidRows] = await connection.query(
        `SELECT TOP 1 o.order_id
         FROM dbo.Orders o
         WHERE o.table_id = ?
           AND o.order_status NOT IN (N'Paid', N'Cancelled')
           AND (o.qr_session_id IS NULL OR EXISTS (
                 SELECT 1 FROM dbo.QROrderSessions qs
                 WHERE qs.qr_session_id = o.qr_session_id
                   AND qs.session_status IN (N'Active', N'Pending')))
           AND EXISTS (SELECT 1 FROM dbo.OrderItems oi
                       WHERE oi.order_id = o.order_id AND oi.item_status <> N'Cancelled');`,
        [tableId]
      );
      if (unpaidRows[0]) {
        await connection.rollback();
        return res.status(409).json({
          success: false,
          code: "UNPAID_ORDER",
          order_id: unpaidRows[0].order_id,
          message: `Table still has an unpaid order #${unpaidRows[0].order_id}.`,
        });
      }
    }

    const [activeQrSessions] = await connection.query(
      `SELECT qr_session_id
       FROM dbo.QROrderSessions
       WHERE table_id = ? AND session_status IN (N'Active', N'Pending');`,
      [tableId]
    );

    // Items of an abandoned unpaid order that the kitchen has not started yet are cancelled,
    // so the kitchen does not cook for a table that has been released.
    if (activeQrSessions.length) {
      const sessionIds = activeQrSessions.map((r) => Number(r.qr_session_id)).filter(Number.isFinite);
      if (sessionIds.length) {
        const idList = sessionIds.join(",");
        await connection.query(
          `UPDATE kt SET kitchen_status = N'Cancelled', cancelled_at = SYSDATETIME()
             FROM dbo.KitchenTickets kt
             JOIN dbo.OrderItems oi ON oi.order_item_id = kt.order_item_id
             JOIN dbo.Orders o ON o.order_id = oi.order_id
            WHERE o.qr_session_id IN (${idList})
              AND o.order_status NOT IN (N'Paid', N'Cancelled')
              AND kt.kitchen_status IN (N'Pending', N'Sent To Kitchen');
           UPDATE oi SET item_status = N'Cancelled', updated_at = SYSDATETIME()
             FROM dbo.OrderItems oi
             JOIN dbo.Orders o ON o.order_id = oi.order_id
            WHERE o.qr_session_id IN (${idList})
              AND o.order_status NOT IN (N'Paid', N'Cancelled')
              AND oi.item_status IN (N'Pending', N'Sent To Kitchen');`
        );
      }
    }

    await connection.query(
      `UPDATE dbo.QROrderSessions
       SET session_status = N'Closed',
           closed_at = SYSDATETIME()
       WHERE table_id = ?
         AND session_status IN (N'Active', N'Pending');`,
      [tableId]
    );

    // Close the table's open occupancy session; otherwise the table can never be released
    // automatically (the stuck-Cleaning cleaner waits for open sessions to be closed).
    await connection.query(
      `UPDATE dbo.TableOccupancySessions
       SET released_at = SYSDATETIME(),
           release_trigger = N'ManualRelease',
           updated_at = SYSDATETIME()
       WHERE table_id = ? AND released_at IS NULL;`,
      [tableId]
    );

    await connection.query(
      `UPDATE dbo.RestaurantTables
       SET table_status = N'Cleaning',
           updated_at = SYSDATETIME()
       WHERE table_id = ?;`,
      [tableId]
    );

    // Get affected reservations
    const [affectedRes] = await connection.query(
      `SELECT r.reservation_id, r.reservation_status 
       FROM dbo.Reservations r
       JOIN dbo.ReservationTables rt ON r.reservation_id = rt.reservation_id
       WHERE rt.table_id = ? AND r.reservation_status IN (N'Dining', N'Cleaning', N'Check-out');`,
      [tableId]
    );

    for (const row of affectedRes) {
      let currentStatus = row.reservation_status;
      
      if (currentStatus === RESERVATION_STATUS.DINING || currentStatus === 'Dining' || currentStatus === 'Cleaning') {
        await updateReservationStatus({
          connection,
          reservationId: row.reservation_id,
          toStatus: RESERVATION_STATUS.COMPLETED,
          staffId: null,
          auditAction: "STAFF_CLEANED_TABLE_RESERVATION",
          extraUpdates: ", checked_out_at = SYSDATETIME(), reservation_end_at = SYSDATETIME()"
        });
      }
    }

    await connection.commit();

    await logVoidAudit(
      req.userId,
      "RestaurantTables",
      tableId,
      "TABLE_RELEASED",
      req.body?.force === true ? "Released with an unpaid order (staff confirmed)" : "Released by staff",
      { table_number: table.table_number, previous_status: table.table_status }
    );

    const io = getIO();
    if (io) {
      for (const qrSession of activeQrSessions) {
        io.to(`session_${qrSession.qr_session_id}`).emit("TABLE_SESSION_CLEARED", {
          session_id: qrSession.qr_session_id,
          table_id: tableId,
          reason: "table_reset",
        });
      }
    }

    return jsonOk(res, {
      table_id: table.table_id,
      table_ids: [Number(table.table_id)],
      table_number: table.table_number,
      table_status: "Cleaning",
    });
  } catch (error) {
    await connection.rollback();
    console.error("POST /api/staff/tables/:tableId/reset failed:", error);
    return jsonError(res, "Could not reset table.");
  } finally {
    connection.release();
  }
}

/**
 * PUT /api/staff/tables/:tableId/mark-clean
 * Transitions a table from Cleaning to Available and emits a socket update.
 */
export async function markTableClean(req, res) {
  const tableId = Number(req.params.tableId);

  if (!Number.isFinite(tableId) || tableId <= 0) {
    return jsonError(res, "Invalid table id.", 400);
  }

  try {
    const [result] = await pool.query(
      `UPDATE dbo.RestaurantTables
       SET table_status = N'Available',
           updated_at = SYSDATETIME()
       WHERE table_id = ? AND table_status = N'Cleaning';`,
      [tableId]
    );

    if (result.rowsAffected === 0) {
      return jsonError(res, "Table not found or not in Cleaning state.", 404);
    }

    // Emit socket event to update clients
    const io = req.app.get("io");
    if (io) {
      io.to("room:manager").to("room:staff").emit("table:status_updated", {
        table_id: tableId,
        table_status: "Available"
      });
    }

    return jsonOk(res, { table_id: tableId, table_status: "Available" });
  } catch (error) {
    console.error("PUT /api/staff/tables/:tableId/mark-clean failed:", error);
    return jsonError(res, "Could not mark table as clean.");
  }
}

/**
 * PATCH /api/staff/tables/:tableId/status
 * Updates a table's status (e.g., from Cleaning to Available) and emits a socket update.
 */
export async function updateTableStatus(req, res) {
  const tableId = Number(req.params.tableId);
  const { status } = req.body;

  if (!Number.isFinite(tableId) || tableId <= 0) {
    return jsonError(res, "Invalid table id.", 400);
  }

  const validStatuses = ["Available", "Occupied", "Cleaning", "Inactive", "Reserved"];
  if (!validStatuses.includes(status)) {
    return jsonError(res, `Invalid status. Must be one of: ${validStatuses.join(", ")}`, 400);
  }

  try {
    const [result] = await pool.query(
      `UPDATE dbo.RestaurantTables
       SET table_status = ?,
           updated_at = SYSDATETIME()
       WHERE table_id = ?;`,
      [status, tableId]
    );

    if (result.rowsAffected === 0) {
      return jsonError(res, "Table not found.", 404);
    }

    // Resetting a table to Available: drop leftover empty bills so they can
    // never attach to the next guests seated here.
    if (status === "Available") {
      await pool.query(
        `UPDATE dbo.Orders
         SET order_status = N'Cancelled', updated_at = SYSDATETIME()
         WHERE table_id = ?
           AND order_status NOT IN (N'Paid', N'Cancelled')
           AND NOT EXISTS (SELECT 1 FROM dbo.OrderItems oi
                           WHERE oi.order_id = dbo.Orders.order_id AND oi.item_status <> N'Cancelled');`,
        [tableId]
      );
    }

    // Emit socket event to update clients
    const io = req.app.get("io");
    if (io) {
      io.to("room:manager").to("room:staff").emit("table:status_changed", {
        table_id: tableId,
        table_status: status
      });
    }

    return res.json({
      success: true,
      message: "Table status updated successfully",
    });
  } catch (error) {
    console.error("PATCH /api/staff/tables/:tableId/status failed:", error);
    return jsonError(res, "Could not update table status.");
  }
}

function mapDisplayStatus(itemStatus) {
  const status = String(itemStatus || "").trim();
  if (status === "Pending") return "Pending";
  if (status === "Sent To Kitchen" || status === "Preparing") return "Cooking";
  if (status === "Ready") return "Ready";
  if (status === "Served") return "Served";
  if (status === "Cancelled") return "Cancelled";
  return "Pending";
}

function mapItemRow(row) {
  return {
    order_item_id: row.order_item_id,
    order_id: row.order_id,
    dish_id: row.dish_id,
    dish_name: row.dish_name,
    quantity: row.quantity,
    notes: row.notes ?? null,
    unit_price: Number(row.unit_price),
    item_status: row.item_status,
    display_status: mapDisplayStatus(row.item_status),
  };
}

async function fetchUserRoleId(userId) {
  if (!userId) return null;
  const [rows] = await pool.query(
    `SELECT TOP 1 role_id
     FROM dbo.UserAccounts
     WHERE user_id = ?
       AND is_active = 1;`,
    [userId]
  );
  return rows[0]?.role_id ?? null;
}

async function recalculateOrderTotals(executor, orderId) {
  await executor.query(
    `UPDATE dbo.Orders
     SET subtotal = ISNULL((
           SELECT SUM(oi.line_total)
           FROM dbo.OrderItems AS oi
           WHERE oi.order_id = ?
             AND oi.item_status <> N'Cancelled'
         ), 0),
         total_amount = ISNULL((
           SELECT SUM(oi.line_total)
           FROM dbo.OrderItems AS oi
           WHERE oi.order_id = ?
             AND oi.item_status <> N'Cancelled'
         ), 0) - discount_amount + service_charge,
         updated_at = SYSDATETIME()
     WHERE order_id = ?;`,
    [orderId, orderId, orderId]
  );
}

async function logOperationalAudit(
  executor,
  { userId, actionName, targetTable, targetId, oldValue = null, newValue = null, ipAddress = null }
) {
  await executor.query(
    `INSERT INTO dbo.AuditLogs
       (user_id, action_name, target_table, target_id, old_value_json, new_value_json, ip_address)
     VALUES
       (?, ?, ?, ?, ?, ?, ?);`,
    [
      userId,
      actionName,
      targetTable,
      targetId,
      oldValue ? JSON.stringify(oldValue) : null,
      newValue ? JSON.stringify(newValue) : null,
      ipAddress,
    ]
  );
}

function deriveCourseStage(row) {
  if (!row || row.table_status !== "Occupied") {
    return { course_stage: null, course_stage_detail: null };
  }

  const itemCount = Number(row.item_count ?? 0);
  const servedCount = Number(row.served_count ?? 0);
  const readyCount = Number(row.ready_count ?? 0) + Number(row.kitchen_ready_count ?? 0);
  const preparingCount = Number(row.preparing_count ?? 0) + Number(row.kitchen_preparing_count ?? 0);
  const sentCount = Number(row.sent_count ?? 0);
  const pendingCount = Number(row.pending_count ?? 0);

  if (!row.order_id || itemCount === 0) {
    return { course_stage: "Dining", course_stage_detail: "Waiting for order" };
  }
  if (row.order_status === "Billed") {
    return { course_stage: "Bill Requested", course_stage_detail: "Bill requested; awaiting payment" };
  }
  if (row.order_status === "Served" || itemCount === servedCount) {
    return { course_stage: "Served", course_stage_detail: "All active items served" };
  }
  if (readyCount > 0) {
    return { course_stage: "Ready", course_stage_detail: "Kitchen item ready for service" };
  }
  if (preparingCount > 0) {
    return { course_stage: "Preparing", course_stage_detail: "Kitchen is preparing items" };
  }
  if (sentCount > 0 || row.order_status === "Sent To Kitchen") {
    return { course_stage: "Sent to Kitchen", course_stage_detail: "Order sent to kitchen" };
  }
  if (pendingCount > 0 || row.order_status === "Open") {
    return { course_stage: "Order Placed", course_stage_detail: "Order placed; not yet cooking" };
  }
  return { course_stage: "Dining", course_stage_detail: "Waiting for order" };
}

async function fetchActiveTableOrderStage(executor, tableId) {
  const [rows] = await executor.query(
    `SELECT TOP 1
       t.table_id,
       t.table_status,
       o.order_id,
       o.order_status,
       o.reservation_id,
       o.customer_id,
       o.created_by_staff_id,
       ISNULL(stage.item_count, 0) AS item_count,
       ISNULL(stage.pending_count, 0) AS pending_count,
       ISNULL(stage.sent_count, 0) AS sent_count,
       ISNULL(stage.preparing_count, 0) AS preparing_count,
       ISNULL(stage.ready_count, 0) AS ready_count,
       ISNULL(stage.served_count, 0) AS served_count,
       ISNULL(stage.kitchen_preparing_count, 0) AS kitchen_preparing_count,
       ISNULL(stage.kitchen_ready_count, 0) AS kitchen_ready_count
     FROM dbo.RestaurantTables AS t
     OUTER APPLY (
       SELECT TOP 1
         o.order_id,
         o.order_status,
         o.reservation_id,
         o.customer_id,
         o.created_by_staff_id,
         o.updated_at,
         o.created_at
       FROM dbo.Orders AS o
       WHERE o.table_id = t.table_id
         AND o.order_status NOT IN (N'Paid', N'Cancelled')
         AND (
                      o.qr_session_id IS NULL
                      OR EXISTS (
                        SELECT 1 FROM dbo.QROrderSessions AS qs
                        WHERE qs.qr_session_id = o.qr_session_id
                          AND qs.session_status IN (N'Active', N'Pending')
                      )
                    )
       ORDER BY o.updated_at DESC, o.created_at DESC
     ) AS o
     OUTER APPLY (
       SELECT
         COUNT(1) AS item_count,
         SUM(CASE WHEN oi.item_status = N'Pending' THEN 1 ELSE 0 END) AS pending_count,
         SUM(CASE WHEN oi.item_status = N'Sent To Kitchen' THEN 1 ELSE 0 END) AS sent_count,
         SUM(CASE WHEN oi.item_status = N'Preparing' THEN 1 ELSE 0 END) AS preparing_count,
         SUM(CASE WHEN oi.item_status = N'Ready' THEN 1 ELSE 0 END) AS ready_count,
         SUM(CASE WHEN oi.item_status = N'Served' THEN 1 ELSE 0 END) AS served_count,
         SUM(CASE WHEN kt.kitchen_status = N'Preparing' THEN 1 ELSE 0 END) AS kitchen_preparing_count,
         SUM(CASE WHEN kt.kitchen_status = N'Ready' THEN 1 ELSE 0 END) AS kitchen_ready_count
       FROM dbo.OrderItems AS oi
       LEFT JOIN dbo.KitchenTickets AS kt ON kt.order_item_id = oi.order_item_id
       WHERE oi.order_id = o.order_id
         AND oi.item_status <> N'Cancelled'
     ) AS stage
     WHERE t.table_id = ?;`,
    [tableId]
  );

  const row = rows[0] ?? null;
  return row ? { ...row, ...deriveCourseStage(row) } : null;
}

async function findOrCreateActiveOrder(executor, tableId, staffId) {
  const [tableRows] = await executor.query(
    `SELECT TOP 1 table_id, table_status
     FROM dbo.RestaurantTables
     WHERE table_id = ?;`,
    [tableId]
  );

  const table = tableRows[0];
  if (!table) {
    const error = new Error("TABLE_NOT_FOUND");
    error.code = "TABLE_NOT_FOUND";
    throw error;
  }

  if (table.table_status !== "Occupied") {
    const error = new Error("TABLE_NOT_OCCUPIED");
    error.code = "TABLE_NOT_OCCUPIED";
    throw error;
  }

  const [orderRows] = await executor.query(
    `SELECT TOP 1 order_id
     FROM dbo.Orders
     WHERE table_id = ?
       AND order_type <> N'Preorder'
       AND order_status NOT IN (N'Paid', N'Cancelled')
     ORDER BY created_at DESC;`,
    [tableId]
  );

  if (orderRows[0]?.order_id) {
    return orderRows[0].order_id;
  }

  const [sessionRows] = await executor.query(
    `SELECT TOP 1 qr_session_id
     FROM dbo.QROrderSessions
     WHERE table_id = ?
       AND session_status = N'Active'
       AND (expires_at IS NULL OR expires_at > SYSDATETIME())
     ORDER BY generated_at DESC;`,
    [tableId]
  );

  const qrSessionId = sessionRows[0]?.qr_session_id ?? null;

  const [reservationRows] = await executor.query(
    `SELECT TOP 1
       tos.reservation_id,
       r.customer_id
     FROM dbo.TableOccupancySessions AS tos
     LEFT JOIN dbo.Reservations AS r ON r.reservation_id = tos.reservation_id
     WHERE tos.table_id = ?
       AND tos.released_at IS NULL
     ORDER BY tos.check_in_at DESC;`,
    [tableId]
  );
  const activeReservation = reservationRows[0] ?? {};

  const [insertRows] = await executor.query(
    `DECLARE @OutputTbl TABLE (order_id INT);
     INSERT INTO dbo.Orders
       (reservation_id, table_id, customer_id, created_by_staff_id, qr_session_id, order_type, order_status,
        subtotal, discount_amount, service_charge, total_amount)
     OUTPUT INSERTED.order_id INTO @OutputTbl
     VALUES
       (?, ?, ?, ?, ?, N'Dine In', N'Open', 0, 0, 0, 0);
     SELECT order_id FROM @OutputTbl;`,
    [
      activeReservation.reservation_id ?? null,
      tableId,
      activeReservation.customer_id ?? null,
      staffId,
      qrSessionId,
    ]
  );

  return insertRows[0].order_id;
}

/**
 * GET /api/staff/orders/active
 * Occupied tables with active bill line items.
 */
export async function getActiveOccupiedOrders(_req, res) {
  try {
    const [tableRows] = await pool.query(
      `SELECT
         t.table_id,
         t.table_number,
         t.capacity,
         a.area_name,
         active_order.order_id,
         active_order.order_status,
         active_order.qr_session_id
       FROM dbo.RestaurantTables AS t
       INNER JOIN dbo.RestaurantAreas AS a ON a.area_id = t.area_id
       OUTER APPLY (
         SELECT TOP 1
           o.order_id,
           o.order_status,
           o.qr_session_id
         FROM dbo.Orders AS o
         WHERE o.table_id = t.table_id
           AND o.order_status NOT IN (N'Paid', N'Cancelled')
         ORDER BY o.created_at DESC
       ) AS active_order
       WHERE t.table_status = N'Occupied'
         AND a.is_active = 1
       ORDER BY a.area_name ASC, t.table_number ASC;`
    );

    const orderIds = tableRows
      .map((row) => row.order_id)
      .filter((id) => id != null);

    let itemsByOrder = {};

    if (orderIds.length > 0) {
      const placeholders = orderIds.map(() => "?").join(", ");
      const [itemRows] = await pool.query(
        `SELECT
           oi.order_item_id,
           oi.order_id,
           oi.dish_id,
           d.dish_name,
           oi.quantity,
           oi.notes,
           oi.unit_price,
           oi.item_status
         FROM dbo.OrderItems AS oi
         INNER JOIN dbo.Dishes AS d ON d.dish_id = oi.dish_id
         WHERE oi.order_id IN (${placeholders})
           AND oi.item_status <> N'Cancelled'
         ORDER BY oi.created_at ASC;`,
        orderIds
      );

      itemsByOrder = itemRows.reduce((acc, row) => {
        const mapped = mapItemRow(row);
        if (!acc[row.order_id]) acc[row.order_id] = [];
        acc[row.order_id].push(mapped);
        return acc;
      }, {});
    }

    const tables = tableRows.map((row) => ({
      table_id: row.table_id,
      table_number: row.table_number,
      area_name: row.area_name,
      capacity: row.capacity,
      order_id: row.order_id ?? null,
      order_status: row.order_status ?? null,
      qr_session_id: row.qr_session_id ?? null,
      items: row.order_id ? itemsByOrder[row.order_id] || [] : [],
    }));

    return jsonOk(res, { tables });
  } catch (error) {
    console.error("GET /api/staff/orders/active failed:", error);
    return jsonError(res, `Could not load active orders: ${error.message} - ${error.stack}`);
  }
}

/**
 * POST /api/staff/orders/:tableId/items
 * Staff manually adds a dish to the table's active bill.
 */
export async function addOrderItem(req, res) {
  const tableId = Number(req.params.tableId);
  const staffId = req.userId ?? null;
  const dishId = Number(req.body?.dish_id);
  const quantity = Number(req.body?.quantity ?? 1);
  const notes = String(req.body?.notes ?? "").trim() || null;

  if (!Number.isFinite(tableId) || tableId <= 0) {
    return jsonError(res, "Invalid table id.", 400);
  }
  if (!Number.isFinite(dishId) || dishId <= 0) {
    return jsonError(res, "dish_id is required.", 400);
  }
  if (!Number.isSafeInteger(quantity) || quantity <= 0) {
    return jsonError(res, "quantity must be a positive whole number.", 400);
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [dishRows] = await connection.query(
      `SELECT TOP 1 dish_id, dish_name, price, is_available
       FROM dbo.Dishes
       WHERE dish_id = ?;`,
      [dishId]
    );

    const dish = dishRows[0];
    if (!dish) {
      await connection.rollback();
      return jsonError(res, "Dish not found.", 404);
    }
    if (!dish.is_available) {
      await connection.rollback();
      return jsonError(res, "This dish is currently unavailable.", 409);
    }

    try {
      await assertItemsAllowedForTables([tableId], [dishId], undefined, { allowOmakaseSet: true });
    } catch (policyError) {
      await connection.rollback();
      if (policyError instanceof PolicyError) return sendPolicyError(res, policyError);
      throw policyError;
    }

    let orderId;
    try {
      orderId = await findOrCreateActiveOrder(connection, tableId, staffId);
    } catch (err) {
      await connection.rollback();
      if (err.code === "TABLE_NOT_FOUND") {
        return jsonError(res, "Table not found.", 404);
      }
      if (err.code === "TABLE_NOT_OCCUPIED") {
        return jsonError(res, "Items can only be added to occupied tables.", 409);
      }
      throw err;
    }

    const unitPrice = Number(dish.price);

    // Snapshot combined table names
    const [snapshotRows] = await connection.query(
      `SELECT t2.table_number
       FROM dbo.RestaurantTables t1
       JOIN dbo.RestaurantTables t2 ON t2.merged_into_table_id = t1.table_id OR t2.table_id = t1.table_id
       WHERE t1.table_id = (SELECT COALESCE(merged_into_table_id, table_id) FROM dbo.RestaurantTables WHERE table_id = ?)
       ORDER BY t2.table_number ASC`,
      [tableId]
    );
    const combinedNames = snapshotRows.map(r => r.table_number).join(' | ');

    const [itemRows] = await connection.query(
      `INSERT INTO dbo.OrderItems
         (order_id, dish_id, quantity, unit_price, notes, snapshot_table_name, item_status)
       OUTPUT
         INSERTED.order_item_id,
         INSERTED.order_id,
         INSERTED.dish_id,
         INSERTED.quantity,
         INSERTED.notes,
         INSERTED.snapshot_table_name,
         INSERTED.unit_price,
         INSERTED.item_status
       VALUES
         (?, ?, ?, ?, ?, ?, N'Pending');`,
      [orderId, dishId, quantity, unitPrice, notes, combinedNames]
    );

    const createdItem = itemRows[0];

    await connection.query(
      `INSERT INTO dbo.KitchenTickets
         (order_item_id, kitchen_status, priority_level, sent_at)
       VALUES
         (?, N'Pending', 3, SYSDATETIME());`,
      [createdItem.order_item_id]
    );

    await recalculateOrderTotals(connection, orderId);

    await connection.query(
      `UPDATE dbo.Orders
       SET order_status = CASE
             WHEN order_status = N'Open' THEN N'Sent To Kitchen'
             ELSE order_status
           END,
           updated_at = SYSDATETIME()
       WHERE order_id = ?;`,
      [orderId]
    );

    const [orderRows] = await connection.query(
      `SELECT TOP 1
         order_id,
         table_id,
         reservation_id,
         customer_id,
         order_status
       FROM dbo.Orders
       WHERE order_id = ?;`,
      [orderId]
    );
    const order = orderRows[0] ?? {};
    const auditPayload = {
      actor_user_id: staffId,
      table_id: tableId,
      reservation_id: order.reservation_id ?? null,
      customer_id: order.customer_id ?? null,
      order_id: orderId,
      order_item_id: createdItem.order_item_id,
      dish_id: dishId,
      dish_name: dish.dish_name,
      quantity,
      course_stage: "Sent to Kitchen",
    };

    await logOperationalAudit(connection, {
      userId: staffId,
      actionName: "ORDER_PLACED",
      targetTable: "OrderItems",
      targetId: createdItem.order_item_id,
      newValue: auditPayload,
      ipAddress: req.ip,
    });

    await logOperationalAudit(connection, {
      userId: staffId,
      actionName: "TICKET_SENT_TO_KITCHEN",
      targetTable: "KitchenTickets",
      targetId: createdItem.order_item_id,
      newValue: auditPayload,
      ipAddress: req.ip,
    });

    await connection.commit();

    const [tableRows] = await pool.query(
      `SELECT TOP 1 table_number FROM dbo.RestaurantTables WHERE table_id = ?;`,
      [tableId]
    );
    const tableNumber = tableRows[0]?.table_number ?? tableId;

    try {
      const io = getIO();
      io.to("room:staff").to("room:manager").emit("table:sync", {
        table_id: tableId,
        order_id: orderId,
        course_stage: "Sent to Kitchen",
      });
    } catch (emitError) {
      console.warn("[addOrderItem] table sync emit failed:", emitError?.message);
    }

    notifyStaffNewCustomerAction({
      actionType: "order",
      title: "New order item",
      message: `New order on Table ${tableNumber}: ${dish.dish_name} x${quantity}`,
      payload: {
        order_id: orderId,
        order_item_id: createdItem.order_item_id,
        table_id: tableId,
        table_number: tableNumber,
        dish_name: dish.dish_name,
        quantity,
      },
    }).catch((err) => console.error("New order notification failed:", err));

    return jsonOk(
      res,
      {
        order_id: orderId,
        item: mapItemRow({
          ...createdItem,
          dish_name: dish.dish_name,
        }),
      },
      201
    );
  } catch (error) {
    await connection.rollback();
    console.error("POST /api/staff/orders/:tableId/items failed:", error);
    return jsonError(res, "Could not add item to order.");
  } finally {
    connection.release();
  }
}

/**
 * PATCH /api/staff/orders/items/:itemId/status
 * Mark Ready items as Served, or update notes on Pending items.
 */
export async function updateOrderItemStatus(req, res) {
  const itemId = Number(req.params.itemId);
  const staffId = req.userId ?? null;
  const nextStatus = String(req.body?.item_status ?? req.body?.status ?? "").trim();
  const notes =
    req.body?.notes === undefined
      ? undefined
      : String(req.body.notes ?? "").trim() || null;

  if (!Number.isFinite(itemId) || itemId <= 0) {
    return jsonError(res, "Invalid order item id.", 400);
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [itemRows] = await connection.query(
      `SELECT TOP 1
         oi.order_item_id,
         oi.order_id,
         oi.dish_id,
         oi.quantity,
         oi.notes,
         oi.unit_price,
         oi.item_status,
         d.dish_name,
         o.table_id,
         o.reservation_id,
         o.customer_id
       FROM dbo.OrderItems AS oi
       INNER JOIN dbo.Dishes AS d ON d.dish_id = oi.dish_id
       INNER JOIN dbo.Orders AS o ON o.order_id = oi.order_id
       WHERE oi.order_item_id = ?;`,
      [itemId]
    );

    const item = itemRows[0];
    if (!item) {
      await connection.rollback();
      return jsonError(res, "Order item not found.", 404);
    }

    if (item.item_status === "Cancelled") {
      await connection.rollback();
      return jsonError(res, "Cancelled items cannot be updated.", 409);
    }

    if (notes !== undefined) {
      if (item.item_status !== "Pending") {
        await connection.rollback();
        return jsonError(res, "Notes can only be edited while item is Pending.", 409);
      }

      await connection.query(
        `UPDATE dbo.OrderItems
         SET notes = ?,
             updated_at = SYSDATETIME()
         WHERE order_item_id = ?;`,
        [notes, itemId]
      );
      item.notes = notes;
    }

    if (nextStatus) {
      if (nextStatus !== "Served") {
        await connection.rollback();
        return jsonError(res, "Only transition to Served is supported.", 400);
      }
      if (item.item_status !== "Ready") {
        await connection.rollback();
        return jsonError(res, "Only Ready items can be marked as Served.", 409);
      }

      await connection.query(
        `UPDATE dbo.OrderItems
         SET item_status = N'Served',
             updated_at = SYSDATETIME()
         WHERE order_item_id = ?;`,
        [itemId]
      );
      await connection.query(
        `UPDATE dbo.KitchenTickets
         SET kitchen_status = N'Served',
             updated_at = SYSDATETIME()
         WHERE order_item_id = ?
           AND kitchen_status = N'Ready';`,
        [itemId]
      );
      await connection.query(
        `UPDATE dbo.Orders
         SET order_status = CASE
               WHEN NOT EXISTS (
                 SELECT 1
                 FROM dbo.OrderItems
                 WHERE order_id = ?
                   AND item_status NOT IN (N'Served', N'Cancelled')
               ) THEN N'Served'
               ELSE N'Partially Served'
             END,
             updated_at = SYSDATETIME()
         WHERE order_id = ?
           AND order_status NOT IN (N'Billed', N'Paid', N'Cancelled');`,
        [item.order_id, item.order_id]
      );
      await logOperationalAudit(connection, {
        userId: staffId,
        actionName: "ORDER_SERVED",
        targetTable: "OrderItems",
        targetId: itemId,
        oldValue: {
          actor_user_id: staffId,
          table_id: item.table_id,
          reservation_id: item.reservation_id ?? null,
          customer_id: item.customer_id ?? null,
          order_id: item.order_id,
          order_item_id: itemId,
          item_status: item.item_status,
        },
        newValue: {
          actor_user_id: staffId,
          table_id: item.table_id,
          reservation_id: item.reservation_id ?? null,
          customer_id: item.customer_id ?? null,
          order_id: item.order_id,
          order_item_id: itemId,
          item_status: "Served",
          course_stage: "Served",
        },
        ipAddress: req.ip,
      });
      item.item_status = "Served";
    }

    if (!nextStatus && notes === undefined) {
      await connection.rollback();
      return jsonError(res, "Provide item_status or notes to update.", 400);
    }

    await connection.commit();

    if (nextStatus === "Served") {
      const [orderRows] = await pool.query(
        `SELECT TOP 1
           o.order_id,
           o.customer_id,
           o.qr_session_id,
           o.table_id,
           t.table_number
         FROM dbo.Orders AS o
         INNER JOIN dbo.RestaurantTables AS t ON t.table_id = o.table_id
         WHERE o.order_id = ?;`,
        [item.order_id]
      );
      const order = orderRows[0];

      try {
        const io = getIO();
        io.to("room:staff").to("room:manager").emit("table:sync", {
          table_id: order?.table_id ?? item.table_id,
          order_id: item.order_id,
          course_stage: "Served",
        });
      } catch (emitError) {
        console.warn("[updateOrderItemStatus] table sync emit failed:", emitError?.message);
      }

      if (order?.customer_id) {
        notifyCustomerStaffAction({
          customerId: order.customer_id,
          sessionId: order.qr_session_id,
          notificationType: "Order Ready",
          title: "Your dish has been served",
          message: `${item.dish_name} has been served to Table ${order.table_number}.`,
          payload: {
            action: "order_served",
            order_id: order.order_id,
            order_item_id: itemId,
            table_id: order.table_id,
            table_number: order.table_number,
            dish_name: item.dish_name,
          },
        }).catch((err) => console.error("Order served notification failed:", err));
      }
    }

    return jsonOk(res, {
      item: mapItemRow(item),
    });
  } catch (error) {
    await connection.rollback();
    console.error("PATCH /api/staff/orders/items/:itemId/status failed:", error);
    return jsonError(res, "Could not update order item.");
  } finally {
    connection.release();
  }
}

/**
 * PATCH /api/staff/tables/:tableId/stage/advance
 * Staff-scoped operational stage advance for occupied tables.
 */
export async function advanceTableCourseStage(req, res) {
  const tableId = Number(req.params.tableId);
  const staffId = req.userId ?? null;

  if (!Number.isFinite(tableId) || tableId <= 0) {
    return jsonError(res, "Invalid table id.", 400);
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const before = await fetchActiveTableOrderStage(connection, tableId);
    if (!before) {
      await connection.rollback();
      return jsonError(res, "Table not found.", 404);
    }
    if (before.table_status !== "Occupied") {
      await connection.rollback();
      return jsonError(res, "Only occupied tables have an active course stage.", 409);
    }
    if (!before.order_id) {
      await connection.rollback();
      return jsonError(res, "Add order items before advancing the table stage.", 409);
    }

    let actionName = null;
    let targetTable = "Orders";
    let targetId = before.order_id;

    if (before.course_stage === "Order Placed") {
      await connection.query(
        `UPDATE dbo.OrderItems
         SET item_status = N'Sent To Kitchen',
             updated_at = SYSDATETIME()
         WHERE order_id = ?
           AND item_status = N'Pending';`,
        [before.order_id]
      );
      await connection.query(
        `UPDATE kt
         SET kt.kitchen_status = N'Sent To Kitchen',
             kt.updated_at = SYSDATETIME()
         FROM dbo.KitchenTickets AS kt
         INNER JOIN dbo.OrderItems AS oi ON oi.order_item_id = kt.order_item_id
         WHERE oi.order_id = ?
           AND kt.kitchen_status = N'Pending';`,
        [before.order_id]
      );
      await connection.query(
        `UPDATE dbo.Orders
         SET order_status = N'Sent To Kitchen',
             updated_at = SYSDATETIME()
         WHERE order_id = ?;`,
        [before.order_id]
      );
      actionName = "TICKET_SENT_TO_KITCHEN";
      targetTable = "Orders";
    } else if (before.course_stage === "Ready") {
      await connection.query(
        `UPDATE dbo.OrderItems
         SET item_status = N'Served',
             updated_at = SYSDATETIME()
         WHERE order_id = ?
           AND item_status = N'Ready';`,
        [before.order_id]
      );
      await connection.query(
        `UPDATE kt
         SET kt.kitchen_status = N'Served',
             kt.updated_at = SYSDATETIME()
         FROM dbo.KitchenTickets AS kt
         INNER JOIN dbo.OrderItems AS oi ON oi.order_item_id = kt.order_item_id
         WHERE oi.order_id = ?
           AND kt.kitchen_status = N'Ready';`,
        [before.order_id]
      );
      await connection.query(
        `UPDATE dbo.Orders
         SET order_status = CASE
               WHEN NOT EXISTS (
                 SELECT 1
                 FROM dbo.OrderItems
                 WHERE order_id = ?
                   AND item_status NOT IN (N'Served', N'Cancelled')
               ) THEN N'Served'
               ELSE N'Partially Served'
             END,
             updated_at = SYSDATETIME()
         WHERE order_id = ?;`,
        [before.order_id, before.order_id]
      );
      actionName = "ORDER_SERVED";
    } else if (before.course_stage === "Served") {
      await connection.query(
        `UPDATE dbo.Orders
         SET order_status = N'Billed',
             updated_at = SYSDATETIME()
         WHERE order_id = ?
           AND order_status = N'Served';`,
        [before.order_id]
      );
      actionName = "BILL_REQUESTED";
    } else {
      await connection.rollback();
      return jsonError(
        res,
        before.course_stage === "Preparing" || before.course_stage === "Sent to Kitchen"
          ? "Kitchen must advance this order before staff can serve it."
          : "This table stage cannot be advanced from the staff drawer.",
        409
      );
    }

    const after = await fetchActiveTableOrderStage(connection, tableId);

    await logOperationalAudit(connection, {
      userId: staffId,
      actionName,
      targetTable,
      targetId,
      oldValue: {
        actor_user_id: staffId,
        table_id: tableId,
        reservation_id: before.reservation_id ?? null,
        customer_id: before.customer_id ?? null,
        order_id: before.order_id,
        course_stage: before.course_stage,
        order_status: before.order_status,
      },
      newValue: {
        actor_user_id: staffId,
        table_id: tableId,
        reservation_id: after?.reservation_id ?? before.reservation_id ?? null,
        customer_id: after?.customer_id ?? before.customer_id ?? null,
        order_id: before.order_id,
        course_stage: after?.course_stage ?? null,
        order_status: after?.order_status ?? null,
      },
      ipAddress: req.ip,
    });

    await connection.commit();

    try {
      const io = getIO();
      io.to("room:staff").to("room:manager").emit("table:sync", {
        table_id: tableId,
        order_id: before.order_id,
        course_stage: after?.course_stage ?? null,
      });
    } catch (emitError) {
      console.warn("[advanceTableCourseStage] socket emit failed:", emitError?.message);
    }

    return jsonOk(res, {
      table_id: tableId,
      order_id: before.order_id,
      previous_stage: before.course_stage,
      course_stage: after?.course_stage ?? null,
      course_stage_detail: after?.course_stage_detail ?? null,
      active_order_status: after?.order_status ?? null,
    });
  } catch (error) {
    await connection.rollback();
    console.error("PATCH /api/staff/tables/:tableId/stage/advance failed:", error);
    return jsonError(res, "Could not advance table stage.");
  } finally {
    connection.release();
  }
}

/**
 * PATCH /api/staff/orders/items/:itemId/void
 * Manager-only void/cancel of an order line.
 */

async function logVoidAudit(userId, targetTable, targetId, action, reason, extra = {}) {
  try {
    await pool.query(
      `INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, old_value_json, new_value_json)
       VALUES (?, ?, ?, ?, ?, ?);`,
      [userId, action, targetTable, targetId, JSON.stringify({ ...extra }), JSON.stringify({ reason })]
    );
  } catch (err) {
    console.warn("[Audit] could not log", action, err.message);
  }
}

export async function voidOrderItem(req, res) {
  const itemId = Number(req.params.itemId);
  const roleId = await fetchUserRoleId(req.userId);

  if (![3, 4].includes(roleId)) {
    return jsonError(res, "Only managers or admins can void order items.", 403);
  }

  const voidReason = String(req.body?.reason || "").trim();
  if (!voidReason) {
    return jsonError(res, "A reason is required to void an item.", 400);
  }

  if (!Number.isFinite(itemId) || itemId <= 0) {
    return jsonError(res, "Invalid order item id.", 400);
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [itemRows] = await connection.query(
      `SELECT TOP 1 order_item_id, order_id, item_status
       FROM dbo.OrderItems
       WHERE order_item_id = ?;`,
      [itemId]
    );

    const item = itemRows[0];
    if (!item) {
      await connection.rollback();
      return jsonError(res, "Order item not found.", 404);
    }

    if (item.item_status === "Cancelled") {
      await connection.rollback();
      return jsonError(res, "Item is already voided.", 409);
    }

    if (item.item_status === "Served") {
      await connection.rollback();
      return jsonError(res, "Served items cannot be voided.", 409);
    }

    await connection.query(
      `UPDATE dbo.OrderItems
       SET item_status = N'Cancelled',
           updated_at = SYSDATETIME()
       WHERE order_item_id = ?;`,
      [itemId]
    );

    await connection.query(
      `UPDATE dbo.KitchenTickets
       SET kitchen_status = N'Cancelled',
           cancelled_at = SYSDATETIME()
       WHERE order_item_id = ?;`,
      [itemId]
    );

    await recalculateOrderTotals(connection, item.order_id);

    await connection.commit();
    await logVoidAudit(req.userId, "OrderItems", itemId, "VOID_ORDER_ITEM", voidReason, { order_id: item.order_id });

    return jsonOk(res, {
      order_item_id: itemId,
      order_id: item.order_id,
      item_status: "Cancelled",
    });
  } catch (error) {
    await connection.rollback();
    console.error("PATCH /api/staff/orders/items/:itemId/void failed:", error);
    return jsonError(res, "Could not void order item.");
  } finally {
    connection.release();
  }
}

/**
 * GET /api/staff/dishes/menu
 * Lightweight dish list for staff add-item modal.
 */
export async function listStaffMenuDishes(_req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT
         d.dish_id,
         d.dish_name,
         d.price,
         d.is_available,
         c.category_name
       FROM dbo.Dishes AS d
       INNER JOIN dbo.MenuCategories AS c ON c.category_id = d.category_id
       WHERE d.is_available = 1
       ORDER BY c.display_order ASC, d.dish_name ASC;`
    );

    const dishes = rows.map((row) => ({
      dish_id: row.dish_id,
      dish_name: row.dish_name,
      category_name: row.category_name,
      price: Number(row.price),
      is_available: Boolean(row.is_available),
    }));

    return jsonOk(res, dishes);
  } catch (error) {
    console.error("GET /api/staff/dishes/menu failed:", error);
    return jsonError(res, "Could not load menu dishes.");
  }
}

function calculatePromotionDiscount(promotion, subtotal) {
  const minOrder = Number(promotion.min_order_value) || 0;
  if (subtotal < minOrder) {
    const error = new Error("MIN_ORDER_NOT_MET");
    error.code = "MIN_ORDER_NOT_MET";
    error.min_order_value = minOrder;
    throw error;
  }

  let discount = 0;
  if (promotion.discount_type === "Percent") {
    discount = subtotal * (Number(promotion.discount_value) / 100);
    if (promotion.max_discount != null) {
      discount = Math.min(discount, Number(promotion.max_discount));
    }
  } else {
    discount = Number(promotion.discount_value);
  }

  return roundMoney(Math.min(discount, subtotal));
}

async function loadOccupiedTableContext(executor, tableId) {
  const [tableRows] = await executor.query(
    `SELECT TOP 1
       t.table_id,
       t.table_number,
       t.table_status,
       t.capacity,
       a.area_name
     FROM dbo.RestaurantTables AS t
     INNER JOIN dbo.RestaurantAreas AS a ON a.area_id = t.area_id
     WHERE t.table_id = COALESCE((
         SELECT merged_into_table_id FROM dbo.RestaurantTables WHERE table_id = ?
       ), ?)
       AND a.is_active = 1;`,
    [tableId, tableId]
  );

  const table = tableRows[0];
  if (!table) {
    const error = new Error("TABLE_NOT_FOUND");
    error.code = "TABLE_NOT_FOUND";
    throw error;
  }

  if (table.table_status !== "Occupied") {
    const error = new Error("TABLE_NOT_OCCUPIED");
    error.code = "TABLE_NOT_OCCUPIED";
    throw error;
  }

  const [orderRows] = await executor.query(
    `SELECT TOP 1
       order_id,
       order_type,
       reservation_id,
       customer_id,
       order_status,
       discount_amount,
       service_charge,
       subtotal,
       total_amount,
       applied_promo_code,
       qr_session_id
     FROM dbo.Orders
     WHERE table_id = ?
       AND order_status NOT IN (N'Paid', N'Cancelled')
       AND (qr_session_id IS NULL OR qr_session_id IN (
             SELECT qs.qr_session_id FROM dbo.QROrderSessions AS qs
             WHERE qs.table_id = ? AND qs.session_status = N'Active'))
     ORDER BY
       CASE WHEN EXISTS (
         SELECT 1 FROM dbo.OrderItems AS oi
         WHERE oi.order_id = dbo.Orders.order_id AND oi.item_status <> N'Cancelled'
       ) THEN 0 ELSE 1 END,
       created_at DESC;`,
    [tableId, tableId]
  );

  return { table, order: orderRows[0] ?? null };
}

async function reservationBillAmounts(connection, reservation, order) {
  if (!reservation) return { remaining: 0, preorderSubtotal: 0 };
  const [rows] = await connection.query(
    `SELECT
       (SELECT SUM(quantity * unit_price) FROM dbo.PreorderItems WHERE reservation_id = ?) AS preorder_subtotal,
       (SELECT COUNT(*) FROM dbo.Orders WHERE reservation_id = ? AND order_type = N'Preorder'
         AND order_status <> N'Cancelled') AS preorder_orders;`,
    [reservation.reservation_id, reservation.reservation_id]
  );
  const isReservationPreorder = order?.order_type === "Preorder" && Number(order.reservation_id) === Number(reservation.reservation_id);
  return {
    remaining: isReservationPreorder || (!order && !rows[0].preorder_orders) ? Number(reservation.final_total) || 0 : 0,
    preorderSubtotal: isReservationPreorder ? Number(rows[0].preorder_subtotal) || 0 : 0,
  };
}

async function loadBillableItems(executor, orderId) {
  if (!orderId) return [];

  const [rows] = await executor.query(
    `SELECT
       oi.order_item_id,
       oi.order_id,
       oi.dish_id,
       d.dish_name,
       oi.quantity,
       oi.unit_price,
       oi.line_total,
       oi.notes,
       oi.item_status
     FROM dbo.OrderItems AS oi
     INNER JOIN dbo.Dishes AS d ON d.dish_id = oi.dish_id
     WHERE oi.order_id = ?
       AND oi.item_status <> N'Cancelled'
     ORDER BY oi.created_at ASC;`,
    [orderId]
  );

  return rows.map((row) => ({
    order_item_id: row.order_item_id,
    order_id: row.order_id,
    dish_id: row.dish_id,
    dish_name: row.dish_name,
    quantity: row.quantity,
    unit_price: Number(row.unit_price),
    line_total: Number(row.line_total),
    notes: row.notes ?? null,
    item_status: row.item_status,
  }));
}

async function syncOrderBillTotals(executor, orderId, totals) {
  await executor.query(
    `UPDATE dbo.Orders
     SET subtotal = ?,
         service_charge = ?,
         discount_amount = ?,
         total_amount = ?,
         order_status = CASE
           WHEN order_status IN (N'Open', N'Sent To Kitchen', N'Partially Served', N'Served')
             THEN N'Billed'
           ELSE order_status
         END,
         updated_at = SYSDATETIME()
     WHERE order_id = ?;`,
    [
      totals.subtotal,
      // The overtime penalty is stored with the service charge so every later recompute keeps it.
      roundMoney(totals.service_charge + (totals.overtime_fee || 0)),
      totals.discount_amount,
      totals.total_amount,
      orderId,
    ]
  );
}

/**
 * GET /api/staff/payments/:tableId
 * Final bill for an occupied table, including all non-cancelled items.
 */
export async function getTableBill(req, res) {
  const tableId = Number(req.params.tableId);

  if (!Number.isFinite(tableId) || tableId <= 0) {
    return jsonError(res, "Invalid table id.", 400);
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();
    const { table, order } = await loadOccupiedTableContext(connection, tableId);
    const serviceChargePercent = await getServiceChargePercent(connection);

    // Fetch active reservation details if they exist for the table
    const [reservationRows] = await connection.query(
      `SELECT TOP 1 r.reservation_id, r.contact_name, r.contact_phone, r.contact_email, r.deposit_amount, r.final_total, r.applied_promo_code, r.order_code, r.reservation_start_at
       FROM dbo.Reservations r
       INNER JOIN dbo.ReservationTables rt ON rt.reservation_id = r.reservation_id
       WHERE rt.table_id = ? AND r.reservation_status IN (N'Dining', N'Pending Payment', N'Cleaning')`,
      [tableId]
    );

    const reservation = reservationRows[0] || null;
    const { remaining: reservation_remaining_balance, preorderSubtotal } = await reservationBillAmounts(connection, reservation, order);

    if (!order) {
      const emptyTotals = await computeTotalsWithOvertime(connection, reservation?.reservation_id, 0, serviceChargePercent, 0);
      await connection.commit();
      return jsonOk(res, {
        table_id: table.table_id,
        table_number: table.table_number,
        area_name: table.area_name,
        capacity: table.capacity,
        order_id: null,
        order_status: null,
        items: [],
        applied_promo: null,
        contact_name: reservation?.contact_name || null,
        contact_email: reservation?.contact_email || null,
        reservation_id: reservation ? reservation.reservation_id : null,
        reservation_order_code: reservation ? reservation.order_code : null,
        reservation_start_at: reservation ? reservation.reservation_start_at : null,
        reservation_remaining_balance,
        ...emptyTotals,
        total_amount: emptyTotals.total_amount + reservation_remaining_balance,
      });
    }

    const [appliedPromoRows] = await connection.query(
      `SELECT TOP 1 v.promo_code_id,v.promo_code,p.promotion_name
       FROM dbo.PromoCodes v JOIN dbo.Promotions p ON p.promotion_id=v.promotion_id
       WHERE v.promo_code=?`, [order.applied_promo_code || null]
    );
    const items = await loadBillableItems(connection, order.order_id);
    const subtotal = Math.max(0, items.reduce((sum, item) => sum + item.line_total, 0) - preorderSubtotal);
    const totals = await computeTotalsWithOvertime(
      connection,
      order.reservation_id || reservation?.reservation_id,
      subtotal,
      serviceChargePercent,
      Number(order.discount_amount) || 0
    );

    await syncOrderBillTotals(connection, order.order_id, { ...totals, total_amount: totals.total_amount + reservation_remaining_balance });
    const [paidSplitRows] = await connection.query(
      `SELECT ISNULL(SUM(split_amount), 0) AS paid
       FROM dbo.BillSplits WHERE order_id = ? AND payment_status = N'Paid';`,
      [order.order_id]
    );
    const paid_via_splits = Number(paidSplitRows[0]?.paid) || 0;
    await connection.commit();

    return jsonOk(res, {
      paid_via_splits,
      amount_due: Math.max(0, roundMoney(totals.total_amount + reservation_remaining_balance - paid_via_splits)),
      table_id: table.table_id,
      table_number: table.table_number,
      area_name: table.area_name,
      capacity: table.capacity,
      order_id: order.order_id,
      order_status: order.order_status,
      items,
      applied_promo: appliedPromoRows[0] || null,
      contact_name: reservation?.contact_name || null,
      contact_email: reservation?.contact_email || null,
      reservation_id: reservation ? reservation.reservation_id : null,
      reservation_order_code: reservation ? reservation.order_code : null,
      reservation_start_at: reservation ? reservation.reservation_start_at : null,
      reservation_deposit_amount: reservation ? Number(reservation.deposit_amount) : 0,
      reservation_remaining_balance,
      ...totals,
      total_amount: totals.total_amount + reservation_remaining_balance,
    });
  } catch (error) {
    await connection.rollback();
    if (error.code === "TABLE_NOT_FOUND") {
      return jsonError(res, "Table not found.", 404);
    }
    if (error.code === "TABLE_NOT_OCCUPIED") {
      return jsonError(res, "Bill is only available for occupied tables.", 409);
    }
    console.error("GET /api/staff/payments/:tableId failed:", error);
    return jsonError(res, "Could not load table bill.");
  } finally {
    connection.release();
  }
}

/**
 * POST /api/staff/payments/:tableId/voucher
 * Apply an existing promotion from the staff payment screen.
 */
export async function applyTablePromoCode(req, res) {
  const tableId = Number(req.params.tableId);
  const promoCode = String(req.body?.promo_code ?? req.body?.code ?? "")
    .trim()
    .toUpperCase();

  const roleId = await fetchUserRoleId(req.userId);
  if (![2, 3, 4].includes(roleId)) {
    return jsonError(res, "Staff, Manager or Admin access is required.", 403);
  }

  if (!Number.isFinite(tableId) || tableId <= 0) {
    return jsonError(res, "Invalid table id.", 400);
  }
  if (!promoCode) {
    return jsonError(res, "promo_code is required.", 400);
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const { table, order } = await loadOccupiedTableContext(connection, tableId);
    if (!order) {
      await connection.rollback();
      return jsonError(res, "No active order found for this table.", 404);
    }

    const [promoCodeRows] = await connection.query(
      `SELECT TOP 1
         v.promo_code_id,
         v.promo_code,
         v.usage_limit,
         v.times_used,
         v.is_active,
         p.promotion_id,
         p.promotion_name,
         p.discount_type,
         p.discount_value,
         p.min_order_value,
         p.max_discount,
         p.start_at,
         p.end_at,
         CASE WHEN p.start_at > SYSDATETIME() THEN 1 ELSE 0 END AS promo_not_started,
         CASE WHEN p.end_at < SYSDATETIME() THEN 1 ELSE 0 END AS promo_expired,
         p.is_active AS promotion_active
       FROM dbo.PromoCodes AS v
       INNER JOIN dbo.Promotions AS p ON p.promotion_id = v.promotion_id
       WHERE v.promo_code = ?;`,
      [promoCode]
    );

    const activePromo = promoCodeRows[0];
    if (!activePromo) {
      await connection.rollback();
      return jsonError(res, "Promo code not found.", 404);
    }
    if (!activePromo.is_active || !activePromo.promotion_active) {
      await connection.rollback();
      return jsonError(res, "This promo code is no longer active.", 409);
    }
    if (activePromo.usage_limit != null && activePromo.times_used >= activePromo.usage_limit) {
      await connection.rollback();
      return jsonError(res, "Promo code usage limit reached.", 409);
    }

    if (activePromo.promo_not_started) {
      await connection.rollback();
      return jsonError(res, "Promo code is not valid yet.", 409);
    }
    if (activePromo.promo_expired) {
      await connection.rollback();
      return jsonError(res, "Promo code has expired.", 409);
    }
    // "Weekend" promotions only apply on Saturday and Sunday.
    if (/weekend/i.test(`${activePromo.promotion_name || ""} ${activePromo.promo_code || ""}`)) {
      const dow = new Date().getDay();
      if (dow !== 0 && dow !== 6) {
        await connection.rollback();
        return jsonError(res, "This promo code is only valid on weekends.", 409);
      }
    }

    const items = await loadBillableItems(connection, order.order_id);
    const subtotal = items.reduce((sum, item) => sum + item.line_total, 0);
    const serviceChargePercent = await getServiceChargePercent(connection);

    let discountAmount = 0;
    try {
      discountAmount = calculatePromotionDiscount(activePromo, subtotal);
    } catch (err) {
      await connection.rollback();
      if (err.code === "MIN_ORDER_NOT_MET") {
        return jsonError(
          res,
          `Minimum order value is ${err.min_order_value} VND for this promo code.`,
          409
        );
      }
      throw err;
    }

    const totals = await computeTotalsWithOvertime(connection, order.reservation_id, subtotal, serviceChargePercent, discountAmount);
    await syncOrderBillTotals(connection, order.order_id, totals);
    await connection.query(
      'UPDATE dbo.Orders SET applied_promo_code=? WHERE order_id=?',
      [activePromo.promo_code, order.order_id]
    );

    await connection.commit();

    return jsonOk(res, {
      table_id: table.table_id,
      table_number: table.table_number,
      order_id: order.order_id,
      items,
      applied_promo: {
        promo_code_id: activePromo.promo_code_id,
        promo_code: activePromo.promo_code,
        promotion_name: activePromo.promotion_name,
      },
      ...totals,
    });
  } catch (error) {
    await connection.rollback();
    if (error.code === "TABLE_NOT_FOUND") {
      return jsonError(res, "Table not found.", 404);
    }
    if (error.code === "TABLE_NOT_OCCUPIED") {
      return jsonError(res, "Promo code can only be applied to occupied tables.", 409);
    }
    console.error("POST /api/staff/payments/:tableId/voucher failed:", error);
    return jsonError(res, "Could not apply promo code.");
  } finally {
    connection.release();
  }
}

/**
 * POST /api/staff/payments/:tableId/checkout
 * Finalize payment and close table session.
 */
export async function checkoutTablePayment(req, res) {
  const staffId = req.userId ?? null;
  const input = parseCheckoutInput(req.params.tableId, req.body);
  if (!input.ok) return jsonError(res, input.message, input.status);
  const { tableId, paymentMethodId, amountPaid, requestedPromoCodeId, transactionRef, customerEmail } = input;
  let promoCodeId = null;

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();
    const [[party]] = await connection.query(`
      SELECT t.table_id,
        (SELECT TOP 1 r.reservation_id FROM dbo.Reservations r
         JOIN dbo.ReservationTables rt ON rt.reservation_id=r.reservation_id
         WHERE rt.table_id=t.table_id AND r.reservation_status IN (N'Dining',N'Pending Payment')
         ORDER BY r.checked_in_at DESC,r.reservation_id DESC) AS reservation_id
      FROM dbo.RestaurantTables t
      WHERE t.table_id=COALESCE((SELECT merged_into_table_id FROM dbo.RestaurantTables WHERE table_id=?),?);`, [tableId, tableId]);
    if (party) await lockPaymentParty(connection, party.table_id, party.reservation_id);
    const { table, order } = await loadOccupiedTableContext(connection, tableId);
    const serviceChargePercent = await getServiceChargePercent(connection);

    if (order?.applied_promo_code) {
      const [codes] = await connection.query(
        `SELECT v.promo_code_id,v.times_used,v.usage_limit,v.is_active,p.is_active AS promotion_active,
                CASE WHEN p.start_at<=SYSDATETIME() AND p.end_at>=SYSDATETIME() THEN 1 ELSE 0 END AS valid_dates
         FROM dbo.PromoCodes v WITH (UPDLOCK,HOLDLOCK)
         JOIN dbo.Promotions p ON p.promotion_id=v.promotion_id WHERE v.promo_code=?`,
        [order.applied_promo_code]
      );
      const applied=codes[0];
      if (!applied || !applied.is_active || !applied.promotion_active || !applied.valid_dates ||
          (applied.usage_limit != null && applied.times_used>=applied.usage_limit)) {
        await connection.rollback();
        return jsonError(res, "Applied promo code is no longer available. Please apply another code.", 409);
      }
      if (!await consumePromoCode(connection, applied.promo_code_id)) {
        await connection.rollback();
        return jsonError(res, 'Applied promo code is no longer available. Please apply another code.', 409);
      }
      promoCodeId=applied.promo_code_id;
    }
    if (requestedPromoCodeId && requestedPromoCodeId!==Number(promoCodeId)) {
      await connection.rollback();
      return jsonError(res, "Promo code does not match the applied bill discount.", 400);
    }

    // Fetch active reservation details if they exist for the table
    const [reservationRows] = await connection.query(
      `SELECT TOP 1 r.reservation_id, r.deposit_amount, r.final_total, r.applied_promo_code, r.order_code
       FROM dbo.Reservations r
       INNER JOIN dbo.ReservationTables rt ON rt.reservation_id = r.reservation_id
       WHERE rt.table_id = ? AND r.reservation_status IN (N'Dining', N'Pending Payment', N'Cleaning')`,
      [tableId]
    );

    const reservation = reservationRows[0] || null;
    const { remaining: reservation_remaining_balance, preorderSubtotal } = await reservationBillAmounts(connection, reservation, order);

    if (!order && reservation_remaining_balance <= 0) {
      await connection.rollback();
      return jsonError(res, "No active order or unpaid reservation balance found for this table.", 404);
    }

    const [methodRows] = await connection.query(
      `SELECT TOP 1 payment_method_id, method_name
       FROM dbo.PaymentMethods
       WHERE payment_method_id = ?
         AND is_active = 1;`,
      [paymentMethodId]
    );
    if (!methodRows[0]) {
      await connection.rollback();
      return jsonError(res, "Invalid payment method.", 400);
    }
    if (['VNPAY','payOS'].includes(methodRows[0].method_name)) {
      await connection.rollback();
      return jsonError(res, "VNPAY payments must be confirmed by the payment gateway.", 409);
    }

    let items = [];
    let totals = {
      subtotal: 0,
      service_charge_percent: serviceChargePercent,
      service_charge: 0,
      discount_amount: 0,
      total_amount: 0,
    };

    if (order) {
      items = await loadBillableItems(connection, order.order_id);
      const subtotal = Math.max(0, items.reduce((sum, item) => sum + item.line_total, 0) - preorderSubtotal);
      totals = await computeTotalsWithOvertime(
        connection,
        order.reservation_id || reservation?.reservation_id,
        subtotal,
        serviceChargePercent,
        Number(order.discount_amount) || 0
      );
    } else if (reservation) {
      totals = await computeTotalsWithOvertime(connection, reservation.reservation_id, 0, serviceChargePercent, 0);
    }

    // Amounts already collected through "split by amount" payments are credited.
    let paidViaSplits = 0;
    if (order) {
      const [splitPaidRows] = await connection.query(
        `SELECT ISNULL(SUM(split_amount), 0) AS paid
         FROM dbo.BillSplits
         WHERE order_id = ? AND payment_status = N'Paid';`,
        [order.order_id]
      );
      paidViaSplits = Number(splitPaidRows[0]?.paid) || 0;
    }
    const settlement = evaluatePayment({
      orderTotal: totals.total_amount,
      reservationRemaining: reservation_remaining_balance,
      paidViaSplits,
      amountPaid,
    });
    if (!settlement.ok) {
      await connection.rollback();
      return jsonError(res, settlement.message, settlement.status);
    }
    const { totalBillAmount, changeGiven } = settlement;

    if (order) {
      await syncOrderBillTotals(connection, order.order_id, { ...totals, total_amount: totals.total_amount + reservation_remaining_balance });
    }

    const [paymentRows] = await connection.query(
      `DECLARE @OutputTbl TABLE (payment_id INT);
       INSERT INTO dbo.Payments
         (order_id, reservation_id, payment_method_id, amount_paid, change_given, payment_status,
          transaction_ref, processed_by_staff_id, paid_at)
       OUTPUT INSERTED.payment_id INTO @OutputTbl
       VALUES
         (?, ?, ?, ?, ?, N'Completed', ?, ?, SYSDATETIME());
       SELECT payment_id FROM @OutputTbl;`,
      [
        order ? order.order_id : null,
        reservation ? reservation.reservation_id : null,
        paymentMethodId,
        amountPaid + paidViaSplits,
        changeGiven,
        transactionRef,
        staffId,
      ]
    );

    const paymentId = paymentRows[0].payment_id;

    if (promoCodeId && order) {
      await connection.query(
        `INSERT INTO dbo.PromotionRedemptions
           (promo_code_id, payment_id, customer_id, discount_amount, redeemed_at)
         VALUES (?, ?, NULL, ?, SYSDATETIME());`,
        [promoCodeId, paymentId, totals.discount_amount]
      );
    }

    if (order) {
      await connection.query(
        `UPDATE dbo.Orders
         SET order_status = N'Paid',
             amount_paid = ?,
             updated_at = SYSDATETIME()
         WHERE order_id = ?;`,
        [totals.total_amount + reservation_remaining_balance, order.order_id]
      );
    }

    const checkoutReservationId = reservation?.reservation_id ?? order?.reservation_id ?? null;
    // Keep the party seated until every active bill at its tables is settled.
    if (order) {
      const remainingBills = await countOtherUnpaidBills(connection, {
        orderId:order.order_id, tableId:table.table_id, reservationId:checkoutReservationId,
      });
      if (remainingBills > 0) {
        await logOperationalAudit(connection, {
          userId: staffId,
          actionName: "PAYMENT_CONFIRMED",
          targetTable: "Payments",
          targetId: paymentId,
          newValue: { actor_user_id: staffId, table_id: tableId, order_id: order.order_id, payment_id: paymentId, amount_paid: amountPaid, remaining_bills: remainingBills },
          ipAddress: req.ip,
        });
        await connection.commit();
        handlePostCheckoutSuccess(order.order_id, amountPaid).catch((err) => {
          console.error("[checkoutTablePayment] post-checkout email/loyalty error:", err?.message);
        });
        try {
          const io = getIO();
          if (io) {
            io.to("room:staff").to("room:manager").emit("table:sync", {
              table_id: table.table_id,
              order_id: order.order_id,
              table_status: "Occupied",
              course_stage: "Partial Payment",
            });
          }
        } catch (emitError) {
          console.warn("[checkoutTablePayment] partial sync emit failed:", emitError?.message);
        }
        return jsonOk(
          res,
          {
            payment_id: paymentId,
            order_id: order.order_id,
            table_id: table.table_id,
            table_number: table.table_number,
            table_status: "Occupied",
            order_status: "Paid",
            remaining_bills: remainingBills,
            payment_method: methodRows[0].method_name,
            amount_paid: amountPaid,
            change_given: changeGiven,
            ...totals,
            total_amount: totalBillAmount,
          },
          201
        );
      }
    }

    const [groupTableRows] = checkoutReservationId
      ? await connection.query(`SELECT table_id FROM dbo.ReservationTables WHERE reservation_id = ? ORDER BY table_id;`, [checkoutReservationId])
      : [[{ table_id: table.table_id }]];
    const releasedTableIds = groupTableRows.map((row) => Number(row.table_id));
    await connection.query(
      `UPDATE dbo.TableOccupancySessions
       SET released_at = SYSDATETIME(), release_trigger = N'StaffCashConfirm',
           released_by_staff_id = ?, updated_at = SYSDATETIME()
       WHERE released_at IS NULL AND (table_id = ? OR reservation_id = ?);`,
      [staffId, table.table_id, checkoutReservationId]
    );

    const [activeQrSessions] = await connection.query(
      `SELECT qr_session_id
       FROM dbo.QROrderSessions
       WHERE (table_id = ? OR (? IS NOT NULL AND reservation_id = ?))
         AND session_status IN (N'Active', N'Pending');`,
      [table.table_id, checkoutReservationId, checkoutReservationId]
    );

    await connection.query(
      `UPDATE dbo.QROrderSessions
       SET session_status = N'Closed',
           closed_at = SYSDATETIME(),
           expires_at = COALESCE(expires_at, SYSDATETIME())
       WHERE (table_id = ? OR (? IS NOT NULL AND reservation_id = ?))
         AND session_status IN (N'Active', N'Pending');`,
      [table.table_id, checkoutReservationId, checkoutReservationId]
    );

    await connection.query(
      `UPDATE dbo.RestaurantTables
       SET table_status = N'Cleaning',
           merged_into_table_id = NULL,
           updated_at = SYSDATETIME()
       WHERE table_id = ?
          OR (? IS NOT NULL AND table_id IN (SELECT table_id FROM dbo.ReservationTables WHERE reservation_id = ?));`,
      [table.table_id, checkoutReservationId, checkoutReservationId]
    );

    // Auto-link Customer account to Order & Reservation if matched in UserAccounts
    let effectiveEmail = customerEmail;
    if (order) {
      let matchedUserId = null;
      if (customerEmail) {
        const [userRows] = await connection.query(
          `SELECT TOP 1 user_id, email FROM dbo.UserAccounts WHERE LOWER(email) = ?;`,
          [customerEmail]
        );
        matchedUserId = userRows[0]?.user_id || null;
        if (userRows[0]?.email) effectiveEmail = userRows[0].email;
      }

      // If no customerEmail input, check if reservation contact_email or contact_phone matches a UserAccount
      if (!matchedUserId && reservation) {
        const resEmail = (reservation.contact_email || "").trim().toLowerCase();
        if (resEmail) {
          const [resUserRows] = await connection.query(
            `SELECT TOP 1 user_id, email FROM dbo.UserAccounts WHERE LOWER(email) = ?;`,
            [resEmail]
          );
          if (resUserRows[0]) {
            matchedUserId = resUserRows[0].user_id;
            effectiveEmail = resUserRows[0].email;
          }
        }
      }

      if (matchedUserId) {
        await connection.query(
          `UPDATE dbo.Orders
           SET customer_id = ISNULL(customer_id, ?),
               updated_at = SYSDATETIME()
           WHERE order_id = ?;`,
          [matchedUserId, order.order_id]
        );
        if (reservation) {
          await connection.query(
            `UPDATE dbo.Reservations
             SET customer_id = ISNULL(customer_id, ?),
                 contact_email = ISNULL(?, contact_email),
                 updated_at = SYSDATETIME()
             WHERE reservation_id = ?;`,
            [matchedUserId, effectiveEmail, reservation.reservation_id]
          );
        }
      }
    }

    const [resRowsToComplete] = await connection.query(
      `SELECT reservation_id FROM dbo.Reservations
       WHERE reservation_id = ? AND reservation_status IN (N'Dining', N'Pending Payment');`,
      [checkoutReservationId]
    );
    const completedResIds = [];
    for (const { reservation_id } of resRowsToComplete) {
      await updateReservationStatus({
        connection,
        reservationId: reservation_id,
        toStatus: RESERVATION_STATUS.COMPLETED,
        staffId,
        auditAction: "STAFF_CHECKOUT_RESERVATION",
        extraUpdates: ", checked_out_at = SYSDATETIME(), reservation_end_at = SYSDATETIME()",
      });
      completedResIds.push(reservation_id);
    }

    const checkoutAuditPayload = {
      actor_user_id: staffId,
      table_id: tableId,
      reservation_id: reservation?.reservation_id ?? order?.reservation_id ?? null,
      customer_id: order?.customer_id ?? null,
      order_id: order?.order_id ?? null,
      payment_id: paymentId,
      amount_paid: amountPaid,
      payment_method_id: paymentMethodId,
      course_stage: "Payment Confirmed",
    };

    await logOperationalAudit(connection, {
      userId: staffId,
      actionName: "PAYMENT_CONFIRMED",
      targetTable: "Payments",
      targetId: paymentId,
      newValue: checkoutAuditPayload,
      ipAddress: req.ip,
    });

    await logOperationalAudit(connection, {
      userId: staffId,
      actionName: "TABLE_RELEASED",
      targetTable: "RestaurantTables",
      targetId: table.table_id,
      oldValue: {
        actor_user_id: staffId,
        table_id: table.table_id,
        table_ids: releasedTableIds,
        reservation_id: reservation?.reservation_id ?? order?.reservation_id ?? null,
        customer_id: order?.customer_id ?? null,
        order_id: order?.order_id ?? null,
        table_status: "Occupied",
      },
      newValue: {
        ...checkoutAuditPayload,
        table_status: "Cleaning",
      },
      ipAddress: req.ip,
    });

    await connection.commit();

    // Fire post-checkout tasks: Awards loyalty points, sends notification bell & emails receipt
    if (order) {
      handlePostCheckoutSuccess(order.order_id, amountPaid).catch((err) => {
        console.error("[checkoutTablePayment] post-checkout email/loyalty error:", err?.message);
      });
    }

    try {
      const io = getIO();
      if (io) {
        for (const releasedTableId of releasedTableIds) {
          io.to("room:staff").to("room:manager").emit("table:sync", {
            table_id: releasedTableId,
            reservation_id: checkoutReservationId,
            order_id: order?.order_id ?? null,
            table_status: "Cleaning",
            course_stage: "Payment Confirmed",
          });
        }

        for (const resId of completedResIds) {
          io.to('room:staff').emit('reservation:checkout_ready', { reservation_id: resId });
          io.to('room:manager').emit('reservation:status_changed', { reservation_id: resId, new_status: RESERVATION_STATUS.COMPLETED });
        }
        for (const qrSession of activeQrSessions) {
          io.to(`session_${qrSession.qr_session_id}`).emit("TABLE_SESSION_CLEARED", {
            session_id: qrSession.qr_session_id,
            table_id: table.table_id,
            reason: "payment_completed",
          });
        }
      }
    } catch (emitError) {
      console.warn("[checkoutTablePayment] table sync emit failed:", emitError?.message);
    }

    return jsonOk(
      res,
      {
        payment_id: paymentId,
        order_id: order ? order.order_id : null,
        table_id: table.table_id,
        table_ids: releasedTableIds,
        table_number: table.table_number,
        table_status: "Cleaning",
        order_status: order ? "Paid" : null,
        payment_method: methodRows[0].method_name,
        amount_paid: amountPaid,
        change_given: changeGiven,
        ...totals,
        total_amount: totalBillAmount,
      },
      201
    );
  } catch (error) {
    await connection.rollback();
    if (error.code === "TABLE_NOT_FOUND") {
      return jsonError(res, "Table not found.", 404);
    }
    if (error.code === "TABLE_NOT_OCCUPIED") {
      return jsonError(res, "Checkout is only available for occupied tables.", 409);
    }
    console.error("POST /api/staff/payments/:tableId/checkout failed:", error);
    return jsonError(res, "Could not process checkout.");
  } finally {
    connection.release();
  }
}

/**
 * POST /api/staff/payments/:tableId/void
 * Manager-only void of an unpaid bill.
 */
export async function voidTableBill(req, res) {
  const tableId = Number(req.params.tableId);
  const roleId = await fetchUserRoleId(req.userId);

  if (![3, 4].includes(roleId)) {
    return jsonError(res, "Only managers or admins can void bills.", 403);
  }

  const voidReason = String(req.body?.reason || "").trim();
  if (!voidReason) {
    return jsonError(res, "A reason is required to void a bill.", 400);
  }

  if (!Number.isFinite(tableId) || tableId <= 0) {
    return jsonError(res, "Invalid table id.", 400);
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const { table, order } = await loadOccupiedTableContext(connection, tableId);

    if (order) {
      await connection.query(
        `UPDATE dbo.OrderItems
         SET item_status = N'Cancelled',
             updated_at = SYSDATETIME()
         WHERE order_id = ?
           AND item_status <> N'Cancelled';`,
        [order.order_id]
      );

      await connection.query(
        `UPDATE dbo.Orders
         SET order_status = N'Cancelled',
             discount_amount = 0,
             service_charge = 0,
             subtotal = 0,
             total_amount = 0,
             updated_at = SYSDATETIME()
         WHERE order_id = ?;`,
        [order.order_id]
      );
    }

    await connection.query(
      `UPDATE dbo.QROrderSessions
       SET session_status = N'Closed',
           closed_at = SYSDATETIME()
       WHERE table_id = ?
         AND session_status = N'Active';`,
      [tableId]
    );

    await connection.query(
      `UPDATE dbo.RestaurantTables
       SET table_status = N'Cleaning',
           updated_at = SYSDATETIME()
       WHERE table_id = ?;`,
      [tableId]
    );

    await connection.commit();
    await logVoidAudit(req.userId, "Orders", order?.order_id ?? tableId, "VOID_TABLE_BILL", voidReason, { table_id: tableId, table_number: table.table_number });

    return jsonOk(res, {
      table_id: tableId,
      table_number: table.table_number,
      table_status: "Cleaning",
      order_id: order?.order_id ?? null,
      order_status: order ? "Cancelled" : null,
    });
  } catch (error) {
    await connection.rollback();
    if (error.code === "TABLE_NOT_FOUND") {
      return jsonError(res, "Table not found.", 404);
    }
    if (error.code === "TABLE_NOT_OCCUPIED") {
      return jsonError(res, "Only occupied tables can be voided.", 409);
    }
    console.error("POST /api/staff/payments/:tableId/void failed:", error);
    return jsonError(res, "Could not void bill.");
  } finally {
    connection.release();
  }
}

function mapKdsItemRow(row) {
  return {
    order_item_id: row.order_item_id,
    order_id: row.order_id,
    dish_name: row.dish_name,
    table_number: row.table_number,
    quantity: row.quantity,
    wait_minutes: Number(row.wait_minutes) || 0,
    item_status: row.item_status ?? null,
    display_status: row.item_status ? mapDisplayStatus(row.item_status) : null,
  };
}

/**
 * GET /api/staff/kds/ready
 * Ready dishes across all active (unpaid) orders.
 */
export async function getKdsReadyQueue(_req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT
         oi.order_item_id,
         oi.order_id,
         d.dish_name,
         t.table_number,
         oi.quantity,
         oi.item_status,
         DATEDIFF(
           MINUTE,
           COALESCE(kt.ready_at, oi.updated_at, oi.created_at),
           SYSDATETIME()
         ) AS wait_minutes
       FROM dbo.OrderItems AS oi
       INNER JOIN dbo.Orders AS o ON o.order_id = oi.order_id
       INNER JOIN dbo.RestaurantTables AS t ON t.table_id = o.table_id
       INNER JOIN dbo.Dishes AS d ON d.dish_id = oi.dish_id
       LEFT JOIN dbo.KitchenTickets AS kt ON kt.order_item_id = oi.order_item_id
       WHERE oi.item_status = N'Ready'
         AND o.order_status NOT IN (N'Cancelled', N'Paid')
       ORDER BY wait_minutes DESC, t.table_number ASC, d.dish_name ASC;`
    );

    return jsonOk(res, rows.map(mapKdsItemRow));
  } catch (error) {
    console.error("GET /api/staff/kds/ready failed:", error);
    return jsonError(res, "Could not load ready queue.");
  }
}

/**
 * GET /api/staff/kds/delayed
 * Pending / in-kitchen items waiting longer than 15 minutes.
 */
export async function getKdsDelayedItems(_req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT
         oi.order_item_id,
         oi.order_id,
         d.dish_name,
         t.table_number,
         oi.quantity,
         oi.item_status,
         DATEDIFF(MINUTE, oi.created_at, SYSDATETIME()) AS wait_minutes
       FROM dbo.OrderItems AS oi
       INNER JOIN dbo.Orders AS o ON o.order_id = oi.order_id
       INNER JOIN dbo.RestaurantTables AS t ON t.table_id = o.table_id
       INNER JOIN dbo.Dishes AS d ON d.dish_id = oi.dish_id
       WHERE oi.item_status IN (N'Pending', N'Sent To Kitchen', N'Preparing')
         AND o.order_status NOT IN (N'Cancelled', N'Paid')
         AND t.table_status = N'Occupied'
         AND o.created_at >= DATEADD(HOUR, -12, SYSDATETIME())
       ORDER BY wait_minutes DESC, t.table_number ASC, d.dish_name ASC;`
    );

    return jsonOk(res, rows.map(mapKdsItemRow));
  } catch (error) {
    console.error("GET /api/staff/kds/delayed failed:", error);
    return jsonError(res, "Could not load delayed items.");
  }
}

/**
 * GET /api/staff/reports/summary
 * Today's shift revenue and service counts.
 */
export async function getShiftReportSummary(req, res) {
  const [[report]] = await pool.query(`
    ${shiftClock}
    SELECT TOP (1) w.period_id, w.started_at, shift_hour, CONVERT(char(10),vn_start,23) AS shift_date,
      CASE WHEN w.ended_at IS NULL AND @now>=DATEADD(HOUR,5,shift_start) THEN DATEADD(HOUR,5,shift_start) ELSE w.ended_at END AS ended_at, totals.*
    FROM dbo.StaffWorkPeriods w
    ${attendanceWindow}
    CROSS APPLY (
      SELECT COALESCE(SUM(p.amount_paid - COALESCE(p.change_given,0)),0) AS total_revenue,
             COUNT(p.payment_id) AS completed_payments_count,
             COUNT(DISTINCT p.order_id) AS paid_orders_count,
             COUNT(DISTINCT o.table_id) AS tables_served_count
      FROM dbo.Payments p LEFT JOIN dbo.Orders o ON o.order_id=p.order_id
      WHERE p.payment_status=N'Completed'
        AND COALESCE(p.paid_at,p.created_at)>=shift_start
        AND COALESCE(p.paid_at,p.created_at)<DATEADD(HOUR,5,shift_start)
        AND COALESCE(p.paid_at,p.created_at)<=@now
    ) totals
    WHERE w.user_id=? AND shift_hour IS NOT NULL ORDER BY w.started_at DESC,w.period_id DESC`, [req.user.user_id]);
  return jsonOk(res, report ?? {period_id:null, total_revenue:0, completed_payments_count:0, paid_orders_count:0, tables_served_count:0});
}

/**
 * GET /api/staff/reports/audit
 * Latest audit log entries for shift activity review.
 */
export async function getShiftReportAudit(req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT TOP 20
         al.audit_log_id,
         al.created_at,
         al.action_name,
         al.target_table,
         al.target_id,
         al.ip_address,
         ua.full_name AS user_name
       FROM dbo.AuditLogs AS al
       LEFT JOIN dbo.UserAccounts AS ua ON ua.user_id = al.user_id
       WHERE (? <> 2 OR (al.user_id=? AND EXISTS (SELECT 1 FROM dbo.StaffWorkPeriods w WHERE w.user_id=al.user_id AND al.created_at>=w.started_at AND al.created_at<COALESCE(w.ended_at,SYSDATETIME()) AND w.period_id=(SELECT MAX(period_id) FROM dbo.StaffWorkPeriods WHERE user_id=al.user_id))))
       ORDER BY al.created_at DESC, al.audit_log_id DESC;`, [req.user.role_id, req.user.user_id]
    );

    const entries = rows.map((row) => {
      const targetTable = row.target_table ? String(row.target_table).trim() : "";
      const targetId = row.target_id ?? null;
      const targetLabel =
        targetTable && targetId != null
          ? `${targetTable} #${targetId}`
          : targetTable || (targetId != null ? `#${targetId}` : "—");

      return {
        audit_log_id: row.audit_log_id,
        created_at: row.created_at,
        action_name: row.action_name,
        user_name: row.user_name || "System",
        target_table: targetTable || null,
        target_id: targetId,
        target_label: targetLabel,
        ip_address: row.ip_address ?? null,
      };
    });

    return jsonOk(res, entries);
  } catch (error) {
    console.error("GET /api/staff/reports/audit failed:", error);
    return jsonError(res, "Could not load audit trail.");
  }
}

/**
 * POST /api/staff/shifts/check-in
 * Opens an active shift log for the authenticated staff member.
 */
export async function shiftCheckIn(req, res) {
  try {
    const [rows] = await pool.query(`
      ${shiftClock}
      DECLARE @user int = ?;
      DECLARE @local datetime2 = DATEADD(MINUTE,@offset,@now);
      DECLARE @hour int = DATEPART(HOUR,@local);
      IF @hour NOT BETWEEN 10 AND 14 AND @hour NOT BETWEEN 17 AND 21
        SELECT 'outside' AS outcome;
      ELSE BEGIN
        DECLARE @start datetime2 = DATEADD(MINUTE,-@offset,DATEADD(HOUR,
          CASE WHEN @hour<15 THEN 10 ELSE 17 END, CONVERT(datetime2,CONVERT(date,@local))));
        SET XACT_ABORT ON;
        BEGIN TRANSACTION;
        DECLARE @existing int, @previous datetime2;
        SELECT @existing=period_id, @previous=started_at FROM dbo.StaffWorkPeriods WITH (UPDLOCK,HOLDLOCK)
          WHERE user_id=@user AND ended_at IS NULL;
        IF @previous<@start
          UPDATE w SET ended_at=COALESCE(DATEADD(HOUR,5,shift_start),w.started_at)
          FROM dbo.StaffWorkPeriods w ${attendanceWindow} WHERE w.period_id=@existing;
        IF @previous>=@start SELECT 'open' AS outcome;
        ELSE INSERT dbo.StaffWorkPeriods(user_id,started_at)
          OUTPUT inserted.period_id,inserted.started_at VALUES(@user,@now);
        COMMIT;
      END`, [req.user.user_id]);
    if (rows[0]?.outcome === 'outside') return jsonError(res, "Check-in: 10:00–15:00 / 17:00–22:00 (GMT+7).", 409);
    if (rows[0]?.outcome === 'open') return jsonError(res, "Shift already open.", 409);
    return jsonOk(res, rows[0], 201);
  } catch (error) {
    if ([2601,2627].includes(Number(error.number)) || /UX_StaffWorkPeriods_open/.test(error.message)) {
      return jsonError(res, "Shift already open.", 409);
    }
    throw error;
  }
}

export async function shiftCheckOut(req, res) {
  const [rows] = await pool.query(
    `${shiftClock} UPDATE w SET ended_at=CASE WHEN @now>DATEADD(HOUR,5,shift_start) THEN DATEADD(HOUR,5,shift_start) ELSE @now END
     OUTPUT inserted.period_id, inserted.ended_at FROM dbo.StaffWorkPeriods w ${attendanceWindow} WHERE user_id=? AND ended_at IS NULL`,
    [req.user.user_id]
  );
  if (!rows.length) return jsonError(res, "No open shift.", 409);
  return jsonOk(res, rows[0]);
}

function normalizeSplitPayload(body) {
  const raw = Array.isArray(body) ? body : body?.splits;
  if (!Array.isArray(raw) || raw.length === 0) {
    return null;
  }

  return raw.map((entry, index) => {
    const splitName = String(entry?.name ?? entry?.split_name ?? "").trim();
    const splitAmount = Number(entry?.amount ?? entry?.split_amount);

    return {
      split_name: splitName || `Guest ${index + 1}`,
      split_amount: splitAmount,
    };
  });
}

function mapBillSplitRow(row) {
  return {
    split_id: row.split_id,
    order_id: row.order_id,
    split_name: row.split_name ?? null,
    split_amount: Number(row.split_amount),
    payment_status: row.payment_status,
    paid_at: row.paid_at ?? null,
    created_at: row.created_at ?? null,
  };
}

/**
 * POST /api/staff/payments/:orderId/split
 * Creates bill split rows that must sum to the order total.
 */
export async function splitOrderBill(req, res) {
  const orderId = Number(req.params.orderId);
  const splits = normalizeSplitPayload(req.body);

  if (!Number.isFinite(orderId) || orderId <= 0) {
    return jsonError(res, "Invalid order id.", 400);
  }
  if (!splits) {
    return jsonError(
      res,
      "Provide a non-empty splits array, e.g. [{ name, amount }].",
      400
    );
  }

  for (const split of splits) {
    if (!Number.isFinite(split.split_amount) || split.split_amount <= 0) {
      return jsonError(res, "Each split amount must be greater than 0.", 400);
    }
  }

  const splitTotal = roundMoney(
    splits.reduce((sum, split) => sum + split.split_amount, 0)
  );

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [orderRows] = await connection.query(
      `SELECT TOP 1 order_id, order_status, total_amount
       FROM dbo.Orders
       WHERE order_id = ?;`,
      [orderId]
    );

    const order = orderRows[0];
    if (!order) {
      await connection.rollback();
      return jsonError(res, "Order not found.", 404);
    }

    if (["Paid", "Cancelled"].includes(order.order_status)) {
      await connection.rollback();
      return jsonError(res, "Cannot split a paid or cancelled order.", 409);
    }

    const orderTotal = roundMoney(order.total_amount);
    if (Math.abs(splitTotal - orderTotal) > 0.01) {
      await connection.rollback();
      return jsonError(
        res,
        `Split total (${splitTotal}) must equal order total (${orderTotal}).`,
        400
      );
    }

    const [paidSplitRows] = await connection.query(
      `SELECT COUNT(*) AS paid_count
       FROM dbo.BillSplits
       WHERE order_id = ?
         AND payment_status = N'Paid';`,
      [orderId]
    );

    if (Number(paidSplitRows[0]?.paid_count) > 0) {
      await connection.rollback();
      return jsonError(
        res,
        "Cannot redefine splits after one or more parts have been paid.",
        409
      );
    }

    await connection.query(
      `UPDATE dbo.BillSplits
       SET payment_status = N'Cancelled'
       WHERE order_id = ?
         AND payment_status = N'Pending';`,
      [orderId]
    );

    const createdSplits = [];

    for (const split of splits) {
      const [insertRows] = await connection.query(
        `INSERT INTO dbo.BillSplits
           (order_id, split_name, split_amount, payment_status)
         OUTPUT
           INSERTED.split_id,
           INSERTED.order_id,
           INSERTED.split_name,
           INSERTED.split_amount,
           INSERTED.payment_status,
           INSERTED.paid_at,
           INSERTED.created_at
         VALUES
           (?, ?, ?, N'Pending');`,
        [orderId, split.split_name, roundMoney(split.split_amount)]
      );
      createdSplits.push(mapBillSplitRow(insertRows[0]));
    }

    await connection.commit();

    return jsonOk(
      res,
      {
        order_id: orderId,
        order_total: orderTotal,
        split_total: splitTotal,
        splits: createdSplits,
      },
      201
    );
  } catch (error) {
    await connection.rollback();
    console.error("POST /api/staff/payments/:orderId/split failed:", error);
    return jsonError(res, "Could not create bill splits.");
  } finally {
    connection.release();
  }
}

/**
 * PATCH /api/staff/payments/split/:splitId/pay
 * Marks one bill split as paid.
 */
export async function payBillSplit(req, res) {
  const splitId = Number(req.params.splitId);

  if (!Number.isFinite(splitId) || splitId <= 0) {
    return jsonError(res, "Invalid split id.", 400);
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    // Use the same order lock as transfer settlement before updating any split.
    await connection.query(`SELECT order_id FROM dbo.Orders WITH (UPDLOCK, HOLDLOCK)
      WHERE order_id = (SELECT order_id FROM dbo.BillSplits WHERE split_id = ?);`, [splitId]);

    const [splitRows] = await connection.query(
      `SELECT TOP 1
         bs.split_id,
         bs.order_id,
         bs.split_name,
         bs.split_amount,
         bs.payment_status,
         o.order_status
       FROM dbo.BillSplits AS bs
       INNER JOIN dbo.Orders AS o ON o.order_id = bs.order_id
       WHERE bs.split_id = ?;`,
      [splitId]
    );

    const split = splitRows[0];
    if (!split) {
      await connection.rollback();
      return jsonError(res, "Bill split not found.", 404);
    }

    if (split.payment_status === "Paid") {
      await connection.rollback();
      return jsonError(res, "This split has already been paid.", 409);
    }

    if (split.payment_status === "Cancelled") {
      await connection.rollback();
      return jsonError(res, "Cancelled splits cannot be paid.", 409);
    }

    if (["Paid", "Cancelled"].includes(split.order_status)) {
      await connection.rollback();
      return jsonError(res, "Cannot pay a split on a closed order.", 409);
    }

    const [updateRows] = await connection.query(
      `UPDATE dbo.BillSplits
       SET payment_status = N'Paid',
           paid_at = SYSDATETIME()
       OUTPUT
         INSERTED.split_id,
         INSERTED.order_id,
         INSERTED.split_name,
         INSERTED.split_amount,
         INSERTED.payment_status,
         INSERTED.paid_at,
         INSERTED.created_at
       WHERE split_id = ?
         AND payment_status = N'Pending';`,
      [splitId]
    );

    const updated = updateRows[0];
    if (!updated) {
      await connection.rollback();
      return jsonError(res, "Split could not be marked as paid.", 409);
    }

    await connection.commit();

    return jsonOk(res, mapBillSplitRow(updated));
  } catch (error) {
    await connection.rollback();
    console.error("PATCH /api/staff/payments/split/:splitId/pay failed:", error);
    return jsonError(res, "Could not mark split as paid.");
  } finally {
    connection.release();
  }
}

export async function deleteStaffTable(req, res) {
  const tableId = Number(req.params.tableId);
  if (!Number.isFinite(tableId) || tableId <= 0) {
    return jsonError(res, "Invalid table id.", 400);
  }

  try {
    const [rows] = await pool.query(
      `SELECT table_number FROM dbo.RestaurantTables WHERE table_id = ?;`,
      [tableId]
    );

    if (!rows || rows.length === 0) {
      return jsonError(res, "Table not found.", 404);
    }

    const table = rows[0];
    const isVirtual = table.table_number.includes("-V") || table.table_number.startsWith("V-");
    
    if (!isVirtual) {
      return jsonError(res, "Staff can only delete virtual tables.", 403);
    }

    await pool.query(
      `DELETE FROM dbo.RestaurantTables WHERE table_id = ?;`,
      [tableId]
    );

    const io = req.app.get("io");
    if (io) {
      io.to("room:manager").to("room:staff").emit("table:sync", { action: "delete", table_id: tableId });
    }

    return res.json({ success: true, message: "Virtual table deleted successfully." });
  } catch (error) {
    console.error("DELETE /api/staff/tables/:tableId failed:", error);
    return jsonError(res, "Could not delete virtual table.");
  }
}

/**
 * GET /api/staff/orders/:orderId/timeline
 * Returns the timeline of events for an order.
 */
export async function getOrderTimeline(req, res) {
  const orderId = Number(req.params.orderId);
  if (!Number.isFinite(orderId)) {
    return jsonError(res, "Invalid order id.", 400);
  }

  try {
    const [logs] = await pool.query(
      `SELECT a.audit_log_id, a.action_name, a.new_value_json, a.created_at, u.full_name, u.email
       FROM dbo.AuditLogs a
       LEFT JOIN dbo.UserAccounts u ON a.user_id = u.user_id
       WHERE a.target_table = N'Orders' AND a.target_id = ?
       ORDER BY a.created_at DESC`,
      [orderId]
    );

    return res.json({ success: true, data: logs });
  } catch (error) {
    console.error("GET /api/staff/orders/:orderId/timeline failed:", error);
    return jsonError(res, "Could not load order timeline.");
  }
}

/**
 * GET /api/staff/customers/verify?email=xxx
 * Verifies if a customer email exists in UserAccounts/CustomerProfiles for loyalty.
 */
export async function verifyCustomerEmail(req, res) {
  const email = String(req.query?.email || "").trim().toLowerCase();
  if (!email || !email.includes("@")) {
    return res.json({ success: true, exists: false, message: "Invalid email format" });
  }

  try {
    const [rows] = await pool.query(
      `SELECT TOP 1 u.user_id, u.email, u.full_name, cp.loyalty_points
       FROM dbo.UserAccounts u
       LEFT JOIN dbo.CustomerProfiles cp ON cp.user_id = u.user_id
       WHERE LOWER(u.email) = ?`,
      [email]
    );

    if (rows.length > 0) {
      return res.json({
        success: true,
        exists: true,
        user: {
          user_id: rows[0].user_id,
          email: rows[0].email,
          full_name: rows[0].full_name,
          loyalty_points: rows[0].loyalty_points || 0,
        },
      });
    }

    return res.json({ success: true, exists: false });
  } catch (error) {
    console.error("GET /api/staff/customers/verify failed:", error);
    return res.json({ success: false, exists: false, message: "Email lookup error" });
  }
}

/**
 * GET /api/staff/tables/:tableId/upcoming-reservations
 * GET /api/manager/tables/:tableId/queue
 * Fetch all reservations assigned to a table for a given day.
 * ?date=YYYY-MM-DD (default: today UTC+7)
 * Returns ALL statuses so client can render 3-group view.
 */
export async function getTableUpcomingReservations(req, res) {
  const tableId = Number(req.params.tableId);
  if (!Number.isFinite(tableId) || tableId <= 0) {
    return jsonError(res, "Invalid table ID", 400);
  }

  // Parse optional ?date=YYYY-MM-DD (UTC+7)
  let targetDate = null;
  if (req.query.date) {
    const parsed = new Date(req.query.date + "T00:00:00+07:00");
    if (!Number.isNaN(parsed.getTime())) {
      targetDate = req.query.date; // keep as 'YYYY-MM-DD' string for SQL
    } else {
      return jsonError(res, "Invalid date format. Use YYYY-MM-DD.", 400);
    }
  }

  const dateFilter = targetDate
    ? `CAST(r.reservation_start_at AS DATE) = CAST(? AS DATE)`
    : `CAST(r.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)`;
  const dateParams = targetDate ? [targetDate] : [];

  try {
    const [rows] = await pool.query(
      `SELECT
         q.reservation_id,
         q.customer_id,
         q.contact_name,
         q.contact_phone,
         q.guest_count,
         q.reservation_start_at,
         q.reservation_end_at,
         q.reservation_status,
         q.dining_purpose,
         q.special_request,
         q.area_name,
         q.table_number,
         q.is_preference
       FROM (
         SELECT
           r.reservation_id,
           r.customer_id,
           COALESCE(ua.full_name, r.contact_name, N'Guest') AS contact_name,
           COALESCE(ua.phone, r.contact_phone) AS contact_phone,
           r.guest_count,
           r.reservation_start_at,
           r.reservation_end_at,
           r.reservation_status,
           r.dining_purpose,
           r.special_request,
           COALESCE(a.area_name, ta.area_name) AS area_name,
           t.table_number,
           CAST(0 AS BIT) AS is_preference
         FROM dbo.Reservations r
         INNER JOIN dbo.ReservationTables rt ON r.reservation_id = rt.reservation_id
         INNER JOIN dbo.RestaurantTables t ON t.table_id = rt.table_id
         LEFT JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
         LEFT JOIN dbo.RestaurantAreas ta ON ta.area_id = r.preferred_area_id
         LEFT JOIN dbo.UserAccounts ua ON ua.user_id = r.customer_id
         WHERE rt.table_id = ?
           AND r.reservation_status IN (
                 N'Confirmed', N'Await Check-in', N'Pending', N'Dining',
                 N'Completed', N'No Show', N'Cancelled'
               )
           AND ${dateFilter}

         UNION ALL

         SELECT
           r.reservation_id,
           r.customer_id,
           COALESCE(ua.full_name, r.contact_name, N'Guest') AS contact_name,
           COALESCE(ua.phone, r.contact_phone) AS contact_phone,
           r.guest_count,
           r.reservation_start_at,
           r.reservation_end_at,
           r.reservation_status,
           r.dining_purpose,
           r.special_request,
           COALESCE(a.area_name, ta.area_name) AS area_name,
           t.table_number,
           CAST(1 AS BIT) AS is_preference
         FROM dbo.Reservations r
         INNER JOIN dbo.RestaurantTables t ON t.table_id = ?
         LEFT JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
         LEFT JOIN dbo.RestaurantAreas ta ON ta.area_id = r.preferred_area_id
         LEFT JOIN dbo.UserAccounts ua ON ua.user_id = r.customer_id
         WHERE CHARINDEX(CONCAT(N'[PreferredTableId: ', CAST(t.table_id AS NVARCHAR(20)), N']'), ISNULL(r.special_request, N'')) > 0
           AND NOT EXISTS (SELECT 1 FROM dbo.ReservationTables rt_existing WHERE rt_existing.reservation_id = r.reservation_id)
           AND r.reservation_status IN (N'Confirmed', N'Await Check-in', N'Pending')
           AND ${dateFilter}
       ) q
       ORDER BY q.reservation_start_at ASC;`,
      [tableId, ...dateParams, tableId, ...dateParams]
    );

    const items = rows.map((r) => {
      const start = parseDbDate(r.reservation_start_at);
      const end   = parseDbDate(r.reservation_end_at);
      let durationMins = 60;
      if (start && end) {
        durationMins = Math.max(0, Math.round((end.getTime() - start.getTime()) / 60000));
      }
      return {
        reservation_id:      r.reservation_id,
        customer_id:         r.customer_id,
        contact_name:        r.contact_name,
        contact_phone:       r.contact_phone,
        guest_count:         r.guest_count,
        reservation_start_at: start ? start.toISOString() : null,
        start_time:          formatTimePart(start),
        reservation_end_at:  end ? end.toISOString() : null,
        end_time:            formatTimePart(end),
        duration_minutes:    durationMins,
        reservation_status:  r.reservation_status,
        is_preference:       Boolean(r.is_preference),
        table_assignment_status: r.is_preference ? "Preferred" : "Confirmed",
        dining_purpose:      r.dining_purpose  || "Casual Dining",
        special_request:     r.special_request || "",
        area_name:           r.area_name       || "Standard Area",
        table_number:        r.table_number    || "",
      };
    });

    return jsonOk(res, items);
  } catch (error) {
    console.error("GET /api/staff/tables/:tableId/upcoming-reservations failed:", error);
    return jsonError(res, "Could not fetch upcoming reservations for table.");
  }
}

/**
 * GET /api/staff/tables/timeline?date=YYYY-MM-DD
 * Full day timeline grid with operating hours, grouped tables, reservations, unassigned bench, and conflict detection.
 */
export async function getStaffFullTimeline(req, res) {
  try {
    const targetDateStr = String(req.query.date || "").trim();
    let dateFilter = "CAST(r.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)";
    let dateParams = [];

    if (/^\d{4}-\d{2}-\d{2}$/.test(targetDateStr)) {
      dateFilter = "CAST(r.reservation_start_at AS DATE) = ?";
      dateParams = [targetDateStr];
    }

    // 1. Fetch operating hours from settings
    let openTime = "11:00";
    let closeTime = "23:00";
    try {
      const [settings] = await pool.query(
        `SELECT setting_key, setting_value FROM dbo.SystemSettings WHERE setting_key IN ('open_time', 'close_time')`
      );
      settings.forEach(s => {
        if (s.setting_key === 'open_time' && s.setting_value) openTime = s.setting_value;
        if (s.setting_key === 'close_time' && s.setting_value) closeTime = s.setting_value;
      });
    } catch {}

    // 2. Fetch all active tables grouped by area
    const [tables] = await pool.query(
      `SELECT t.table_id, t.table_number, t.capacity, t.is_counter, t.table_status,
              COALESCE(a.area_name, N'Standard Area') AS area_name
       FROM dbo.RestaurantTables t
       LEFT JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
       ORDER BY a.area_id ASC, t.table_number ASC;`
    );

    // 3. Fetch all reservations for the date (using assigned or preferred table)
    const [reservations] = await pool.query(
      `SELECT
         r.reservation_id,
         r.customer_id,
         COALESCE(ua.full_name, r.contact_name, N'Guest') AS contact_name,
         COALESCE(ua.phone, r.contact_phone) AS contact_phone,
         r.guest_count,
         r.reservation_start_at,
         r.reservation_end_at,
         r.reservation_status,
         r.dining_purpose,
         r.special_request,
         COALESCE(a.area_name, pa.area_name, N'Unassigned') AS area_name,
         rt.table_id AS table_id,
         t.table_number AS table_number
       FROM dbo.Reservations r
       LEFT JOIN dbo.ReservationTables rt ON r.reservation_id = rt.reservation_id
       LEFT JOIN dbo.RestaurantTables t ON t.table_id = rt.table_id
       LEFT JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
       LEFT JOIN dbo.RestaurantAreas pa ON pa.area_id = r.preferred_area_id
       LEFT JOIN dbo.UserAccounts ua ON ua.user_id = r.customer_id
       WHERE ${dateFilter}
         AND r.reservation_status NOT IN (N'Cancelled')
       ORDER BY r.reservation_start_at ASC;`,
      dateParams
    );

    // 4. Map & calculate reservation start/end times & conflicts
    const parsedReservations = reservations.map(r => {
      const start = parseDbDate(r.reservation_start_at);
      const end = parseDbDate(r.reservation_end_at);
      const startTimeMs = start ? start.getTime() : 0;
      // If no end_at stored, estimate from party size (same logic as booking creation)
      let endTimeMs;
      if (end) {
        endTimeMs = end.getTime();
      } else {
        const count = Number(r.guest_count) || 1;
        let fallbackMins = count <= 2 ? 60 : count <= 4 ? 90 : count <= 6 ? 105 : 120;
        endTimeMs = startTimeMs + fallbackMins * 60 * 1000;
      }
      const durationMinutes = Math.round((endTimeMs - startTimeMs) / 60000);
      const computedEnd = end || new Date(endTimeMs);

      let effectiveTableId = r.table_id ? Number(r.table_id) : null;
      if (!effectiveTableId && r.special_request) {
        const prefMatch = String(r.special_request).match(/\[PreferredTableId:\s*(\d+)\]/i);
        if (prefMatch) effectiveTableId = Number(prefMatch[1]);
      }

      return {
        reservation_id: r.reservation_id,
        customer_id: r.customer_id,
        contact_name: r.contact_name,
        contact_phone: r.contact_phone,
        guest_count: r.guest_count,
        reservation_start_at: start ? start.toISOString() : null,
        reservation_end_at: computedEnd ? computedEnd.toISOString() : null,
        start_time: formatTimePart(start),
        end_time: formatTimePart(computedEnd),
        startTimeMs,
        endTimeMs,
        durationMinutes,
        reservation_status: r.reservation_status,
        dining_purpose: r.dining_purpose || "Casual Dining",
        special_request: r.special_request || "",
        table_id: effectiveTableId,
        table_number: r.table_number || null,
        area_name: r.area_name,
        is_conflict: false,
      };
    });

    // Conflict detection: 2 reservations on the same table with overlapping time intervals
    let conflictCount = 0;
    const tableResMap = {};
    const unassignedBench = [];

    parsedReservations.forEach(r => {
      if (!r.table_id) {
        unassignedBench.push(r);
      } else {
        if (!tableResMap[r.table_id]) tableResMap[r.table_id] = [];
        tableResMap[r.table_id].push(r);
      }
    });

    Object.values(tableResMap).forEach(list => {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i];
          const b = list[j];
          if (a.startTimeMs < b.endTimeMs && b.startTimeMs < a.endTimeMs) {
            a.is_conflict = true;
            b.is_conflict = true;
          }
        }
      }
    });

    let conflictsFound = 0;
    parsedReservations.forEach(r => {
      if (r.is_conflict) conflictsFound++;
    });

    return jsonOk(res, {
      operating_hours: { open_time: openTime, close_time: closeTime },
      tables,
      reservations: parsedReservations,
      unassigned_bench: unassignedBench,
      conflict_count: Math.ceil(conflictsFound / 2),
    });
  } catch (error) {
    console.error("GET /api/staff/tables/timeline failed:", error);
    return jsonError(res, "Could not load timeline view data.");
  }
}
