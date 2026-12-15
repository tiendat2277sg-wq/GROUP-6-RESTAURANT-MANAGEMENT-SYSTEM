import { request as rawRequest, authHeaders, profileRequestHeaders, createApiError, loadAuthUser } from "@/core/api/httpClient.js";

// Every manager/admin endpoint is protected. Always attach the session token
// (Authorization + X-User-Id); a request without it gets 401, and the shared
// http client treats 401 as "session expired" and signs the user out.
function request(path, options = {}) {
  return rawRequest(path, {
    ...options,
    headers: { ...authHeaders(), ...(options.headers || {}) },
  });
}
import { asArray } from "@/core/utils/asArray.js";
import { STAFF_ASSIGNABLE_ROLES } from "@/shared/constants.js";

const MOCK_DELAY = 220;

function mock(data) {
  return new Promise((resolve) => {
    setTimeout(() => resolve({ source: "mock", data }), MOCK_DELAY);
  });
}

async function managerGet(path) {
  const res = await request(path, {method:"GET"});
  if (!res?.success || res.data == null) throw createApiError(res?.message || "Could not load manager data.");
  return {source:"api",data:res.data};
}

let pendingOverview;
function fetchOverview() {
  pendingOverview ??= managerGet("/staff/overview").finally(() => { pendingOverview = null; });
  return pendingOverview;
}

export async function fetchKpis() {
  const {data} = await fetchOverview();
  return {source:"api",data:data.kpis};
}

export async function fetchRevenueSeries() {
  const res = await managerGet("/staff/reports/revenue");
  if (res.source === "api") {
    const rawData = Array.isArray(res.data) ? res.data : [];
    const parsedData = rawData.map(item => ({
      ...item,
      dateObj: new Date(item.date),
      revenue: Number(item.revenue || 0),
      reservations: Number(item.reservations || 0),
    }));
    return { source: "api", data: parsedData };
  }
  return res;
}

export function sortReservationsChronologically(rows) {
  return [...asArray(rows)].sort(
    (a, b) =>
      new Date(a?.reservation_start_at || 0).getTime() -
      new Date(b?.reservation_start_at || 0).getTime()
  );
}


export async function fetchPendingReservations(userId) {
  const res = await managerAuthRequest("/manager/reservations/pending", { method: "GET" }, userId);
  if (res?.success) {
    return { source: "api", data: sortReservationsChronologically(res.reservations ?? []) };
  }
  throw createApiError("Could not load reservations.");
}

export async function fetchAllReservations(userId, params = {}) {
  const queryStr = new URLSearchParams(params).toString();
  const res = await managerAuthRequest(`/manager/reservations/all?${queryStr}`, { method: "GET" }, userId);
  if (res?.success) {
    return { 
      source: "api", 
      data: sortReservationsChronologically(res.reservations ?? []),
      totalCount: res.totalCount,
      totalPages: res.totalPages,
      statusCounts: res.statusCounts,
      currentPage: res.currentPage
    };
  }
  throw createApiError("Could not load reservations.");
}

export async function getAllReservations(userId) {
  const res = await managerAuthRequest(
    `/manager/reservations/all`,
    { method: "GET" },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not fetch reservations.");
  }
  return res.reservations;
}

export async function confirmReservation(reservationId, tableIds, userId) {
  const res = await managerAuthRequest(
    `/manager/reservations/${reservationId}/confirm`,
    {
      method: "PATCH",
      body: JSON.stringify({ table_ids: tableIds }),
    },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not confirm reservation.");
  }
  return res.data;
}

export async function rejectReservation(reservationId, reason, userId) {
  const cleanReason = String(reason || "Rejected by manager").trim();
  const res = await managerAuthRequest(
    `/manager/reservations/${reservationId}/reject`,
    {
      method: "PATCH",
      body: JSON.stringify({ reason: cleanReason, cancel_reason: cleanReason, cancellation_reason: cleanReason }),
    },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not reject reservation.");
  }
  return res;
}

export async function cancelReservation(reservationId, reason, userId) {
  const cleanReason = String(reason || "Cancelled by manager").trim();
  const res = await managerAuthRequest(
    `/manager/reservations/${reservationId}/cancel`,
    {
      method: "PATCH",
      body: JSON.stringify({ reason: cleanReason, cancel_reason: cleanReason, cancellation_reason: cleanReason }),
    },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not cancel reservation.");
  }
  return res;
}

