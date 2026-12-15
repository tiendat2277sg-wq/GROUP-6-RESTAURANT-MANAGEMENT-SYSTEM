// Kiem thu toan he thong (chi DOC, khong ghi du lieu): dang nhap tung vai tro, goi API, kiem tra phan quyen, do toc do.
// Chay (PowerShell, trong thu muc fuku-ui):
//   $env:TEST_PASSWORD='<mat khau tai khoan test>'; node scripts/full-system-test.mjs
// Tuy chon: $env:BASE_URL='http://127.0.0.1:5173'  (mac dinh)
//           $env:CUSTOMER_EMAIL / $env:CUSTOMER_PASSWORD  (de test vai tro khach)
import { writeFileSync } from "node:fs";

const BASE = (process.env.BASE_URL || "http://127.0.0.1:5173").replace(/\/+$/, "");
const PW = process.env.TEST_PASSWORD || "";
if (!PW) { console.error("Thieu TEST_PASSWORD."); process.exit(2); }

const ACCOUNTS = {
  admin:   { email: "datadmin@fuku.vn",   password: PW },
  manager: { email: "datmanager@fuku.vn", password: PW },
  staff:   { email: "datstaff@fuku.vn",   password: PW },
};
if (process.env.CUSTOMER_EMAIL) {
  ACCOUNTS.customer = { email: process.env.CUSTOMER_EMAIL, password: process.env.CUSTOMER_PASSWORD || PW };
}

// allow: vai tro duoc vao (2xx). Vai tro khac mong doi 401/403. "?" = chi bao cao, khong ket luan.
const STAFF = ["tables", "tables/timeline", "reservations/today", "reservations/today-shift", "orders/active", "dishes/menu",
  "kds/ready", "kds/delayed", "table-requests", "overview", "tables/status", "kitchen", "dishes", "best-selling",
  "promotions", "staff", "reservation-requests", "no-show-candidates"].map((p) => "/api/staff/" + p);
const MANAGER = ["promotions", "reservation-requests", "employees", "job-titles", "menu", "reservations/pending"].map((p) => "/api/manager/" + p);
const ADMIN = ["dashboard/stats", "accounts", "job-titles", "employees", "roles", "audit-logs/recent", "audit-logs",
  "analytics/overview", "settings", "reports/submissions", "kds-devices"].map((p) => "/api/admin/" + p);

const checks = [];
for (const u of STAFF)   checks.push({ url: u, allow: { admin: 1, manager: "?", staff: 1, customer: 0 } });
for (const u of MANAGER) checks.push({ url: u, allow: { admin: 1, manager: 1, staff: 0, customer: 0 } });
checks.push({ url: "/api/manager/reservations/all", allow: { admin: 1, manager: 1, staff: 1, customer: 0 } });
for (const u of ADMIN)   checks.push({ url: u, allow: { admin: 1, manager: 0, staff: 0, customer: 0 } });
for (const u of ["/api/public/menu", "/api/menu", "/api/reservations/settings",
  "/api/reservations/availability?date=" + new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10) + "&time=18:00&guestCount=2",
  "/api/reservations/my", "/api/notifications"])
  checks.push({ url: u, allow: { admin: 1, manager: 1, staff: 1, customer: 1 } });

async function call(url, token) {
  const t = performance.now();
  try {
    const r = await fetch(BASE + url, { headers: token ? { Authorization: "Bearer " + token } : {} });
    await r.arrayBuffer();
    return { status: r.status, ms: Math.round(performance.now() - t) };
  } catch (e) { return { status: "ERR", ms: 0, err: e.message }; }
}

const report = { base: BASE, logins: {}, failures: [], slow: [], rows: [] };
const tokens = {};
for (const [role, a] of Object.entries(ACCOUNTS)) {
  const t = performance.now();
  try {
    const r = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(a) });
    const b = await r.json().catch(() => ({}));
    const ok = r.ok && b.token && !b.requirePasswordReset;
    report.logins[role] = { status: r.status, ok: !!ok, ms: Math.round(performance.now() - t), note: ok ? "" : (b.message || (b.requirePasswordReset ? "bi bat doi mat khau" : "")) };
    if (ok) tokens[role] = b.token; else report.failures.push(`Dang nhap ${role} (${a.email}): ${r.status} ${report.logins[role].note}`);
  } catch (e) { report.logins[role] = { ok: false, note: e.message }; report.failures.push(`Dang nhap ${role}: ${e.message}`); }
}

// Khong dang nhap: moi API (tru cong khai) phai bi chan
const publicOnes = new Set(["/api/public/menu", "/api/menu", "/api/reservations/settings"]);
for (const c of checks) {
  if (publicOnes.has(c.url) || c.url.startsWith("/api/reservations/availability")) continue;
  const r = await call(c.url, null);
  if (r.status !== 401) report.failures.push(`[khach vang lai] ${c.url} tra ${r.status} (mong doi 401)`);
}

for (const [role, token] of Object.entries(tokens)) {
  for (const c of checks) {
    const exp = c.allow[role];
    if (exp === undefined) continue;
    const r = await call(c.url, token);
    const ok2xx = r.status >= 200 && r.status < 300;
    let verdict = "?";
    if (exp === 1) verdict = ok2xx ? "OK" : "LOI";
    else if (exp === 0) verdict = (r.status === 401 || r.status === 403) ? "OK" : "LOI";
    report.rows.push({ role, url: c.url, status: r.status, ms: r.ms, verdict });
    if (verdict === "LOI") report.failures.push(`[${role}] ${c.url} tra ${r.status} (${exp === 1 ? "mong doi 2xx" : "mong doi 401/403"})`);
    if (ok2xx && r.ms > 1500) report.slow.push(`[${role}] ${c.url} ${r.ms}ms`);
  }
}

console.log("\n=== DANG NHAP ===");
for (const [k, v] of Object.entries(report.logins)) console.log(`${v.ok ? "OK  " : "LOI "} ${k}  ${v.status ?? ""} ${v.ms ?? ""}ms ${v.note || ""}`);
console.log(`\n=== KET QUA: ${report.rows.length} lan goi API, ${report.failures.length} loi ===`);
for (const f of report.failures) console.log("  - " + f);
console.log(`\n=== CHAM (>1,5 giay): ${report.slow.length} ===`);
for (const s of report.slow) console.log("  - " + s);
writeFileSync("full-system-test-report.json", JSON.stringify(report, null, 2));
console.log("\nDa luu bao cao: full-system-test-report.json");
process.exit(report.failures.length ? 1 : 0);
