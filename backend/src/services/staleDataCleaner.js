// Housekeeping for data that is left behind when staff forget to close things:
//  2. unpaid orders that have been abandoned for more than 24 hours
//  3. tables stuck in "Cleaning" for more than an hour
// Runs once at start-up and then on a schedule (see index.js). Every step is safe to repeat.
import pool from "../db.js";
import { getIO } from "../socket.js";

const STALE_ORDER_HOURS = 24;
const STUCK_CLEANING_MINUTES = 60;

export async function closeAbandonedOrders() {
  const [rows] = await pool.query(
    `DECLARE @cancelled TABLE (order_id int);
      UPDATE o
        SET order_status = N'Cancelled', updated_at = SYSDATETIME()
        OUTPUT inserted.order_id INTO @cancelled
        FROM dbo.Orders o
       WHERE o.order_status = N'Open' AND o.amount_paid = 0 AND o.reservation_id IS NULL
         AND o.created_at < DATEADD(hour, -${STALE_ORDER_HOURS}, SYSDATETIME())
         AND NOT EXISTS (SELECT 1 FROM dbo.OrderItems i WHERE i.order_id = o.order_id)
         AND NOT EXISTS (SELECT 1 FROM dbo.TableOccupancySessions s
           WHERE (s.table_id = o.table_id OR s.order_id = o.order_id) AND s.released_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM dbo.QROrderSessions q
           WHERE q.table_id = o.table_id AND q.session_status = N'Active')
         AND NOT EXISTS (SELECT 1 FROM dbo.Payments p
           WHERE p.order_id = o.order_id AND p.payment_status = N'Completed');
      SELECT order_id FROM @cancelled;`
  );
  return rows.length;
}

// Kitchen tickets whose table session was closed with the order still unpaid: nobody is left to eat them.
const ORPHAN_TICKET_MINUTES = 30;
export async function cancelOrphanKitchenTickets() {
  const [rows] = await pool.query(
    `DECLARE @c TABLE (order_item_id int);
      UPDATE kt
         SET kitchen_status = N'Cancelled', cancelled_at = SYSDATETIME()
         OUTPUT inserted.order_item_id INTO @c
         FROM dbo.KitchenTickets kt
         JOIN dbo.OrderItems oi ON oi.order_item_id = kt.order_item_id
         JOIN dbo.Orders o ON o.order_id = oi.order_id
         JOIN dbo.QROrderSessions q ON q.qr_session_id = o.qr_session_id
        WHERE kt.kitchen_status IN (N'Pending', N'Sent To Kitchen')
          AND q.session_status = N'Closed'
          AND q.closed_at < DATEADD(minute, -${ORPHAN_TICKET_MINUTES}, SYSDATETIME())
          AND o.order_status NOT IN (N'Paid', N'Cancelled');
      UPDATE oi SET item_status = N'Cancelled', updated_at = SYSDATETIME()
        FROM dbo.OrderItems oi JOIN @c c ON c.order_item_id = oi.order_item_id
       WHERE oi.item_status IN (N'Pending', N'Sent To Kitchen');
      SELECT order_item_id FROM @c;`
  );
  return rows.length;
}

export async function releaseStuckCleaningTables() {
  const [rows] = await pool.query(
    `SELECT t.table_id
       FROM dbo.RestaurantTables t
      WHERE t.table_status = N'Cleaning'
        AND t.updated_at < DATEADD(minute, -${STUCK_CLEANING_MINUTES}, SYSDATETIME())`
  );
  if (!rows?.length) return 0;
  const ids = rows.map((r) => Number(r.table_id)).filter(Number.isFinite);
  if (!ids.length) return 0;
  // A table that has been "Cleaning" for an hour cannot still be in use: close any orphaned open session.
  await pool.query(
    `UPDATE dbo.TableOccupancySessions
        SET released_at = SYSDATETIME(), release_trigger = N'ManualRelease', updated_at = SYSDATETIME()
      WHERE released_at IS NULL AND table_id IN (${ids.join(",")})`
  );
  await pool.query(
    `UPDATE dbo.RestaurantTables SET table_status = N'Available', updated_at = SYSDATETIME()
      WHERE table_id IN (${ids.join(",")}) AND table_status = N'Cleaning'`
  );
  const io = getIO();
  if (io) {
    for (const id of ids) {
      io.to("room:manager").to("room:staff").emit("table:status_changed", {
        table_id: id,
        table_status: "Available",
        reason: "cleaning_timeout",
        timestamp: new Date().toISOString(),
      });
    }
  }
  return ids.length;
}

const SESSION_HOURS = "10:00 – 15:00 · 17:00 – 22:00";
const CONTACT_DEFAULTS = {
  restaurant_phone: "0966 783 333",
  restaurant_address: "128 Đỗ Bá, Đà Nẵng, Việt Nam",
  restaurant_email: "tiendat1177sg@gmail.com",
};

