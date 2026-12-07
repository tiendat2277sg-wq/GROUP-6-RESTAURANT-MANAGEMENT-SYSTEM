import test from "node:test";
import assert from "node:assert/strict";
import { createRateLimiter } from "../src/middleware/rateLimit.js";
import { securityHeaders } from "../src/middleware/securityHeaders.js";
import { toErrorResponse, AppError } from "../src/utils/AppError.js";

function run(mw, req = {}) {
  const res = {
    statusCode: 200, headers: {}, body: null, listeners: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, on(e, f) { this.listeners[e] = f; },
    finish(code) { this.statusCode = code; this.listeners.finish?.(); },
  };
  let nexted = false;
  mw({ ip: "1.1.1.1", ...req }, res, () => { nexted = true; });
  return { res, nexted };
}

test("blocks after max hits within the window, resets afterwards", () => {
  let t = 1000;
  const mw = createRateLimiter({ name: "t", windowMs: 1000, max: 2, now: () => t });
  assert.ok(run(mw).nexted); assert.ok(run(mw).nexted);
  const blocked = run(mw);
  assert.equal(blocked.nexted, false);
  assert.equal(blocked.res.statusCode, 429);
  assert.equal(blocked.res.body.code, "RATE_LIMITED");
  assert.ok(Number(blocked.res.headers["Retry-After"]) >= 1);
  t += 1001;
  assert.ok(run(mw).nexted);
});

test("countOn=failure only counts error responses", () => {
  const mw = createRateLimiter({ windowMs: 60000, max: 2, countOn: "failure" });
  for (let i = 0; i < 5; i++) { const r = run(mw); assert.ok(r.nexted); r.res.finish(200); }
  const a = run(mw); a.res.finish(401);
  const b = run(mw); b.res.finish(401);
  assert.equal(run(mw).nexted, false);
});

test("keys are independent; skip bypasses", () => {
  const mw = createRateLimiter({ windowMs: 60000, max: 1, keyFn: (r) => r.ip, skip: (r) => r.ip === "9.9.9.9" });
  assert.ok(run(mw, { ip: "a" }).nexted); assert.equal(run(mw, { ip: "a" }).nexted, false);
  assert.ok(run(mw, { ip: "b" }).nexted);
  assert.ok(run(mw, { ip: "9.9.9.9" }).nexted); assert.ok(run(mw, { ip: "9.9.9.9" }).nexted);
});

test("security headers set, HSTS only on https", () => {
  const mw = securityHeaders({ hsts: true });
  const http = run(mw); assert.equal(http.res.headers["X-Content-Type-Options"], "nosniff"); assert.ok(!http.res.headers["Strict-Transport-Security"]);
  const https = run(mw, { headers: { "x-forwarded-proto": "https" } }); assert.ok(https.res.headers["Strict-Transport-Security"]);
});

test("error mapping", () => {
  assert.equal(toErrorResponse(new AppError(409, "Taken", "DUP")).status, 409);
  assert.equal(toErrorResponse(Object.assign(new Error("secret"), { status: 413 })).body.message, "Request could not be processed.");
  assert.equal(toErrorResponse(new Error("db password leaked")).body.message, "Internal server error");
  const syn = Object.assign(new SyntaxError("x"), { body: "{" });
  assert.equal(toErrorResponse(syn).status, 400);
});

import { selectAuthLimiter, __limiters } from "../src/middleware/authRateLimits.js";
test("auth path routing", () => {
  assert.equal(selectAuthLimiter("/login"), __limiters.loginLimiter);
  assert.equal(selectAuthLimiter("/auth/login"), __limiters.loginLimiter);
  assert.equal(selectAuthLimiter("/auth/verify-otp"), __limiters.otpVerifyLimiter);
  assert.equal(selectAuthLimiter("/auth/forgot-password/verify-otp"), __limiters.otpVerifyLimiter);
  assert.equal(selectAuthLimiter("/auth/forgot-password/resend-otp"), __limiters.otpSendLimiter);
  assert.equal(selectAuthLimiter("/auth/request-otp"), __limiters.otpSendLimiter);
  assert.equal(selectAuthLimiter("/register"), __limiters.accountLimiter);
  assert.equal(selectAuthLimiter("/auth/forgot-password/reset"), __limiters.accountLimiter);
  assert.equal(selectAuthLimiter("/reservations/12"), null);
  assert.equal(selectAuthLimiter("/staff/login-history"), null);
});
