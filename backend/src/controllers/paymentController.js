import { consumePromoCode } from '../services/reservationPromoQuota.js';
import { issuePaidGiftCard } from './giftCardController.js';
import sql from '../sql-driver.js';
import { getRawPool } from '../db.js';
import { getIO } from '../socket.js';
import { sendReservationInvoiceEmail, sendCheckoutReceiptEmail } from '../email.js';
import { DEPOSIT_HOLD_EXPIRED_SQL, RESERVATION_STATUS } from '../constants/reservationStatus.js';
import { getAreaDeposit } from '../utils/areaDepositConfig.js';
import { handlePostCheckoutSuccess } from '../services/checkoutHelper.js';
import { notifyStaffNewCustomerAction, notifyCustomerStaffAction } from '../services/notificationService.js';
import { closeOccupancySession, countOtherUnpaidBills, lockPaymentParty, releaseTableGroupForPayment } from '../services/tableReleaseService.js';
import { closeQrSessionsForCheckout } from '../services/qrSessionCleanupService.js';
import { orderOutstanding, paidSplitsSql } from '../services/orderPaymentBalance.js';

async function lockOrderParty(transaction, orderId) {
  const { recordset: [party] } = await transaction.request().input('id', sql.Int, orderId)
    .query('SELECT table_id,reservation_id FROM dbo.Orders WHERE order_id=@id;');
  if (party) await lockPaymentParty(transaction, party.table_id, party.reservation_id);
}


/**
 * Handles incoming webhooks from SePay
 * Endpoint: POST /sepay-webhook (via paymentRoutes)
 */
