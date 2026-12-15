import { getIO, userRoom } from "../socket.js";
import sql from "../sql-driver.js";

const PENDING_PREFIX = "REFUND-PENDING:";
const CONFIRMED_PREFIX = "REFUND:";
const UPGRADE_PENDING_PREFIX = "REFUND-PENDING:UPGRADE:";
const UPGRADE_CONFIRMED_PREFIX = "UPGRADE-REFUND:";

export async function queueDepositRefund({ connection, reservationId, requestId, managerId, amount, deposit }) {
  const [[balance]] = await connection.query(`
    SELECT COALESCE(SUM(CASE
      WHEN payment_status=N'Completed' THEN amount_paid-ISNULL(change_given,0)
      WHEN payment_status=N'Refunded' AND COALESCE(transaction_ref,N'') NOT LIKE N'UPGRADE-REFUND:%' THEN -amount_paid
      WHEN payment_status=N'Pending' AND transaction_ref LIKE N'REFUND-PENDING:%' AND transaction_ref NOT LIKE N'REFUND-PENDING:UPGRADE:%' THEN -amount_paid
      ELSE 0 END),0) AS available
    FROM dbo.Payments WITH(UPDLOCK,HOLDLOCK) WHERE reservation_id=? AND order_id IS NULL`, [reservationId]);
  const available = Math.max(0, Number(balance.available));
  const requested = amount == null ? Math.min(Number(deposit) || 0, available) : Number(amount);
  if (!Number.isSafeInteger(requested) || requested < 0 || requested > available) {
    throw Object.assign(new Error("Refund amount must be a whole VND amount within the collected deposit."), { status: 400 });
  }
  if (requested === 0) return null;

  return insertPendingRefund(connection, reservationId, managerId, requested, PENDING_PREFIX + requestId);
}

async function insertPendingRefund(executor, reservationId, managerId, amount, pendingRef) {
  const { recordset: [payment] } = await executor.request()
    .input("reservationId", sql.Int, reservationId).input("managerId", sql.Int, managerId)
    .input("amount", sql.Decimal(12, 2), amount).input("pendingRef", sql.NVarChar(120), pendingRef).query(`
    DECLARE @Queued TABLE(payment_id int);
    INSERT @Queued SELECT payment_id FROM dbo.Payments WITH (UPDLOCK,HOLDLOCK) WHERE transaction_ref=@pendingRef;
    IF NOT EXISTS (SELECT 1 FROM @Queued)
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM dbo.PaymentMethods WITH (UPDLOCK,HOLDLOCK) WHERE method_name=N'Refund')
        INSERT dbo.PaymentMethods(method_name,is_active) VALUES(N'Refund',0);
      INSERT dbo.Payments(reservation_id,payment_method_id,amount_paid,payment_status,transaction_ref,processed_by_staff_id)
      OUTPUT inserted.payment_id INTO @Queued
      SELECT @reservationId,payment_method_id,@amount,N'Pending',@pendingRef,@managerId
      FROM dbo.PaymentMethods WHERE method_name=N'Refund';
    END;
    SELECT payment_id FROM @Queued;`);
  return { payment_id: payment.payment_id, amount, status: "Pending" };
}

export async function queueRejectedUpgradeRefund(executor, { reservationId, requestId = null, managerId }) {
  // Only a verified transfer linked to this rejected request can create a refund.
  const { recordset: [intent] } = await executor.request()
    .input("reservationId", sql.Int, reservationId).input("requestId", sql.BigInt, requestId).query(`
      SELECT TOP 1 i.edit_request_id,i.amount
      FROM dbo.CustomerPaymentIntents i
      JOIN dbo.ReservationChangeRequests rcr ON rcr.request_id=i.edit_request_id
      WHERE i.reservation_id=@reservationId AND rcr.reservation_id=@reservationId
        AND (@requestId IS NULL OR rcr.request_id=@requestId)
        AND rcr.request_status IN (N'Pending',N'PendingManagerApproval')
        AND i.transfer_ref IS NOT NULL AND i.amount>0
      ORDER BY rcr.request_id DESC;`);
  if (!intent) return null;
  return insertPendingRefund(executor, reservationId, managerId, Number(intent.amount), UPGRADE_PENDING_PREFIX + intent.edit_request_id);
}

