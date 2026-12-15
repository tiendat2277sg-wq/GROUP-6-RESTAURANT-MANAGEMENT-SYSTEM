import express from 'express';
import { sendEditConfirmedEmail, sendEditRejectedEmail } from "../email.js";
import { getTableUpcomingReservations, getStaffFullTimeline, listTodayReservations } from '../controllers/staffController.js';
import { 
    forceSettleOrder, 
    getAreas, 
    getFilteredTables,
    getPendingReservations,
    getAllReservations,
    getReservationDetails,
    getReservationHistory,
    confirmReservation,
    rejectReservation,
    cancelReservation,
    updateReservation,
    resolveEditRequest,
} from '../controllers/managerController.js';
import {
    createDish,
    updateDish,
    deleteDish,
    deactivateDish
} from '../controllers/menuController.js';
import {
    createTable,
    getNextTableNumber,
    updateTable,
    deleteTable,
    createVirtualTable
} from '../controllers/tableController.js';
import {
    mergeTables,
    unmergeTable,
    getTableTimeline
} from '../controllers/tableMergeController.js';
import {
    getAllPromotions,
    createPromotion,
    updatePromotion,
    togglePromotionStatus,
    deletePromotion
} from '../controllers/promotionsController.js';
import { approveQrSession } from '../controllers/qrSessionController.js';
import { authMiddleware } from '../middleware/auth.js';
import { validateReservationUpdate } from '../middleware/validateReservation.js';
import { createArea, updateArea, deactivateArea } from '../controllers/areaController.js';
import { queueDepositRefund, queueRejectedUpgradeRefund, confirmDepositRefund, emitRefundNotification } from '../services/refundService.js';
import { getIO, userRoom } from '../socket.js';
import { resolveUserId, requireUserId } from '../middleware/authMiddleware.js';
import { getAccountabilityAudit } from '../controllers/managerAuditController.js';
import pool from '../db.js';
import {employeeManagementAccess} from '../middleware/employeeManagementAccess.js';


const router = express.Router();

// Apply authentication and restrict this router to the canonical Manager/Admin roles.
router.use(authMiddleware);

const requireManagerOrAdmin = (req, res, next) => {
    if ([3, 4].includes(Number(req.user?.role_id))) {
        return next();
    }
    return res.status(403).json({ success: false, message: 'Manager or Admin access is required.' });
};

// Restaurant Staff use the reservation board for check-in and table service.
// This grants read-only access to the list endpoint only; every management
// mutation below continues to require Manager or Admin.
const requireReservationBoardAccess = (req, res, next) => {
    if ([2, 3, 4].includes(Number(req.user?.role_id))) {
        return next();
    }
    return res.status(403).json({ success: false, message: 'Staff, Manager, or Admin access is required.' });
};

import { getFloorPlanData } from '../controllers/floorPlanController.js';
import { updateTablePosition } from '../controllers/tablePositionController.js';

router.patch('/qr-sessions/:id/approve', requireManagerOrAdmin, approveQrSession);
router.post('/orders/:id/force-settle', requireManagerOrAdmin, forceSettleOrder);
router.get('/cash-bills', requireManagerOrAdmin, async (_req, res) => {
    const [data] = await pool.query(`SELECT o.order_id, t.table_number, o.total_amount
      FROM dbo.Orders o LEFT JOIN dbo.RestaurantTables t ON t.table_id=o.table_id
      WHERE o.order_status=N'Billed' AND COALESCE(o.amount_paid,0)=0 AND o.total_amount>0
      ORDER BY o.order_id DESC`);
    res.json({success:true,data});
});
router.get('/areas', requireManagerOrAdmin, getAreas);
router.post('/areas', requireManagerOrAdmin, createArea);
router.patch('/areas/:id', requireManagerOrAdmin, updateArea);
router.delete('/areas/:id', requireManagerOrAdmin, deactivateArea);
router.get('/tables-filtered', requireManagerOrAdmin, getFilteredTables);
router.get('/floor-plan', requireManagerOrAdmin, getFloorPlanData);
router.patch('/floor-plan/tables/:id/position', requireManagerOrAdmin, updateTablePosition);


