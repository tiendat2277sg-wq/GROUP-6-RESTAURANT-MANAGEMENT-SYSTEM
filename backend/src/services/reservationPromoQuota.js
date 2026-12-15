import sql from '../sql-driver.js';
import { DEPOSIT_HOLD_EXPIRED_SQL } from '../constants/reservationStatus.js';

const availableForNewUse = `pc.times_used + (
  SELECT COUNT(*) FROM dbo.Reservations r
  WHERE r.applied_promo_code = pc.promo_code AND r.applied_promotion_id IS NULL
    AND r.reservation_status = N'Awaiting Deposit' AND NOT (${DEPOSIT_HOLD_EXPIRED_SQL})
) < pc.usage_limit`;

// Call inside the same transaction that attaches the code to the reservation.
export async function canHoldPromoCode(executor, code) {
  const result = await executor.request().input('code', sql.NVarChar(50), code).query(`
    SELECT pc.promo_code_id FROM dbo.PromoCodes pc WITH (UPDLOCK, HOLDLOCK)
    WHERE pc.promo_code = @code AND pc.is_active = 1 AND ${availableForNewUse};
  `);
  return result.recordset.length === 1;
}

// Explains why canHoldPromoCode() said no: an unknown/inactive code is "invalid",
// only an existing active code that ran out of uses is "no remaining uses".
export async function promoUnavailableMessage(executor, code) {
  const result = await executor.request().input('code', sql.NVarChar(50), code).query(`
    SELECT TOP 1 pc.is_active FROM dbo.PromoCodes pc WHERE pc.promo_code = @code;
  `);
  if (result.recordset.length === 0 || !result.recordset[0].is_active) {
    return 'This promo code is invalid or no longer active.';
  }
  return 'This promo code has no remaining uses.';
}

export async function consumePromoCode(executor, promoCodeId, isReservationPayment = false) {
  const {rowsAffected} = await executor.request().input('id', sql.Int, promoCodeId).query(`
    UPDATE pc SET times_used = times_used + 1, updated_at = SYSDATETIME()
    FROM dbo.PromoCodes pc
    WHERE pc.promo_code_id = @id
      AND ${isReservationPayment ? 'pc.times_used < pc.usage_limit' : availableForNewUse};
  `);
  return rowsAffected[0] === 1;
}
