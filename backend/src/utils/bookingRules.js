import { MAX_ONLINE_RESERVATION_GUESTS } from "../../../shared/reservationDeposit.js";

// Shared booking rules for the customer reservation flow.
// Service windows: lunch 10:00-15:00, dinner 17:00-22:00 (15:00-17:00 is the break).
const SERVICE_WINDOWS = [[600, 900], [1020, 1320]];
const PAST_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_ADVANCE_DAYS = 90;

function pad(n) { return String(n).padStart(2, "0"); }
function ymd(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }

/**
 * Returns an error message (string) when the booking breaks a rule, otherwise null.
 * settings: { max_guests, open_time, close_time, closed_days }
 */
export function checkBookingRules({ slotStart, slotEnd, guestCount, settings = {}, now = new Date() }) {
  if (!(slotStart instanceof Date) || Number.isNaN(slotStart.getTime())) return "Valid date and time are required.";
  if (!(slotEnd instanceof Date) || Number.isNaN(slotEnd.getTime()) || slotEnd <= slotStart) return "Reservation end time must be after the start time.";

  const guests = Number(guestCount);
  const configuredMax = Number(settings.max_guests) || MAX_ONLINE_RESERVATION_GUESTS;
  const maxGuests = Math.min(configuredMax, MAX_ONLINE_RESERVATION_GUESTS);
  if (!Number.isInteger(guests) || guests < 1) return "Guest count must be at least 1.";
  if (guests > maxGuests) return `Guest count cannot exceed ${maxGuests}. Please contact us for larger groups.`;

  if (slotStart.getTime() < now.getTime() - PAST_TOLERANCE_MS) return "Reservation must be scheduled in the future.";
  if (slotStart.getTime() > now.getTime() + MAX_ADVANCE_DAYS * 24 * 60 * 60 * 1000) return `Reservations can only be made up to ${MAX_ADVANCE_DAYS} days in advance.`;

  const closed = String(settings.closed_days || "").toLowerCase().split(/[\s,;]+/).filter(Boolean);
  const dayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  if (closed.includes(ymd(slotStart)) || closed.includes(dayNames[slotStart.getDay()])) {
    return "The restaurant is closed on the selected date.";
  }

  const startMin = slotStart.getHours() * 60 + slotStart.getMinutes();
  const sameDay = ymd(slotStart) === ymd(slotEnd);
  const endMin = sameDay ? slotEnd.getHours() * 60 + slotEnd.getMinutes() : 24 * 60 + 1;
  const inside = SERVICE_WINDOWS.some(([from, to]) => startMin >= from && endMin <= to);
  if (!inside) {
    return "FUKU serves 10:00-15:00 and 17:00-22:00. Reservations cannot start after closing, or run into the 15:00-17:00 break or past closing time.";
  }
  return null;
}