// Fallbacks for manager routes to prevent 404
router.get('/reservations/pending', requireManagerOrAdmin, getPendingReservations);
router.get('/reservations/all', requireReservationBoardAccess, getAllReservations);
// Keep this concrete route ahead of `/:id` so "today" is not treated as an ID.
router.get('/reservations/today', requireManagerOrAdmin, listTodayReservations);
router.get('/reservations/:id', requireManagerOrAdmin, getReservationDetails);
router.get('/reservations/:id/history', requireManagerOrAdmin, getReservationHistory);
router.patch('/reservations/:id/confirm', requireManagerOrAdmin, confirmReservation);
router.patch('/reservations/:id/reject', requireManagerOrAdmin, rejectReservation);
router.patch('/reservations/:id/cancel', requireManagerOrAdmin, cancelReservation);
router.patch('/reservations/:id', requireManagerOrAdmin, validateReservationUpdate, updateReservation);
router.post('/reservations/:id/resolve-edit', requireManagerOrAdmin, resolveEditRequest);


router.post('/tables', requireManagerOrAdmin, createTable);
router.post('/tables/virtual', requireManagerOrAdmin, createVirtualTable);
router.get('/next-table-number', requireManagerOrAdmin, getNextTableNumber);
router.post('/tables/merge', resolveUserId, requireUserId, requireManagerOrAdmin, mergeTables);
router.post('/tables/unmerge', resolveUserId, requireUserId, requireManagerOrAdmin, unmergeTable);
router.get('/tables/full-timeline', resolveUserId, requireManagerOrAdmin, getStaffFullTimeline);
router.get('/tables/:id/timeline', resolveUserId, requireManagerOrAdmin, getTableTimeline);
router.get('/tables/:tableId/upcoming-reservations', resolveUserId, requireManagerOrAdmin, getTableUpcomingReservations);
router.get('/tables/:tableId/queue', resolveUserId, requireManagerOrAdmin, getTableUpcomingReservations);
router.patch('/tables/:id', requireManagerOrAdmin, updateTable);
router.delete('/tables/:id', requireManagerOrAdmin, deleteTable);
router.get('/accountability-audit', resolveUserId, requireUserId, requireManagerOrAdmin, getAccountabilityAudit);

import { 
    createStaffAccount, 
    updateStaffAccount, 
    deleteStaffAccount,
    updateStaffShift
} from '../controllers/staffManagementController.js';

// Staff Management
router.post('/staff', requireManagerOrAdmin, employeeManagementAccess, createStaffAccount);
router.put('/staff/:id', requireManagerOrAdmin, employeeManagementAccess, updateStaffAccount);
router.put('/staff/:id/shift', requireManagerOrAdmin, updateStaffShift);
router.delete('/staff/:id', requireManagerOrAdmin, employeeManagementAccess, deleteStaffAccount);

// Promotions Management
router.get('/promotions', requireManagerOrAdmin, getAllPromotions);
router.post('/promotions', requireManagerOrAdmin, createPromotion);
router.put('/promotions/:id', requireManagerOrAdmin, updatePromotion);
router.patch('/promotions/:id/toggle', requireManagerOrAdmin, togglePromotionStatus);
router.delete('/promotions/:id', requireManagerOrAdmin, deletePromotion);

import { processChatMessage } from '../controllers/chatController.js';
import { getChatbotQuery } from '../controllers/chatbotController.js';

// Chatbot
router.post('/chat', requireManagerOrAdmin, processChatMessage);
router.get('/chatbot/query', requireManagerOrAdmin, getChatbotQuery);
// ── Kitchen Metrics (aggregate only — no live ticket list for Manager) ────────
import { getKitchenMetrics } from '../controllers/kitchenController.js';
router.get('/kitchen/metrics', requireManagerOrAdmin, getKitchenMetrics);

// ── Employee Registry (Part B — KDS Plan) ───────────────────────────────────
import {
  listEmployees,
  listJobTitles,
  createEmployee,
  updateEmployee,
  deleteEmployee,
  deactivateEmployee,
  grantSystemAccess,
  revokeSystemAccess,
  addPerformanceReview,
  listPerformanceHistory,
} from '../controllers/employeeController.js';