export const handleSepayWebhook = async (req, res) => {
  try {
    // 1. Security Authentication: Validate Authorization header
    const authHeader = req.headers.authorization;
    const expectedKey = process.env.SEPAY_API_KEY;

    if (!authHeader || authHeader !== expectedKey) {
      console.warn('[SePay Webhook] Unauthorized access attempt.');
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    return processBankTransfer(req, res);
  } catch (error) {
    console.error('[SePay authentication]', error.message);
    return res.status(500).json({success:false,message:'Payment processing failed'});
  }
};

async function recordTransferForReview(transaction, target, data) {
  const isReservation = target.order_id == null;
  const targetId = isReservation ? target.reservation_id : target.order_id;
  const action = isReservation ? 'RESERVATION_DEPOSIT_REVIEW' : 'ORDER_TRANSFER_REVIEW';
  const targetTable = isReservation ? 'Reservations' : 'Orders';
  await transaction.request()
    .input('targetId', sql.Int, targetId)
    .input('targetTable', sql.NVarChar(50), targetTable)
    .input('action', sql.NVarChar(80), action)
    .input('reference', sql.NVarChar(120), data.reference)
    .input('details', sql.NVarChar(sql.MAX), JSON.stringify({
      transaction_ref: data.reference, amount: data.amount, reason: data.reason,
      order_code: target.order_code, expected_amount: data.expectedAmount, paid_at: data.paidAt ?? null,
    }))
    .query(`
      INSERT dbo.AuditLogs (action_name, target_table, target_id, new_value_json)
      SELECT @action, @targetTable, @targetId, @details
      WHERE NOT EXISTS (
        SELECT 1 FROM dbo.AuditLogs
        WHERE action_name=@action AND target_table=@targetTable AND target_id=@targetId
          AND JSON_VALUE(new_value_json, '$.transaction_ref')=@reference
      );
    `);
}

export const processBankTransfer = async (req, res) => {
  try {
    // 2. Payload Processing
    const { transferAmount, content, referenceCode, transferType } = req.body;

    // Ignore if not an inward transaction
    if (transferType !== 'in') {
      return res.status(200).json({ success: true, message: 'Ignored non-inward transaction' });
    }

    if (!content) {
      return res.status(200).json({ success: true, message: 'Webhook received, but no content provided' });
    }

    const customCode=String(content).match(/\b(?:GFT|UPG)[0-9A-F]{24}\b/i)?.[0]?.toUpperCase();
    if (!customCode && /(?:GFT|UPG)/i.test(content)) return res.status(400).json({message:'Invalid payment code.'});
    // Extract Order or Reservation ID. Examples: "ORD1234", "DH1234", "RES123", "FUKU123456" (legacy "PHURAI123456" still accepted).
    let match = content.match(/(FUKU|PHURAI|RES|DH|ORD)(\d+)/i);
    if (!match && !customCode) {
      // Fallback to simple number match if no prefix, assuming it's an order
      const numMatch = content.match(/\d+/);
      if (!numMatch) {
        console.warn(`[SePay Webhook] No order ID found in content: ${content}`);
        return res.status(200).json({ success: true, message: 'Webhook received, but no valid code found' });
      }
      match = ['DH' + numMatch[0], 'DH', numMatch[0]];
    }

    if (!referenceCode || String(referenceCode).length>120 || !Number.isFinite(Number(transferAmount)) || Number(transferAmount) <= 0) {
      return res.status(400).json({success:false,message:"Invalid transfer amount or reference."});
    }
    const prefix = match?.[1]?.toUpperCase();
    const targetId = parseInt(match?.[2], 10);

    const pool = await getRawPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      if (prefix === 'DH' || prefix === 'ORD') await lockOrderParty(transaction, targetId);
      const duplicate = await transaction.request().input('reference', sql.NVarChar(255), String(referenceCode))
        .query("SELECT TOP 1 payment_id FROM dbo.Payments WITH (UPDLOCK,HOLDLOCK) WHERE transaction_ref=@reference");
      if (duplicate.recordset.length) {
        await transaction.rollback();
        return res.json({success:true,message:"Transfer already recorded."});
      }
      const seen=await transaction.request().input('reference',sql.NVarChar(120),String(referenceCode)).query(
        'SELECT code FROM dbo.CustomerPaymentIntents WITH (UPDLOCK,HOLDLOCK) WHERE transfer_ref=@reference');
      if (seen.recordset.length) {
        await transaction.rollback();
        return res.json({success:true,message:'Transfer already recorded.'});
      }
      if (customCode) {
        if (req.body.accountNumber && String(req.body.accountNumber)!==String(req.receivingAccount || process.env.SEPAY_ACCOUNT_NO)) {
          await transaction.rollback();
          return res.status(409).json({message:'Unexpected receiving account.'});
        }
        const intent=(await transaction.request().input('code',sql.VarChar(32),customCode)
          .query('SELECT * FROM dbo.CustomerPaymentIntents WITH (UPDLOCK,HOLDLOCK) WHERE code=@code')).recordset[0];
        if (!intent || intent.transfer_ref || Number(transferAmount)!==intent.amount) {
          await transaction.rollback();
          return res.status(409).json({message:'Payment does not match an unpaid purchase.'});
        }
        const gift=intent.reservation_id===null ? await issuePaidGiftCard(transaction,intent.amount) : null;
        await transaction.request().input('reference',sql.NVarChar(120),String(referenceCode)).input('gift',sql.VarChar(40),gift)
          .input('code',sql.VarChar(32),customCode).query('UPDATE dbo.CustomerPaymentIntents SET transfer_ref=@reference,gift_code=@gift WHERE code=@code');
        await transaction.commit();
        return res.json({success:true});
      }
      if (prefix === 'FUKU' || prefix === 'PHURAI' || prefix === 'RES') {
        // --- RESERVATION PAYMENT LOGIC ---
        // Look up using order_code instead of reservation_id since we generated a unique FUKUxxxxxx code.
        const actualOrderCode = content.match(/(FUKU|PHURAI|RES)\d+/i)?.[0]?.toUpperCase();
        if (!actualOrderCode) {
          await transaction.rollback();
          return res.status(200).json({ success: true, message: 'Webhook received, but no valid order code found' });
        }

        const resResult = await transaction.request()
          .input('orderCode', sql.VarChar(50), actualOrderCode)
          .input('expectedId', sql.Int, req.verifiedPayosReservationId ?? null)
          .query(`SELECT reservation_id, reservation_status, final_total, deposit_amount, preorder_json, customer_id, order_code, applied_promo_code, applied_promotion_id, preferred_area_id,
                         CASE WHEN ${DEPOSIT_HOLD_EXPIRED_SQL} THEN 1 ELSE 0 END AS hold_expired
                  FROM dbo.Reservations r WITH (UPDLOCK, ROWLOCK) WHERE order_code = @orderCode
                    AND (@expectedId IS NULL OR reservation_id=@expectedId)`);

        if (resResult.recordset.length === 0) {
          await transaction.rollback();
          console.warn(`[SePay Webhook] Reservation with code ${actualOrderCode} not found`);
          return res.status(200).json({ success: true, message: 'Webhook received, but reservation not found' });
        }

        if (resResult.recordset.length !== 1) {
          await transaction.rollback();
          return res.status(409).json({ success: false, code: 'AMBIGUOUS_BOOKING_CODE', message: 'Booking code requires manual reconciliation.' });
        }

        const reservation = resResult.recordset[0];
        const expectedAmount = Number(reservation.deposit_amount);
        const receivedAmount = Number(transferAmount);
        const alreadyPaidStatuses = ['Await Check-in', 'Completed', 'Dining'];
        const closed = reservation.hold_expired || !['Awaiting Deposit', 'Pending Request'].includes(reservation.reservation_status);
        const insufficient = expectedAmount <= 0 || receivedAmount + 0.009 < expectedAmount;
        const stalePayos = req.verifiedPayosReservationId != null && Math.round(expectedAmount) !== receivedAmount;
        if (closed || insufficient || stalePayos) {
          const reason = closed
            ? (alreadyPaidStatuses.includes(reservation.reservation_status) ? 'additional_transfer' : 'hold_closed')
            : stalePayos ? 'deposit_amount_changed' : 'insufficient_amount';
          await recordTransferForReview(transaction, reservation, {
            reference: String(referenceCode), amount: receivedAmount, expectedAmount, reason, paidAt: req.verifiedPayosTransactionTime,
          });
          await transaction.commit();
          return res.status(409).json({
            success: false,
            code: 'DEPOSIT_REVIEW_REQUIRED',
            message: 'This deposit requires manual reconciliation.',
          });
        }

        let promoCodeId;
        if (reservation.applied_promo_code && !reservation.applied_promotion_id) {
          const {recordset: [promo]} = await transaction.request()
            .input('promoCode', sql.NVarChar(50), reservation.applied_promo_code)
            .query('SELECT promo_code_id FROM dbo.PromoCodes WHERE promo_code = @promoCode');
          if (!promo || !await consumePromoCode(transaction, promo.promo_code_id, true)) {
            await recordTransferForReview(transaction, reservation, {
              reference: String(referenceCode), amount: receivedAmount, expectedAmount,
              paidAt: req.verifiedPayosTransactionTime, reason: 'voucher_quota_exhausted',
            });
            await transaction.commit();
            return res.status(409).json({success:false, code:'DEPOSIT_REVIEW_REQUIRED',
              message:'This deposit requires manual reconciliation.'});
          }
          promoCodeId = promo.promo_code_id;
        }

        // a. Update reservation to 'Await Check-in' (the canonical paid/awaiting-check-in state)
        await transaction.request()
          .input('resId', sql.Int, reservation.reservation_id)
          .input('resStatus', sql.VarChar, 'Await Check-in')
          .query(`
            UPDATE dbo.Reservations 
            SET reservation_status = @resStatus,
                confirmed_at = COALESCE(confirmed_at, SYSDATETIME()), updated_at = SYSDATETIME()
            WHERE reservation_id = @resId
          `);

        // a2. Update table status to 'Reserved'
        const tableUpdateResult = await transaction.request()
          .input('resId', sql.Int, reservation.reservation_id)
          .input('tableStatus', sql.VarChar, 'Reserved')
          .query(`
            UPDATE dbo.RestaurantTables
            SET table_status = @tableStatus, updated_at = SYSDATETIME()
            WHERE table_id IN (
              SELECT table_id FROM dbo.ReservationTables WHERE reservation_id = @resId
            ) AND table_status = 'Available'
          `);

        if (tableUpdateResult.rowsAffected[0] === 0) {
          await transaction.request()
            .input('actionName', sql.VarChar, 'SYSTEM_TABLE_STATUS_CONFLICT')
            .input('targetTable', sql.VarChar, 'Reservations')
            .input('targetId', sql.Int, reservation.reservation_id)
            .input('newValue', sql.VarChar, JSON.stringify({ error: 'Table no longer Available when payment arrived' }))
            .query(`
              INSERT INTO dbo.AuditLogs (action_name, target_table, target_id, new_value_json, created_at)
              VALUES (@actionName, @targetTable, @targetId, @newValue, SYSDATETIME())
            `);

          const io = getIO();
          if (io) {
            io.to('room:manager').emit('table:status_conflict', {
              reservationId: reservation.reservation_id,
              orderCode: reservation.order_code
            });
          }
        }

        // b. Insert into dbo.Payments
        // NOTE: dbo.Payments has a DB trigger — bare OUTPUT...without INTO is forbidden.
        // Use DECLARE @tbl + OUTPUT INTO @tbl pattern, then SELECT from it.
        const paymentResult = await transaction.request()
          .input('resId', sql.Int, reservation.reservation_id)
          .input('paymentMethodId', sql.TinyInt, req.paymentMethodId || 3)
          .input('amountPaid', sql.Decimal(12, 2), transferAmount)
          .input('paymentStatus', sql.VarChar, 'Completed')
          .input('transactionRef', sql.VarChar, referenceCode)
          .query(`
            DECLARE @PaymentOutput TABLE (payment_id INT);
            INSERT INTO dbo.Payments (
              reservation_id, payment_method_id, amount_paid, payment_status, transaction_ref, paid_at, created_at, updated_at
            )
            OUTPUT INSERTED.payment_id INTO @PaymentOutput
            VALUES (
              @resId, @paymentMethodId, @amountPaid, @paymentStatus, @transactionRef, SYSDATETIME(), SYSDATETIME(), SYSDATETIME()
            );
            SELECT TOP 1 payment_id FROM @PaymentOutput;
          `);

        const paymentId = paymentResult.recordset[0].payment_id;

        // b2. Atomic PromoCode Redemption
        if (promoCodeId) {
          const reservedAreas = await transaction.request()
            .input('resId', sql.Int, reservation.reservation_id)
            .query(`SELECT COALESCE(a.area_name, pa.area_name) AS area_name
                    FROM dbo.Reservations r
                    LEFT JOIN dbo.ReservationTables rt ON rt.reservation_id = r.reservation_id
                    LEFT JOIN dbo.RestaurantTables t ON t.table_id = rt.table_id
                    LEFT JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
                    LEFT JOIN dbo.RestaurantAreas pa ON pa.area_id = r.preferred_area_id
                    WHERE r.reservation_id = @resId`);
          const baseDeposit = reservedAreas.recordset.reduce((sum, row) => sum + getAreaDeposit(row.area_name), 0);
          const poQuery = await transaction.request()
            .input('resId', sql.Int, reservation.reservation_id)
            .query('SELECT SUM(quantity * unit_price) AS preorder_total FROM dbo.PreorderItems WHERE reservation_id = @resId');
          const preorderTotal = Number(poQuery.recordset[0]?.preorder_total || 0);
          const net_total = Number(reservation.deposit_amount) + Number(reservation.final_total);
          const calculatedDiscount = Math.max(0, preorderTotal - (net_total - baseDeposit));

          // Insert redemption record
          await transaction.request()
            .input('pcId', sql.Int, promoCodeId)
            .input('pId', sql.Int, paymentId)
            .input('cId', sql.Int, reservation.customer_id || null)
            .input('discount', sql.Decimal(12, 2), calculatedDiscount)
            .query(`
                INSERT INTO dbo.PromotionRedemptions (promo_code_id, payment_id, customer_id, discount_amount, redeemed_at)
                VALUES (@pcId, @pId, @cId, @discount, SYSDATETIME())
              `);
        }

        // d. Insert into dbo.AuditLogs
        await transaction.request()
          .input('actionName', sql.VarChar, 'AUTOMATED_PAYMENT_SUCCESS')
          .input('targetTable', sql.VarChar, 'Reservations')
          .input('targetId', sql.Int, reservation.reservation_id)
          .input('newValue', sql.VarChar, JSON.stringify({ reservation_status: RESERVATION_STATUS.AWAIT_CHECK_IN, transactionRef: referenceCode }))
          .query(`
            INSERT INTO dbo.AuditLogs (action_name, target_table, target_id, new_value_json, created_at)
            VALUES (@actionName, @targetTable, @targetId, @newValue, SYSDATETIME())
          `);

        // Emit socket event — frontend listens for these to advance to success step
        const io = getIO();
        if (io) {
          io.emit('RESERVATION_PAYMENT_SUCCESS', {
            reservationId: reservation.reservation_id,
            reservation_id: reservation.reservation_id,
            orderCode: reservation.order_code,
            status: 'Await Check-in',
            flashCompletePaid: true
          });
          io.emit('RESERVATION_STATUS_CHANGED', {
            id: reservation.reservation_id,
            reservationId: reservation.reservation_id,
            reservation_id: reservation.reservation_id,
            status: 'Await Check-in'
          });
        }

        await transaction.commit();
        console.log(`[SePay Webhook] Reservation ${actualOrderCode} payment successful. Ref: ${referenceCode}`);

        // f. Award Loyalty Points + send notification (fire-and-forget, outside transaction)
        if (reservation.customer_id) {
          try {
            const rawPoolLoyalty = await getRawPool();
            const pointsToAward = Math.max(10, Math.floor(Number(transferAmount) / 1000));
            await rawPoolLoyalty.request()
              .input('customerId', sql.Int, reservation.customer_id)
              .input('resId', sql.Int, reservation.reservation_id)
              .input('points', sql.Int, pointsToAward)
              .query(`
                INSERT INTO dbo.LoyaltyTransactions
                  (customer_id, points, transaction_type, reference_type, reference_id, description, created_at)
                VALUES
                  (@customerId, @points, N'Earn', N'Reservation', @resId,
                   N'Loyalty points earned for reservation deposit payment', SYSDATETIME());

                UPDATE dbo.CustomerProfiles
                  SET loyalty_points = (SELECT ISNULL(SUM(points), 0) FROM dbo.LoyaltyTransactions WHERE customer_id = @customerId),
                      updated_at = SYSDATETIME()
                WHERE user_id = @customerId;

                INSERT INTO dbo.AuditLogs
                  (action_name, target_table, target_id, new_value_json, created_at)
                VALUES (
                  N'LOYALTY_POINTS_EARNED',
                  N'LoyaltyTransactions',
                  @resId,
                  CAST(
                    N'{"type":"Reservation","points":' + CAST(@points AS NVARCHAR) +
                    N',"reservation_id":' + CAST(@resId AS NVARCHAR) + N'}'
                  AS NVARCHAR(MAX)),
                  SYSDATETIME()
                );
              `);

            await notifyCustomerStaffAction({
              customerId: reservation.customer_id,
              notificationType: 'Payment Receipt',
              title: 'Reservation Deposit Confirmed 🍽️',
              message: `Your deposit of ${Number(transferAmount).toLocaleString('vi-VN')}₫ for Reservation #${reservation.reservation_id} was received! You earned +${pointsToAward} loyalty points.`,
              payload: { reservationId: reservation.reservation_id }
            });
          } catch (loyaltyErr) {
            console.error('[SePay Webhook] Failed to award loyalty points or send notification:', loyaltyErr);
          }
        }

        // e. Send invoice email outside transaction (fire-and-forget)
        try {
          const rawPool = await getRawPool();
          const emailQuery = await rawPool.request()
            .input('resId', sql.Int, reservation.reservation_id)
            .query(`
              SELECT 
                r.contact_email, r.contact_name, r.contact_phone, 
                r.reservation_start_at, r.guest_count, r.deposit_amount, r.final_total, r.created_at,
                (SELECT STRING_AGG(t.table_number, ', ') FROM dbo.ReservationTables rt JOIN dbo.RestaurantTables t ON rt.table_id = t.table_id WHERE rt.reservation_id = r.reservation_id) AS table_names,
                (SELECT TOP 1 a.area_name FROM dbo.ReservationTables rt JOIN dbo.RestaurantTables t ON rt.table_id = t.table_id JOIN dbo.RestaurantAreas a ON t.area_id = a.area_id WHERE rt.reservation_id = r.reservation_id) AS area_name
              FROM dbo.Reservations r 
              WHERE r.reservation_id = @resId
            `);

          const resInfo = emailQuery.recordset[0];
          if (resInfo && resInfo.contact_email) {
            let finalPreorderItems = [];
            const poQuery = await rawPool.request()
              .input('resId', sql.Int, reservation.reservation_id)
              .query('SELECT pi.quantity, pi.unit_price, d.dish_name FROM dbo.PreorderItems pi JOIN dbo.Dishes d ON pi.dish_id = d.dish_id WHERE pi.reservation_id = @resId');
            finalPreorderItems = poQuery.recordset.map(r => ({
              name: r.dish_name,
              qty: r.quantity,
              price: r.unit_price
            }));

            await sendReservationInvoiceEmail({
              to: resInfo.contact_email,
              paymentId: paymentId,
              reservation: {
                reservation_id: reservation.reservation_id,
                contact_name: resInfo.contact_name,
                contact_phone: resInfo.contact_phone,
                contact_email: resInfo.contact_email,
                reservation_start_at: resInfo.reservation_start_at,
                date: resInfo.reservation_start_at ? resInfo.reservation_start_at.toLocaleDateString("vi-VN") : '',
                time: resInfo.reservation_start_at ? `${String(resInfo.reservation_start_at.getHours()).padStart(2, '0')}:${String(resInfo.reservation_start_at.getMinutes()).padStart(2, '0')}` : '',
                guest_count: resInfo.guest_count,
                deposit_amount: resInfo.deposit_amount,
                final_total: resInfo.final_total,
                created_at: resInfo.created_at,
                table_names: resInfo.table_names,
                area_name: resInfo.area_name
              },
              preorderItems: finalPreorderItems,
              totalAmount: transferAmount
            });
          }
        } catch (emailErr) {
          console.error('[SePay Webhook] Failed to send invoice email:', emailErr);
        }

      } else {
        // --- ORDER PAYMENT LOGIC (DH) ---
        const orderId = targetId;
        const orderResult = await transaction.request()
          .input('orderId', sql.Int, orderId)
          .query('SELECT order_id, order_status, total_amount, amount_paid, table_id, qr_session_id, reservation_id FROM dbo.Orders WITH (UPDLOCK, ROWLOCK) WHERE order_id = @orderId');

        if (orderResult.recordset.length === 0) {
          await transaction.rollback();
          console.warn(`[SePay Webhook] Order ${orderId} not found`);
          return res.status(200).json({ success: true, message: 'Webhook received, but order not found' });
        }

        const order = orderResult.recordset[0];

        if (order.order_status === 'Paid') {
          await transaction.rollback();
          if (req.verifiedOnlineRounding) {
            return res.status(409).json({ success:false, code:'ORDER_ALREADY_PAID', message:'Order is already paid.' });
          }
          return res.status(200).json({ success: true, message: 'Webhook received, order is already Paid' });
        }
        if (order.order_status === 'Cancelled') {
          await transaction.rollback();
          return res.status(409).json({success:false,code:'ORDER_CLOSED',message:'Order is cancelled.'});
        }

        const receivedAmount = Number(transferAmount) || 0;
        const { recordset: [splitBalance] } = await transaction.request()
          .input('id', sql.Int, orderId).query(paidSplitsSql);
        const paidSplits = Number(splitBalance.paid);
        let outstandingAmount = orderOutstanding(order, paidSplits);

        // Set only by the verified VNPAY adapter, never from request body.
        // Recheck under the order lock; permit only a sub-dong currency rounding.
        if (req.verifiedOnlineRounding || req.vnpayRounding) {
          const rounding = req.verifiedOnlineRounding || req.vnpayRounding;
          if (Math.round(outstandingAmount*100)!==rounding.expectedOutstandingCents ||
              receivedAmount!==rounding.paymentAmount || !Number.isInteger(receivedAmount) ||
              Math.abs(outstandingAmount-receivedAmount)>=1) {
            await transaction.rollback();
            return res.status(409).json({success:false,code:'BILL_AMOUNT_CHANGED',message:'Bill amount changed.'});
          }
          if (outstandingAmount!==receivedAmount) {
            await transaction.request().input('id',sql.Int,orderId)
              .input('total',sql.Decimal(12,2),Number(order.amount_paid || 0)+paidSplits+receivedAmount)
              .query('UPDATE dbo.Orders SET total_amount=@total WHERE order_id=@id');
          }
          outstandingAmount=receivedAmount;
        }

        if (receivedAmount + 0.009 < outstandingAmount) {
          await recordTransferForReview(transaction, order, {
            reference: String(referenceCode), amount: receivedAmount,
            expectedAmount: outstandingAmount, reason: 'insufficient_amount',
          });
          await transaction.commit();
          return res.json({ success: true, code: 'ORDER_TRANSFER_REVIEW_REQUIRED', message: 'Transfer requires manual reconciliation.' });
        }

        // Update the order status and amount paid
        await transaction.request()
          .input('orderId', sql.Int, orderId)
          .input('orderStatus', sql.VarChar, 'Paid')
          .input('amountPaid', sql.Decimal(12, 2), transferAmount)
          .input('paidSplits', sql.Decimal(12, 2), paidSplits)
          .query(`
            UPDATE dbo.Orders 
            SET order_status = @orderStatus, 
                amount_paid = amount_paid + @paidSplits + @amountPaid,
                updated_at = SYSDATETIME()
            WHERE order_id = @orderId
          `);

        const releaseParty = !(await countOtherUnpaidBills(transaction, { orderId, tableId:order.table_id, reservationId:order.reservation_id }));
        const releasedTableIds = releaseParty ? await releaseTableGroupForPayment({
          transaction,
          tableId: order.table_id,
          reservationId: order.reservation_id,
        }) : [];

        // 1b. Close the active TableOccupancySession (fire-and-forget within transaction)
        if (releaseParty && order.table_id) {
          try {
            await closeOccupancySession({
              transaction,
              tableId: order.table_id,
              reservationId: order.reservation_id,
              releaseTrigger: 'OnlinePayment',
              releasedByStaffId: null,
            });
          } catch (sessionErr) {
            // Non-fatal: session may not exist for legacy orders
            console.warn('[SePay Webhook] closeOccupancySession failed (non-fatal):', sessionErr.message);
          }
        }

        // 2. Clear every active table-ordering session for this completed bill.
        // A reservation may have more than one QR scan/browser session.
        const closedQrSessionIds = releaseParty ? await closeQrSessionsForCheckout({
          transaction,
          tableId: order.table_id,
          reservationId: order.reservation_id,
        }) : [];

        // 3. & 4. Update Reservation to Completed & Insert Timeline
        if (releaseParty && order.reservation_id) {
          await transaction.request()
            .input('resId', sql.Int, order.reservation_id)
            .query(`
              UPDATE dbo.Reservations
              SET reservation_status = N'Completed',
                  updated_at = SYSDATETIME()
              WHERE reservation_id = @resId AND reservation_status IN (N'Dining', N'Pending Payment')
            `);

          await transaction.request()
            .input('resId', sql.Int, order.reservation_id)
            .query(`
              INSERT INTO dbo.ReservationTimelines (reservation_id, event_type, performed_by, notes, created_at)
              VALUES (@resId, N'PAYMENT_COMPLETED', NULL, N'Payment completed', SYSDATETIME())
            `);
        }

        // Record the payment
        await transaction.request()
          .input('orderId', sql.Int, orderId)
          .input('reservationId', sql.Int, order.reservation_id || null)
          .input('paymentMethodId', sql.TinyInt, req.paymentMethodId || 3)
          .input('amountPaid', sql.Decimal(12, 2), transferAmount)
          .input('paymentStatus', sql.VarChar, 'Completed')
          .input('transactionRef', sql.VarChar, referenceCode)
          .query(`
            INSERT INTO dbo.Payments (
              order_id, reservation_id, payment_method_id, amount_paid, payment_status, transaction_ref, paid_at, created_at, updated_at
            ) VALUES (
              @orderId, @reservationId, @paymentMethodId, @amountPaid, @paymentStatus, @transactionRef, SYSDATETIME(), SYSDATETIME(), SYSDATETIME()
            )
          `);

        // Audit Log
        await transaction.request()
          .input('actionName', sql.VarChar, 'ONLINE_PAYMENT_RELEASE')
          .input('targetTable', sql.VarChar, 'Orders')
          .input('targetId', sql.Int, orderId)
          .input('oldValue', sql.VarChar, JSON.stringify({ table_status: 'Occupied' }))
          .input('newValue', sql.VarChar, JSON.stringify({
            table_status: releaseParty ? 'Cleaning' : 'Occupied',
            order_status: 'Paid',
            transactionRef: referenceCode,
            releaseTrigger: 'OnlinePayment',
            actor: 'System - SePay Webhook'
          }))
          .query(`
            INSERT INTO dbo.AuditLogs (action_name, target_table, target_id, old_value_json, new_value_json, created_at)
            VALUES (@actionName, @targetTable, @targetId, @oldValue, @newValue, SYSDATETIME())
          `);

        await transaction.commit();
        console.log(`[SePay Webhook] Order ${orderId} marked as Paid successfully. Ref: ${referenceCode}`);

        // Send email receipt
        try {
          await handlePostCheckoutSuccess(orderId, transferAmount);
        } catch (receiptErr) {
          console.error('[SePay Webhook] Failed to process post-checkout success tasks:', receiptErr);
        }

        const io = getIO();
        if (io) {
          const payload = {
            orderId,
            order_id: orderId,
            status: 'Paid',
            table_id: order.table_id,
            session_id: order.qr_session_id ?? null,
            amount_paid: receivedAmount,
            reservation_id: order.reservation_id ?? null,
            table_ids: releasedTableIds,
          };
          io.emit('PAYMENT_STATUS_CHANGED', payload);
          io.emit('QR_SESSION_PAYMENT_COMPLETED', payload);
          io.to("room:kitchen").emit("kds:clear_order", { orderId: orderId });
          for (const tableId of releasedTableIds) {
            io.to("room:staff").to("room:manager").emit("table:status_changed", { tableId, status: 'Cleaning', reservation_id: order.reservation_id ?? null });
          }
          if (releaseParty && order.reservation_id) {
            io.to('room:staff').to('room:manager').emit('reservation:status_changed', {
              reservation_id: order.reservation_id,
              id: order.reservation_id,
              status: 'Completed',
              new_status: 'Completed'
            });
            io.to('room:staff').emit('reservation:checkout_ready', { reservation_id: order.reservation_id });
          }
          if (order.qr_session_id) {
            io.to(`session_${order.qr_session_id}`).emit('PAYMENT_STATUS_CHANGED', payload);
            io.to(`session_${order.qr_session_id}`).emit('QR_SESSION_PAYMENT_COMPLETED', payload);
            if (releaseParty) io.to(`session_${order.qr_session_id}`).emit('table:status_changed', { tableId: order.table_id, status: 'Cleaning', table_status: 'Cleaning' });
          }
          for (const sessionId of closedQrSessionIds) {
            io.to(`session_${sessionId}`).emit('TABLE_SESSION_CLEARED', {
              session_id: sessionId,
              table_id: order.table_id,
              reason: 'payment_completed',
            });
          }
        }
      }

      // 4. Response
      return res.status(200).json({ success: true, message: 'Webhook received and processed' });

    } catch (dbError) {
      await transaction.rollback();
      throw dbError;
    }

  } catch (error) {
    console.error('[SePay Webhook] Error processing webhook:', error);
    // Important: return 500 so SePay will retry
    return res.status(500).json({
      success: false,
      message: 'Internal Server Error',
      ...(process.env.NODE_ENV === 'production' ? {} : { error: error.message }),
    });
  }
};

