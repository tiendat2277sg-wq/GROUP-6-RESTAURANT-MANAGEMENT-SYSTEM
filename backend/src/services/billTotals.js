export function roundMoney(value) {
  return Math.round(Number(value) * 100) / 100;
}

export async function getServiceChargePercent(executor) {
  const [rows] = await executor.query(
    "SELECT TOP 1 setting_value FROM dbo.RestaurantSettings WHERE setting_key=N'service_charge'"
  );
  const pct = Number(rows[0]?.setting_value);
  return Number.isFinite(pct) && pct >= 0 ? pct : 5;
}

export function computeBillTotals(subtotal, serviceChargePercent, discountAmount = 0, overtimeFee = 0) {
  const safeSubtotal = roundMoney(subtotal);
  const serviceCharge = roundMoney(safeSubtotal * serviceChargePercent / 100);
  const discount = roundMoney(Math.min(Math.max(0, discountAmount), safeSubtotal + serviceCharge));
  const overtime = roundMoney(Math.max(0, Number(overtimeFee) || 0));
  return {
    subtotal:safeSubtotal, service_charge_percent:serviceChargePercent,
    service_charge:serviceCharge, discount_amount:discount,
    overtime_fee:overtime,
    total_amount:roundMoney(Math.max(0, safeSubtotal + serviceCharge - discount) + overtime)
  };
}

// Omakase overtime penalty: 20% of the whole bill once the guest stays past the end of the seating.
export const OMAKASE_OVERTIME_PERCENT = 20;
export const OMAKASE_OVERTIME_GRACE_MIN = 0;

/** Totals for a table bill, adding the Omakase overtime penalty when it applies. */
export async function computeTotalsWithOvertime(executor, reservationId, subtotal, serviceChargePercent, discountAmount = 0) {
  const base = computeBillTotals(subtotal, serviceChargePercent, discountAmount);
  const id = Number(reservationId);
  if (!Number.isFinite(id) || id <= 0) return { ...base, overtime_minutes: 0, overtime_percent: OMAKASE_OVERTIME_PERCENT };

  const [rows] = await executor.query(
    `SELECT TOP 1
        ISNULL(r.deposit_amount, 0) AS deposit_amount,
        ISNULL(r.final_total, 0) AS final_total,
        DATEDIFF(minute, r.reservation_end_at, SYSDATETIME()) AS over_minutes,
        r.reservation_status,
        a.area_name
     FROM dbo.Reservations r
     LEFT JOIN dbo.RestaurantAreas a ON a.area_id = r.preferred_area_id
     WHERE r.reservation_id = ?;`,
    [id]
  );
  const info = rows[0];
  const isOmakase = info && /omakase/i.test(String(info.area_name || ""));
  const overMinutes = Number(info?.over_minutes) || 0;
  if (!isOmakase || overMinutes <= OMAKASE_OVERTIME_GRACE_MIN) {
    return { ...base, overtime_minutes: 0, overtime_percent: OMAKASE_OVERTIME_PERCENT };
  }
  const wholeBill = base.total_amount + Number(info.deposit_amount) + Number(info.final_total);
  const fee = roundMoney(wholeBill * OMAKASE_OVERTIME_PERCENT / 100);
  return {
    ...computeBillTotals(subtotal, serviceChargePercent, discountAmount, fee),
    overtime_minutes: overMinutes,
    overtime_percent: OMAKASE_OVERTIME_PERCENT,
  };
}