export async function getReservationDetails(reservationId, userId) {
  const res = await managerAuthRequest(
    `/manager/reservations/${reservationId}`,
    { method: "GET" },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not fetch reservation details.");
  }
  return res.data;
}

export async function getReservationHistory(reservationId, userId) {
  const res = await managerAuthRequest(
    `/manager/reservations/${reservationId}/history`,
    { method: "GET" },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not fetch reservation history.");
  }
  return res.history;
}

export async function updateReservation(reservationId, payload, userId) {
  const res = await managerAuthRequest(
    `/manager/reservations/${reservationId}`,
    {
      method: "PATCH",
      body: JSON.stringify(payload),
    },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not update reservation.");
  }
  return res.data;
}

export async function resolveEditRequest(reservationId, decision, rejectReason, userId) {
  const res = await managerAuthRequest(
    `/manager/reservations/${reservationId}/resolve-edit`,
    {
      method: "POST",
      body: JSON.stringify({ decision, reject_reason: rejectReason || "" }),
    },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not resolve edit request.");
  }
  return res;
}

export function fetchTables() {
  return managerGet("/staff/tables/status").then((res) => ({
    ...res,
    data: asArray(res.data),
  }));
}

export function fetchDishes() {
  return managerGet("/menu").then((res) => {
    const data = asArray(res.data).map(d => ({
      ...d,
      dish_name: d.dish_name || d.name,
      category_name: d.category_name || d.category,
      prep_minutes: d.prep_minutes !== undefined ? d.prep_minutes : (d.prep_time_minutes || 0)
    }));
    return {
      ...res,
      data,
    };
  });
}

export async function addDish(payload, userId) {
  const res = await managerAuthRequest("/manager/menu", {
    method: "POST",
    body: JSON.stringify(payload)
  }, userId);
  if (!res?.success) throw createApiError(res?.message || "Could not add dish");
  return res;
}

export async function updateDish(dishId, payload, userId) {
  const res = await managerAuthRequest(`/manager/menu/${dishId}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  }, userId);
  if (!res?.success) throw createApiError(res?.message || "Could not update dish");
  return res;
}

export async function deleteDish(dishId, userId) {
  const res = await managerAuthRequest(`/manager/menu/${dishId}`, {
    method: "DELETE"
  }, userId);
  if (!res?.success) throw createApiError(res?.message || "Could not delete dish");
  return res;
}

export function fetchBestSellers(filter = "month") {
  return managerGet(`/staff/best-selling?filter=${filter}`).then((res) => ({
    ...res,
    data: asArray(res.data),
  }));
}

export async function updateTableApi(tableId, payload, userId) {
  const res = await managerAuthRequest(
    `/manager/tables/${tableId}`,
    {
      method: "PATCH",
      body: JSON.stringify(payload),
    },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not update table.");
  }
  return res.data;
}

export async function deleteTableApi(tableId, userId) {
  const res = await managerAuthRequest(
    `/manager/tables/${tableId}`,
    { method: "DELETE" },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not delete table.");
  }
  return res;
}

function inferKitchenStatus(items) {
  const list = asArray(items);
  if (!list.length) return "queued";
  const statuses = list.map((item) =>
    String(item.item_status ?? "").trim().toLowerCase()
  );
  if (statuses.every((s) => s === "served" || s === "done")) return "done";
  if (statuses.some((s) => s === "ready")) return "ready";
  if (statuses.some((s) => s === "cooking" || s === "preparing")) return "cooking";
  return "queued";
}

function mapActiveTablesToOrders(payload) {
  return asArray(payload?.tables)
    .filter((row) => row?.order_id != null)
    .map((row) => {
      const items = asArray(row.items);
      const total = items.reduce(
        (sum, item) =>
          sum + (Number(item.unit_price) || 0) * (Number(item.quantity) || 0),
        0
      );
      return {
        order_id: row.order_id,
        order_number: `#${row.order_id}`,
        table_label: row.table_number ?? row.area_name ?? "—",
        items_count: items.length,
        total,
        status: "in_progress",
        kitchen_status: inferKitchenStatus(items),
      };
    });
}

export async function fetchOrders() {
  const res = await managerGet("/staff/orders/active");
  if (res.source === "api") {
    const data = Array.isArray(res.data)
      ? res.data
      : mapActiveTablesToOrders(res.data);
    return { source: res.source, data };
  }
  return { ...res, data: asArray(res.data) };
}

export function fetchKitchen() {
  return managerGet("/staff/kitchen");
}