// Job Titles lookup (dropdown population)
router.get('/job-titles', requireManagerOrAdmin, listJobTitles);

// Employee CRUD
router.get('/employees',     requireManagerOrAdmin, listEmployees);
router.post('/employees',    requireManagerOrAdmin, employeeManagementAccess, createEmployee);
router.patch('/employees/:id', requireManagerOrAdmin, employeeManagementAccess, updateEmployee);
router.delete('/employees/:id', requireManagerOrAdmin, employeeManagementAccess, deleteEmployee);
router.post('/employees/:id/deactivate', requireManagerOrAdmin, employeeManagementAccess, deactivateEmployee);

// System Account Management
router.post('/employees/:id/grant-access',  requireManagerOrAdmin, employeeManagementAccess, grantSystemAccess);
router.post('/employees/:id/revoke-access', requireManagerOrAdmin, employeeManagementAccess, revokeSystemAccess);

// Performance Reviews
router.post('/employees/:id/performance', requireManagerOrAdmin, addPerformanceReview);
router.get('/employees/:id/performance',  requireManagerOrAdmin, listPerformanceHistory);

/* ------------------------------------------------------------------ */
/* Phase 1 — Reservation Change Request Approval (Manager Only)       */
/* ------------------------------------------------------------------ */

const TIER_RANK_MGR = { Standard: 0, Premium: 1, VIP: 2 };

/**
 * GET /api/manager/reservation-requests
 * Returns change requests requiring Manager financial approval.
 * Query: status (default 'PendingManagerApproval'), page, limit
 */
