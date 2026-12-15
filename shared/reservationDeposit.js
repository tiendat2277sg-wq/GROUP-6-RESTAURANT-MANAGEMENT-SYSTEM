export const BASE_TABLE_FEE = 20_000;
export const DEPOSIT_HOLD_MINUTES = 15; // unpaid reservation: pay within 15 minutes
export const TABLE_HOLD_MINUTES = 15; // booked table is held 15 minutes after the reservation time (fixed)
export const MAX_ONLINE_RESERVATION_GUESTS = 10;

export function calculateReservationDeposit(tableDeposit, foodSubtotal, foodDiscount = 0) {
  const foodNet = Math.max(0, foodSubtotal - foodDiscount);
  const foodDeposit = Math.round(foodNet * 0.3);
  return { depositAmount: tableDeposit + foodDeposit, remainingFood: foodNet - foodDeposit, foodNet };
}

const DEPOSIT_BY_AREA = new Map([
  ["omakase area", 50_000],
  ["premium area", 100_000],
  ["private room", 100_000],
  ["vip lounge", 200_000],
]);

export function getAreaDeposit(areaName) {
  return DEPOSIT_BY_AREA.get(String(areaName || "").trim().toLowerCase()) ?? BASE_TABLE_FEE;
}
