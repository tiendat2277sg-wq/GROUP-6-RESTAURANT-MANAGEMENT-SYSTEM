// Housekeeping for data that is left behind when staff forget to close things:
//  1. leftover "virtual" tables from the old merge feature (K-01-V1 ...)
//  2. unpaid orders that have been abandoned for more than 24 hours
//  3. tables stuck in "Cleaning" for more than an hour
// Runs once at start-up and then on a schedule (see index.js). Every step is safe to repeat.
import pool from "../db.js";
import { getIO } from "../socket.js";

const STALE_ORDER_HOURS = 24;
const STUCK_CLEANING_MINUTES = 60;

export async function cleanVirtualTables() {
  const [found] = await pool.query(
    `SELECT table_id, table_number FROM dbo.RestaurantTables
      WHERE table_number LIKE N'%-V[0-9]%' OR table_number LIKE N'V-[0-9]%'`
  );
  if (!found?.length) return { deleted: 0, deactivated: 0 };
  await pool.query(
    `UPDATE dbo.RestaurantTables SET merged_into_table_id = NULL
      WHERE table_number LIKE N'%-V[0-9]%' OR table_number LIKE N'V-[0-9]%'`
  );
  let deleted = 0, deactivated = 0;
  for (const row of found) {
    try {
      await pool.query("DELETE FROM dbo.RestaurantTables WHERE table_id = ?", [row.table_id]);
      deleted += 1;
    } catch {
      // still referenced by reservations/orders: keep the history, just take it out of use
      await pool.query("UPDATE dbo.RestaurantTables SET table_status = N'Inactive' WHERE table_id = ?", [row.table_id]);
      deactivated += 1;
    }
  }
  return { deleted, deactivated };
}

export async function closeAbandonedOrders() {
  const [rows] = await pool.query(
    `SELECT o.order_id
       FROM dbo.Orders o
       LEFT JOIN dbo.Reservations r ON r.reservation_id = o.reservation_id
      WHERE o.order_status IN (N'Open', N'Sent To Kitchen', N'Partially Served', N'Served', N'Billed')
        AND o.amount_paid = 0
        AND o.created_at < DATEADD(hour, -${STALE_ORDER_HOURS}, SYSDATETIME())
        AND (
          o.reservation_id IS NULL
          OR r.reservation_end_at < DATEADD(hour, -${STALE_ORDER_HOURS}, SYSDATETIME())
          OR r.reservation_status IN (N'Completed', N'No Show', N'Cancelled')
        )`
  );
  if (!rows?.length) return 0;
  const ids = rows.map((r) => Number(r.order_id)).filter(Number.isFinite);
  await pool.query(
    `UPDATE dbo.Orders
        SET order_status = N'Cancelled',
            order_note = LEFT(CONCAT(COALESCE(order_note, N''), N' [Tự động huỷ: quá ${STALE_ORDER_HOURS} giờ chưa thanh toán]'), 1000),
            updated_at = SYSDATETIME()
      WHERE order_id IN (${ids.join(",")})`
  );
  return ids.length;
}

export async function releaseStuckCleaningTables() {
  const [rows] = await pool.query(
    `SELECT t.table_id
       FROM dbo.RestaurantTables t
      WHERE t.table_status = N'Cleaning'
        AND t.updated_at < DATEADD(minute, -${STUCK_CLEANING_MINUTES}, SYSDATETIME())
        AND NOT EXISTS (
          SELECT 1 FROM dbo.TableOccupancySessions s
           WHERE s.table_id = t.table_id AND s.released_at IS NULL
        )`
  );
  if (!rows?.length) return 0;
  const ids = rows.map((r) => Number(r.table_id)).filter(Number.isFinite);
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
const STALE_HOURS = new Set(["7:00 AM — 12:00 AM", "7:00 PM — 10:00 PM"]);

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
    if (!v || STALE_HOURS.has(v)) await upsert(k, SESSION_HOURS);
  }
  // Giới hạn đặt bàn online: tối đa 10 khách (nhiều hơn phải liên hệ nhà hàng).
  const mg = cur.get("max_guests");
  if (!mg || mg === "12") await upsert("max_guests", "10");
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
  // Đơn Dining quá 24h: đóng đơn, đóng phiên bàn đang mở và trả bàn về Available.
  const [dining] = await pool.query(
    `SELECT reservation_id FROM dbo.Reservations
      WHERE reservation_status = N'Dining' AND ${base}`
  );
  let completed = 0;
  for (const row of dining || []) {
    const id = Number(row.reservation_id);
    if (!Number.isFinite(id)) continue;
    try {
      await pool.query(
        `UPDATE s SET s.released_at = SYSDATETIME()
           FROM dbo.TableOccupancySessions s
           JOIN dbo.ReservationTables rt ON rt.table_id = s.table_id
          WHERE rt.reservation_id = ? AND s.released_at IS NULL`,
        [id]
      );
      await pool.query(
        `UPDATE t SET t.table_status = N'Available', t.updated_at = SYSDATETIME()
           FROM dbo.RestaurantTables t
           JOIN dbo.ReservationTables rt ON rt.table_id = t.table_id
          WHERE rt.reservation_id = ? AND t.table_status IN (N'Occupied', N'Reserved')
            AND NOT EXISTS (SELECT 1 FROM dbo.TableOccupancySessions x WHERE x.table_id = t.table_id AND x.released_at IS NULL)`,
        [id]
      );
      await pool.query(
        "UPDATE dbo.Reservations SET reservation_status = N'Completed', updated_at = SYSDATETIME() WHERE reservation_id = ? AND reservation_status = N'Dining'",
        [id]
      );
      completed += 1;
    } catch (err) {
      console.warn(`[Cleanup] could not close Dining reservation ${id}:`, err.message);
    }
  }
  const c = { length: completed };
  return { noShow: a?.length || 0, cancelled: b?.length || 0, completed: c.length };
}

export async function runStaleDataCleanup() {
  const result = {};
  for (const [name, fn] of [
    ["virtualTables", cleanVirtualTables],
    ["abandonedOrders", closeAbandonedOrders],
    ["stuckCleaningTables", releaseStuckCleaningTables],
    ["contactSettings", ensureContactSettings],
    ["staleReservations", closeStaleReservations],
  ]) {
    try {
      result[name] = await fn();
    } catch (err) {
      console.warn(`[Cleanup] ${name} failed:`, err.message);
    }
  }
  const changed = JSON.stringify(result);
  if (changed !== '{"virtualTables":{"deleted":0,"deactivated":0},"abandonedOrders":0,"stuckCleaningTables":0,"contactSettings":0,"staleReservations":{"noShow":0,"cancelled":0,"completed":0}}') {
    console.log("[Cleanup]", changed);
  }
  return result;
}