router.get('/reservation-requests', requireManagerOrAdmin, async (req, res) => {
  try {
    const status = req.query.status || 'PendingManagerApproval';
    const page   = Math.max(1, Number(req.query.page) || 1);
    const limit  = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const offset = (page - 1) * limit;

    const [rows] = await pool.query(
      `SELECT
         rcr.request_id, rcr.reservation_id, rcr.request_type, rcr.reason,
         rcr.request_status, rcr.requires_financial_approval,
         rcr.created_at, rcr.requested_table_id,
         rcr.requested_start_at, rcr.requested_end_at, rcr.requested_party_size,
         rt_new.table_number AS new_table_number,
         rt_new.price_tier   AS new_table_tier,
         r.reservation_start_at, r.reservation_end_at, r.guest_count,
         r.reservation_status, r.deposit_amount, r.deposit_required,
         (SELECT TOP 1 t.table_number FROM dbo.ReservationTables rtbl
          JOIN dbo.RestaurantTables t ON rtbl.table_id = t.table_id
          WHERE rtbl.reservation_id = r.reservation_id) AS current_table_number,
         (SELECT TOP 1 t.price_tier FROM dbo.ReservationTables rtbl
          JOIN dbo.RestaurantTables t ON rtbl.table_id = t.table_id
          WHERE rtbl.reservation_id = r.reservation_id) AS current_table_tier,
         COALESCE(ua.full_name, r.contact_name, N'Guest') AS customer_name,
         COALESCE(ua.email, r.contact_email) AS customer_email,
         r.contact_phone
       FROM dbo.ReservationChangeRequests rcr
       JOIN dbo.Reservations r ON rcr.reservation_id = r.reservation_id
       LEFT JOIN dbo.UserAccounts ua ON ua.user_id = rcr.requested_by_customer_id
       LEFT JOIN dbo.RestaurantTables rt_new ON rt_new.table_id = rcr.requested_table_id
       WHERE (
         rcr.request_status = ?
         OR (? = N'PendingManagerApproval'
             AND rcr.request_status = N'Pending'
             AND rcr.requires_financial_approval = 1)
       )
       ORDER BY rcr.created_at ASC
       OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
      [status, status, offset, limit]
    );

    const [[{ total }]] = await pool.query(
      `SELECT COUNT(*) AS total
       FROM dbo.ReservationChangeRequests
       WHERE (
         request_status = ?
         OR (? = N'PendingManagerApproval'
             AND request_status = N'Pending'
             AND requires_financial_approval = 1)
       )`,
      [status, status]
    );

    return res.json({ success: true, data: { requests: rows, totalCount: total, totalPages: Math.ceil(total / limit), currentPage: page } });
  } catch (err) {
    console.error('[GET /manager/reservation-requests] Error:', err);
    return res.status(500).json({ success: false, message: 'Could not load change requests.' });
  }
});

/**
 * POST /api/manager/reservation-requests/:id/approve
 * Manager approves a financially-escalated request.
 * Cancel approvals queue a refund for the amount already collected.
 * Body: { reason: string (mandatory), refund_amount?: number }
 */
async function approveReservationRequest(req, res) {
  const requestId = Number(req.changeRequestId ?? req.params.id);
  const managerId = req.user.user_id;
  const { reason, refund_amount } = req.body;

  if (!reason || String(reason).trim().length === 0) {
    return res.status(400).json({ success: false, code: 'REASON_REQUIRED', message: 'A reason is required for Manager approval.' });
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [reqRows] = await connection.query(
      `SELECT rcr.*, r.deposit_amount, r.deposit_required, r.reservation_status,
              r.customer_id, r.reservation_start_at, r.reservation_end_at,
              r.guest_count, r.contact_phone, r.special_request, r.dining_purpose,
              COALESCE(ua.email, r.contact_email, '') AS recipient_email,
              COALESCE(ua.full_name, r.contact_name, N'Guest') AS recipient_name
       FROM dbo.ReservationChangeRequests rcr WITH (UPDLOCK, ROWLOCK)
       JOIN dbo.Reservations r WITH (UPDLOCK, ROWLOCK) ON rcr.reservation_id = r.reservation_id
       LEFT JOIN dbo.UserAccounts ua ON ua.user_id = r.customer_id
       WHERE rcr.request_id = ?`,
      [requestId]
    );

    if (reqRows.length === 0) {
      await connection.rollback(); connection.release();
      return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Request not found.' });
    }

    const rcr = reqRows[0];
    if (rcr.request_status !== 'PendingManagerApproval' && !(rcr.request_status === 'Pending' && rcr.requires_financial_approval)) {
      await connection.rollback(); connection.release();
      return res.status(409).json({ success: false, code: 'WRONG_STATE', message: `Request is in status '${rcr.request_status}', cannot approve.` });
    }

    // Apply the approved changes
    const isCancellation = rcr.request_type.toLowerCase() === 'cancel';
    let refund = null;
    if (isCancellation) {
      if (!['Await Check-in', 'Confirmed', 'Reserved'].includes(rcr.reservation_status)) {
        throw Object.assign(new Error('Only a reservation awaiting check-in can be cancelled here.'), { status: 409 });
      }
      // Cancel the reservation
      await connection.query(
        `UPDATE dbo.Reservations
         SET reservation_status = N'Cancelled', cancelled_at = SYSDATETIME(),
             cancel_reason = ?, updated_at = SYSDATETIME()
         WHERE reservation_id = ?`,
        [`Manager approved cancellation: ${reason}`, rcr.reservation_id]
      );
      // Release tables
      await connection.query(
        `UPDATE dbo.RestaurantTables SET table_status = N'Available', updated_at = SYSDATETIME()
         WHERE table_status=N'Reserved' AND table_id IN (SELECT table_id FROM dbo.ReservationTables WHERE reservation_id = ?)`,
        [rcr.reservation_id]
      );
      refund = await queueDepositRefund({ connection, reservationId: rcr.reservation_id,
        requestId, managerId, amount: refund_amount, deposit: rcr.deposit_amount });
    } else if (rcr.request_type === 'TableChange' && rcr.requested_table_id) {
      await connection.query(
        `UPDATE dbo.RestaurantTables
         SET table_status = N'Available', updated_at = SYSDATETIME()
         WHERE table_id IN (
           SELECT table_id FROM dbo.ReservationTables WHERE reservation_id = ?
         )
           AND table_status = N'Reserved'`,
        [rcr.reservation_id]
      );
      await connection.query(
        `DELETE FROM dbo.ReservationTables WHERE reservation_id = ?`,
        [rcr.reservation_id]
      );
      await connection.query(
        `INSERT INTO dbo.ReservationTables (reservation_id, table_id, assigned_by_staff_id, assigned_at)
         VALUES (?, ?, ?, SYSDATETIME())`,
        [rcr.reservation_id, rcr.requested_table_id, managerId]
      );
      await connection.query(
        `UPDATE dbo.RestaurantTables
         SET table_status = N'Reserved', updated_at = SYSDATETIME()
         WHERE table_id = ?
           AND table_status NOT IN (N'Occupied', N'Cleaning', N'Inactive')`,
        [rcr.requested_table_id]
      );
    } else {
      // TimeChange / PartySizeChange
      const resUpdates = [];
      const resParams  = [];
      if (rcr.requested_start_at) { resUpdates.push('reservation_start_at = ?'); resParams.push(rcr.requested_start_at); }
      if (rcr.requested_end_at)   { resUpdates.push('reservation_end_at = ?');   resParams.push(rcr.requested_end_at); }
      if (rcr.requested_party_size) { resUpdates.push('guest_count = ?'); resParams.push(rcr.requested_party_size); }
      if (['Confirmed', 'Reserved', 'Pending Request'].includes(rcr.reservation_status)) {
        resUpdates.push("reservation_status = N'Await Check-in'");
      }
      resUpdates.push('pending_changes_json = NULL');
      resUpdates.push('request_type = NULL');
      resUpdates.push('resolved_at = SYSDATETIME()');
      resUpdates.push('resolved_by = ?');
      resParams.push(managerId);
      resUpdates.push('updated_at = SYSDATETIME()');
      resParams.push(rcr.reservation_id);
      await connection.query(`UPDATE dbo.Reservations SET ${resUpdates.join(', ')} WHERE reservation_id = ?`, resParams);
    }

    if (isCancellation || rcr.request_type === 'TableChange') {
      const isStatusChange = rcr.request_type === 'TableChange' && ['Confirmed', 'Reserved', 'Pending Request'].includes(rcr.reservation_status)
        ? ", reservation_status = N'Await Check-in'"
        : "";
      await connection.query(
        `UPDATE dbo.Reservations
         SET pending_changes_json = NULL,
             request_type = NULL,
             resolved_at = SYSDATETIME(),
             resolved_by = ?,
             updated_at = SYSDATETIME()${isStatusChange}
         WHERE reservation_id = ?`,
        [managerId, rcr.reservation_id]
      );
    }

    // Mark request as ManagerApproved
    await connection.query(
      `UPDATE dbo.ReservationChangeRequests
       SET request_status = N'ManagerApproved', resolved_by_manager_id = ?,
           manager_reason = ?, resolved_at = SYSDATETIME()
       WHERE request_id = ?`,
      [managerId, reason, requestId]
    );

    // Audit log
    await connection.query(
      `INSERT INTO dbo.AuditLogs
         (user_id, action_name, target_table, target_id, old_value_json, new_value_json, ip_address, created_at)
       VALUES (?, N'MANAGER_APPROVED_CHANGE_REQUEST', N'ReservationChangeRequests', ?, NULL, ?, ?, SYSDATETIME())`,
      [managerId, requestId, JSON.stringify({ request_type: rcr.request_type, reason, refund }), req.ip || null]
    );

    await connection.commit();
    connection.release();

    if (!isCancellation && rcr.recipient_email) {
      let parsedReason = {};
      try { parsedReason = rcr.reason ? JSON.parse(rcr.reason) : {}; } catch { parsedReason = {}; }
      const requestedChanges = parsedReason?.changes || {};

      const fmtDt = (iso) => {
        if (!iso) return "—";
        try {
          const d = new Date(iso);
          return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} ${d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" })}`;
        } catch { return String(iso); }
      };

      sendEditConfirmedEmail({
        toEmail: rcr.recipient_email,
        customerName: rcr.recipient_name,
        reservationId: rcr.reservation_id,
        updatedDetails: {
          phone: requestedChanges.contact_phone || rcr.contact_phone || "Not provided",
          time: rcr.requested_start_at ? fmtDt(rcr.requested_start_at) : fmtDt(rcr.reservation_start_at),
          guests: rcr.requested_party_size ? `${rcr.requested_party_size} Guests` : `${rcr.guest_count || 1} Guests`,
          area: "Main Dining Area",
          table: rcr.requested_table_id ? `Table #${rcr.requested_table_id}` : "Not assigned",
          purpose: requestedChanges.dining_purpose || rcr.dining_purpose || "Casual Dinner",
          notes: requestedChanges.special_request || rcr.special_request || null,
        },
      }).catch((e) => console.error("[manager/approve] Email failed:", e?.message));
    }

    getIO()?.to("room:manager").to("room:staff").emit("reservation:request_resolved", {
      reservation_id: rcr.reservation_id, request_id: requestId, request_type: rcr.request_type, decision: "ManagerApproved",
    });
    return res.json({ success: true, message: 'Change request approved.', refund });
  } catch (err) {
    try { await connection.rollback(); } catch { /* ignore */ }
    connection.release();
    console.error('[POST /manager/reservation-requests/:id/approve] Error:', err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : 'Could not approve change request.' });
  }
}
router.post('/reservation-requests/:id/approve', requireManagerOrAdmin, approveReservationRequest);

