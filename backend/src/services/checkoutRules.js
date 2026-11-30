/**
 * Pure business rules for table checkout (no DB, no Express) so they can be unit-tested.
 * Extracted from staffController.checkoutTablePayment without changing behaviour or
 * error messages.
 */
import { roundMoney } from "./billTotals.js";

/** Validates and normalises the HTTP input of a table checkout. */
export function parseCheckoutInput(tableIdParam, body = {}) {
  const tableId = Number(tableIdParam);
  const paymentMethodId = Number(body?.payment_method_id);
  const amountPaid = Number(body?.amount_paid);

  if (!Number.isFinite(tableId) || tableId <= 0) return { ok: false, status: 400, message: "Invalid table id." };
  if (!Number.isFinite(paymentMethodId) || paymentMethodId <= 0) return { ok: false, status: 400, message: "payment_method_id is required." };
  if (!Number.isFinite(amountPaid) || amountPaid < 0) return { ok: false, status: 400, message: "amount_paid must not be negative." };

  return {
    ok: true,
    tableId,
    paymentMethodId,
    amountPaid,
    requestedPromoCodeId: body?.promo_code_id ? Number(body.promo_code_id) : null,
    transactionRef: String(body?.transaction_ref ?? "").trim() || null,
    customerEmail: body?.customer_email ? String(body.customer_email).trim().toLowerCase() : null,
  };
}

/**
 * Decides whether the cash/transfer amount covers the bill and how much change is due.
 * totalBill = table order total (incl. service charge/overtime) + reservation balance
 *             - amounts already collected through "split by amount" payments.
 */
export function evaluatePayment({ orderTotal = 0, reservationRemaining = 0, paidViaSplits = 0, amountPaid }) {
  const totalBillAmount = Math.max(0, roundMoney(Number(orderTotal) + Number(reservationRemaining) - Number(paidViaSplits)));

  if (totalBillAmount > 0 && amountPaid <= 0) return { ok: false, status: 400, message: "amount_paid must be greater than 0." };
  if (amountPaid + 0.009 < totalBillAmount) return { ok: false, status: 409, message: "Amount paid is less than the bill total." };

  return { ok: true, totalBillAmount, changeGiven: roundMoney(amountPaid - totalBillAmount) };
}
