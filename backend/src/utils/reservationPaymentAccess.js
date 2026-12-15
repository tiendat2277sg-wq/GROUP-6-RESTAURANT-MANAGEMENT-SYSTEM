import { timingSafeEqual } from "node:crypto";

export function canAccessReservationPayment(req, reservation) {
  if (!reservation) return false;
  if ([2, 3, 4].includes(req.user?.role_id)) return true;
  if (req.userId && Number(reservation.customer_id) === Number(req.userId)) return true;

  const provided = req.get("X-Reservation-Token") ?? req.body?.accessToken;
  const expected = reservation.payos_access_token;
  const tokenPattern = /^[a-f0-9]{64}$/;
  return typeof provided === "string" && typeof expected === "string"
    && tokenPattern.test(provided) && tokenPattern.test(expected)
    && timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}
