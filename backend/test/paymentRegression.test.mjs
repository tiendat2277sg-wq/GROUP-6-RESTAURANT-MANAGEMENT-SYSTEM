import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { orderOutstanding } from "../src/services/orderPaymentBalance.js";

test("order balance credits completed shares, preserves cents and floors at zero", () => {
  assert.equal(orderOutstanding({ total_amount: 200000, amount_paid: 20000 }, 100000), 80000);
  assert.equal(orderOutstanding({ total_amount: 200000, amount_paid: 0 }, 200000), 0);
  assert.equal(orderOutstanding({ total_amount: 150000, amount_paid: 200000 }, 0), 0);
  assert.equal(orderOutstanding({ total_amount: 201.18, amount_paid: 0.01 }, 100.16), 101.01);
});

// Run on Windows with local SQL Server, ODBC 18 and sqlcmd:
// $env:FUKU_PAYMENT_TEST_SQL='1'; node --test backend/test/paymentRegression.test.mjs
test("payment and reservation regressions against SQL Server", {
  skip: process.env.FUKU_PAYMENT_TEST_SQL !== "1",
  timeout: 90000,
}, async context => {
  const name = `FukuPaymentTest_${randomBytes(8).toString("hex")}`;
  const directory = await mkdtemp(join(tmpdir(), "fuku-payment-test-"));
  const fixture = join(directory, "fixture.sql");
  const sqlcmd = (...args) => execFileSync("sqlcmd", ["-S", "localhost", "-E", "-C", "-I", "-b", "-f", "65001", ...args],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  let db;
  let server;
  context.after(async () => {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await db?.close();
    try {
      sqlcmd("-Q", `IF DB_ID(N'${name}') IS NOT NULL BEGIN
        ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
        DROP DATABASE [${name}];
      END;`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  const schema = await readFile(new URL("../../database/System_Restaurant.sql", import.meta.url), "utf8");
  await writeFile(fixture, schema.replaceAll("System_Restaurant", name));
  sqlcmd("-i", fixture);
  Object.assign(process.env, {
    VERCEL: "0", LOCAL_ONLY: "true", DB_SERVER: "localhost", DB_DATABASE: name, DB_TRUSTED_CONNECTION: "true",
    PORT: "0", HOST: "127.0.0.1", PAYOS_CLIENT_ID: "", PAYOS_API_KEY: "", PAYOS_CHECKSUM_KEY: "",
    VNPAY_TMN_CODE: "TESTSHOP", VNPAY_HASH_SECRET: randomBytes(24).toString("hex"),
    SMTP_HOST: "", SMTP_USER: "", SMTP_PASS: "", SEPAY_USER_TOKEN: "", LOCAL_MAIL_DIR: join(directory, "mail"),
  });
  ({ default: server } = await import("../src/index.js"));
  if (!server.listening) await once(server, "listening");
  const { getRawPool, default: pool } = await import("../src/db.js");
  db = await getRawPool();
  assert.equal((await pool.query("SELECT DB_NAME() AS name"))[0][0].name, name);
  const { createPayosAttempt, confirmPayosPayment } = await import("../src/services/payos.js");
  const { processBankTransfer } = await import("../src/controllers/paymentController.js");
  const { hashPassword } = await import("../src/utils/password.js");
  const password = `Fixture!A2${randomBytes(12).toString("hex")}`;
  async function call(path, method = "GET", body, token, headers = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, headers: { "content-type": "application/json", ...headers, ...(token && { Authorization: `Bearer ${token}` }) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  }
  async function login(role) {
    const email = `payment-test-${role}@example.invalid`;
    await pool.query(`INSERT dbo.UserAccounts(role_id,full_name,email,password_hash,is_active,email_verified,last_login_at,force_password_reset)
      VALUES(?,N'Payment Fixture',?,?,1,1,SYSDATETIME(),0);`, [role, email, hashPassword(password)]);
    const loginResult = await call("/auth/login", "POST", { email, password });
    assert.equal(loginResult.status, 200, JSON.stringify(loginResult.body));
    return loginResult.body.token;
  }
  const manager = await login(3);
  const staff = await login(2);
  const admin = await login(4);
  const customer = await login(1);

  await context.test("a pre-split QR becomes stale, a replacement charges the balance, and late funds go to review", async () => {
    async function revenue() {
      const report = await call("/admin/analytics/revenue", "GET", undefined, admin);
      const overview = await call("/admin/analytics/overview", "GET", undefined, admin);
      assert.equal(report.status, 200, JSON.stringify(report.body));
      assert.equal(overview.status, 200, JSON.stringify(overview.body));
      return [
        report.body.data.reduce((sum,row) => sum+Number(row.daily_revenue),0),
        Number(overview.body.data.revenue.revenue_all_time),
        Number(overview.body.data.revenue.revenue_30d),
      ];
    }
    const startingRevenue = await revenue();
    const [[order]] = await pool.query(`INSERT dbo.Orders(table_id,order_type,order_status,subtotal,total_amount,amount_paid)
      OUTPUT inserted.order_id
      SELECT TOP 1 table_id,N'Dine In',N'Open',200000,200000,0 FROM dbo.RestaurantTables WHERE table_status=N'Available' ORDER BY table_id;`);
    const id = Number(order.order_id);
    const cancelled = [];
    const client = { paymentRequests: {
      async create({ orderCode, amount }) {
        return { orderCode, amount, paymentLinkId: `fixture-${orderCode}`, checkoutUrl: `https://pay.payos.vn/${orderCode}`, qrCode: "fixture-qr" };
      },
      async cancel(orderCode) {
        cancelled.push(orderCode);
        return { status: "CANCELLED" };
      },
    } };
    const target = { kind: "order", id, reference: `DH${id}`, amount: 200000 };
    const original = await createPayosAttempt(target, client);
    assert.equal(original.amount, 200000);
    const fresh = await call(`/payments/payos/payment-links/${original.orderCode}/status`, "POST", {}, manager);
    assert.deepEqual([fresh.body.data?.status,fresh.body.data?.qrCode],["Pending","fixture-qr"]);
    const [[split]] = await pool.query(`INSERT dbo.BillSplits(order_id,split_amount)
      OUTPUT inserted.split_id VALUES(?,100000);`, [id]);
    const splitResult = await call(`/staff/payments/split/${split.split_id}/pay`, "PATCH", {}, staff);
    assert.equal(splitResult.status, 200, JSON.stringify(splitResult.body));
    assert.deepEqual((await revenue()).map((total,i)=>total-startingRevenue[i]), [100000,100000,100000]);
    const stale = await call(`/payments/payos/payment-links/${original.orderCode}/status`, "POST", {}, manager);
    assert.equal(stale.body.data?.status, "Stale", JSON.stringify(stale.body));
    assert.equal(stale.body.data.qrCode, null);
    const replacement = await createPayosAttempt(target, client);
    assert.equal(replacement.amount, 100000);
    assert.deepEqual(cancelled, [original.orderCode]);
    const attempt = async code => (await pool.query("SELECT * FROM dbo.PayosPaymentAttempts WHERE order_code=?", [code]))[0][0];
    const callback = async (code, reference) => {
      const row = await attempt(code);
      return confirmPayosPayment(row, { orderCode: code, paymentLinkId: row.payment_link_id, amount: Number(row.amount), currency: "VND", reference, code: "00" });
    };
    assert.equal(await callback(original.orderCode, "TEST-LATE-SPLIT"), "Review");
    assert.equal(await callback(original.orderCode, "TEST-LATE-SPLIT"), "Review");
    const [[before]] = await pool.query(`SELECT o.order_status,
      (SELECT COUNT(*) FROM dbo.AuditLogs WHERE action_name=N'PAYOS_ORDER_PAYMENT_REVIEW' AND target_id=o.order_id) AS reviews,
      (SELECT COUNT(*) FROM dbo.Payments WHERE order_id=o.order_id) AS received FROM dbo.Orders o WHERE o.order_id=?;`, [id]);
    assert.deepEqual([before.order_status, before.reviews, before.received], ["Open", 1, 0]);
    assert.equal(await callback(replacement.orderCode, "TEST-EXACT-SPLIT"), "Completed");
    assert.equal(await callback(replacement.orderCode, "TEST-EXACT-SPLIT"), "Completed");
    const [[balance]] = await pool.query(`SELECT o.order_status,o.amount_paid,
      (SELECT SUM(amount_paid) FROM dbo.Payments WHERE order_id=o.order_id) AS transfer
      FROM dbo.Orders o WHERE o.order_id=?;`, [id]);
    assert.deepEqual([balance.order_status, Number(balance.amount_paid), Number(balance.transfer)], ["Paid", 200000, 100000]);
    assert.deepEqual((await revenue()).map((total,i)=>total-startingRevenue[i]), [200000,200000,200000]);
    const concurrent = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { return body; } };
    const later = await processBankTransfer({
      verifiedOnlineRounding: { expectedOutstandingCents: 10000000, paymentAmount: 100000 },
      body: { transferType: "in", transferAmount: 100000, content: `DH${id}`, referenceCode: "PAYOS:TEST-DIFFERENT-TRANSFER" },
    }, concurrent);
    assert.equal(concurrent.statusCode, 409);
    assert.equal(later.code, "ORDER_ALREADY_PAID");
    const [[final]] = await pool.query("SELECT COUNT(*) AS payments FROM dbo.Payments WHERE order_id=?", [id]);
    assert.equal(final.payments, 1);
    await assert.rejects(createPayosAttempt(target, client), { status: 409 });
  });

  await context.test("approval queues the deposit, then a bank reference confirms it once", async () => {
    const [[trigger]] = await pool.query("SELECT is_disabled FROM sys.triggers WHERE name=N'TR_Payments_Loyalty';");
    assert.equal(trigger.is_disabled, false);
    async function cancellation(paid = 20000) {
      const [[reservation]] = await pool.query(`INSERT dbo.Reservations(contact_name,reservation_start_at,reservation_end_at,guest_count,deposit_amount,reservation_status)
        OUTPUT inserted.reservation_id VALUES(N'Payment Fixture',DATEADD(day,2,SYSDATETIME()),DATEADD(day,2,DATEADD(hour,1,SYSDATETIME())),2,20000,N'Await Check-in');`);
      const id = Number(reservation.reservation_id);
      if (paid) await pool.query(`INSERT dbo.Payments(reservation_id,payment_method_id,amount_paid,payment_status)
        VALUES(?,1,?,N'Completed');`, [id, paid]);
      const [[request]] = await pool.query(`INSERT dbo.ReservationChangeRequests(reservation_id,request_type,requires_financial_approval)
        OUTPUT inserted.request_id VALUES(?,N'Cancel',1);`, [id]);
      return { id, requestId: request.request_id };
    }
    const first = await cancellation();
    const approval = await call(`/manager/reservations/${first.id}/resolve-cancel`, "PATCH", { decision: "process" }, manager);
    assert.equal(approval.status, 200, JSON.stringify(approval.body));
    const refund = approval.body.refund;
    assert.equal(refund.amount, 20000);
    assert.equal(refund.status, "Pending");
    const queue = await call("/manager/deposit-refunds", "GET", undefined, manager);
    assert.ok(queue.body.data.some(row => Number(row.payment_id) === Number(refund.payment_id)));
    const confirmPath = `/manager/deposit-refunds/${refund.payment_id}/confirm`;
    assert.equal((await call(confirmPath, "POST", { bank_reference: "TEST-BANK-0001" }, staff)).status, 403);
    assert.equal((await call(confirmPath, "POST", {}, manager)).status, 400);
    const before = (await pool.query("SELECT payment_status,paid_at FROM dbo.Payments WHERE payment_id=?", [refund.payment_id]))[0][0];
    assert.deepEqual(before, { payment_status: "Pending", paid_at: null });
    const confirm = () => call(confirmPath, "POST", { bank_reference: "TEST-BANK-0001" }, manager);
    const confirmations = await Promise.all([confirm(), confirm()]);
    assert.ok(confirmations.every(response => response.status === 200), JSON.stringify(confirmations));
    const [[after]] = await pool.query(`SELECT p.payment_status,p.transaction_ref,
      (SELECT COUNT(*) FROM dbo.AuditLogs WHERE action_name=N'DEPOSIT_REFUNDED' AND target_id=p.payment_id) AS audits
      FROM dbo.Payments p WHERE p.payment_id=?;`, [refund.payment_id]);
    assert.deepEqual(after, { payment_status: "Refunded", transaction_ref: "REFUND:TEST-BANK-0001", audits: 1 });
    const second = await cancellation();
    const approvePath = `/manager/reservation-requests/${second.requestId}/approve`;
    assert.equal((await call(approvePath, "POST", { reason: "Test", refund_amount: 30000 }, manager)).status, 400);
    const approved = await call(approvePath, "POST", { reason: "Test" }, manager);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const duplicate = await call(`/manager/deposit-refunds/${approved.body.refund.payment_id}/confirm`, "POST", { bank_reference: "TEST-BANK-0001" }, manager);
    assert.equal(duplicate.status, 409);
    assert.equal((await call(approvePath, "POST", { reason: "Retry" }, manager)).status, 409);
    const partial = await cancellation(12000);
    const partiallyPaid = await call(`/manager/reservation-requests/${partial.requestId}/approve`, "POST", { reason: "Partial deposit" }, manager);
    assert.equal(partiallyPaid.status, 200, JSON.stringify(partiallyPaid.body));
    assert.equal(partiallyPaid.body.refund.amount, 12000);
    const unpaid = await cancellation(0);
    const unpaidApproval = await call(`/manager/reservation-requests/${unpaid.requestId}/approve`, "POST", { reason: "No deposit" }, manager);
    assert.equal(unpaidApproval.status, 200, JSON.stringify(unpaidApproval.body));
    assert.equal(unpaidApproval.body.refund, null);
  });

  await context.test("VNPAY uses the same balance before signing and when settling", async () => {
    const { signVnpay, encodedParameters } = await import("../src/services/vnpay.js");
    const [[order]] = await pool.query(`INSERT dbo.Orders(table_id,order_type,order_status,subtotal,total_amount)
      OUTPUT inserted.order_id SELECT TOP 1 table_id,N'Dine In',N'Open',200000,200000
      FROM dbo.RestaurantTables WHERE table_status=N'Available' ORDER BY table_id;`);
    await pool.query("INSERT dbo.BillSplits(order_id,split_amount,payment_status) VALUES(?,60000,N'Paid');", [order.order_id]);
    const attempt = await call("/payments/create_vnpay_url", "POST", { order_id: order.order_id }, staff);
    assert.equal(attempt.status, 200, JSON.stringify(attempt.body));
    const params = new URL(attempt.body.paymentUrl).searchParams;
    assert.equal(params.get("vnp_Amount"), "14000000");
    const callback = {
      vnp_TxnRef: params.get("vnp_TxnRef"), vnp_Amount: params.get("vnp_Amount"),
      vnp_TmnCode: process.env.VNPAY_TMN_CODE, vnp_ResponseCode: "00", vnp_TransactionStatus: "00", vnp_TransactionNo: "82738001",
    };
    callback.vnp_SecureHash = signVnpay(callback, process.env.VNPAY_HASH_SECRET);
    const result = await call(`/payments/vnpay_ipn?${encodedParameters(callback)}`);
    assert.equal(result.body.RspCode, "00", JSON.stringify(result.body));
    const [[amount]] = await pool.query("SELECT amount_paid FROM dbo.Payments WHERE order_id=?;", [order.order_id]);
    assert.equal(Number(amount.amount_paid), 140000);
  });

  await context.test("staff rejection preserves the booking and approval checks the current slot", async () => {
    const [tables] = await pool.query(`SELECT TOP 4 t.table_id FROM dbo.RestaurantTables t
      JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id
      WHERE t.capacity>=2 AND a.area_name=N'Standard Area' AND t.table_status=N'Available' ORDER BY t.table_id;`);
    const [oldTable, wantedTable, otherTable, sharedTarget] = tables.map(row => Number(row.table_id));
    const [[customer]] = await pool.query("SELECT TOP 1 user_id FROM dbo.UserAccounts WHERE role_id=1 ORDER BY user_id;");
    async function book(tableId, status, guestCount = 2) {
      const [[row]] = await pool.query(`INSERT dbo.Reservations(contact_name,reservation_start_at,reservation_end_at,guest_count,deposit_amount,reservation_status)
        OUTPUT inserted.reservation_id
        VALUES(N'Staff Change Fixture',DATEADD(day,10,SYSDATETIME()),DATEADD(day,10,DATEADD(hour,1,SYSDATETIME())),?,20000,?);`, [guestCount, status]);
      await pool.query("INSERT dbo.ReservationTables(reservation_id,table_id) VALUES(?,?);", [row.reservation_id, tableId]);
      return row.reservation_id;
    }
    async function changeRequest(reservationId, financial = 0, target = wantedTable) {
      const [[request]] = await pool.query(`INSERT dbo.ReservationChangeRequests
        (reservation_id,requested_by_customer_id,request_type,requested_table_id,requires_financial_approval)
        OUTPUT inserted.request_id VALUES(?,?,N'TableChange',?,?);`, [reservationId, customer.user_id, target, financial]);
      return request.request_id;
    }
    async function bookingTable(reservationId) {
      return Number((await pool.query("SELECT table_id FROM dbo.ReservationTables WHERE reservation_id=?;", [reservationId]))[0][0].table_id);
    }
    const reservation = await book(oldTable, "Await Check-in");
    const rejected = await changeRequest(reservation);
    const path = `/staff/reservations/${reservation}/resolve-change`;
    assert.equal((await call(path, "POST", { decision: "maybe" }, staff)).status, 400);
    const response = await call(path, "POST", { decision: "reject", staff_note: "Customer changed plans" }, staff);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.data.decision, "Rejected");
    assert.equal(await bookingTable(reservation), oldTable);
    const [[status]] = await pool.query(`SELECT r.reservation_status,r.guest_count,r.has_pending_request,rcr.request_status
      FROM dbo.Reservations r JOIN dbo.ReservationChangeRequests rcr ON r.reservation_id=rcr.reservation_id WHERE rcr.request_id=?;`, [rejected]);
    assert.deepEqual([status.reservation_status, Number(status.guest_count), Boolean(status.has_pending_request), status.request_status],
      ["Await Check-in", 2, false, "Rejected"]);
    assert.equal((await call(`/staff/reservation-requests/${rejected}/resolve`, "POST", { decision:"confirm" }, staff)).status, 409);
    const [[bell]] = await pool.query("SELECT TOP 1 title FROM dbo.Notifications WHERE user_id=? ORDER BY notification_id DESC;", [customer.user_id]);
    assert.equal(bell.title, "Change Request Rejected");

    await changeRequest(reservation);
    const other = await book(wantedTable, "Awaiting Deposit");
    const conflict = await call(path, "POST", { decision: "confirm" }, staff);
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
    assert.equal(conflict.body.code, "SLOT_CONFLICT");
    assert.equal(await bookingTable(reservation), oldTable);
    await pool.query("UPDATE dbo.Reservations SET created_at=DATEADD(minute,-16,SYSDATETIME()) WHERE reservation_id=?;", [other]);
    const approved = await call(path, "POST", { decision: "confirm" }, staff);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(await bookingTable(reservation), wantedTable);
    const financial = await book(oldTable, "Await Check-in");
    await changeRequest(financial, 1);
    assert.equal((await call(`/staff/reservations/${financial}/resolve-change`, "POST", { decision:"reject" }, staff)).status, 403);

    const contenders = [reservation, await book(otherTable, "Await Check-in")];
    for (const contender of contenders) await changeRequest(contender, 0, sharedTarget);
    const results = await Promise.all(contenders.map(id =>
      call(`/staff/reservations/${id}/resolve-change`, "POST", { decision:"confirm" }, staff)
    ));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409], JSON.stringify(results));
    assert.equal(results.find(result => result.status === 409).body.code, "SLOT_CONFLICT");
    const assigned = await Promise.all(contenders.map(bookingTable));
    assert.equal(assigned.filter(id => id === sharedTarget).length, 1);
  });

  await context.test("QR cash leaves a party seated until the last bill, including concurrent payments", async () => {
    async function createParty(status = "Dining") {
      const [[r]] = await pool.query(`INSERT dbo.Reservations(contact_name,reservation_start_at,reservation_end_at,guest_count,reservation_status)
        OUTPUT inserted.reservation_id
        VALUES(N'QR Cash Fixture',DATEADD(minute,-5,SYSDATETIME()),DATEADD(hour,2,SYSDATETIME()),2,?);`, [status]);
      const id = r.reservation_id;
      const [tables] = await pool.query(`SELECT TOP 2 t.table_id FROM dbo.RestaurantTables t
        JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id
        WHERE a.area_name=N'Omakase Area' AND t.table_status=N'Available' ORDER BY t.table_id;`);
      const orders = [];
      for (const { table_id: table } of tables) {
        await pool.query("INSERT dbo.ReservationTables(reservation_id,table_id) VALUES(?,?);", [id, table]);
        await pool.query("UPDATE dbo.RestaurantTables SET table_status=N'Occupied' WHERE table_id=?;", [table]);
        const [[qr]] = await pool.query(`INSERT dbo.QROrderSessions(table_id,reservation_id,token)
          OUTPUT inserted.qr_session_id VALUES(?,?,?);`, [table, id, randomBytes(16).toString("hex")]);
        const [[order]] = await pool.query(`INSERT dbo.Orders(table_id,reservation_id,qr_session_id,order_type,order_status,subtotal,total_amount)
          OUTPUT inserted.order_id VALUES(?,?,?,N'QR Self',N'Billed',100000,100000);`, [table,id,qr.qr_session_id]);
        await pool.query(`INSERT dbo.TableOccupancySessions(table_id,reservation_id,order_id,estimated_duration_min,estimated_release_at)
          VALUES(?,?,?,150,DATEADD(hour,2,SYSDATETIME()));`, [table,id,order.order_id]);
        orders.push(order.order_id);
      }
      assert.equal(orders.length, 2);
      return { id, orders, tables };
    }
    const checkout = id => call("/payments/staff-confirm-cash", "POST", { orderId:id }, staff);
    async function state(id) {
      const [[row]] = await pool.query(`SELECT r.reservation_status AS status,
        (SELECT COUNT(*) FROM dbo.QROrderSessions q WHERE q.reservation_id=r.reservation_id AND q.session_status=N'Active') AS qr,
        (SELECT COUNT(*) FROM dbo.TableOccupancySessions t WHERE t.reservation_id=r.reservation_id AND t.released_at IS NULL) AS occupancy,
        (SELECT COUNT(*) FROM dbo.RestaurantTables t JOIN dbo.ReservationTables rt ON rt.table_id=t.table_id
          WHERE rt.reservation_id=r.reservation_id AND t.table_status=N'Cleaning') AS cleaning
        FROM dbo.Reservations r WHERE r.reservation_id=?;`, [id]);
      return row;
    }
    const group = await createParty("Pending Payment");
    await pool.query("INSERT dbo.BillSplits(order_id,split_amount,payment_status) VALUES(?,60000,N'Paid');", [group.orders[0]]);
    const first = await checkout(group.orders[0]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.table_released, false);
    assert.equal(first.body.amount_paid, 40000);
    assert.deepEqual(await state(group.id), { status:"Pending Payment", qr:2, occupancy:2, cleaning:0 });
    assert.equal((await checkout(group.orders[0])).status, 409);

    const [[future]] = await pool.query(`INSERT dbo.Reservations(contact_name,reservation_start_at,reservation_end_at,guest_count,reservation_status)
      OUTPUT inserted.reservation_id VALUES(N'Future booking',DATEADD(day,3,SYSDATETIME()),DATEADD(day,3,DATEADD(hour,2,SYSDATETIME())),1,N'Await Check-in');`);
    await pool.query("INSERT dbo.ReservationTables(reservation_id,table_id) VALUES(?,?);", [future.reservation_id,group.tables[1].table_id]);
    await pool.query(`INSERT dbo.Orders(table_id,reservation_id,order_type,order_status,subtotal,total_amount)
      VALUES(?,?,N'Preorder',N'Open',90000,90000);`, [group.tables[1].table_id,future.reservation_id]);
    const last = await checkout(group.orders[1]);
    assert.equal(last.status, 200, JSON.stringify(last.body));
    assert.equal(last.body.table_released, true);
    assert.equal(last.body.table_ids.length, 2);
    assert.deepEqual(await state(group.id), { status:"Completed", qr:0, occupancy:0, cleaning:2 });
    assert.equal((await state(future.reservation_id)).status, "Await Check-in");

    const parallel = await createParty();
    const paid = await Promise.all(parallel.orders.map(checkout));
    assert.ok(paid.every(response => response.status === 200), JSON.stringify(paid));
    assert.equal(paid.filter(response => response.body.table_released).length, 1);
    assert.deepEqual(await state(parallel.id), { status:"Completed", qr:0, occupancy:0, cleaning:2 });

    const mixed = await createParty();
    const transfer = { statusCode:200, status(code) { this.statusCode = code; return this; }, json(body) { return body; } };
    const [cash, online] = await Promise.all([
      checkout(mixed.orders[0]),
      processBankTransfer({ body: { transferType:"in", transferAmount:100000,
        content:`DH${mixed.orders[1]}`, referenceCode:"FIXTURE-MIXED-CHECKOUT" } }, transfer),
    ]);
    assert.equal(cash.status, 200, JSON.stringify(cash.body));
    assert.equal(online.message, "Webhook received and processed");
    assert.deepEqual(await state(mixed.id), { status:"Completed", qr:0, occupancy:0, cleaning:2 });

    const duplicate = await createParty();
    const retries = await Promise.all([checkout(duplicate.orders[0]), checkout(duplicate.orders[0])]);
    assert.deepEqual(retries.map(result => result.status).sort(), [200, 409], JSON.stringify(retries));
    const [[ledger]] = await pool.query(`SELECT COUNT(*) AS payments,SUM(amount_paid) AS total
      FROM dbo.Payments WHERE order_id=? AND payment_status=N'Completed';`, [duplicate.orders[0]]);
    assert.deepEqual([ledger.payments, Number(ledger.total)], [1,100000]);
    assert.deepEqual(await state(duplicate.id), { status:"Dining", qr:2, occupancy:2, cleaning:0 });
    assert.equal((await checkout(duplicate.orders[1])).body.table_released, true);
  });

  await context.test("a rejected paid upgrade queues only its extra payment and notifies the connected customer after refund", async () => {
    const [[user]] = await pool.query("SELECT user_id FROM dbo.UserAccounts WHERE email=N'payment-test-1@example.invalid';");
    const [tables] = await pool.query(`SELECT t.table_id,t.area_id,a.area_name FROM dbo.RestaurantTables t
      JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id WHERE a.area_name IN(N'Standard Area',N'Premium Area') AND t.capacity>=2 ORDER BY t.table_id;`);
    const standard=tables.find(row=>row.area_name==="Standard Area");
    const premium=tables.find(row=>row.area_name==="Premium Area");
    const [[reservation]]=await pool.query(`INSERT dbo.Reservations(customer_id,contact_name,reservation_start_at,reservation_end_at,guest_count,deposit_amount,reservation_status,preferred_area_id)
      OUTPUT inserted.reservation_id VALUES(?,N'Upgrade Fixture',DATEADD(day,4,SYSDATETIME()),DATEADD(day,4,DATEADD(hour,1,SYSDATETIME())),2,20000,N'Await Check-in',?);`,[user.user_id,standard.area_id]);
    const id=Number(reservation.reservation_id);
    await pool.query("INSERT dbo.ReservationTables(reservation_id,table_id) VALUES(?,?);",[id,standard.table_id]);
    await pool.query("INSERT dbo.Payments(reservation_id,payment_method_id,amount_paid,payment_status) VALUES(?,1,20000,N'Completed');",[id]);
    const {createPaymentIntent}=await import("../src/services/customerPaymentIntents.js");
    const code=await createPaymentIntent(Number(user.user_id),80000,id);
    const receiver={status(code){this.statusCode=code;return this;},json(body){return body;}};
    const transfer=await processBankTransfer({body:{transferType:"in",transferAmount:80000,content:code,referenceCode:"FIXTURE-UPGRADE-REFUND"}},receiver);
    assert.equal(transfer.success,true,JSON.stringify(transfer));
    const request=await call(`/reservations/${id}/verify-upgrade`,"POST",{upgrade_order_code:code,pending_changes:{table_ids:[Number(premium.table_id)]}},customer);
    assert.equal(request.status,200,JSON.stringify(request.body));
    const rejectPath=`/manager/reservations/${id}/resolve-edit`;
    const reject=()=>call(rejectPath,"POST",{decision:"reject",reject_reason:"Fixture"},manager);
    const responses=await Promise.all([reject(),reject()]);
    assert.deepEqual(responses.map(response=>response.status).sort(),[200,409],JSON.stringify(responses));
    const refund=responses.find(response=>response.status===200).body.refund;
    assert.equal(refund.amount,80000);
    const [[kept]]=await pool.query(`SELECT r.deposit_amount,r.reservation_status,rt.table_id
      FROM dbo.Reservations r JOIN dbo.ReservationTables rt ON rt.reservation_id=r.reservation_id WHERE r.reservation_id=?;`,[id]);
    assert.deepEqual([Number(kept.deposit_amount),kept.reservation_status,Number(kept.table_id)],[20000,"Await Check-in",Number(standard.table_id)]);
    const queue=await call("/manager/deposit-refunds","GET",undefined,manager);
    assert.equal(queue.body.data.find(row=>Number(row.payment_id)===Number(refund.payment_id)).refund_kind,"Upgrade");

    const {io: connectSocket}=await import("socket.io-client");
    const {getIO,userRoom}=await import("../src/socket.js");
    const socket=connectSocket(`http://127.0.0.1:${server.address().port}`,{transports:["websocket"],auth:{token:customer},reconnection:false});
    try {
      await Promise.race([once(socket,"connect"),once(socket,"connect_error").then(([error])=>Promise.reject(error))]);
      assert.ok(getIO().sockets.adapter.rooms.get(userRoom(user.user_id))?.has(socket.id));
      const event=once(socket,"reservation:refund_processed",{signal:AbortSignal.timeout(5000)});
      const confirmation=await call(`/manager/deposit-refunds/${refund.payment_id}/confirm`,"POST",{bank_reference:"FIXTURE-UPGRADE-BANK"},manager);
      assert.equal(confirmation.status,200,JSON.stringify(confirmation.body));
      const [notice]=await event;
      assert.equal(notice.amount,80000);
      const [[saved]]=await pool.query("SELECT COUNT(*) AS n FROM dbo.Notifications WHERE user_id=? AND title=N'Refund confirmed';",[user.user_id]);
      assert.equal(saved.n,1);
    } finally {
      socket.close();
    }
    const cancellation=await call(`/reservations/${id}/request-cancel`,"POST",{cancel_reason:"Fixture"},customer);
    assert.equal(cancellation.status,200,JSON.stringify(cancellation.body));
    const cancelApproval=await call(`/manager/reservations/${id}/resolve-cancel`,"PATCH",{decision:"process"},manager);
    assert.equal(cancelApproval.status,200,JSON.stringify(cancelApproval.body));
    assert.equal(cancelApproval.body.refund.amount,20000);
    const crossTypeDuplicate=await call(`/manager/deposit-refunds/${cancelApproval.body.refund.payment_id}/confirm`,"POST",{bank_reference:"FIXTURE-UPGRADE-BANK"},manager);
    assert.equal(crossTypeDuplicate.status,409);
  });

  await context.test("a late payOS deposit enters Review once and the API hides its QR", async () => {
    const [[reservation]]=await pool.query(`INSERT dbo.Reservations(order_code,contact_name,reservation_start_at,reservation_end_at,guest_count,deposit_amount,reservation_status)
      OUTPUT inserted.reservation_id VALUES(N'FUKU998342',N'Late Deposit Fixture',DATEADD(day,3,SYSDATETIME()),DATEADD(day,3,DATEADD(hour,2,SYSDATETIME())),1,50000,N'Awaiting Deposit');`);
    const id=Number(reservation.reservation_id);
    const client={paymentRequests:{async create({orderCode,amount}) {
      return {orderCode,amount,paymentLinkId:"fixture-late-deposit",checkoutUrl:`https://pay.payos.vn/${orderCode}`,qrCode:"fixture"};
    }}};
    const attempt=await createPayosAttempt({kind:"reservation",id,reference:"FUKU998342",amount:50000},client);
    const path=`/payments/payos/payment-links/${attempt.orderCode}/status`;
    await pool.query("UPDATE dbo.Reservations SET created_at=DATEADD(minute,-16,SYSDATETIME()) WHERE reservation_id=?;",[id]);
    const stale=await call(path,"POST",{},manager);
    assert.deepEqual([stale.body.data?.status,stale.body.data?.qrCode],["Stale",null]);
    const [[row]]=await pool.query("SELECT * FROM dbo.PayosPaymentAttempts WHERE order_code=?;",[attempt.orderCode]);
    const signedTransfer={orderCode:attempt.orderCode,paymentLinkId:row.payment_link_id,amount:50000,currency:"VND",reference:"FIXTURE-LATE-DEPOSIT",transactionDateTime:"2026-12-09 11:00:00",code:"00"};
    assert.deepEqual(await Promise.all([
      confirmPayosPayment(row,signedTransfer),
      confirmPayosPayment(row,signedTransfer),
    ]),["Review","Review"]);
    const review=await call(path,"POST",{},manager);
    assert.deepEqual([review.body.data?.status,review.body.data?.qrCode,review.body.data?.checkoutUrl],["Review",null,null]);
    const [[state]]=await pool.query(`SELECT r.reservation_status,
      (SELECT COUNT(*) FROM dbo.AuditLogs WHERE target_id=r.reservation_id AND action_name=N'RESERVATION_DEPOSIT_REVIEW') AS reviews,
      (SELECT COUNT(*) FROM dbo.Payments WHERE reservation_id=r.reservation_id) AS payments
      FROM dbo.Reservations r WHERE r.reservation_id=?;`,[id]);
    assert.deepEqual([state.reservation_status,state.reviews,state.payments],["Awaiting Deposit",1,0]);
    assert.equal((await call("/manager/payment-reviews", "GET", null, staff)).status, 403);
    const queue = await call("/manager/payment-reviews", "GET", null, manager);
    assert.equal(queue.status, 200, JSON.stringify(queue.body));
    const item = queue.body.data.find(entry => entry.target_table === "Reservations" && entry.target_id === id);
    assert.equal(item.paid_at, "2026-12-09 11:00:00");
    const resolvePath = `/manager/payment-reviews/${item.audit_log_id}/resolve`;
    const resolution = {bank_reference:"REFUND-FIXTURE-01", note:"Refund sent after verifying transfer."};
    assert.equal((await call(resolvePath, "POST", resolution, staff)).status, 403);
    const attempts = await Promise.all([call(resolvePath,"POST",resolution,manager),call(resolvePath,"POST",resolution,manager)]);
    for (const attempt of attempts) assert.equal(attempt.status, 200, JSON.stringify(attempt.body));
    assert.ok(!(await call("/manager/payment-reviews","GET",null,manager)).body.data.some(entry => entry.audit_log_id === item.audit_log_id));
    const [[resolutionCount]] = await pool.query(`SELECT COUNT(*) AS n FROM dbo.AuditLogs
      WHERE action_name=N'PAYMENT_REVIEW_RESOLVED' AND JSON_VALUE(new_value_json,'$.review_id')=?;`, [String(item.audit_log_id)]);
    assert.equal(resolutionCount.n, 1);
  });

  await context.test("guest payment quotes, status and cancellation use the booking payment session", async () => {
    const { issueReservationPayosToken } = await import("../src/services/payos.js");
    const [[booking]] = await pool.query(`INSERT dbo.Reservations(order_code,contact_name,reservation_start_at,reservation_end_at,guest_count,deposit_amount,reservation_status)
      OUTPUT inserted.reservation_id VALUES(N'FUKU123452',N'Guest Hold Fixture',DATEADD(day,4,SYSDATETIME()),DATEADD(day,4,DATEADD(hour,2,SYSDATETIME())),1,20000,N'Awaiting Deposit');`);
    const id = booking.reservation_id;
    const accessToken = await issueReservationPayosToken(id);
    const headers = { "X-Reservation-Token": accessToken };
    const statusPath = "/payments/reservations/" + id + "/status";
    const quotePath = "/payments/reservations/" + id + "/payment-quote?order_code=FUKU123452";
    assert.equal((await call(statusPath)).status, 404);
    assert.equal((await call(statusPath, "GET", undefined, undefined, headers)).status, 200);
    assert.equal((await call(quotePath, "GET", undefined, undefined, headers)).body.quote?.amount_due, 20000);
    assert.equal((await call("/reservations/" + id + "/abort-payment", "PATCH", { accessToken })).status, 200);
    assert.equal((await call(quotePath, "GET", undefined, undefined, headers)).status, 409);
  });

  await context.test("short deposits and stale payOS amounts enter review without confirming the hold", async () => {
    const [[booking]] = await pool.query(`INSERT dbo.Reservations(order_code,contact_name,reservation_start_at,reservation_end_at,guest_count,deposit_amount,reservation_status)
      OUTPUT inserted.reservation_id VALUES(N'FUKU123453',N'Amount Fixture',DATEADD(day,4,SYSDATETIME()),DATEADD(day,4,DATEADD(hour,2,SYSDATETIME())),1,50000,N'Awaiting Deposit');`);
    const id = booking.reservation_id;
    let response;
    const mockResponse = { status() { return this; }, json(body) { response = body; } };
    const shortPayment = { body: {
      transferType: "in", transferAmount: 10000, content: "FUKU123453", referenceCode: "FIXTURE-SHORT-DEPOSIT",
    }};
    await processBankTransfer(shortPayment, mockResponse);
    assert.equal(response.code, "DEPOSIT_REVIEW_REQUIRED");
    await processBankTransfer(shortPayment, mockResponse);
    assert.equal(response.code, "DEPOSIT_REVIEW_REQUIRED");

    const client = { paymentRequests: { async create({ orderCode, amount }) {
      return { orderCode, amount, paymentLinkId: "fixture-deposit-amount", checkoutUrl: "https://pay.payos.vn/fixture", qrCode: "fixture" };
    } } };
    const attempt = await createPayosAttempt({ kind: "reservation", id, reference: "FUKU123453", amount: 49000 }, client);
    assert.equal(attempt.amount, 50000);
    await pool.query("UPDATE dbo.Reservations SET deposit_amount=45000 WHERE reservation_id=?;", [id]);
    const [[row]] = await pool.query("SELECT * FROM dbo.PayosPaymentAttempts WHERE order_code=?;", [attempt.orderCode]);
    assert.equal(await confirmPayosPayment(row, {
      orderCode: attempt.orderCode, paymentLinkId: row.payment_link_id,
      amount: 50000, currency: "VND", reference: "FIXTURE-PREVIOUS-AMOUNT", code: "00",
    }), "Review");
    const [[state]] = await pool.query(`SELECT r.reservation_status,
      (SELECT COUNT(*) FROM dbo.AuditLogs WHERE target_id=r.reservation_id AND action_name=N'RESERVATION_DEPOSIT_REVIEW') AS reviews,
      (SELECT COUNT(*) FROM dbo.Payments WHERE reservation_id=r.reservation_id) AS payments
      FROM dbo.Reservations r WHERE r.reservation_id=?;`, [id]);
    assert.deepEqual([state.reservation_status, state.reviews, state.payments], ["Awaiting Deposit", 2, 0]);
  });

  await context.test("loyalty preorder discounts preserve the table fee and release the voucher on abort", async () => {
    const [[booking]] = await pool.query(`INSERT dbo.Reservations(customer_id,contact_name,reservation_start_at,reservation_end_at,guest_count,deposit_amount,final_total,reservation_status)
      OUTPUT inserted.reservation_id,inserted.customer_id
      SELECT user_id,N'Voucher Abort Fixture',DATEADD(day,6,SYSDATETIME()),DATEADD(day,6,DATEADD(hour,2,SYSDATETIME())),1,50000,70000,N'Awaiting Deposit'
      FROM dbo.UserAccounts WHERE email=N'payment-test-1@example.invalid';`);
    const id = booking.reservation_id;
    await pool.query(`INSERT dbo.PreorderItems(reservation_id,dish_id,quantity,unit_price)
      SELECT TOP (1) ?,dish_id,1,100000 FROM dbo.Dishes;`, [id]);
    const [[promotion]] = await pool.query(`INSERT dbo.Promotions(promotion_name,discount_type,discount_value,min_order_value,start_at,end_at,is_active,applicable_to)
      OUTPUT inserted.promotion_id
      VALUES(N'Fixture reservation voucher',N'Fixed',50000,0,DATEADD(day,-1,SYSDATETIME()),DATEADD(day,2,SYSDATETIME()),1,N'Both');`);
    const [[voucher]] = await pool.query(`INSERT dbo.CustomerPromotions(customer_id,promotion_id,points_spent,promo_code,status,expires_at)
      OUTPUT inserted.customer_promotion_id VALUES(?,?,10,N'FIXTURE-ABORT-VOUCHER',N'active',DATEADD(day,1,SYSDATETIME()));`,
      [booking.customer_id,promotion.promotion_id]);
    const applied = await call("/loyalty/apply-promotion", "POST", { customerPromotionId: voucher.customer_promotion_id, reservationId: id }, customer);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.deepEqual([applied.body.new_deposit_amount, applied.body.new_final_total], [35000, 35000]);
    const aborted = await call("/reservations/" + id + "/abort-payment", "PATCH", {}, customer);
    assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
    const [[after]] = await pool.query("SELECT status,used_in_reservation_id FROM dbo.CustomerPromotions WHERE customer_promotion_id=?;", [voucher.customer_promotion_id]);
    assert.deepEqual([after.status, after.used_in_reservation_id], ["active", null]);
  });

  await context.test("both online booking endpoints apply the same promo deposit and guest cap", async () => {
    const [[area]] = await pool.query(`INSERT dbo.RestaurantAreas(area_name)
      OUTPUT inserted.area_id VALUES(N'Fixture Pricing Dining');`);
    const [tables] = await pool.query(`INSERT dbo.RestaurantTables(area_id,table_number,capacity,static_qr_code)
      OUTPUT inserted.table_id VALUES(?,N'FIXTURE-PRICE-1',8,N'fixture-price-qr-1'),(?,N'FIXTURE-PRICE-2',8,N'fixture-price-qr-2');`,
      [area.area_id, area.area_id]);
    const [[dish]] = await pool.query(`SELECT TOP (1) d.dish_id,d.price FROM dbo.Dishes d JOIN dbo.MenuCategories c ON c.category_id=d.category_id
      WHERE d.is_available=1 AND d.price>0 AND d.dish_name NOT LIKE N'%Omakase%' AND c.category_name NOT LIKE N'%Omakase%';`);
    const [[promotion]] = await pool.query(`INSERT dbo.Promotions(promotion_name,discount_type,discount_value,min_order_value,start_at,end_at,is_active,applicable_to)
      OUTPUT inserted.promotion_id VALUES(N'Fixture Shared Promo',N'Percent',10,0,DATEADD(day,-2,SYSDATETIME()),DATEADD(day,2,SYSDATETIME()),1,N'Both');`);
    await pool.query("INSERT dbo.PromoCodes (promotion_id,promo_code,usage_limit) VALUES(?,N'FIXTURE-SHARED-PRICE',10);", [promotion.promotion_id]);
    const start = new Date();
    start.setDate(start.getDate() + 14);
    start.setHours(11, 0, 0, 0);
    const payload = {
      reservation_start_at: start.toISOString(),
      guest_count: 2,
      preferred_area_id: area.area_id,
      contact_name: "Fixture Booking",
      contact_phone: "0912345678",
      contact_email: "booking-fixture@example.invalid",
      preorder_items: [{ dish_id: dish.dish_id, quantity: 1 }],
      promo_code: "FIXTURE-SHARED-PRICE",
    };
    const preview = await call("/promotions/apply", "POST", { promo_code: payload.promo_code, cart_total: dish.price });
    assert.equal(preview.status, 401);
    const endpoints = ["/reservations/pre-save", "/reservations"];
    for (const [index, path] of endpoints.entries()) {
      const oversized = await call(path, "POST", {
        ...payload, guest_count: 11, table_ids: tables.map(t => t.table_id), book_entire_area: true,
      });
      assert.equal(oversized.status, 400);
      assert.match(oversized.body.message, /exceed 10/);
      const booking = { ...payload, table_ids: [tables[index].table_id] };
      const guestWithVoucher = await call(path, "POST", booking);
      assert.equal(guestWithVoucher.status, 401);
      const guest = await call(path, "POST", { ...booking, promo_code: undefined });
      assert.equal(guest.status, 201, JSON.stringify(guest.body));
      assert.equal(guest.body.deposit_amount, 20000 + Math.round(dish.price * 0.3));
      const guestId = guest.body.reservation_id ?? guest.body.reservation.reservation_id;
      const aborted = await call("/reservations/" + guestId + "/abort-payment", "PATCH", { accessToken: guest.body.payos_access_token });
      assert.equal(aborted.status, 200);
      const result = await call(path, "POST", booking, customer);
      assert.equal(result.status, 201, JSON.stringify(result.body));
      const expectedFood = dish.price - Math.round(dish.price * 0.1);
      const expectedDeposit = Math.round(expectedFood * 0.3);
      assert.deepEqual([result.body.deposit_amount,result.body.final_total],
        [20000 + expectedDeposit,expectedFood - expectedDeposit]);
      assert.match(result.body.payos_access_token, /^[a-f0-9]{64}$/);
      assert.match(result.body.order_code, index === 0 ? /^FUKU\d{10}$/ : /^RES\d+$/);
      const id = result.body.reservation_id ?? result.body.reservation.reservation_id;
      const [[stored]] = await pool.query("SELECT reservation_status, confirmed_at FROM dbo.Reservations WHERE reservation_id=?;", [id]);
      assert.deepEqual([stored.reservation_status, stored.confirmed_at], ["Awaiting Deposit", null]);
      if (index === 1) assert.equal(result.body.reservation.preorderItems.length, 1);
    }
  });

  await context.test("the isolated database has eight single-capacity Omakase seats and unique booking codes", async () => {
    const [[seats]] = await pool.query(`SELECT COUNT(*) AS count,MIN(capacity) AS minCapacity,MAX(capacity) AS maxCapacity
      FROM dbo.RestaurantTables WHERE table_number LIKE N'OMK-%';`);
    assert.deepEqual([seats.count,seats.minCapacity,seats.maxCapacity], [8,1,1]);
    const [[index]] = await pool.query(`SELECT is_unique FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.Reservations')
      AND name=N'UX_Reservations_order_code';`);
    assert.equal(Boolean(index.is_unique), true);
  });

  await context.test("expiring an unpaid booking restores only its unused loyalty voucher", async () => {
    const [[booking]] = await pool.query(`INSERT dbo.Reservations(customer_id, contact_name,reservation_start_at,reservation_end_at,guest_count,deposit_amount,reservation_status,created_at)
      OUTPUT inserted.reservation_id,inserted.customer_id
      SELECT user_id,N'Voucher Fixture',DATEADD(day,5,SYSDATETIME()),DATEADD(day,5,DATEADD(hour,2,SYSDATETIME())),1,20000,N'Awaiting Deposit',DATEADD(minute,-16,SYSDATETIME())
      FROM dbo.UserAccounts WHERE email=N'payment-test-1@example.invalid';`);
    const [[voucher]] = await pool.query(`INSERT dbo.CustomerPromotions(customer_id,promotion_id,points_spent,promo_code,status,expires_at,used_at,used_in_reservation_id)
      OUTPUT inserted.customer_promotion_id
      SELECT TOP (1) ?,promotion_id,10,N'FIXTURE-EXPIRY-VOUCHER',N'used',DATEADD(day,1,SYSDATETIME()),SYSDATETIME(),?
      FROM dbo.Promotions;`, [booking.customer_id, booking.reservation_id]);
    const { runExpirySweep } = await import("../src/services/cronService.js");
    await runExpirySweep();
    const [[after]] = await pool.query(`SELECT cp.status,cp.used_in_reservation_id,r.reservation_status
      FROM dbo.CustomerPromotions cp CROSS JOIN dbo.Reservations r
      WHERE cp.customer_promotion_id=? AND r.reservation_id=?;`, [voucher.customer_promotion_id, booking.reservation_id]);
    assert.deepEqual([after.status, after.used_in_reservation_id, after.reservation_status], ["active", null, "Cancelled"]);
  });

  await context.test("SQL locks prevent duplicate reminders and allow failed delivery to retry", async () => {
    await pool.query("UPDATE dbo.Reservations SET reminder_sent=1 WHERE reminder_sent=0 AND reservation_status=N'Await Check-in';");
    const [[reservation]]=await pool.query(`INSERT dbo.Reservations(contact_email,contact_name,reservation_start_at,reservation_end_at,guest_count,deposit_amount,reservation_status)
      OUTPUT inserted.reservation_id VALUES(N'fixture-reminder@example.invalid',N'Reminder Fixture',DATEADD(minute,45,SYSDATETIME()),DATEADD(hour,3,SYSDATETIME()),2,20000,N'Await Check-in');`);
    const {runReservationReminders}=await import("../src/services/reminderService.js");
    await runReservationReminders({sendEmail:async()=>({sent:false,error:"Fixture delivery failed"})});
    const [[pending]]=await pool.query("SELECT reminder_sent FROM dbo.Reservations WHERE reservation_id=?;",[reservation.reservation_id]);
    assert.equal(Boolean(pending.reminder_sent),false);
    let sends=0;
    const sendEmail=async()=>{
      sends++;
      await new Promise(resolve=>setTimeout(resolve,150));
      return {sent:true};
    };
    await Promise.all([runReservationReminders({sendEmail}),runReservationReminders({sendEmail}),runReservationReminders({sendEmail})]);
    await runReservationReminders({sendEmail});
    const [[done]]=await pool.query("SELECT reminder_sent FROM dbo.Reservations WHERE reservation_id=?;",[reservation.reservation_id]);
    assert.deepEqual([sends,Boolean(done.reminder_sent)],[1,true]);
  });
  await context.test("a lost payOS create response leaves a durable attempt and records the transfer only once", async () => {
    const [[booking]] = await pool.query(`INSERT dbo.Reservations(order_code,contact_name,reservation_start_at,reservation_end_at,guest_count,deposit_amount,reservation_status)
      OUTPUT inserted.reservation_id VALUES(N'RES998346',N'Durable Attempt',DATEADD(day,3,SYSDATETIME()),DATEADD(day,4,SYSDATETIME()),1,50000,N'Awaiting Deposit');`);
    const target = {kind:"reservation", id:booking.reservation_id, reference:"RES998346", amount:50000};
    let code;
    const lost = {paymentRequests:{async create({orderCode, expiredAt}) {
      code = orderCode;
      assert.ok(expiredAt > Date.now() / 1000 && expiredAt <= Math.ceil(Date.now() / 1000) + 900);
      const [[attempt]] = await pool.query("SELECT payment_status FROM dbo.PayosPaymentAttempts WHERE order_code=?", [code]);
      assert.equal(attempt.payment_status, "Creating");
      throw new Error("fixture response lost");
    }}};
    await assert.rejects(createPayosAttempt(target, lost), /fixture response lost/);
    let calls = 0;
    const retry = {paymentRequests:{
      async create({orderCode}) { assert.equal(orderCode, code); calls += 1; throw new Error("fixture already exists"); },
      async get() { return {orderCode:code, amount:50000, amountPaid:50000, id:"fixture-durable", status:"PAID",
        transactions:[{reference:"DURABLE-FIXTURE-01",transactionDateTime:"2026-12-09 11:00:00"}]}; },
    }};
    const paid = await createPayosAttempt(target, retry);
    assert.deepEqual([paid.orderCode, paid.status, calls], [code, "Completed", 1]);
    const [[attempt]] = await pool.query("SELECT * FROM dbo.PayosPaymentAttempts WHERE order_code=?", [code]);
    assert.equal(await confirmPayosPayment(attempt, {orderCode:code, paymentLinkId:"fixture-durable",
      amount:50000, currency:"VND", reference:"DURABLE-FIXTURE-01", code:"00"}), "Completed");
    const [[total]] = await pool.query("SELECT COUNT(*) AS n FROM dbo.Payments WHERE reservation_id=? AND transaction_ref=N'PAYOS:DURABLE-FIXTURE-01'", [booking.reservation_id]);
    assert.equal(total.n, 1);
  });

  await context.test("concurrent reservation checkouts reuse one link and signed webhook retries book one deposit", async () => {
    const [[booking]] = await pool.query(`INSERT dbo.Reservations(order_code,contact_name,reservation_start_at,reservation_end_at,guest_count,deposit_amount,reservation_status)
      OUTPUT inserted.reservation_id VALUES(N'RES998353',N'Parallel Checkout',DATEADD(day,3,SYSDATETIME()),DATEADD(day,4,SYSDATETIME()),1,50000,N'Awaiting Deposit');`);
    const reference = "RES998353";
    await pool.query("UPDATE dbo.Reservations SET created_at=DATEADD(minute,-3,created_at) WHERE reservation_id=?", [booking.reservation_id]);
    const expiresAt = Date.now() + 12 * 60_000;
    const target = {kind:"reservation", id:booking.reservation_id, reference, amount:50000, expiresAt};
    let creates = 0;
    let providerExpiry;
    const providerStarted = Promise.withResolvers();
    const finishProvider = Promise.withResolvers();
    const client = {paymentRequests:{async create({orderCode, amount, expiredAt}) {
      creates += 1;
      providerExpiry = expiredAt;
      providerStarted.resolve();
      await finishProvider.promise;
      return {orderCode, amount, paymentLinkId:`fixture-${orderCode}`, checkoutUrl:`https://pay.payos.vn/${orderCode}`, qrCode:"fixture"};
    }}};
    const firstRequest = createPayosAttempt(target, client);
    await Promise.race([providerStarted.promise, firstRequest]);
    const secondRequest = createPayosAttempt({...target, expiresAt:expiresAt - 1000}, client);
    finishProvider.resolve();
    const [first, second] = await Promise.all([firstRequest, secondRequest]);
    assert.equal(first.orderCode, second.orderCode);
    assert.equal(creates, 1);
    const [[deadline]] = await pool.query(`SELECT CONVERT(varchar(20), DATEDIFF_BIG(second, CONVERT(datetime2,'19700101'),
      DATEADD(minute, 15 - 420,created_at))) AS utc_epoch
      FROM dbo.Reservations WHERE reservation_id=?;`, [booking.reservation_id]);
    assert.equal(providerExpiry, Number(deadline.utc_epoch));

    const signingKey = randomBytes(32).toString("hex");
    const keys = ["PAYOS_CLIENT_ID", "PAYOS_API_KEY", "PAYOS_CHECKSUM_KEY"];
    const previous = keys.map(key => process.env[key]);
    try {
      Object.assign(process.env, {PAYOS_CLIENT_ID:"fixture", PAYOS_API_KEY:"fixture", PAYOS_CHECKSUM_KEY:signingKey});
      const {PayOS} = await import("@payos/node");
      const signer = new PayOS({clientId:"fixture", apiKey:"fixture", checksumKey:signingKey, logLevel:"off"});
      const data = {orderCode:first.orderCode,paymentLinkId:`fixture-${first.orderCode}`,
        amount:50000,currency:"VND",reference:"FIXTURE-PARALLEL-DEPOSIT",code:"00"};
      const signature = await signer.crypto.createSignatureFromObj(data, signingKey);
      const callback = {code:"00",success:true,data,signature};
      const deliveries = await Promise.all(Array.from({length:4}, () => call("/payments/payos/webhook","POST",callback)));
      for (const delivery of deliveries) assert.equal(delivery.status, 200, JSON.stringify(delivery.body));
    } finally {
      keys.forEach((key,index) => {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      });
    }

    const [[result]] = await pool.query(`SELECT r.reservation_status,
      (SELECT COUNT(*) FROM dbo.Payments p WHERE p.reservation_id=r.reservation_id AND p.payment_status=N'Completed') AS payments
      FROM dbo.Reservations r WHERE r.reservation_id=?;`, [booking.reservation_id]);
    assert.deepEqual([result.reservation_status,result.payments], ["Await Check-in",1]);
  });

  await context.test("only one live hold can take the last public voucher, and expired holds free its quota", async () => {
    const {canHoldPromoCode, consumePromoCode} = await import("../src/services/reservationPromoQuota.js");
    const [[promo]] = await pool.query(`INSERT dbo.Promotions(promotion_name,discount_type,discount_value,start_at,end_at,is_active,applicable_to)
      OUTPUT inserted.promotion_id VALUES(N'Last slot fixture',N'Fixed',5000,DATEADD(day,-1,SYSDATETIME()),DATEADD(day,1,SYSDATETIME()),1,N'Both');`);
    const [[voucher]] = await pool.query(`INSERT dbo.PromoCodes(promotion_id,promo_code,usage_limit,times_used,is_active)
      OUTPUT inserted.promo_code_id VALUES(?,N'LASTSLOTFIXTURE',1,0,1);`, [promo.promotion_id]);
    async function take(code) {
      const transaction = db.transaction();
      await transaction.begin();
      try {
        const available = await canHoldPromoCode(transaction, "LASTSLOTFIXTURE");
        if (available) await transaction.request().input("code", code).query(`
          INSERT dbo.Reservations(order_code,contact_name,reservation_start_at,reservation_end_at,guest_count,deposit_amount,reservation_status,applied_promo_code)
          VALUES(@code,N'Quota Fixture',DATEADD(day,3,SYSDATETIME()),DATEADD(day,4,SYSDATETIME()),1,50000,N'Awaiting Deposit',N'LASTSLOTFIXTURE');`);
        await transaction.commit();
        return available;
      } catch (error) {
        await transaction.rollback();
        throw error;
      }
    }
    assert.deepEqual((await Promise.all([take("RES998347"),take("RES998348")])).sort(), [false,true]);
    assert.equal(await consumePromoCode(db, voucher.promo_code_id), false);
    await pool.query("UPDATE dbo.Reservations SET created_at=DATEADD(minute,-16,SYSDATETIME()) WHERE applied_promo_code=N'LASTSLOTFIXTURE'");
    assert.equal(await take("RES998349"), true);
    await pool.query("UPDATE dbo.PromoCodes SET times_used=1 WHERE promo_code_id=?", [voucher.promo_code_id]);
    const received = await processBankTransfer({
      body:{transferType:"in", transferAmount:50000, content:"RES998349", referenceCode:"FIXTURE-VOUCHER-REVIEW"},
    }, {status(){return this;}, json(value){return value;}});
    assert.equal(received.code, "DEPOSIT_REVIEW_REQUIRED");
    const [[logged]] = await pool.query(`SELECT COUNT(*) AS n FROM dbo.AuditLogs
      WHERE action_name=N'RESERVATION_DEPOSIT_REVIEW'
        AND JSON_VALUE(new_value_json,'$.transaction_ref')=N'FIXTURE-VOUCHER-REVIEW'
        AND JSON_VALUE(new_value_json,'$.reason')=N'voucher_quota_exhausted';`);
    assert.equal(logged.n, 1);
  });

  await context.test("physical QR scan preserves merged and Omakase tables without exposing the printed credential", async () => {
    const primaryCode = randomBytes(32).toString("hex");
    const childCode = randomBytes(32).toString("hex");
    const [[primary]] = await pool.query(`INSERT dbo.RestaurantTables(area_id,table_number,capacity,table_status,static_qr_code)
      OUTPUT inserted.table_id SELECT TOP 1 area_id,N'TST-QR-PARENT',4,N'Occupied',? FROM dbo.RestaurantAreas WHERE area_name=N'Standard Area';`, [primaryCode]);
    await pool.query(`INSERT dbo.RestaurantTables(area_id,table_number,capacity,table_status,static_qr_code,merged_into_table_id)
      SELECT TOP 1 area_id,N'TST-QR-CHILD',4,N'Occupied',?,? FROM dbo.RestaurantAreas WHERE area_name=N'Standard Area';`, [childCode, primary.table_id]);
    const first = await call("/customer/qr-sessions/scan/" + primaryCode);
    const second = await call("/customer/qr-sessions/scan/" + childCode);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.body.session.token, second.body.session.token);
    assert.equal(first.body.session.static_qr_code, undefined);
    const [[seat]] = await pool.query("SELECT table_id,static_qr_code FROM dbo.RestaurantTables WHERE table_number=N'OMK-08'");
    await pool.query("UPDATE dbo.RestaurantTables SET table_status=N'Occupied' WHERE table_id=?", [seat.table_id]);
    const counter = await call("/customer/qr-sessions/scan/" + seat.static_qr_code);
    assert.equal(counter.status, 200);
    assert.equal(counter.body.session.area_name, "Omakase Area");
    await pool.query("UPDATE dbo.RestaurantTables SET static_qr_code=N'fixture-legacy-label' WHERE table_id=?", [seat.table_id]);
    const migration = new URL("../../database/RotateLegacyTableQr.sql", import.meta.url);
    const migrationSql = await readFile(migration, "utf8");
    await pool.query(migrationSql);
    const [[newSeat]] = await pool.query("SELECT static_qr_code FROM dbo.RestaurantTables WHERE table_id=?", [seat.table_id]);
    assert.match(newSeat.static_qr_code, /^[a-f0-9]{64}$/i);
    await pool.query(migrationSql);
    const [[after]] = await pool.query("SELECT static_qr_code FROM dbo.RestaurantTables WHERE table_id=?", [seat.table_id]);
    assert.equal(after.static_qr_code, newSeat.static_qr_code);
  });

  await context.test("stale cleanup preserves current occupancy and leaves unpaid bookings open", async () => {
    const {closeStaleReservations, closeAbandonedOrders} = await import("../src/services/staleDataCleaner.js");
    const [[table]] = await pool.query(`INSERT dbo.RestaurantTables(area_id,table_number,capacity,table_status,static_qr_code)
      OUTPUT inserted.table_id SELECT TOP 1 area_id,N'TST-STALE',4,N'Occupied',? FROM dbo.RestaurantAreas WHERE area_name=N'Standard Area';`, [randomBytes(32).toString("hex")]);
    async function dining(code, stale, paid, tableId = table.table_id) {
      const [[row]] = await pool.query(`INSERT dbo.Reservations(order_code,contact_name,reservation_start_at,reservation_end_at,guest_count,reservation_status)
        OUTPUT inserted.reservation_id VALUES(?,N'Cleanup Fixture',DATEADD(hour,?,SYSDATETIME()),DATEADD(hour,?,SYSDATETIME()),1,N'Dining');`,
        [code,stale?-33:-1,stale?-31:1]);
      const [[order]] = await pool.query(`INSERT dbo.Orders(reservation_id,table_id,order_type,order_status,subtotal,total_amount,amount_paid,created_at)
        OUTPUT inserted.order_id VALUES(?,?,N'Dine In',?,10000,10000,?,DATEADD(hour,?,SYSDATETIME()));`,
        [row.reservation_id,tableId,paid?"Paid":"Served",paid?10000:0,stale?-33:0]);
      return {...row,...order};
    }
    const old = await dining("RES998350", true, true);
    const unpaid = await dining("RES998351", true, false);
    const current = await dining("RES998352", false, false);
    await pool.query("INSERT dbo.ReservationTables(reservation_id,table_id) VALUES (?,?),(?,?)", [old.reservation_id,table.table_id,current.reservation_id,table.table_id]);
    await pool.query(`INSERT dbo.TableOccupancySessions(table_id,reservation_id,order_id,estimated_duration_min,estimated_release_at)
      VALUES (?,?,?,120,DATEADD(hour,2,SYSDATETIME()));`, [table.table_id,current.reservation_id,current.order_id]);
    const [[settledTable]] = await pool.query(`INSERT dbo.RestaurantTables(area_id,table_number,capacity,table_status,static_qr_code)
      OUTPUT inserted.table_id SELECT TOP 1 area_id,N'TST-STALE-PAID',4,N'Occupied',? FROM dbo.RestaurantAreas WHERE area_name=N'Standard Area';`, [randomBytes(32).toString("hex")]);
    const settled = await dining("RES998354", true, true, settledTable.table_id);
    await pool.query("INSERT dbo.ReservationTables(reservation_id,table_id) VALUES (?,?)", [settled.reservation_id,settledTable.table_id]);
    await pool.query(`INSERT dbo.TableOccupancySessions(table_id,reservation_id,order_id,estimated_duration_min,estimated_release_at)
      VALUES (?,?,?,120,DATEADD(hour,-30,SYSDATETIME()));`, [settledTable.table_id,settled.reservation_id,settled.order_id]);
    await pool.query(`INSERT dbo.QROrderSessions(table_id,reservation_id,token,session_status)
      VALUES (?,?,?,N'Active');`, [settledTable.table_id,settled.reservation_id,randomBytes(32).toString("hex")]);
    await closeAbandonedOrders();
    await closeStaleReservations();
    const [[status]] = await pool.query(`SELECT
      (SELECT reservation_status FROM dbo.Reservations WHERE reservation_id=?) AS old_status,
      (SELECT o.order_status FROM dbo.Orders o WHERE o.order_id=?) AS unpaid_order,
      (SELECT reservation_status FROM dbo.Reservations WHERE reservation_id=?) AS unpaid_status,
      (SELECT COUNT(*) FROM dbo.TableOccupancySessions WHERE reservation_id=? AND released_at IS NULL) AS open_sessions,
      (SELECT table_status FROM dbo.RestaurantTables WHERE table_id=?) AS table_status;`,
      [old.reservation_id,unpaid.order_id,unpaid.reservation_id,current.reservation_id,table.table_id]);
    assert.deepEqual([status.old_status,status.unpaid_order,status.unpaid_status,status.open_sessions,status.table_status],
      ["Completed","Served","Dining",1,"Occupied"]);
    const repeat = await closeStaleReservations();
    assert.equal(repeat.completed, 0);
    const [[settledStatus]] = await pool.query(`SELECT t.table_status,s.released_at,q.session_status
      FROM dbo.RestaurantTables t JOIN dbo.TableOccupancySessions s ON s.table_id=t.table_id
      JOIN dbo.QROrderSessions q ON q.table_id=t.table_id AND q.reservation_id=s.reservation_id
      WHERE t.table_id=? AND s.reservation_id=?;`, [settledTable.table_id,settled.reservation_id]);
    assert.ok(settledStatus.released_at);
    assert.deepEqual([settledStatus.table_status,settledStatus.session_status],["Cleaning","Closed"]);
  });
  await context.test("locking a user disconnects both tabs and leaves another account connected", async () => {
    const {io: connect} = await import("socket.io-client");
    const {getIO,userRoom} = await import("../src/socket.js");
    const [[account]] = await pool.query("SELECT user_id FROM dbo.UserAccounts WHERE email=N'payment-test-2@example.invalid';");
    const origin = `http://127.0.0.1:${server.address().port}`;
    const clients = [staff,staff,manager].map(token=>connect(origin,{auth:{token},transports:["websocket"],reconnection:false}));
    try {
      await Promise.all(clients.map(client=>once(client,"connect",{signal:AbortSignal.timeout(4000)})));
      assert.equal(getIO().sockets.adapter.rooms.get(userRoom(account.user_id))?.size, 2);
      const revoked = clients.slice(0,2).map(client=>once(client,"disconnect",{signal:AbortSignal.timeout(4000)}));
      const result = await call(`/admin/accounts/${account.user_id}/status`, "PUT", {}, admin);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.deepEqual((await Promise.all(revoked)).map(([reason])=>reason), ["io server disconnect","io server disconnect"]);
      assert.equal(clients[2].connected, true);
      assert.equal((await call("/staff/tables","GET",null,staff)).status, 401);
      const oldSocket = connect(origin,{auth:{token:staff},transports:["websocket"],reconnection:false});
      try {
        const [error] = await once(oldSocket,"connect_error",{signal:AbortSignal.timeout(4000)});
        assert.match(error.message,/Invalid realtime session/);
      } finally { oldSocket.close(); }
      assert.equal((await call(`/admin/accounts/${account.user_id}/status`,"PUT",{},admin)).status,200);
      assert.equal((await call("/staff/tables","GET",null,staff)).status,401);
      await pool.query("UPDATE dbo.UserAccounts SET session_revoked_at=DATEADD(second,1,SYSDATETIME()) WHERE user_id=?", [account.user_id]);
      const nextLogin = await call("/auth/login","POST",{email:"payment-test-2@example.invalid", password});
      assert.equal(nextLogin.status,200,JSON.stringify(nextLogin.body));
      assert.equal((await call("/staff/tables","GET",null,nextLogin.body.token)).status,200);
      const waiting = Promise.withResolvers();
      const continueHandshake = Promise.withResolvers();
      getIO().use((socket,next) => {
        if (socket.handshake.auth.token !== nextLogin.body.token) return next();
        waiting.resolve();
        void continueHandshake.promise.then(() => next());
      });
      const connecting = connect(origin,{auth:{token:nextLogin.body.token},transports:["websocket"],reconnection:false});
      try {
        await Promise.race([waiting.promise,once(connecting,"connect_error",{signal:AbortSignal.timeout(4000)}).then(([error])=>{throw error;})]);
        assert.equal((await call(`/admin/accounts/${account.user_id}/status`,"PUT",{},admin)).status,200);
        const disconnected = once(connecting,"disconnect",{signal:AbortSignal.timeout(4000)});
        continueHandshake.resolve();
        assert.equal((await disconnected)[0],"io server disconnect");
        assert.equal(getIO().sockets.adapter.rooms.has("room:staff"),false);
      } finally {
        continueHandshake.resolve();
        connecting.close();
      }
    } finally { clients.forEach(client=>client.close()); }
  });

  await context.test("a disabled and reactivated KDS device must activate with a new session", async () => {
    const {io: connect} = await import("socket.io-client");
    const {getIO} = await import("../src/socket.js");
    const created = await call("/admin/kds-devices","POST",{device_name:"KDS Regression Device",pin:"654321"},admin);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.data.device_id;
    const activated = await call("/kds/activate","POST",{device_id:id,pin:"654321"});
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    const oldToken = activated.body.token;
    const client = connect(`http://127.0.0.1:${server.address().port}`,{auth:{deviceToken:oldToken},transports:["websocket"],reconnection:false});
    try {
      await once(client,"connect",{signal:AbortSignal.timeout(4000)});
      assert.equal(getIO().sockets.adapter.rooms.get(`kds_device_${id}`)?.size,1);
      const revoked = once(client,"disconnect",{signal:AbortSignal.timeout(4000)});
      assert.equal((await call(`/admin/kds-devices/${id}`,"DELETE",null,admin)).status,200);
      assert.equal((await revoked)[0], "io server disconnect");
      assert.equal((await call(`/admin/kds-devices/${id}`,"PATCH",{is_active:true},admin)).status,200);
      assert.equal((await call("/kds/queue","GET",null,oldToken)).status,403);
      const again = await call("/kds/activate","POST",{device_id:id,pin:"654321"});
      assert.equal(again.status, 200);
      assert.equal((await call("/kds/queue","GET",null,again.body.token)).status,200);
    } finally { client.close(); }
  });

  await context.test("reading availability leaves no-show changes to the scheduled job", async () => {
    const {sweepNoShows} = await import("../src/services/noShowSweeper.js");
    const [[booking]] = await pool.query(`INSERT dbo.Reservations(order_code,contact_name,reservation_start_at,reservation_end_at,guest_count,reservation_status)
      OUTPUT inserted.reservation_id VALUES(N'RES998356',N'Scheduled No Show',DATEADD(hour,-2,SYSDATETIME()),DATEADD(hour,1,SYSDATETIME()),1,N'Await Check-in');`);
    assert.equal((await call("/reservations/availability?date=2030-01-01&time=11:00")).status,200);
    const [[before]] = await pool.query("SELECT reservation_status FROM dbo.Reservations WHERE reservation_id=?", [booking.reservation_id]);
    assert.equal(before.reservation_status,"Await Check-in");
    const {runMaintenanceJobs} = await import("../src/services/maintenanceJobs.js");
    const jobTimes = new Map();
    const redis = {exists:async key=>jobTimes.has(key),set:async (key,_value,{EX})=>jobTimes.set(key,EX)};
    await Promise.all([runMaintenanceJobs(redis,"fixture"),sweepNoShows()]);
    assert.equal(jobTimes.get("fixture:stale-data:done"),1800);
    const [[after]] = await pool.query("SELECT reservation_status FROM dbo.Reservations WHERE reservation_id=?", [booking.reservation_id]);
    assert.equal(after.reservation_status,"No Show");
  });

  await context.test("a failed no-show table release rolls back the booking and can safely retry", async () => {
    const {sweepNoShows} = await import("../src/services/noShowSweeper.js");
    const [[table]] = await pool.query(`INSERT dbo.RestaurantTables(area_id,table_number,capacity,table_status,static_qr_code)
      OUTPUT inserted.table_id SELECT TOP 1 area_id,N'TST-NS-RETRY',4,N'Reserved',? FROM dbo.RestaurantAreas WHERE area_name=N'Standard Area';`, [randomBytes(32).toString("hex")]);
    const [[booking]] = await pool.query(`INSERT dbo.Reservations(order_code,contact_name,reservation_start_at,reservation_end_at,guest_count,reservation_status)
      OUTPUT inserted.reservation_id VALUES(N'RES998357',N'No Show Rollback',DATEADD(hour,-2,SYSDATETIME()),DATEADD(hour,1,SYSDATETIME()),1,N'Await Check-in');`);
    await pool.query("INSERT dbo.ReservationTables(reservation_id,table_id) VALUES (?,?)",[booking.reservation_id,table.table_id]);
    await pool.query(`ALTER TABLE dbo.RestaurantTables ADD CONSTRAINT CK_FixtureNoShowRelease
      CHECK (table_number<>N'TST-NS-RETRY' OR table_status<>N'Available');`);
    async function state() {
      const [[result]] = await pool.query(`SELECT r.reservation_status,t.table_status FROM dbo.Reservations r
        JOIN dbo.ReservationTables rt ON rt.reservation_id=r.reservation_id
        JOIN dbo.RestaurantTables t ON t.table_id=rt.table_id WHERE r.reservation_id=?;`,[booking.reservation_id]);
      return [result.reservation_status,result.table_status];
    }
    try {
      await assert.rejects(sweepNoShows, /CK_FixtureNoShowRelease/);
      assert.deepEqual(await state(),["Await Check-in","Reserved"]);
    } finally {
      await pool.query("ALTER TABLE dbo.RestaurantTables DROP CONSTRAINT CK_FixtureNoShowRelease;");
    }
    await Promise.all([sweepNoShows(),sweepNoShows()]);
    assert.deepEqual(await state(),["No Show","Available"]);
  });

  await context.test("parallel assignment sweeps record one review event and notify each active staff member once", async () => {
    const {sweepTableAssignmentFinalization} = await import("../src/services/tableAssignmentFinalizer.js");
    const [[booking]] = await pool.query(`INSERT dbo.Reservations(order_code,contact_name,reservation_start_at,reservation_end_at,guest_count,reservation_status)
      OUTPUT inserted.reservation_id VALUES(N'RES998359',N'Assignment Review',DATEADD(minute,25,SYSDATETIME()),DATEADD(hour,2,SYSDATETIME()),1,N'Await Check-in');`);
    await Promise.all([sweepTableAssignmentFinalization(),sweepTableAssignmentFinalization()]);
    const [[counts]] = await pool.query(`SELECT
      (SELECT COUNT(*) FROM dbo.AuditLogs WHERE target_id=? AND action_name=N'TABLE_ASSIGNMENT_FINALIZATION_NEEDED') AS events,
      (SELECT COUNT(*) FROM dbo.UserAccounts WHERE role_id IN (2,3,4) AND is_active=1) AS staff,
      (SELECT COUNT(*) FROM dbo.Notifications WHERE notification_type=N'System' AND message_body LIKE ?) AS delivery;`,
      [booking.reservation_id,`Reservation #${booking.reservation_id} needs final table confirmation.%`]);
    assert.ok(counts.staff > 0);
    assert.deepEqual([counts.events,counts.delivery], [1,counts.staff]);
  });

  await context.test("local historical seed creates usable QR codes in its own empty database", async () => {
    const historicalDatabase = name + "_History";
    try {
      const output = execFileSync(process.execPath, ["backend/src/run_master_schema.js","--local-only","--seed-full"], {
        env:{...process.env,DB_DATABASE:historicalDatabase},encoding:"utf8",stdio:"pipe",timeout:45000,
      });
      assert.match(output,/Local restaurant database initialized/);
      const count = sqlcmd("-d",historicalDatabase,"-h","-1","-Q",
        `SET NOCOUNT ON; SELECT COUNT(*) FROM dbo.RestaurantTables
         WHERE LEN(static_qr_code)=64 AND static_qr_code NOT LIKE N'%[^0-9A-Fa-f]%';`);
      assert.ok(Number(count.trim()) >= 8);
      const orders = sqlcmd("-d",historicalDatabase,"-h","-1","-Q","SET NOCOUNT ON; SELECT COUNT(*) FROM dbo.Orders;");
      assert.ok(Number(orders.trim()) > 500);
    } finally {
      sqlcmd("-Q", `IF DB_ID(N'${historicalDatabase}') IS NOT NULL BEGIN
        ALTER DATABASE [${historicalDatabase}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
        DROP DATABASE [${historicalDatabase}];
      END;`);
    }
  });

  await context.test("production migrations are repeatable and the local initializer protects existing data", async () => {
    const { applyProductionMigrations } = await import("../src/services/productionMigrations.js");
    const [[before]] = await pool.query("SELECT COUNT(*) AS n FROM dbo.Reservations;");
    await assert.rejects(applyProductionMigrations(db, "NotTheFixtureDatabase"), /Restore the restaurant database/);
    for (let i=0;i<2;i++) await applyProductionMigrations(db, name);
    const [[after]] = await pool.query("SELECT COUNT(*) AS n FROM dbo.Reservations;");
    assert.equal(after.n, before.n);
    assert.throws(() => execFileSync(process.execPath, ["backend/src/run_master_schema.js","--local-only"], {
      env:process.env, encoding:"utf8", stdio:"pipe",
    }), error=>/Database is not empty/.test(error.stderr));
    assert.throws(() => execFileSync(process.execPath, ["backend/src/index.js","--local-only"], {
      env:{...process.env,DB_SERVER:"fixture.invalid"}, encoding:"utf8", stdio:"pipe",
    }), error=>/requires a SQL Server on this computer/.test(error.stderr));
    const newDatabase = name + "_New";
    try {
      const initialized = execFileSync(process.execPath, ["backend/src/run_master_schema.js","--local-only"], {
        env:{...process.env,DB_DATABASE:newDatabase},encoding:"utf8",stdio:"pipe",
      });
      assert.match(initialized,/Local restaurant database initialized/);
      const seats = sqlcmd("-d",newDatabase,"-h","-1","-Q",`SET NOCOUNT ON; SELECT COUNT(*) FROM dbo.RestaurantTables t
        JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id WHERE a.area_name=N'Omakase Area' AND t.capacity=1;`);
      assert.equal(Number(seats.trim()),8);
    } finally {
      sqlcmd("-Q", `IF DB_ID(N'${newDatabase}') IS NOT NULL BEGIN
        ALTER DATABASE [${newDatabase}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
        DROP DATABASE [${newDatabase}];
      END;`);
    }
    const [[safe]] = await pool.query("SELECT COUNT(*) AS n FROM dbo.Reservations;");
    assert.equal(safe.n, before.n);
  });

});