function filterSubordinateStaff(list) {
  const allowed = new Set(STAFF_ASSIGNABLE_ROLES);
  return (Array.isArray(list) ? list : []).filter((member) =>
    allowed.has(String(member?.role_name ?? "").trim())
  );
}

export async function fetchManager() {
  const res = await managerGet("/staff/staff");
  return { ...res, data: filterSubordinateStaff(res.data) };
}

export function fetchPromotions() {
  return managerGet("/manager/promotions").then((res) => {
    const data = asArray(res.data).map((p) => ({
      ...p,
      promotion_id: p.promotion_id ?? p.promo_id,
      promotion_name: p.promotion_name ?? p.name,
      promo_code: p.promo_code ?? p.code,
      discount_type: (p.discount_type ?? 'PERCENT').toUpperCase(),
      discount_value: p.discount_value ?? 0,
      min_order_value: p.min_order_value ?? p.min_order ?? 0,
      valid_from: p.valid_from ?? p.start_date,
      valid_until: p.valid_until ?? p.end_date,
      is_active: p.is_active ?? (p.status !== 'disabled'),
      used_count: p.used_count ?? p.usage_count ?? 0,
      usage_limit: p.usage_limit ?? null,
      max_discount_amount: p.max_discount_amount ?? null,
    }));
    return {
      ...res,
      data,
    };
  });
}

export async function fetchReservationStats() {
  const res = await fetchOverview();
  if (res.source === "api" && res.data?.reservationStats) {
    return { source: "api", data: res.data.reservationStats };
  }
  throw createApiError("Incomplete dashboard response.");
}

export async function fetchTableUtilization() {
  const res = await fetchOverview();
  if (res.source === "api" && res.data?.tableUtilization) {
    return { source: "api", data: asArray(res.data.tableUtilization) };
  }
  throw createApiError("Incomplete dashboard response.");
}

/* ---- Shift scheduling (/api/manager/*) --------------------------- */

function resolveManagerUserId(userId) {
  const parsed = Number(userId);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function managerAuthRequest(path, options = {}, userId) {
  let uid = resolveManagerUserId(userId);
  if (!uid) {
    const fallbackUser = loadAuthUser();
    uid = resolveManagerUserId(fallbackUser?.user_id || fallbackUser?.id);
  }
  if (!uid) {
    throw createApiError("Manager session required.", { status: 401 });
  }
  return request(path, {
    ...options,
    headers: profileRequestHeaders(uid, options.headers),
  });
}

export async function fetchShifts(userId) {
  try {
    const res = await managerAuthRequest("/manager/shifts", { method: "GET" }, userId);
    if (res?.success) {
      return { source: "api", data: res.data ?? [] };
    }
  } catch (err) { console.error("fetch API ERROR:", err?.message || String(err));
    /* fall through */
  }
  return mock([]);
}

export async function fetchSchedules(date, userId) {
  try {
    const qs = new URLSearchParams({ date });
    const res = await managerAuthRequest(
      `/manager/schedules?${qs.toString()}`,
      { method: "GET" },
      userId
    );
    if (res?.success) {
      return { source: "api", data: res.data ?? [] };
    }
  } catch (err) { console.error("fetch API ERROR:", err?.message || String(err));
    /* fall through */
  }
  return mock([]);
}

export async function assignSchedule({ work_date, user_id, shift_id }, userId) {
  const res = await managerAuthRequest(
    "/manager/schedules",
    {
      method: "POST",
      body: JSON.stringify({ work_date, user_id, shift_id }),
    },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not assign shift.");
  }
  return res.data;
}

export async function updateScheduleAttendance(scheduleId, attendance_status, userId) {
  const res = await managerAuthRequest(
    `/manager/schedules/${scheduleId}/status`,
    {
      method: "PATCH",
      body: JSON.stringify({ attendance_status }),
    },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not update attendance status.");
  }
  return res.data;
}

/* ---- JSON staff work-shift assignments (/api/manager/shift-mapping) */


export async function updateStaffShift(staffId, shiftName, userId) {
  const res = await managerAuthRequest(
    `/manager/staff/${staffId}/shift`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shift: shiftName }),
    },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not update staff shift.");
  }
  return res.data;
}

/* ---- Table management (/api/manager/*) --------------------------- */

export async function fetchAreas(userId) {
  try {
    const res = await managerAuthRequest("/manager/areas", { method: "GET" }, userId);
    if (res?.success) {
      return { source: "api", data: res.data ?? [] };
    }
  } catch (err) { console.error("fetch API ERROR:", err?.message || String(err));
    /* fall through */
  }
  return mock([]);
}

