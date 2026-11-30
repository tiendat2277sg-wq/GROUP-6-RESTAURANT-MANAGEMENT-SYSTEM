import test from "node:test";
import assert from "node:assert/strict";
import { parseCheckoutInput, evaluatePayment } from "../src/services/checkoutRules.js";

test("parseCheckoutInput validates in the original order", () => {
  assert.deepEqual(parseCheckoutInput("abc", {}), { ok: false, status: 400, message: "Invalid table id." });
  assert.equal(parseCheckoutInput("3", {}).message, "payment_method_id is required.");
  assert.equal(parseCheckoutInput("3", { payment_method_id: 1 }).message, "amount_paid must not be negative.");
  assert.equal(parseCheckoutInput("3", { payment_method_id: 1, amount_paid: -1 }).message, "amount_paid must not be negative.");
  assert.equal(parseCheckoutInput("0", { payment_method_id: 1, amount_paid: 5 }).message, "Invalid table id.");
});

test("parseCheckoutInput normalises optional fields", () => {
  const r = parseCheckoutInput("7", { payment_method_id: "2", amount_paid: "150000", promo_code_id: "9", transaction_ref: "  ", customer_email: "  A@B.com " });
  assert.deepEqual(r, { ok: true, tableId: 7, paymentMethodId: 2, amountPaid: 150000, requestedPromoCodeId: 9, transactionRef: null, customerEmail: "a@b.com" });
});

test("evaluatePayment: exact, change, short, zero bill", () => {
  assert.deepEqual(evaluatePayment({ orderTotal: 100000, amountPaid: 100000 }), { ok: true, totalBillAmount: 100000, changeGiven: 0 });
  assert.equal(evaluatePayment({ orderTotal: 100000, amountPaid: 150000 }).changeGiven, 50000);
  const short = evaluatePayment({ orderTotal: 100000, amountPaid: 99000 });
  assert.equal(short.status, 409);
  assert.equal(evaluatePayment({ orderTotal: 100000, amountPaid: 0 }).status, 400);
  assert.deepEqual(evaluatePayment({ orderTotal: 0, amountPaid: 0 }), { ok: true, totalBillAmount: 0, changeGiven: 0 });
});

test("evaluatePayment credits reservation balance and split payments, never negative", () => {
  assert.equal(evaluatePayment({ orderTotal: 500000, reservationRemaining: 200000, paidViaSplits: 300000, amountPaid: 400000 }).totalBillAmount, 400000);
  assert.equal(evaluatePayment({ orderTotal: 100000, paidViaSplits: 300000, amountPaid: 0 }).totalBillAmount, 0);
  // sub-cent tolerance preserved
  assert.equal(evaluatePayment({ orderTotal: 100000, amountPaid: 99999.995 }).ok, true);
});
