import { getCleaningFeePercent, VAT_PERCENT } from '../utils/areaDepositConfig.js';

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

export async function getVatPercent(executor) {
  try {
    const [rows] = await executor.query(
      "SELECT TOP 1 setting_value FROM dbo.RestaurantSettings WHERE setting_key=N'vat_percent'"
    );
    const pct = Number(rows[0]?.setting_value);
    return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : VAT_PERCENT;
  } catch { return VAT_PERCENT; }
}

// Cleaning fee is a % of the bill that depends on the area (see areaDepositConfig.js); VAT applies to every table.
export function computeBillTotals(subtotal, cleaningPercent, discountAmount = 0, overtimeFee = 0, vatPercent = VAT_PERCENT) {
  const cleaningPct = Number(cleaningPercent) || 0;
  const safeSubtotal = roundMoney(subtotal);
  const cleaningFee = roundMoney(safeSubtotal * cleaningPct / 100);
  const discount = roundMoney(Math.min(Math.max(0, discountAmount), safeSubtotal + cleaningFee));
  const overtime = roundMoney(Math.max(0, Number(overtimeFee) || 0));
  const taxable = Math.max(0, safeSubtotal + cleaningFee - discount) + overtime; // overtime penalty is VATable too
  const vat = roundMoney(taxable * vatPercent / 100);
  return {
    subtotal:safeSubtotal,
    cleaning_fee_percent:cleaningPct, cleaning_fee:cleaningFee,
    vat_percent:vatPercent, vat_amount:vat,
    // service_charge keeps the legacy column/field: cleaning fee + VAT
    service_charge_percent:cleaningPct,
    service_charge:roundMoney(cleaningFee + vat), discount_amount:discount,
    overtime_fee:overtime,
    total_amount:roundMoney(taxable + vat)
  };
}

// Dining time is not limited, so there is no overtime penalty (kept at 0 so every bill stays unchanged).
export const OMAKASE_OVERTIME_PERCENT = 0;
export const OMAKASE_OVERTIME_GRACE_MIN = 0;

/** Totals for a table bill: area cleaning fee + 8% VAT, plus the Omakase overtime penalty when it applies. */
export async function computeTotalsWithOvertime(executor, reservationId, subtotal, serviceChargePercent, discountAmount = 0) {
  const id = Number(reservationId);
  if (!Number.isFinite(id) || id <= 0) {
    return { ...computeBillTotals(subtotal, 0, discountAmount, 0, await getVatPercent(executor)), overtime_minutes: 0, overtime_percent: OMAKASE_OVERTIME_PERCENT };
  }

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
  const cleaningPercent = getCleaningFeePercent(info?.area_name);
  const vatPercent = await getVatPercent(executor);
  const base = computeBillTotals(subtotal, cleaningPercent, discountAmount, 0, vatPercent);
  const isOmakase = OMAKASE_OVERTIME_PERCENT > 0 && info && /omakase/i.test(String(info.area_name || ""));
  const overMinutes = Number(info?.over_minutes) || 0;
  if (!isOmakase || overMinutes <= OMAKASE_OVERTIME_GRACE_MIN) {
    return { ...base, overtime_minutes: 0, overtime_percent: OMAKASE_OVERTIME_PERCENT };
  }
  const wholeBill = base.total_amount + Number(info.deposit_amount) + Number(info.final_total);
  const fee = roundMoney(wholeBill * OMAKASE_OVERTIME_PERCENT / 100);
  return {
    ...computeBillTotals(subtotal, cleaningPercent, discountAmount, fee, vatPercent),
    overtime_minutes: overMinutes,
    overtime_percent: OMAKASE_OVERTIME_PERCENT,
  };
}