export async function createTable(payload, userId) {
  const res = await managerAuthRequest(
    "/manager/tables",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not create table.");
  }
  return res.data;
}

export async function fetchNextTableNumber(areaId, userId, options = {}) {
  const qs = new URLSearchParams({ area_id: String(areaId) });
  const res = await managerAuthRequest(
    `/manager/next-table-number?${qs.toString()}`,
    { method: "GET", signal: options.signal },
    userId
  );
  if (!res?.success) {
    throw createApiError(res?.message || "Could not suggest next table number.");
  }
  return res.data;
}

export async function fetchFilteredTables(filters, userId) {
  try {
    const params = new URLSearchParams();
    if (filters.search) params.append("search", filters.search);
    if (filters.area_id) params.append("area_id", filters.area_id);
    if (filters.statuses) params.append("statuses", filters.statuses);

    const path = `/manager/tables-filtered?${params.toString()}`;
    const res = await managerAuthRequest(path, { method: "GET" }, userId);
    if (res?.success) {
      return { source: "api", data: res.data ?? [] };
    }
  } catch (err) { console.error("fetch API ERROR:", err?.message || String(err));
    /* fall through */
  }

  let list = [];
  return mock(list);
}

export async function fetchAccountabilityAudit(filters = {}, userId) {
  const params = new URLSearchParams();
  if (filters.table_id) params.append("table_id", filters.table_id);
  if (filters.staff_id) params.append("staff_id", filters.staff_id);
  if (filters.action) params.append("action", filters.action);
  if (filters.date) params.append("date", filters.date);
  if (filters.limit) params.append("limit", filters.limit);

  const query = params.toString();
  const path = `/manager/accountability-audit${query ? `?${query}` : ""}`;
  const res = await managerAuthRequest(path, { method: "GET" }, userId);
  if (!res?.success) {
    throw createApiError(res?.message || "Could not load accountability audit.");
  }
  return res.data;
}

export async function mergeTablesApi(sourceId, targetId, userId) {
  const res = await managerAuthRequest(
    "/manager/tables/merge",
    {
      method: "POST",
      body: JSON.stringify({ source_table_id: sourceId, target_table_id: targetId }),
    },
    userId
  );
  if (!res?.success) throw createApiError(res?.message || "Merge failed.");
  return res;
}

export async function unmergeTableApi(tableId, userId) {
  const res = await managerAuthRequest(
    "/manager/tables/unmerge",
    {
      method: "POST",
      body: JSON.stringify({ table_id: tableId }),
    },
    userId
  );
  if (!res?.success) throw createApiError(res?.message || "Unmerge failed.");
  return res;
}

export async function fetchTableTimelineApi(tableId, userId) {
  const res = await managerAuthRequest(
    `/manager/tables/${tableId}/timeline`,
    { method: "GET" },
    userId
  );
  if (!res?.success) throw createApiError(res?.message || "Fetch timeline failed.");
  return res;
}

/* ---- Write operations (UI-ready, not yet persisted) ------------ */

const NOT_CONNECTED = { connected: false };

export function saveTable() {
  return Promise.resolve(NOT_CONNECTED);
}
export function deleteTable() {
  return Promise.resolve(NOT_CONNECTED);
}
export async function apiCreateStaff(staffData, userId) {
  const res = await managerAuthRequest(
    "/manager/staff",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(staffData),
    },
    userId
  );
  if (!res?.success) throw createApiError(res?.message || "Could not create staff.");
  return res.data;
}

