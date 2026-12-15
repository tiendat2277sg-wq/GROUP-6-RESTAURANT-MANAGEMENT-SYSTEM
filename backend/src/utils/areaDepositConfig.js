/**
 * Per-area table deposit & cleaning-fee configuration.
 *
 * Deposit per table (regardless of seat count):
 *   Omakase = 50,000 VND per seat, Premium Area / Private Room = 100,000 VND,
 *   VIP Lounge = 200,000 VND, other areas = 20,000 VND.
 * Cleaning fee (% of total bill, applied at checkout):
 *   Premium Area / Private Room = 10%, VIP Lounge = 15%, other areas = 0%.
 * VAT 8% applies to every table.
 */

import { BASE_TABLE_FEE, getAreaDeposit } from "../../../shared/reservationDeposit.js";

export { BASE_TABLE_FEE, getAreaDeposit };
export const VAT_PERCENT = 8;

const AREA_CLEANING_PERCENT = {
  "premium area": 10,
  "private room": 10,
  "vip lounge": 15,
};

const key = (areaName) => String(areaName || "").trim().toLowerCase();

export function getCleaningFeePercent(areaName) {
  return AREA_CLEANING_PERCENT[key(areaName)] || 0;
}

/**
 * Extra amount on top of the base 20,000 table fee (kept for existing callers).
 * @returns {{ surcharge: number, description: string, isLuxury: boolean }}
 */
export function getAreaSurcharge(areaName, capacity) {
  const cleanArea = String(areaName || "").trim();
  const deposit = getAreaDeposit(cleanArea);
  const surcharge = deposit - BASE_TABLE_FEE;
  if (surcharge <= 0) return { surcharge: 0, description: "", isLuxury: false };
  return {
    surcharge,
    description: `${cleanArea} table deposit: ${deposit.toLocaleString("vi-VN")} VND`,
    isLuxury: true,
    areaName: cleanArea,
    capacity: Number(capacity) || 2,
  };
}