/**
 * POST /api/manager/reservation-requests/:id/reject
 * Manager rejects a financially-escalated request. No changes applied, request closed.
 * Body: { reason: string (mandatory) }
 */
async function rejectReservationRequest(req, res) {
  const requestId = Number(req.changeRequestId ?? req.params.id);
  const managerId = req.user.user_id;
  const { reason } = req.body;

  if (!reason || String(reason).trim().length === 0) {
    return res.status(400).json({ success: false, code: 'REASON_REQUIRED', message: 'A reason is required for Manager rejection.' });
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [reqRows] = await connection.query(
      `SELECT rcr.request_id, rcr.reservation_id, rcr.request_type, rcr.request_status,
              rcr.requires_financial_approval,
              rcr.requested_by_customer_id, r.customer_id
       FROM dbo.ReservationChangeRequests rcr WITH (UPDLOCK, ROWLOCK)
       JOIN dbo.Reservations r ON rcr.reservation_id = r.reservation_id
       WHERE rcr.request_id = ?`,
      [requestId]
    );

    if (reqRows.length === 0) {
      await connection.rollback(); connection.release();
      return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Request not found.' });
    }

    const rcr = reqRows[0];
    if (rcr.request_status !== 'PendingManagerApproval' && !(rcr.request_status === 'Pending' && rcr.requires_financial_approval)) {
      await connection.rollback(); connection.release();
      return res.status(409).json({ success: false, code: 'WRONG_STATE', message: `Request is in status '${rcr.request_status}', cannot reject.` });
    }
    const refund = await queueRejectedUpgradeRefund(connection, { reservationId: rcr.reservation_id, requestId, managerId });

    await connection.query(
      `UPDATE dbo.Reservations
       SET pending_changes_json = NULL,
           request_type = NULL,
           rejected_at = SYSDATETIME(),
           rejected_by = ?,
           updated_at = SYSDATETIME()
       WHERE reservation_id = ?`,
      [managerId, rcr.reservation_id]
    );

    await connection.query(
      `UPDATE dbo.ReservationChangeRequests
       SET request_status = N'ManagerRejected', resolved_by_manager_id = ?,
           manager_reason = ?, resolved_at = SYSDATETIME()
       WHERE request_id = ?`,
      [managerId, reason, requestId]
    );

    await connection.query(
      `INSERT INTO dbo.AuditLogs
         (user_id, action_name, target_table, target_id, old_value_json, new_value_json, ip_address, created_at)
       VALUES (?, N'MANAGER_REJECTED_CHANGE_REQUEST', N'ReservationChangeRequests', ?, NULL, ?, ?, SYSDATETIME())`,
      [managerId, requestId, JSON.stringify({ request_type: rcr.request_type, reason, refund }), req.ip || null]
    );

    await connection.commit();
    connection.release();

    // Fire-and-forget: notify customer of rejection via Socket & Email
    try {
      const io = (await import('../socket.js')).getIO();
      if (io && rcr.customer_id) {
        io.to(userRoom(rcr.customer_id)).emit('reservation:request_resolved', {
          reservation_id: rcr.reservation_id,
          request_id: requestId,
          request_type: rcr.request_type,
          reason,
          decision: 'ManagerRejected',
          timestamp: new Date().toISOString(),
        });
      }
      if (io) {
        io.to('room:manager').emit('reservation:request_resolved', {
          reservation_id: rcr.reservation_id,
          request_id: requestId,
          decision: 'ManagerRejected',
        });
      }

      // Send rejection email to customer
      const [cusRows] = await pool.query(
        `SELECT COALESCE(ua.email, r.contact_email) AS recipient_email,
                COALESCE(ua.full_name, r.contact_name, N'Guest') AS recipient_name
         FROM dbo.Reservations r
         LEFT JOIN dbo.UserAccounts ua ON ua.user_id = r.customer_id
         WHERE r.reservation_id = ?`,
        [rcr.reservation_id]
      );
      if (cusRows.length > 0 && cusRows[0].recipient_email) {
        sendEditRejectedEmail({
          toEmail: cusRows[0].recipient_email,
          customerName: cusRows[0].recipient_name,
          reservationId: rcr.reservation_id,
          rejectReason: reason || "The requested changes could not be accommodated at this time.",
        }).catch((e) => console.error("[manager/reject] Email error:", e?.message));
      }
    } catch { /* ignore */ }

    return res.json({ success: true, message: 'Change request rejected.', refund });
  } catch (err) {
    try { await connection.rollback(); } catch { /* ignore */ }
    connection.release();
    console.error('[POST /manager/reservation-requests/:id/reject] Error:', err);
    return res.status(500).json({ success: false, message: 'Could not reject change request.' });
  }
}
router.post('/reservation-requests/:id/reject', requireManagerOrAdmin, rejectReservationRequest);