export async function apiUpdateStaff(staffId, staffData, userId) {
  const res = await managerAuthRequest(
    `/manager/staff/${staffId}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(staffData),
    },
    userId
  );
  if (!res?.success) throw createApiError(res?.message || "Could not update staff.");
  return res.data;
}

export async function apiDeleteStaff(staffId, userId) {
  const res = await managerAuthRequest(
    `/manager/staff/${staffId}`,
    { method: "DELETE" },
    userId
  );
  if (!res?.success) throw createApiError(res?.message || "Could not delete staff.");
  return res;
}
export function savePromotion() {
  return Promise.resolve(NOT_CONNECTED);
}
export function deletePromotion() {
  return Promise.resolve(NOT_CONNECTED);
}


/* ---- Chatbot ---------------------------------------------------- */
export const sendChatMessage = async (message) => {
  return await managerAuthRequest('/manager/chat', { 
    method: "POST", 
    body: JSON.stringify({ message }) 
  });
};

/* ================================================================
   EMPLOYEE REGISTRY (Part B - KDS Plan)
   ================================================================ */

export async function getEmployees() {
  try {
    const res = await request("/manager/employees", { method: "GET" });
    if (res?.success) return { source: "api", data: res.data ?? [] };
  } catch (err) { console.error("getEmployees error:", err?.message); }
  return { source: "mock", data: [] };
}

export async function getJobTitles() {
  try {
    const res = await request("/manager/job-titles", { method: "GET" });
    if (res?.success) return { source: "api", data: res.data ?? [] };
  } catch (err) { console.error("getJobTitles error:", err?.message); }
  return { source: "mock", data: [] };
}

export async function createEmployee(data) {
  const res = await request("/manager/employees", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  if (!res?.success) throw createApiError(res?.message || "Could not create employee.");
  return res.data;
}

export async function updateEmployee(staffId, data) {
  const res = await request("/manager/employees/" + staffId, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  if (!res?.success) throw createApiError(res?.message || "Could not update employee.");
  return res.data;
}

export async function grantAccess(staffId, { role_id }) {
  const res = await request("/manager/employees/" + staffId + "/grant-access", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role_id }) });
  if (!res?.success) throw createApiError(res?.message || "Could not grant access.");
  return res;
}

export async function revokeAccess(staffId) {
  const res = await request("/manager/employees/" + staffId + "/revoke-access", { method: "POST", headers: { "Content-Type": "application/json" } });
  if (!res?.success) throw createApiError(res?.message || "Could not revoke access.");
  return res;
}

export async function deleteEmployee(staffId) {
  const res = await request("/manager/employees/" + staffId, { method: "DELETE" });
  if (!res?.success) throw createApiError(res?.message || "Could not delete employee.");
  return res;
}

export async function addPerformanceReview(staffId, { rating, notes }) {
  const res = await request("/manager/employees/" + staffId + "/performance", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rating, notes }) });
  if (!res?.success) throw createApiError(res?.message || "Could not save review.");
  return res.data;
}

export async function getPerformanceHistory(staffId) {
  try {
    const res = await request("/manager/employees/" + staffId + "/performance", { method: "GET" });
    if (res?.success) return { source: "api", data: res.data ?? [] };
  } catch (err) { console.error("getPerformanceHistory error:", err?.message); }
  return { source: "mock", data: [] };
}

/* KITCHEN METRICS */
export async function getKitchenMetrics() {
  try {
    const res = await request("/manager/kitchen/metrics", { method: "GET" });
    if (res?.success) return { source: "api", data: res.data };
  } catch (err) { console.error("getKitchenMetrics error:", err?.message); }
  return { source: "mock", data: null };
}

/* KDS DEVICE MANAGEMENT */
export async function getKdsDevices() {
  try {
    const res = await request("/admin/kds-devices", { method: "GET" });
    if (res?.success) return { source: "api", data: res.data ?? [] };
  } catch (err) { console.error("getKdsDevices error:", err?.message); }
  return { source: "mock", data: [] };
}

export async function createKdsDevice({ device_name, pin, station_category_ids }) {
  const res = await request("/admin/kds-devices", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ device_name, pin, station_category_ids }) });
  if (!res?.success) throw createApiError(res?.message || "Could not create KDS device.");
  return res.data;
}

export async function updateKdsDevice(deviceId, updates) {
  const res = await request("/admin/kds-devices/" + deviceId, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(updates) });
  if (!res?.success) throw createApiError(res?.message || "Could not update KDS device.");
  return res.data;
}

export async function deleteKdsDevice(deviceId) {
  const res = await request("/admin/kds-devices/" + deviceId, { method: "DELETE" });
  if (!res?.success) throw createApiError(res?.message || "Could not deactivate KDS device.");
  return res;
}

export async function purgeKdsDevice(deviceId) {
  const res = await request("/admin/kds-devices/" + deviceId + "/permanent", { method: "DELETE" });
  if (!res?.success) throw createApiError(res?.message || "Could not delete KDS device.");
  return res;
}

/* ------------------------------------------------------------------ */
/* Phase 1 — Reservation Change Request Workflow APIs                  */
/* ------------------------------------------------------------------ */

/**
 * Fetch pending change requests for the Staff review queue.
 * @param {string} status - 'Pending' (default), 'StaffResolved', etc.
 * @param {number} page
 * @param {number} limit
 */
export async function fetchStaffReservationRequests(status = "Pending", page = 1, limit = 20) {
  try {
    const qs = new URLSearchParams({ status, page, limit }).toString();
    const res = await request(`/staff/reservation-requests?${qs}`, { method: "GET" });
    if (res?.success) return { source: "api", data: res.data };
  } catch (err) { console.error("[fetchStaffReservationRequests]", err?.message); }
  return { source: "mock", data: { requests: [], totalCount: 0, totalPages: 1, currentPage: 1 } };
}

/**
 * Staff resolves a non-financial change request.
 */
export async function staffResolveChangeRequest(requestId, staffNote = "") {
  const res = await request(`/staff/reservation-requests/${requestId}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ staff_note: staffNote }),
  });
  if (!res?.success) throw createApiError(res?.message || "Could not resolve change request.");
  return res;
}

