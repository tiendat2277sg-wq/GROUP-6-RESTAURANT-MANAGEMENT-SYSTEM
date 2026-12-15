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

test("only the start time must be inside service hours; dining time is not limited", async () => {
  const { checkBookingRules } = await import("../src/utils/bookingRules.js");
  const day = new Date(); day.setDate(day.getDate() + 3);
  const at = (h, m = 0) => { const d = new Date(day); d.setHours(h, m, 0, 0); return d; };
  const ok = (start, end) => checkBookingRules({ slotStart: start, slotEnd: end, guestCount: 2, settings: {} });
  assert.equal(ok(at(21, 30), at(23, 45)), null);   // runs past closing: allowed
  assert.equal(ok(at(14, 30), at(16, 30)), null);   // runs into the break: allowed
  assert.match(ok(at(22, 0), at(23, 0)), /must start inside/);
  assert.match(ok(at(15, 30), at(17, 0)), /must start inside/);
});
