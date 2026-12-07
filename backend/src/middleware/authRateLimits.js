import { createRateLimiter } from "./rateLimit.js";

const TEN_MIN = 10 * 60 * 1000;
const identity = (req) => {
  const b = req.body || {};
  const who = String(b.email || b.emailOrUsername || b.identifier || "").trim().toLowerCase();
  return `${req.ip}|${who}`;
};
const skip = () =>
  process.env.RATE_LIMIT_DISABLED === "true" || process.env.LOCAL_ONLY === "true" || process.env.NODE_ENV === "test";

// Failures only: a user who logs in correctly is never throttled; brute-forcing is.
const loginLimiter = createRateLimiter({ name: "login", windowMs: TEN_MIN, max: 10, countOn: "failure", keyFn: identity, skip,
  message: "Too many failed sign-in attempts. Please wait a few minutes and try again." });
const otpVerifyLimiter = createRateLimiter({ name: "otp-verify", windowMs: TEN_MIN, max: 15, countOn: "failure", keyFn: identity, skip,
  message: "Too many incorrect codes. Please wait a few minutes and try again." });
const otpSendLimiter = createRateLimiter({ name: "otp-send", windowMs: TEN_MIN, max: 8, keyFn: identity, skip,
  message: "Too many code requests. Please wait a few minutes and try again." });
const accountLimiter = createRateLimiter({ name: "account", windowMs: TEN_MIN, max: 30, countOn: "failure", skip });

/** Picks the limiter for an auth-related POST path (relative to /api), or null. */
export function selectAuthLimiter(path = "") {
  const p = String(path).toLowerCase();
  if (/(^|\/)(login|first-login-reset|complete-sign-in)$/.test(p)) return loginLimiter;
  if (/verify-otp$/.test(p)) return otpVerifyLimiter;
  if (/(request-otp|resend-otp)$/.test(p)) return otpSendLimiter;
  if (/(^|\/)(register|google|google-register|change-password)$|forgot-password\/reset$/.test(p)) return accountLimiter;
  return null;
}

/** Express middleware: mount with app.use("/api", authRateLimits) AFTER express.json(). */
export function authRateLimits(req, res, next) {
  if (req.method !== "POST") return next();
  const limiter = selectAuthLimiter(req.path);
  return limiter ? limiter(req, res, next) : next();
}

export const __limiters = { loginLimiter, otpVerifyLimiter, otpSendLimiter, accountLimiter };
