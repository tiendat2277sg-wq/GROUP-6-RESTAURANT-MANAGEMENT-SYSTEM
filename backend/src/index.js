import "./tz.js";
import { googleLoginConfigured } from "./utils/googleAuth.js";
import { payosConfigured } from './services/payos.js';
import { bankTransferQr } from './services/bankTransferQr.js';
import express from "express";
import vietqrRoutes from './routes/vietqr.js';
import cors from "cors";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localHostedDatabase } from "./config.js";
import authRoutes from "./routes/auth.js";
import profileRoutes from "./routes/profile.js";
import reservationRoutes from "./routes/reservations.js";
import reservationPaymentRoutes from "./routes/reservation-payments.routes.js";
import staffRoutes from "./routes/staff.js";
import managerRoutes from "./routes/manager.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import notificationRoutes from "./routes/notifications.js";
import promotionRoutes from "./routes/promotions.js";
import publicRoutes from "./routes/public.js";
import { runOtpLifecycleCleanup } from "./utils/otpService.js";
import { isSmtpConfigured } from "./email.js";
import dishRoutes from "./routes/dishes.js";
import menuRoutes from "./routes/menu.routes.js";
import customerRoutes from "./routes/customer.js";
import kitchenRoutes from "./routes/kitchen.routes.js";
import kdsRoutes from "./routes/kds.routes.js";
import adminKdsRoutes from "./routes/admin.kds.routes.js";
import ordersRoutes from "./routes/orders.routes.js";

import loyaltyRoutes from "./routes/loyalty.js";
import aiRoutes from "./routes/ai.routes.js";
import pool from "./db.js";
import reviewRoutes from "./routes/review.routes.js";
import { initSocket, ensureSocketReady } from "./socket.js";
import { runReservationReminders } from "./services/reminderService.js";
import { runAutoSeed } from "./utils/autoSeeder.js";
import { normalizeOmakaseReservationDurations } from "./utils/omakaseAreaSeeder.js";
import { sweepNoShows } from "./services/noShowSweeper.js";
import { runStaleDataCleanup } from "./services/staleDataCleaner.js";
import { MAINTENANCE_INTERVALS } from "./services/maintenanceJobs.js";
import { startCronJobs, stopCronJobs } from "./services/cronService.js";
import { scheduleJob, stopAllJobs } from "./services/jobScheduler.js";
import { assertEnv } from "./config/env.js";
import { securityHeaders } from "./middleware/securityHeaders.js";
import { authRateLimits } from "./middleware/authRateLimits.js";
import { toErrorResponse } from "./utils/AppError.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
import { mountReservationRealtimeBridge } from "./services/reservationRealtimeBridge.js";
mountReservationRealtimeBridge(app);
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(securityHeaders());
import cronRoutes from './routes/cron.js';
import {cloudStorage, serveUpload} from './storage.js';
import {missingCloudSettings} from './cloud-environment.js';
app.use('/api/cron', cronRoutes);
import lazyMaintenance from './middleware/lazyMaintenance.js';
app.use('/api', lazyMaintenance);
app.use('/api', async (_req,res,next)=>{
  if (cloudStorage) {
    const missing=missingCloudSettings();
    if (missing.length) return res.status(503).json({message:'Cloud configuration is incomplete',missing});
    await ensureSocketReady();
  }
  next();
});
if (cloudStorage) app.get('/uploads/:kind/:name', async(req,res)=>{
 if (!['avatars','dishes'].includes(req.params.kind)) return res.status(403).end();
 return serveUpload(req.path,res);
});
if (process.env.LOCAL_ONLY === 'true') {
  app.use((_req, res, next) => {
    const google = googleLoginConfigured() ? ' https://accounts.google.com' : '';
    if (google) res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self' 'unsafe-inline'${google}; style-src 'self' 'unsafe-inline'${google}; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws://localhost:* ws://127.0.0.1:*${google}; media-src 'self' blob:; frame-src ${google.trim() || "'none'"}`);
    next();
  });
  app.use('/api', (req, res, next) => {
    if(payosConfigured() && req.method==='POST' && req.path==='/payments/payos/webhook')return next();
    if (googleLoginConfigured() && ['/auth/google', '/auth/google-register'].includes(req.path)) return next();
    if (/google|webhook|sepay/i.test(req.path)) return res.status(503).json({success:false, message:'Chức năng trực tuyến đã tắt ở bản local. Dùng tài khoản email và thanh toán tiền mặt.'});
    next();
  });
}
app.get('/api/local/qr', async (req, res) => {
  const { default: QRCode } = await import('qrcode');
  const data = String(req.query.data || '');
  if (!data || data.length > 2000) return res.status(400).end();
  res.type('svg').send(await QRCode.toString(data, {type:'svg', width:240}));
});
app.get('/api/local/payment', bankTransferQr);
const port = process.env.PORT || 5001;