export async function confirmDepositRefund({ connection, paymentId, managerId, bankReference }) {
  const reference = String(bankReference ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9 ._:/-]{3,99}$/.test(reference)) {
    throw Object.assign(new Error("Enter the reference shown on the completed bank transfer."), { status: 400 });
  }
  const standardRef = CONFIRMED_PREFIX + reference;
  const upgradeRef = UPGRADE_CONFIRMED_PREFIX + reference;
  // Serialize claims to the same transfer reference, including claims on different reservations.
  const [[{ lock_result: lock }]] = await connection.query(`
    DECLARE @result int, @resource nvarchar(255) = ?;
    EXEC @result=sp_getapplock @Resource=@resource, @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=5000;
    SELECT @result AS lock_result;`, [standardRef]);
  if (lock < 0) throw Object.assign(new Error("Refund confirmation is busy. Retry shortly."), { status: 409 });

  const [[payment]] = await connection.query(`
    SELECT p.payment_id,p.reservation_id,p.amount_paid,p.payment_status,p.transaction_ref,r.customer_id,r.reservation_status
    FROM dbo.Payments p WITH (UPDLOCK,ROWLOCK)
    JOIN dbo.Reservations r ON r.reservation_id=p.reservation_id
    WHERE p.payment_id=? AND p.order_id IS NULL
      AND (p.transaction_ref LIKE N'REFUND-PENDING:%' OR p.transaction_ref LIKE N'REFUND:%' OR p.transaction_ref LIKE N'UPGRADE-REFUND:%');`, [paymentId]);
  if (!payment) throw Object.assign(new Error("Refund not found."), { status: 404 });
  const isUpgrade = payment.transaction_ref.startsWith(UPGRADE_PENDING_PREFIX) || payment.transaction_ref.startsWith(UPGRADE_CONFIRMED_PREFIX);
  const transferRef = isUpgrade ? upgradeRef : standardRef;
  if (payment.payment_status === "Refunded" && payment.transaction_ref === transferRef) return null;
  if (payment.payment_status !== "Pending" || (!isUpgrade && payment.reservation_status !== "Cancelled")) {
    throw Object.assign(new Error("This refund is no longer pending."), { status: 409 });
  }
  const [[duplicate]] = await connection.query("SELECT TOP 1 payment_id FROM dbo.Payments WHERE transaction_ref IN (?,?);", [standardRef, upgradeRef]);
  if (duplicate) throw Object.assign(new Error("This bank transfer is already recorded for another refund."), { status: 409 });

  await connection.query(`
    UPDATE dbo.Payments SET payment_status=N'Refunded',transaction_ref=?,processed_by_staff_id=?,
      paid_at=SYSDATETIME(),updated_at=SYSDATETIME() WHERE payment_id=?;
    INSERT dbo.AuditLogs (user_id,action_name,target_table,target_id,new_value_json)
    VALUES (?,?,N'Payments',?,?);`,
    [transferRef, managerId, paymentId, managerId, isUpgrade ? "UPGRADE_REFUNDED" : "DEPOSIT_REFUNDED", paymentId,
      JSON.stringify({ reservation_id: payment.reservation_id, amount: payment.amount_paid, bank_reference: reference })]);
  if (payment.customer_id) {
    await connection.query(`
      INSERT dbo.Notifications(user_id,notification_type,title,message_body,is_read,sent_at)
      VALUES (?,N'Payment Receipt',N'Refund confirmed',?,0,SYSDATETIME());`,
      [payment.customer_id, `Refund of ${Number(payment.amount_paid).toLocaleString("vi-VN")} VND recorded for reservation #${payment.reservation_id}.`]);
  }
  return payment;
}

export function emitRefundNotification({ customer_id, reservation_id, amount_paid }) {
  if (!customer_id) return;
  try {
    getIO()?.to(userRoom(customer_id)).emit("reservation:refund_processed", {
      reservation_id, amount: Number(amount_paid), decision: "Refunded", timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.warn("[refund notification]", error.message);
  }
}