router.patch('/reservations/:id/resolve-cancel', requireManagerOrAdmin, async (req, res) => {
  const reservationId = Number(req.params.id);
  const { decision } = req.body ?? {};
  if (!Number.isSafeInteger(reservationId) || reservationId < 1 || !['process', 'reject'].includes(decision)) {
    return res.status(400).json({ success: false, message: 'Invalid cancellation decision.' });
  }
  const [[request]] = await pool.query(`
    SELECT TOP 1 request_id FROM dbo.ReservationChangeRequests
    WHERE reservation_id=? AND LOWER(request_type)=N'cancel' AND request_status IN (N'Pending',N'PendingManagerApproval')
    ORDER BY request_id DESC;`, [reservationId]);
  if (!request) return res.status(409).json({ success: false, message: 'No pending cancellation request.' });
  req.changeRequestId = request.request_id;
  req.body.reason = String(req.body.reason || (decision === 'process' ? 'Cancellation approved' : 'Cancellation declined')).trim();
  return decision === 'process' ? approveReservationRequest(req, res) : rejectReservationRequest(req, res);
});

const paymentReviewActions = "N'RESERVATION_DEPOSIT_REVIEW', N'PAYOS_ORDER_PAYMENT_REVIEW', N'ORDER_TRANSFER_REVIEW'";

