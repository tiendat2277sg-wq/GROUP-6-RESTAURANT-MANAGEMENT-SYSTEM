/**
 * Conservative security headers (the safe subset of what helmet sets).
 * Deliberately NO Content-Security-Policy here: the SPA uses inline styles and
 * third-party widgets, a CSP must be rolled out separately in report-only mode.
 */
export function securityHeaders({ hsts = process.env.NODE_ENV === "production" } = {}) {
  return function securityHeadersMiddleware(req, res, next) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("X-DNS-Prefetch-Control", "off");
    res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
    res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), payment=(self)");
    if (hsts && (req.secure || req.headers?.["x-forwarded-proto"] === "https")) {
      res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
    }
    next();
  };
}
