// Only release a redeemed voucher for a cancelled booking with no collected deposit.
export const releaseUnpaidReservationVouchersSql = `
  UPDATE cp SET status = CASE WHEN cp.expires_at <= SYSDATETIME() THEN N'expired' ELSE N'active' END,
      used_at = NULL, used_in_reservation_id = NULL
  FROM dbo.CustomerPromotions cp
  JOIN dbo.Reservations r ON r.reservation_id = cp.used_in_reservation_id
  WHERE cp.status = N'used' AND cp.used_in_order_id IS NULL
    AND r.reservation_status = N'Cancelled'
    AND NOT EXISTS (
      SELECT 1 FROM dbo.Payments p WHERE p.reservation_id = r.reservation_id
        AND p.order_id IS NULL AND p.payment_status = N'Completed' AND p.amount_paid > 0
    )`;