router.get('/payment-reviews', requireManagerOrAdmin, async (_req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT TOP (100) CONVERT(varchar(20), a.audit_log_id) AS audit_log_id, a.target_table, a.target_id, a.created_at,
        JSON_VALUE(a.new_value_json, '$.order_code') AS order_code,
        COALESCE(JSON_VALUE(a.new_value_json, '$.transaction_ref'), JSON_VALUE(a.new_value_json, '$.reference')) AS transaction_ref,
        JSON_VALUE(a.new_value_json, '$.amount') AS amount, JSON_VALUE(a.new_value_json, '$.reason') AS reason,
        JSON_VALUE(a.new_value_json, '$.paid_at') AS paid_at
      FROM dbo.AuditLogs a
      WHERE a.action_name IN (${paymentReviewActions})
        AND NOT EXISTS (SELECT 1 FROM dbo.AuditLogs resolved
          WHERE resolved.action_name=N'PAYMENT_REVIEW_RESOLVED' AND resolved.target_table=N'AuditLogs'
            AND JSON_VALUE(resolved.new_value_json, '$.review_id')=CONVERT(varchar(20), a.audit_log_id))
      ORDER BY a.audit_log_id;`);
    res.json({success:true, data:rows});
  } catch (error) {
    console.error('[payment reviews]', error.message);
    res.status(500).json({success:false, message:'Could not load payment reviews.'});
  }
});

router.post('/payment-reviews/:id/resolve', requireManagerOrAdmin, async (req, res) => {
  const id = req.params.id;
  const bankReference = String(req.body?.bank_reference ?? '').trim();
  const note = String(req.body?.note ?? '').trim();
  if (!/^[1-9]\d{0,17}$/.test(id) || bankReference.length < 4 || bankReference.length > 100
      || note.length < 4 || note.length > 500) {
    return res.status(400).json({success:false, message:'A valid bank reference and reconciliation note are required.'});
  }
  try {
    const details = JSON.stringify({review_id:id, bank_reference:bankReference, note, resolution:'refund_sent'});
    const [[result]] = await pool.query(`
      SET XACT_ABORT ON;
      BEGIN TRANSACTION;
      DECLARE @id bigint = CONVERT(bigint, ?);
      DECLARE @details nvarchar(max) = ?;
      DECLARE @ok bit = 0;
      IF EXISTS (SELECT 1 FROM dbo.AuditLogs WITH (UPDLOCK, HOLDLOCK)
                 WHERE audit_log_id=@id AND action_name IN (${paymentReviewActions}))
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM dbo.AuditLogs WHERE action_name=N'PAYMENT_REVIEW_RESOLVED'
              AND target_table=N'AuditLogs' AND JSON_VALUE(new_value_json, '$.review_id')=CONVERT(varchar(20), @id))
          INSERT dbo.AuditLogs (user_id, action_name, target_table, new_value_json)
          VALUES (?, N'PAYMENT_REVIEW_RESOLVED', N'AuditLogs', @details);
        SET @ok = 1;
      END
      COMMIT;
      SELECT @ok AS resolved;`, [id, details, req.user.user_id]);
    if (!result.resolved) return res.status(404).json({success:false, message:'Payment review not found.'});
    res.json({success:true});
  } catch (error) {
    console.error('[resolve payment review]', error.message);
    res.status(500).json({success:false, message:'Could not resolve payment review.'});
  }
});

router.get('/deposit-refunds', requireManagerOrAdmin, async (_req, res) => {
  const [rows] = await pool.query(`
    SELECT p.payment_id,p.reservation_id,p.amount_paid,p.payment_status,p.created_at,p.paid_at,
      r.order_code,r.contact_name,
      CASE WHEN p.transaction_ref LIKE N'REFUND-PENDING:UPGRADE:%' THEN N'Upgrade' ELSE N'Deposit' END AS refund_kind
    FROM dbo.Payments p JOIN dbo.Reservations r ON r.reservation_id=p.reservation_id
    WHERE p.order_id IS NULL AND p.payment_status=N'Pending' AND p.transaction_ref LIKE N'REFUND-PENDING:%'
    ORDER BY p.created_at,p.payment_id;`);
  return res.json({ success: true, data: rows });
});

router.post('/deposit-refunds/:id/confirm', requireManagerOrAdmin, async (req, res) => {
  const paymentId = Number(req.params.id);
  if (!Number.isSafeInteger(paymentId) || paymentId < 1) return res.status(400).json({ success: false, message: 'Invalid refund.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const payment = await confirmDepositRefund({ connection, paymentId, managerId: req.user.user_id, bankReference: req.body?.bank_reference });
    await connection.commit();
    if (payment) emitRefundNotification(payment);
    return res.json({ success: true, status: 'Refunded' });
  } catch (err) {
    await connection.rollback();
    if (!err.status) console.error('[confirm deposit refund]', err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : 'Could not confirm deposit refund.' });
  } finally {
    connection.release();
  }
});

export default router;
