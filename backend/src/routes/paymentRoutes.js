import { paymentQrUrl } from '../../../shared/bankTransfer.js';
import { canAccessReservationPayment } from '../utils/reservationPaymentAccess.js';
import { ensurePayosSchema } from '../services/payos.js';
import express from 'express';
import vnpayRoutes from './vnpay.js';
import payosRoutes from './payos.js';
import sql from '../sql-driver.js';
import { requireOrderAccess } from '../middleware/orderAccess.js';
import { resolveUserId } from '../middleware/authMiddleware.js';
import db, { getRawPool } from '../db.js';
import { handleSepayWebhook, requestCashOnDelivery, confirmCashPaymentStaff } from '../controllers/paymentController.js';
import { processCashPayment } from '../controllers/ordersController.js';
import { getIO } from '../socket.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { DEPOSIT_HOLD_EXPIRED_SQL, RESERVATION_DEPOSIT_PAID_SQL } from '../constants/reservationStatus.js';

const router = express.Router();
router.use(vnpayRoutes);
router.use(payosRoutes);

// Webhook endpoint for SePay
router.post('/sepay-webhook', handleSepayWebhook);

// Customer requests to pay by cash
router.post('/cash-on-delivery', resolveUserId, requireOrderAccess, requestCashOnDelivery);

// Staff confirms cash payment
router.post('/staff-confirm-cash', authMiddleware, requireRole(2, 3, 4), confirmCashPaymentStaff);

router.get('/orders/:orderId/status', resolveUserId, requireOrderAccess, (req, res) => {
  res.set('Cache-Control','private, no-store');
  res.json({success:true,data:{status:req.paymentOrder.order_status,totalAmount:Number(req.paymentOrder.total_amount)}});
});

