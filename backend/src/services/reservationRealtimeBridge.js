import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { getRawPool } from '../db.js';
import { ensureSocketReady, getIO, userRoom } from '../socket.js';
import { sendEditRequestReceivedEmail, sendEditConfirmedEmail, sendEditRejectedEmail } from '../email.js';
import sql from '../sql-driver.js';

// Temporary server-to-server bridge while the Socket.IO server still runs in Node.
export function mountReservationRealtimeBridge(app) {
  const key = process.env.RESERVATION_REALTIME_KEY;
  if (!key || Buffer.byteLength(key) < 32) return;
  const expected = Buffer.from(key);
  function authorize(req, res, next) {
    const supplied = Buffer.from(req.get('X-Reservation-Realtime-Key') || '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.sendStatus(404);
    next();
  }
  const parse = express.json({limit:'1kb'});
  app.post('/internal/reservations/created', authorize, parse, async (req, res, next) => {
    const id = req.body?.reservation_id;
    if (!Number.isInteger(id) || id < 1 || id > 2147483647) return res.sendStatus(400);
    try {
      const pool = await getRawPool();
      const {recordset: [booking]} = await pool.request().input('id', id).query(`
        SELECT r.reservation_id, r.reservation_status, r.customer_id, r.guest_count,
          r.contact_name AS customer_name,
          CONVERT(varchar(23), DATEADD(hour,-7,r.reservation_start_at),126)+'Z' AS reservation_start_at,
          t.table_id AS preferred_table_id, t.table_number AS preferred_table_number,
          a.area_id AS preferred_area_id, a.area_name AS preferred_area_name
        FROM dbo.Reservations r
        CROSS APPLY (SELECT TOP (1) table_id FROM dbo.ReservationTables WHERE reservation_id=r.reservation_id ORDER BY table_id) rt
        JOIN dbo.RestaurantTables t ON t.table_id=rt.table_id
        JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id
        WHERE r.reservation_id=@id AND r.reservation_status=N'Awaiting Deposit'
          AND EXISTS (SELECT 1 FROM dbo.AuditLogs WHERE target_id=r.reservation_id
              AND target_table=N'Reservations' AND action_name=N'RESERVATION_CREATED');
      `);
      if (!booking) return res.sendStatus(404);
      await ensureSocketReady();
      const io = getIO();
      if (!io) return res.sendStatus(503);
      io.to('room:manager').to('room:staff').emit('reservation:new', {
        ...booking, table_assignment_status: 'Confirmed',
      });
      io.to('staff_room').emit('NEW_CUSTOMER_ACTION', {
        actionType:'reservation_created', title:'New Reservation Created 📅',
        message:`New reservation #${String(id).padStart(6, '0')} created by ${booking.customer_name || 'Guest'}.`,
        sent_at:new Date().toISOString(), reservation_id:id, customer_id:booking.customer_id,
      });
      return res.status(204).end();
    } catch (error) { next(error); }
  });
  app.post('/internal/reservations/edit-requested', authorize, parse, async (req, res, next) => {
    const id = req.body?.request_id;
    if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(400);
    try {
      const pool = await getRawPool();
      const {recordset: [row]} = await pool.request().input('id', id).query(`
        SELECT r.reservation_id,q.request_id,q.request_type,q.reason,
          COALESCE(u.email,r.contact_email,'') AS recipient_email,
          COALESCE(u.full_name,r.contact_name,N'Guest') AS recipient_name
        FROM dbo.ReservationChangeRequests q JOIN dbo.Reservations r ON r.reservation_id=q.reservation_id
        LEFT JOIN dbo.UserAccounts u ON u.user_id=r.customer_id
        WHERE q.request_id=@id AND q.request_status=N'Pending'
          AND q.request_type IN (N'edit',N'TableChange',N'TimeChange',N'PartySizeChange');
      `);
      if (!row) return res.sendStatus(404);
      const reason = JSON.parse(row.reason);
      if (reason.source !== 'customer_portal' || !reason.changes) return res.sendStatus(404);
      const event = {
        reservation_id:row.reservation_id, request_id:row.request_id, request_type:'edit',
        workflow_type:row.request_type, requested_changes:reason.changes,
      };
      const [socket] = await Promise.allSettled([
        (async () => {
          await ensureSocketReady();
          const io = getIO();
          if (!io) throw new Error('Socket.IO unavailable');
          for (const name of ['reservation:edit_requested','reservation:request_pending'])
            io.to('room:staff').to('room:manager').emit(name,event);
          io.to('staff_room').emit('NEW_CUSTOMER_ACTION',{
            actionType:'change_request',title:'New Change Request Submitted 📝',
            message:`Customer ${row.recipient_name || 'Guest'} submitted a change request for reservation #${String(row.reservation_id).padStart(6,'0')}.`,
            sent_at:new Date().toISOString(),reservation_id:row.reservation_id,request_id:row.request_id,request_type:'edit',
          });
        })(),
        sendEditRequestReceivedEmail({
          toEmail:row.recipient_email, customerName:row.recipient_name, reservationId:row.reservation_id,
        }),
      ]);
      return res.status(socket.status === 'fulfilled' ? 204 : 503).end();
    } catch (error) { next(error); }
  });

  // Duyet / tu choi yeu cau sua do C# xu ly (ReservationDecision.cs). C# da commit; o day chi gui email + su kien.
  // Dedupe trong bo nho: cung (request, quyet dinh) chi gui mot lan tren moi instance.
  // Tach 2 tap: email da gui thi lan thu lai (outbox) chi lam lai buoc socket, khong gui email lan nua.
  const emailSeen = new Set();
  const keepRecent = (set) => { if (set.size > 500) set.delete(set.values().next().value); };
  const fmtDt = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} ${d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}`;
  };
  app.post('/internal/reservations/edit-resolved', authorize, express.json({limit:'4kb'}), async (req, res, next) => {
    const { reservation_id: reservationId, request_id: requestId = null, actor, decision } = req.body ?? {};
    const note = String(req.body?.note ?? '').slice(0, 500);
    const source = req.body?.source === 'request' ? 'request' : 'edit';   // 'request' = /manager/reservation-requests/:id/...
    const cancelled = req.body?.cancel === true;
    if (!Number.isSafeInteger(reservationId) || reservationId < 1 || (requestId !== null && (!Number.isSafeInteger(requestId) || requestId < 1))
        || !['staff', 'manager'].includes(actor) || !['confirm', 'reject'].includes(decision)) return res.sendStatus(400);
    try {
      const confirm = decision === 'confirm';
      const status = actor === 'staff' ? (confirm ? 'StaffResolved' : 'Rejected') : (confirm ? 'ManagerApproved' : 'ManagerRejected');
      const pool = await getRawPool();
      const { recordset: [row] } = await pool.request().input('rid', sql.Int, reservationId).input('qid', sql.BigInt, requestId)
        .input('status', sql.NVarChar(40), status).query(`
        SELECT TOP 1 q.request_id, q.request_type, q.reason, q.requested_by_customer_id, q.requested_party_size,
          CONVERT(varchar(19), q.requested_start_at, 126) AS requested_start_at,
          CONVERT(varchar(19), r.reservation_start_at, 126) AS reservation_start_at,
          r.customer_id, r.guest_count, r.contact_phone, r.special_request, r.dining_purpose,
          COALESCE(u.email,r.contact_email,'') AS recipient_email, COALESCE(u.full_name,r.contact_name,N'Guest') AS recipient_name
        FROM dbo.ReservationChangeRequests q JOIN dbo.Reservations r ON r.reservation_id=q.reservation_id
        LEFT JOIN dbo.UserAccounts u ON u.user_id=r.customer_id
        WHERE q.reservation_id=@rid AND (@qid IS NULL OR q.request_id=@qid) AND q.request_status=@status AND q.resolved_at IS NOT NULL
        ORDER BY q.request_id DESC;`);
      if (!row) return res.sendStatus(404);
      const dedupeKey = `${row.request_id}:${status}`;
      const emailDone = emailSeen.has(dedupeKey);

      let changes = {};
      try { changes = JSON.parse(row.reason || '{}')?.changes || {}; } catch { changes = {}; }
      const padded = String(reservationId).padStart(6, '0');
      const message = `Your change request for reservation #${padded} has been ${confirm ? 'approved.' : 'rejected.'}`;
      const customerId = actor === 'staff' ? row.requested_by_customer_id : row.customer_id;

      const socketWork = (async () => {
        await ensureSocketReady();
        const io = getIO();
        if (!io) throw new Error('Socket.IO unavailable');
        if (actor === 'staff') {
          if (customerId) io.to(userRoom(customerId)).emit('reservation:request_resolved', {
            reservation_id: reservationId, request_id: row.request_id, request_type: row.request_type,
            decision: status, message, timestamp: new Date().toISOString(),
          });
          const payload = { reservation_id: reservationId, request_id: row.request_id, decision: status };
          for (const room of ['room:staff', 'room:manager']) {
            io.to(room).emit('reservation:request_resolved', payload);
            io.to(room).emit('table:status_changed', { reservation_id: reservationId });
          }
        } else if (source === 'request') {
          // Giong manager.routes.js: duyet -> chi manager+staff; tu choi -> khach + manager.
          if (confirm) {
            for (const room of ['room:manager', 'room:staff']) io.to(room).emit('reservation:request_resolved', {
              reservation_id: reservationId, request_id: row.request_id, request_type: row.request_type, decision: status,
            });
            io.to('room:manager').to('room:staff').emit('table:status_changed', { reservation_id: reservationId });
          } else {
            const payload = { reservation_id: reservationId, request_id: row.request_id, request_type: row.request_type,
              decision: status, reason: note, timestamp: new Date().toISOString() };
            if (row.customer_id) io.to(userRoom(row.customer_id)).emit('reservation:request_resolved', payload);
            io.to('room:manager').emit('reservation:request_resolved', payload);
          }
        } else if (confirm) {
          io.to('room:manager').to('room:staff').emit('reservation:edit_confirmed', {
            reservation_id: reservationId, reservation_status: cancelled ? 'Cancelled' : 'Await Check-in', has_pending_request: false,
            pending_changes: changes, new_table_ids: Array.isArray(changes.table_ids) ? changes.table_ids.map(Number) : [],
          });
          if (customerId) io.to(userRoom(customerId)).emit('reservation:request_resolved', { reservation_id: reservationId, decision: 'ManagerApproved' });
        } else {
          io.to('room:manager').to('room:staff').emit('reservation:edit_rejected', {
            reservation_id: reservationId, reservation_status: 'Await Check-in', has_pending_request: false, reject_reason: note,
          });
          if (customerId) io.to(userRoom(customerId)).emit('reservation:request_resolved', { reservation_id: reservationId, decision: 'ManagerRejected' });
        }
      })();

      const emailWork = (async () => {
        if (emailDone || !row.recipient_email) return;
        if (confirm && cancelled) return;   // huy: khong gui email "da xac nhan sua" (Node cu gui nham)
        if (!confirm) {
          const start = row.reservation_start_at ? new Date(row.reservation_start_at) : null;
          await sendEditRejectedEmail({
            toEmail: row.recipient_email, customerName: row.recipient_name, reservationId,
            rejectReason: note || (actor === 'staff' ? 'The requested change could not be accommodated.' : 'The requested changes could not be accommodated at this time.'),
            ...(actor === 'manager' ? { currentInfo: {
              'Guest Count': row.guest_count,
              Date: start ? start.toLocaleDateString('vi-VN') : '—',
              Time: start ? start.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) : '—',
              Notes: row.special_request || 'None',
            } } : {}),
          });
          return;
        }
        const { recordset: tables } = await pool.request().input('rid', sql.Int, reservationId).query(`
          SELECT rt.table_number, ra.area_name FROM dbo.ReservationTables rtl
          JOIN dbo.RestaurantTables rt ON rt.table_id=rtl.table_id LEFT JOIN dbo.RestaurantAreas ra ON ra.area_id=rt.area_id
          WHERE rtl.reservation_id=@rid ORDER BY rt.table_id;`);
        await sendEditConfirmedEmail({
          toEmail: row.recipient_email, customerName: row.recipient_name, reservationId,
          updatedDetails: {
            phone: changes.contact_phone || row.contact_phone || 'Not provided',
            time: fmtDt(row.requested_start_at || changes.reservation_start_at || row.reservation_start_at),
            guests: row.requested_party_size ? `${row.requested_party_size} Guests` : `${changes.guest_count || row.guest_count || 1} Guests`,
            area: tables[0]?.area_name || 'Main Dining Area',
            table: tables.length ? tables.map((t) => `#${t.table_number}`).join(', ') : 'Not assigned',
            purpose: changes.dining_purpose || row.dining_purpose || 'Casual Dinner',
            notes: changes.special_request || row.special_request || null,
          },
        });
      })();

      const [socket, email] = await Promise.allSettled([socketWork, emailWork]);
      if (email.status === 'rejected') console.error('[reservation-bridge] decision email failed:', email.reason?.message);
      else { emailSeen.add(dedupeKey); keepRecent(emailSeen); }
      // Socket loi -> 503 de outbox gui lai (email da danh dau thi khong gui lai). Email loi chi ghi log, giong cu.
      return res.status(socket.status === 'fulfilled' ? 204 : 503).end();
    } catch (error) { next(error); }
  });
}