const allowedOrigins = (process.env.APP_URL || "http://localhost:5173,http://localhost:5174")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(cors({
  origin: allowedOrigins,
  credentials: true,
  allowedHeaders: ["Content-Type", "Authorization", "X-User-Id", "X-Table-Token", "X-Reservation-Token"],
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
}));
// Preflight for all routes (Express 5 requires named wildcard)
app.options("/{*path}", cors({
  origin: allowedOrigins,
  credentials: true,
  allowedHeaders: ["Content-Type", "Authorization", "X-User-Id", "X-Table-Token", "X-Reservation-Token"],
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
}));
app.use(express.json({ limit: "10mb" }));
// Brute-force protection for sign-in / OTP / account endpoints (needs the parsed body).
app.use("/api", authRateLimits);
app.use('/vqr', vietqrRoutes);
if (!cloudStorage) app.use("/uploads", express.static(path.join(__dirname, "uploads")));
if (!cloudStorage) app.use("/menu", (req, res, next) => {
  if (req.url.startsWith('/') && req.url.endsWith('.jpg') && !req.url.startsWith('/menu-')) {
    req.url = '/menu-' + req.url.slice(1);
  }
  next();
}, express.static(path.join(__dirname, "../../frontend/src/assets/images/menu")));

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "phurai-api", port });
});

app.use("/api", authRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/profile", profileRoutes);
app.use("/api/reservations", reservationRoutes);
app.use("/api/reservations", reservationPaymentRoutes);
app.use("/api/staff", staffRoutes);
app.use("/api/manager", managerRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/kitchen", kitchenRoutes);   // staff-side view (user JWT)
app.use("/api/kds", kdsRoutes);           // device-based auth (PIN JWT)
app.use("/api/admin/kds-devices", adminKdsRoutes); // admin KDS device management

app.use("/api/orders", ordersRoutes);
app.use("/api/dishes", dishRoutes);
app.use("/api/menu", menuRoutes);
app.use("/api/manager/menu", menuRoutes);
app.use("/api/customer", customerRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/promotions", promotionRoutes);
app.use("/api/public", publicRoutes);
app.use("/api/loyalty", loyaltyRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/ai", aiRoutes);



import paymentRoutes from "./routes/paymentRoutes.js";
app.use("/api/payments", paymentRoutes);

// Serve built React frontend (must come BEFORE the 404 handler)
// Use process.cwd() as primary: in Docker WORKDIR=/app so dist is always at /app/dist
const cwdDist = path.join(process.cwd(), "dist");
const dirnameDistUp1 = path.join(__dirname, "../dist");
const dirnameDistUp2 = path.join(__dirname, "../../dist");

let distPath = [cwdDist, dirnameDistUp1, dirnameDistUp2].find(fs.existsSync);

console.log(`[Frontend] Checking dist paths:`);
console.log(`  cwd      : ${cwdDist}  → ${fs.existsSync(cwdDist) ? "✅ FOUND" : "❌ missing"}`);
console.log(`  ../dist  : ${dirnameDistUp1}  → ${fs.existsSync(dirnameDistUp1) ? "✅ FOUND" : "❌ missing"}`);
console.log(`  ../../dist: ${dirnameDistUp2}  → ${fs.existsSync(dirnameDistUp2) ? "✅ FOUND" : "❌ missing"}`);

if (distPath && !cloudStorage) {
  console.log(`[Frontend] Serving static files from: ${distPath}`);
  // Vite emits content-hashed files under /assets → cache them for a year; index.html must always revalidate.
  app.use(express.static(distPath, {
    setHeaders(res, filePath) {
      if (/[\\/]assets[\\/]/.test(filePath)) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      else if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
    },
  }));

  // SPA catch-all: serve index.html for any non-API route
  app.get(/^\/(?!api).*/, (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(distPath, "index.html"));
  });
} else if (!cloudStorage) {
  console.warn("[Frontend] ⚠️  No dist/ folder found — frontend will NOT be served!");
  console.warn("[Frontend]    Run 'npm run build' first, or check Docker build logs.");
}

// favicon silence (before 404 so it doesn't pollute logs)
app.use((req, res, next) => {
  if (req.originalUrl === '/favicon.ico') {
    return res.status(204).end();
  }
  console.log('Unmatched route hit 404 handler:', req.method, req.originalUrl);
  next();
});

// Central error handler: malformed JSON -> 400, body-too-large etc. keep their 4xx status,
// everything else -> 500 without leaking internals.
app.use((error, _req, res, _next) => {
  const { status, body } = toErrorResponse(error);
  if (status >= 500) console.error('[API]', error?.stack || error?.message || error);
  return res.status(status).json(body);
});

// 404 fallback for unmatched API routes
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "API endpoint not found.",
  });
});