/**
 * Fetch pending change requests for the Manager financial approval queue.
 * @param {string} status - 'PendingManagerApproval' (default)
 */
export async function fetchManagerChangeRequests(userId, status = "PendingManagerApproval", page = 1, limit = 20) {
  try {
    const qs = new URLSearchParams({ status, page, limit }).toString();
    const res = await managerAuthRequest(`/manager/reservation-requests?${qs}`, { method: "GET" }, userId);
    if (res?.success) return { source: "api", data: res.data };
  } catch (err) { console.error("[fetchManagerChangeRequests]", err?.message); }
  return { source: "mock", data: { requests: [], totalCount: 0, totalPages: 1, currentPage: 1 } };
}

/**
 * Manager approves a financially-escalated change request.
 */
export async function approveChangeRequest(userId, requestId, reason, refundAmount = null) {
  const res = await managerAuthRequest(`/manager/reservation-requests/${requestId}/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason, refund_amount: refundAmount }),
  }, userId);
  if (!res?.success) throw createApiError(res?.message || "Could not approve change request.");
  return res;
}

/**
 * Manager rejects a financially-escalated change request.
 */
export async function rejectChangeRequest(userId, requestId, reason) {
  const res = await managerAuthRequest(`/manager/reservation-requests/${requestId}/reject`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason }),
  }, userId);
  if (!res?.success) throw createApiError(res?.message || "Could not reject change request.");
  return res;
}

/**
 * Fetch Staff no-show candidates (reservations past grace period, not yet checked in).
 * NOTE: This ONLY returns candidates — it does NOT auto-flag them.
 * Staff must confirm via a separate action.
 */
export async function fetchNoShowCandidates() {
  try {
    const res = await request("/staff/no-show-candidates", { method: "GET" });
    if (res?.success) return { source: "api", data: res.data };
  } catch (err) { console.error("[fetchNoShowCandidates]", err?.message); }
  return { source: "mock", data: { candidates: [], count: 0 } };
}

export async function fetchTableQueueApi(tableId, userId, date) {
  try {
    const query = date ? `?date=${encodeURIComponent(date)}` : "";
    const res = await managerAuthRequest(`/manager/tables/${tableId}/queue${query}`, { method: "GET" }, userId);
    if (res?.success) return res.data ?? [];
  } catch (err) {
    console.error("fetchTableQueueApi failed:", err);
  }
  return [];
}

// --- AI Reports ----------------------------------------------------

export async function askReportAI(prompt, userId) {
  return await managerAuthRequest("/staff/reports/ask", {
    method: "POST",
    body: JSON.stringify({ prompt })
  }, userId);
}

export async function exportReport(intent, format, _userId) {
  // Use fetch directly because managerAuthRequest expects JSON response and we need a Blob
  const token = localStorage.getItem("phurai_token") || sessionStorage.getItem("phurai_token") || localStorage.getItem("token") || sessionStorage.getItem("token");
  const headers = {
    "Content-Type": "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch("/api/staff/reports/export", {
    method: "POST",
    headers,
    body: JSON.stringify({ intent, format })
  });

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.message || "Failed to export report");
  }

  const blob = await response.blob();
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `report_${Date.now()}.${format === "excel" ? "xlsx" : "pdf"}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(url);
}

export async function uploadReviewedReport(file, intent, _userId) {
  const token = localStorage.getItem("phurai_token") || sessionStorage.getItem("phurai_token") || localStorage.getItem("token") || sessionStorage.getItem("token");
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const formData = new FormData();
  formData.append("file", file);
  if (intent) formData.append("intent", JSON.stringify(intent));

  const response = await fetch("/api/staff/reports/upload", {
    method: "POST",
    headers,
    body: formData
  });

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.message || "Failed to upload report");
  }

  return await response.json();
}