router.post('/orders/:orderId/start-payment', resolveUserId, requireOrderAccess, async (req, res) => {
  const order = req.paymentOrder;
  const connection = await db.getConnection();
  await connection.beginTransaction();
  let changed;
  try {
    const [[current]] = await connection.query(
      "SELECT order_status FROM dbo.Orders WITH (UPDLOCK) WHERE order_id=?", [order.order_id]);
    if (!current || ['Paid','Cancelled'].includes(current.order_status)) {
      await connection.rollback();
      return res.status(409).json({message:'Order is closed.'});
    }
    [changed] = await connection.query(
      `UPDATE dbo.Reservations SET reservation_status=N'Pending Payment',updated_at=SYSDATETIME()
       OUTPUT inserted.reservation_id WHERE reservation_id=? AND reservation_status=N'Dining'`, [order.reservation_id]);
    if (order.reservation_id && !changed.length) {
      const [[reservation]] = await connection.query(
        'SELECT reservation_status FROM dbo.Reservations WHERE reservation_id=?', [order.reservation_id]);
      if (reservation?.reservation_status !== 'Pending Payment') {
        await connection.rollback();
        return res.status(409).json({message:'Reservation is not ready for payment.'});
      }
    }
    if (changed.length) {
      await connection.query(
        `INSERT INTO dbo.ReservationTimelines(reservation_id,event_type,performed_by,notes)
         VALUES(?,N'PAYMENT_PENDING',?,N'Checkout requested')`, [order.reservation_id,req.userId]);
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
  if (changed.length) getIO()?.to('room:staff').to('room:manager').emit('reservation:status_changed',{
    reservation_id:order.reservation_id,id:order.reservation_id,status:'Pending Payment',new_status:'Pending Payment'
  });
  res.json({success:true});
});

// Polling endpoint for reservations
router.get('/reservations/:id/status', resolveUserId, async (req, res) => {
  try {
    const { id } = req.params;
    await ensurePayosSchema();
    const pool = await getRawPool();
    const result = await pool.request()
      .input('resId', sql.Int, parseInt(id, 10))
      .query(`SELECT CASE WHEN ${DEPOSIT_HOLD_EXPIRED_SQL} THEN N'Cancelled' ELSE r.reservation_status END AS reservation_status,
        r.customer_id, r.payos_access_token,
        CASE WHEN ${RESERVATION_DEPOSIT_PAID_SQL} THEN 1 ELSE 0 END AS deposit_paid
        FROM dbo.Reservations r WHERE r.reservation_id = @resId`);
      
    if (!canAccessReservationPayment(req, result.recordset[0])) {
      return res.status(404).json({ success: false, message: 'Reservation not found' });
    }

    res.set('Cache-Control', 'private, no-store');
    return res.json({ success: true, data: { status: result.recordset[0].reservation_status, depositPaid: Boolean(result.recordset[0].deposit_paid) } });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Rehydrates the payment amount from the database. The client never calculates
// a multi-table deposit itself; this is the authoritative amount used in QR.
router.get('/reservations/:id/payment-quote', resolveUserId, async (req, res) => {
  try {
    const reservationId = Number(req.params.id);
    const orderCode = String(req.query.order_code || '').trim();
    if (!Number.isFinite(reservationId) || reservationId <= 0 || !orderCode) {
      return res.status(400).json({ success: false, message: 'reservation id and order code are required.' });
    }

    await ensurePayosSchema();
    const pool = await getRawPool();
    const result = await pool.request()
      .input('reservationId', sql.Int, reservationId)
      .input('orderCode', sql.VarChar(50), orderCode)
      .query(`
        SELECT r.reservation_id, r.order_code, r.reservation_status, r.customer_id, r.payos_access_token,
               CASE WHEN ${DEPOSIT_HOLD_EXPIRED_SQL} THEN 1 ELSE 0 END AS hold_expired,
               r.deposit_amount, r.final_total,
               COUNT(rt.table_id) AS table_count,
               STRING_AGG(t.table_number, N', ') AS table_numbers
        FROM dbo.Reservations r
        LEFT JOIN dbo.ReservationTables rt ON rt.reservation_id = r.reservation_id
        LEFT JOIN dbo.RestaurantTables t ON t.table_id = rt.table_id
        WHERE r.reservation_id = @reservationId AND r.order_code = @orderCode
        GROUP BY r.reservation_id, r.order_code, r.reservation_status, r.created_at, r.customer_id,
                 r.payos_access_token, r.deposit_amount, r.final_total;
      `);
    const quote = result.recordset[0];
    if (!canAccessReservationPayment(req, quote)) {
      return res.status(404).json({ success: false, message: 'Reservation payment was not found.' });
    }
    res.set('Cache-Control', 'private, no-store');
    if (quote.hold_expired || !['Awaiting Deposit', 'Pending Request'].includes(quote.reservation_status)) {
      return res.status(409).json({ success: false, message: 'Reservation no longer accepts a deposit.' });
    }

    const amount = Number(quote.deposit_amount || 0);
    const vietqrUrl = paymentQrUrl(amount, quote.order_code);
    return res.json({
      success: true,
      quote: {
        reservation_id: quote.reservation_id,
        order_code: quote.order_code,
        status: quote.reservation_status,
        table_count: Number(quote.table_count || 0),
        table_numbers: quote.table_numbers || '',
        amount_due: amount,
        remaining_after_deposit: Number(quote.final_total || 0),
        vietqr_url: vietqrUrl,
      },
    });
  } catch (error) {
    console.error('[payment-quote] failed:', error);
    return res.status(500).json({ success: false, message: 'Could not load payment quote.' });
  }
});

/**
 * POST /api/payments/verify-deposit/:reservationId
 * 
 * Called by the payment panel when user clicks "I have paid".
 * Checks if money was actually received by looking at the order_code in DB,
 * then simulates the SePay webhook so the exact same payment confirmation
 * logic fires (DB update + socket emit → polling detects new status).
 * 
 * Only the booking owner or a holder of its payment token can verify a deposit.
 */
router.post('/verify-deposit/:reservationId', resolveUserId, async (req, res) => {
  try {
    const { reservationId } = req.params;
    await ensurePayosSchema();
    const pool = await getRawPool();

    const result = await pool.request()
      .input('resId', sql.Int, parseInt(reservationId, 10))
      .query(`SELECT reservation_status, order_code, deposit_amount, customer_id, payos_access_token,
                     CASE WHEN ${DEPOSIT_HOLD_EXPIRED_SQL} THEN 1 ELSE 0 END AS hold_expired
              FROM dbo.Reservations r WHERE reservation_id = @resId`);

    if (!canAccessReservationPayment(req, result.recordset[0])) {
      return res.status(404).json({ success: false, message: 'Reservation not found' });
    }

    const { reservation_status, order_code, deposit_amount } = result.recordset[0];
    if (result.recordset[0].hold_expired) {
      return res.status(409).json({ success: false, message: "The 15-minute deposit hold has expired." });
    }

    // If already paid/confirmed, return success immediately
    const alreadyPaidStatuses = ['Await Check-in', 'Completed', 'Dining'];
    if (alreadyPaidStatuses.includes(reservation_status)) {
      return res.json({ success: true, already_paid: true, status: reservation_status });
    }

    // Accept these statuses as verifiable
    const verifiableStatuses = ['Awaiting Deposit', 'Pending Request'];
    if (!verifiableStatuses.includes(reservation_status)) {
      return res.status(400).json({ success: false, message: `Cannot verify: reservation is in status "${reservation_status}"` });
    }

    if (!order_code) {
      return res.status(400).json({ success: false, message: 'No order code found for this reservation' });
    }

    // --- REAL VERIFICATION via SePay User API ---
    let payment;
    if (process.env.SEPAY_USER_TOKEN && process.env.SEPAY_API_KEY) {
      try {
        const { checkPaymentReceived } = await import('../services/sePayService.js');
        const { found, reason, transaction } = await checkPaymentReceived(order_code, deposit_amount);

        if (!found) {
          const msg = reason === 'insufficient_amount'
            ? 'Payment received but amount is insufficient. Please transfer the exact amount.'
            : 'Payment not yet received. Please complete the transfer and try again.';
          return res.status(402).json({ success: false, message: msg, reason });
        }

        payment = transaction;
        console.log(`[verify-deposit] REAL payment confirmed via SePay API for ${order_code}:`, transaction?.id);
      } catch (sePayErr) {
        return res.status(503).json({success:false,message:"Payment verification temporarily unavailable."});
      }
    } else {
      return res.status(503).json({success:false,message:"Payment verification unavailable."});
    }

    // Trigger the exact same logic as a real SePay webhook
    if (!payment?.id) return res.status(503).json({success:false,message:"Missing payment reference."});
    req.headers.authorization = process.env.SEPAY_API_KEY;
    req.body = {
      transferAmount: Number(payment.amount_in || payment.transfer_amount),
      content: order_code,
      referenceCode: String(payment.reference_number || payment.id),
      transferType: 'in'
    };

    console.log(`[verify-deposit] Processing payment for reservation ${reservationId}, order_code: ${order_code}, amount: ${deposit_amount}`);
    return handleSepayWebhook(req, res);

  } catch (error) {
    console.error('[verify-deposit] Error:', error);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});


// POST /api/payments/cash — Staff/Manager process a cash payment
router.post('/cash', authMiddleware, requireRole(2, 3, 4), processCashPayment);

export default router;