const server = http.createServer(app);
const io = initSocket(server, { allowedOrigins });
app.set("io", io);



async function startServer() {
  try {
    assertEnv(); // fail fast on missing JWT secret etc.

    if (localHostedDatabase) {
      await pool.query("SELECT TOP (0) user_id FROM dbo.UserAccounts");
    } else {
      await runOtpLifecycleCleanup().catch((err) => {
        console.warn("OTP lifecycle cleanup:", err.message);
      });
      if (process.env.LOCAL_ONLY !== 'true') await runAutoSeed();
      await normalizeOmakaseReservationDurations(pool);
      const cleanupOptions = {includeLocalDefaults:process.env.LOCAL_ONLY === "true"};
      await runStaleDataCleanup(cleanupOptions);
      startCronJobs();

      scheduleJob("otp-cleanup", MAINTENANCE_INTERVALS.otp * 1000, runOtpLifecycleCleanup);
      scheduleJob("reservation-reminders", MAINTENANCE_INTERVALS.reminders * 1000, runReservationReminders);
      scheduleJob("no-show-sweeper", MAINTENANCE_INTERVALS.noShows * 1000, sweepNoShows, {runOnStart:true});
      scheduleJob("stale-data-cleanup", MAINTENANCE_INTERVALS.staleData * 1000, async () => {
        const result = await runStaleDataCleanup(cleanupOptions);
        if (result.failed?.length) throw new Error(result.failed.join(", "));
      });
    }

    let retries = 0;
    const maxRetries = 10;
    const delay = 500;

    server.once("listening", () => {
      console.log(`Backend server listening on http://127.0.0.1:${port}`);
      console.log("SMTP configured:", isSmtpConfigured());
      console.log("Socket.IO enabled");
    });

    const startListening = () => {
      server.listen(port, process.env.HOST || "127.0.0.1");
    };

    server.on("error", (err) => {
      if (err.code === "EADDRINUSE" && retries < maxRetries) {
        retries++;
        console.warn(`[Port ${port} busy, retrying in ${delay}ms... (${retries}/${maxRetries})]`);
        setTimeout(startListening, delay);
      } else {
        console.error("Failed to start backend server:", err);
        process.exit(1);
      }
    });

    startListening();
  } catch (err) {
    console.error("Failed to start backend server:", err);
    process.exit(1);
  }
}

// Graceful shutdown on SIGTERM / SIGINT
const handleGracefulShutdown = (signal) => {
  console.log(`\n[${signal}] Shutting down gracefully...`);
  stopAllJobs();
  stopCronJobs();
  server.close(() => {
    console.log("HTTP server closed.");
    process.exit(0);
  });
  // Force exit after 3 seconds if server.close hangs
  setTimeout(() => {
    console.error("Graceful shutdown timed out. Forcing exit...");
    process.exit(1);
  }, 3000);
};

if (!cloudStorage) process.on("SIGTERM", () => handleGracefulShutdown("SIGTERM"));
if (!cloudStorage) process.on("SIGINT", () => handleGracefulShutdown("SIGINT"));

if (!cloudStorage) startServer();
export {app};
export default server;