// Điền SĐT/địa chỉ/email còn trống và thay chuỗi giờ mẫu sai bằng giờ thật.
export async function ensureContactSettings() {
  const [rows] = await pool.query(
    "SELECT setting_key, setting_value FROM dbo.RestaurantSettings"
  );
  const cur = new Map((rows || []).map((r) => [r.setting_key, String(r.setting_value ?? "").trim()]));
  const wanted = { ...CONTACT_DEFAULTS };
  let changed = 0;
  const upsert = async (key, value) => {
    if (cur.has(key)) {
      await pool.query("UPDATE dbo.RestaurantSettings SET setting_value = ? WHERE setting_key = ?", [value, key]);
    } else {
      await pool.query("INSERT INTO dbo.RestaurantSettings (setting_key, setting_value) VALUES (?, ?)", [key, value]);
    }
    changed += 1;
  };
  for (const [k, v] of Object.entries(wanted)) {
    if (!cur.get(k)) await upsert(k, v);
  }
  for (const k of ["hours_mon_thu", "hours_fri_sat", "hours_sunday"]) {
    const v = cur.get(k);
    if (!v) await upsert(k, SESSION_HOURS);
  }
  // Giới hạn đặt bàn online: tối đa 10 khách (nhiều hơn phải liên hệ nhà hàng).
  const mg = cur.get("max_guests");
  if (!mg) await upsert("max_guests", "10");
  return changed;
}

// Đơn đặt bàn quá hạn > 24h mà sweeper bỏ sót.
export async function closeStaleReservations() {
  const base = "COALESCE(reservation_start_at, created_at) < DATEADD(hour, -24, SYSDATETIME())";
  const [a] = await pool.query(
    `UPDATE dbo.Reservations SET reservation_status = N'No Show', updated_at = SYSDATETIME()
      OUTPUT inserted.reservation_id
      WHERE reservation_status = N'Await Check-in' AND ${base}`
  );
  const [b] = await pool.query(
    `UPDATE dbo.Reservations SET reservation_status = N'Cancelled', updated_at = SYSDATETIME()
      OUTPUT inserted.reservation_id
      WHERE reservation_status IN (N'Pending Request', N'Awaiting Deposit') AND ${base}`
  );
  const [closed] = await pool.query(`
    SET XACT_ABORT ON;
    BEGIN TRANSACTION;
    DECLARE @completed TABLE (reservation_id int PRIMARY KEY);
    DECLARE @released TABLE (table_id smallint);

    UPDATE r SET reservation_status = N'Completed', updated_at = SYSDATETIME()
    OUTPUT inserted.reservation_id INTO @completed
    FROM dbo.Reservations r
    WHERE r.reservation_status = N'Dining'
      AND r.reservation_end_at < DATEADD(hour, -24, SYSDATETIME())
      AND EXISTS (SELECT 1 FROM dbo.Orders o WITH (UPDLOCK, HOLDLOCK)
        WHERE o.reservation_id = r.reservation_id AND o.order_status = N'Paid')
      AND NOT EXISTS (SELECT 1 FROM dbo.Orders o WITH (UPDLOCK, HOLDLOCK)
        WHERE o.reservation_id = r.reservation_id AND o.order_status NOT IN (N'Paid', N'Cancelled'))
      AND NOT EXISTS (
        SELECT 1 FROM dbo.TableOccupancySessions s WITH (UPDLOCK, HOLDLOCK)
        JOIN dbo.Orders o WITH (UPDLOCK, HOLDLOCK) ON o.order_id = s.order_id
        WHERE s.reservation_id = r.reservation_id AND s.released_at IS NULL
          AND o.order_status NOT IN (N'Paid', N'Cancelled')
      );

    UPDATE s SET released_at = SYSDATETIME(), updated_at = SYSDATETIME()
    OUTPUT inserted.table_id INTO @released
    FROM dbo.TableOccupancySessions s
    JOIN @completed c ON c.reservation_id = s.reservation_id
    WHERE s.released_at IS NULL;

    UPDATE q SET session_status = N'Closed', closed_at = SYSDATETIME()
    FROM dbo.QROrderSessions q
    JOIN @completed c ON c.reservation_id = q.reservation_id
    WHERE q.session_status IN (N'Active', N'Pending');

    UPDATE t SET table_status = N'Cleaning', updated_at = SYSDATETIME()
    FROM dbo.RestaurantTables t
    WHERE t.table_status = N'Occupied'
      AND EXISTS (SELECT 1 FROM @released r WHERE r.table_id = t.table_id)
      AND NOT EXISTS (SELECT 1 FROM dbo.TableOccupancySessions s WITH (UPDLOCK, HOLDLOCK)
        WHERE s.table_id = t.table_id AND s.released_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM dbo.Orders o WITH (UPDLOCK, HOLDLOCK)
        WHERE o.table_id = t.table_id AND o.order_status NOT IN (N'Paid', N'Cancelled'))
      AND NOT EXISTS (SELECT 1 FROM dbo.QROrderSessions q WITH (UPDLOCK, HOLDLOCK)
        WHERE q.table_id = t.table_id AND q.session_status IN (N'Active', N'Pending'));

    COMMIT;
    SELECT reservation_id FROM @completed;
  `);
  return { noShow: a?.length || 0, cancelled: b?.length || 0, completed: closed.length };
}

export async function runStaleDataCleanup({includeLocalDefaults = false} = {}) {
  const result = {};
  for (const [name, fn] of [
    ["abandonedOrders", closeAbandonedOrders],
    ["stuckCleaningTables", releaseStuckCleaningTables],
    ["orphanKitchenTickets", cancelOrphanKitchenTickets],
    ...(includeLocalDefaults ? [["contactSettings", ensureContactSettings]] : []),
    ["staleReservations", closeStaleReservations],
  ]) {
    try {
      result[name] = await fn();
    } catch (err) {
      (result.failed ??= []).push(name);
      console.warn(`[Cleanup] ${name} failed:`, err.message);
    }
  }
  if (Object.values(result).some(value => typeof value === "number" ? value !== 0 : Object.values(value).some(Boolean))) {
    console.log("[Cleanup]", JSON.stringify(result));
  }
  return result;
}
