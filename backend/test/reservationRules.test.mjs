import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateReservationDeposit, DEPOSIT_HOLD_MINUTES, getAreaDeposit } from "../../shared/reservationDeposit.js";
import { checkBookingRules } from "../src/utils/bookingRules.js";
import { violationFor } from "../src/utils/areaDishPolicy.js";

test("every selected table or seat has the configured nonzero deposit", () => {
  assert.equal(DEPOSIT_HOLD_MINUTES, 15);
  assert.equal(getAreaDeposit("Standard Area"), 20_000);
  assert.equal(getAreaDeposit("Omakase Area"), 50_000);
  assert.equal(getAreaDeposit("Premium Area"), 100_000);
  assert.equal(getAreaDeposit("Private Room"), 100_000);
  assert.equal(getAreaDeposit("VIP Lounge"), 200_000);
});

test("online bookings are capped at ten even when a larger limit is configured", () => {
  const now = new Date(2026, 11, 9, 9);
  const slotStart = new Date(2026, 11, 10, 11);
  const slotEnd = new Date(2026, 11, 10, 13);
  const base = { slotStart, slotEnd, now, settings: { max_guests: 50 } };
  assert.equal(checkBookingRules({ ...base, guestCount: 10 }), null);
  assert.match(checkBookingRules({ ...base, guestCount: 11 }), /exceed 10/);
});

test("deposit charges the full seat fee and thirty percent of food after discounts", () => {
  assert.deepEqual(calculateReservationDeposit(50_000, 200_000, 50_000), {
    depositAmount: 95_000, remainingFood: 105_000, foodNet: 150_000,
  });
  assert.deepEqual(calculateReservationDeposit(20_000, 10_000, 30_000), {
    depositAmount: 20_000, remainingFood: 0, foodNet: 0,
  });
});

test("Omakase guests can add another Omakase set, drinks, and dessert at the counter", () => {
  const set = { name: "Wakaba Omakase", category: "Chef's Set Menu" };
  assert.equal(violationFor(set, true), null);
  assert.equal(violationFor({ name: "Sencha", category: "Beverages" }, true), null);
  assert.equal(violationFor({ name: "Sorbet", category: "Desserts" }, true), null);
  assert.equal(violationFor({ name: "Sushi Platter", category: "Chef's Set Menu" }, true), "OMAKASE_AREA_RESTRICTED");
  assert.equal(violationFor(set, false), "OMAKASE_ONLY_AT_OMAKASE_AREA");
});