/**
 * Customer requests to pay by cash on delivery
 * POST /api/payments/cash-on-delivery
 */
export const requestCashOnDelivery = async (req, res) => {
  try {
    const { orderId } = req.body;
    if (!orderId) {
      return res.status(400).json({ success: false, message: 'Order ID is required' });
    }

    const pool = await getRawPool();
    const result = await pool.request()
      .input('orderId', sql.Int, orderId)
      .query(`
        SELECT o.order_id, o.table_id, o.total_amount, o.reservation_id, t.table_number 
        FROM dbo.Orders o
        LEFT JOIN dbo.RestaurantTables t ON o.table_id = t.table_id
        WHERE o.order_id = @orderId
      `);

    if (result.recordset.length === 0) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const order = result.recordset[0];

    const billed = await pool.request()
      .input('orderId', sql.Int, orderId)
      .query(`
        DECLARE @billedOut TABLE (order_id int);
        UPDATE dbo.Orders 
        SET order_status = 'Billed' 
        OUTPUT inserted.order_id INTO @billedOut
        WHERE order_id = @orderId AND order_status NOT IN ('Paid','Cancelled');
        SELECT order_id FROM @billedOut;
      `);

    if (!billed.recordset.length) return res.status(409).json({message:"Order is closed."});

    // 1. Insert DB notifications for all staff/managers and emit NEW_CUSTOMER_ACTION
    await notifyStaffNewCustomerAction({
      actionType: 'cash_payment',
      title: 'Cash Payment Requested',
      message: `Table ${order.table_number || 'N/A'} requested Cash on Delivery payment of ${Number(order.total_amount).toLocaleString('vi-VN')}₫.`,
      payload: {
        orderId: order.order_id,
        tableId: order.table_id,
        tableNumber: order.table_number,
        amount: order.total_amount,
        reservationId: order.reservation_id
      }
    });

    // 2. Also emit custom socket events for immediate page warnings
    const io = getIO();
    if (io) {
      io.to('room:staff').to('room:manager').emit('payment:cash_pending', {
        orderId: order.order_id,
        tableId: order.table_id,
        tableNumber: order.table_number,
        amount: order.total_amount,
        reservationId: order.reservation_id
      });
    }

    return res.json({ success: true, message: 'Staff notified' });
  } catch (error) {
    console.error('requestCashOnDelivery Error:', error);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

/**
 * Staff confirms a cash payment
 * POST /api/payments/staff-confirm-cash
 */
export const confirmCashPaymentStaff = async (req, res) => {
  try {
    const orderId = Number(req.body?.orderId);
    
    if (!Number.isSafeInteger(orderId) || orderId < 1 || orderId > 2147483647) {
      return res.status(400).json({ success: false, message: 'Order ID is required' });
    }

    const pool = await getRawPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      await lockOrderParty(transaction, orderId);
      const orderRes = await transaction.request()
        .input('orderId', sql.Int, orderId)
        .query('SELECT total_amount, amount_paid, order_status, reservation_id, table_id, qr_session_id FROM dbo.Orders WITH (UPDLOCK, ROWLOCK) WHERE order_id = @orderId');

      if (orderRes.recordset.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ success: false, message: 'Order not found' });
      }

      const order = orderRes.recordset[0];

      if (['Paid', 'Cancelled'].includes(order.order_status)) {
        await transaction.rollback();
        return res.status(409).json({ success: false, message: 'This order is closed or has an existing payment.' });
      }

      const { recordset: [splits] } = await transaction.request().input('id',sql.Int,orderId).query(paidSplitsSql);
      const cashReceived = orderOutstanding(order, splits.paid);
      const effectiveTableId = Number(order.table_id);
      const releaseParty = !(await countOtherUnpaidBills(transaction, { orderId, tableId:effectiveTableId, reservationId:order.reservation_id }));

      // Only the cash collected now creates a new payment record.
      if (cashReceived > 0) {
        const pmRes = await transaction.request()
          .query(`SELECT payment_method_id FROM dbo.PaymentMethods WHERE method_name = N'Cash'`);
        const paymentMethodId = pmRes.recordset.length > 0 ? pmRes.recordset[0].payment_method_id : 1;

        await transaction.request()
          .input('orderId', sql.Int, orderId)
          .input('resId', sql.Int, order.reservation_id || null)
          .input('pmId', sql.TinyInt, paymentMethodId)
          .input('amountPaid', sql.Decimal(12, 2), cashReceived)
          .input('staffId', sql.Int, req.user?.user_id || req.user?.id || null)
          .query(`
            INSERT INTO dbo.Payments (order_id, reservation_id, payment_method_id, amount_paid, change_given, payment_status, processed_by_staff_id, paid_at, created_at, updated_at)
            VALUES (@orderId, @resId, @pmId, @amountPaid, 0, N'Completed', @staffId, SYSDATETIME(), SYSDATETIME(), SYSDATETIME())
          `);
      }

      // Update Order status
      await transaction.request()
        .input('orderId', sql.Int, orderId)
        .input('amountPaid', sql.Decimal(12, 2), order.total_amount)
        .query(`
          UPDATE dbo.Orders 
          SET order_status = 'Paid', amount_paid = @amountPaid
          WHERE order_id = @orderId
        `);

      let releasedTableIds = [];
      if (releaseParty && effectiveTableId) {
        releasedTableIds = await releaseTableGroupForPayment({
          transaction,
          tableId: effectiveTableId,
          reservationId: order.reservation_id,
        });

        await closeOccupancySession({
          transaction,
          tableId: effectiveTableId,
          reservationId: order.reservation_id,
          releaseTrigger: 'StaffCashConfirm',
          releasedByStaffId: req.user?.user_id || req.user?.id || null,
        });
      }

      const closedQrSessionIds = releaseParty && effectiveTableId
        ? await closeQrSessionsForCheckout({
          transaction,
          tableId: effectiveTableId,
          reservationId: order.reservation_id,
        })
        : [];

      let completedReservation = false;
      if (releaseParty && order.reservation_id) {
        const result = await transaction.request()
          .input('resId', sql.Int, order.reservation_id)
          .query(`
            UPDATE dbo.Reservations 
            SET reservation_status = N'Completed', checked_out_at = SYSDATETIME(), updated_at = SYSDATETIME()
            WHERE reservation_id = @resId AND reservation_status IN (N'Dining', N'Pending Payment')
          `);
        completedReservation = result.rowsAffected[0] > 0;
      }

      // Insert into AuditLogs with STAFF_CASH_CONFIRM_RELEASE action
      const staffName = req.user?.name || req.user?.full_name || 'Staff Member';
      const staffUserId = req.user?.user_id || req.user?.id || null;
      await transaction.request()
        .input('userId',    sql.Int,             staffUserId)
        .input('actionName',sql.NVarChar(100),   releasedTableIds.length ? 'STAFF_CASH_CONFIRM_RELEASE' : 'PAYMENT_CONFIRMED')
        .input('targetTable',sql.NVarChar(128),  'Orders')
        .input('targetId',  sql.Int,             orderId)
        .input('oldValue',  sql.NVarChar(sql.MAX), JSON.stringify({ table_status: 'Occupied' }))
        .input('newVal',    sql.NVarChar(sql.MAX), JSON.stringify({
          table_status: releasedTableIds.length ? 'Cleaning' : 'Occupied',
          staffId: staffUserId,
          staffName,
          amountPaid: cashReceived,
          method: 'Cash on Delivery',
          tableId: effectiveTableId,
          releaseTrigger: 'StaffCashConfirm',
          actor: `Staff - ${staffName} (ID: ${staffUserId})`
        }))
        .query(`
          INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, old_value_json, new_value_json, created_at)
          VALUES (@userId, @actionName, @targetTable, @targetId, @oldValue, @newVal, SYSDATETIME())
        `);
      await transaction.commit();

      try {
        await handlePostCheckoutSuccess(orderId, cashReceived);
      } catch (receiptErr) {
        console.error('[confirmCashPaymentStaff] Failed to process post-checkout success tasks:', receiptErr);
      }

      const io = getIO();
      if (io) {
        io.emit('payment:confirmed', { orderId });
        for (const tableId of releasedTableIds) {
          io.to("room:staff").to("room:manager").emit("table:status_changed", { tableId, status: 'Cleaning', table_status: 'Cleaning', reservation_id: order.reservation_id ?? null });
        }
        for (const sessionId of closedQrSessionIds) {
          io.to(`session_${sessionId}`).emit("TABLE_SESSION_CLEARED", {
            session_id: sessionId,
            table_id: effectiveTableId,
            reason: 'payment_completed',
          });
        }
        if (completedReservation) {
          io.to('room:staff').to('room:manager').emit('reservation:status_changed', {
            reservation_id: order.reservation_id,
            id: order.reservation_id,
            status: 'Completed',
            new_status: 'Completed'
          });
        }
      }

      return res.json({ success: true, message: 'Payment confirmed', table_released: releasedTableIds.length > 0,
        table_ids: releasedTableIds, amount_paid: cashReceived });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('confirmCashPaymentStaff Error:', error);
    return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Server error' });
  }
};
