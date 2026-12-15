const DEFAULT_API_BASE_URL = "/api";

function normalizeApiBaseUrl(value) {
  const trimmed = String(value || DEFAULT_API_BASE_URL).trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/api/auth")) return trimmed;
  if (trimmed.endsWith("/api")) return trimmed;
  return `${trimmed}/api`;
}

export const API_BASE_URL = normalizeApiBaseUrl(import.meta.env.VITE_API_BASE_URL);

const AUTH_STORAGE_KEY = "phurai_auth_user";
const AUTH_NOTICE_KEY = "fuku_auth_notice";

// After a session is dropped because its account no longer exists, tell the user why.
if (typeof window !== "undefined" && typeof document !== "undefined") {
  try {
    if (sessionStorage.getItem(AUTH_NOTICE_KEY)) {
      sessionStorage.removeItem(AUTH_NOTICE_KEY);
      const vi = /^vi/i.test(localStorage.getItem("fuku.language") || "vi");
      const showNotice = () => {
        const box = document.createElement("div");
        box.setAttribute("role", "alert");
        box.textContent = vi
          ? "Tài khoản không tồn tại hoặc đã bị xóa. Vui lòng đăng nhập bằng tài khoản khác."
          : "This account does not exist or has been deleted. Please sign in with another account.";
        box.style.cssText = "position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:99999;max-width:90vw;padding:12px 18px;border-radius:12px;background:#7f1d1d;color:#fff;font:500 14px/1.4 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.25)";
        document.body.appendChild(box);
        setTimeout(() => box.remove(), 8000);
      };
      if (document.body) showNotice(); else window.addEventListener("DOMContentLoaded", showNotice);
    }
  } catch { /* storage unavailable */ }
}

export function saveAuthUser(user, remember = false) {
  const storage = remember ? localStorage : sessionStorage;
  const other = remember ? sessionStorage : localStorage;
  other.removeItem(AUTH_STORAGE_KEY);
  storage.setItem(AUTH_STORAGE_KEY, JSON.stringify(user));
}

export function saveAuthToken(token, remember = false) {
  if (!token) return;
  const storage = remember ? localStorage : sessionStorage;
  // A previous app version stored JWTs under generic legacy keys.  Leaving
  // one behind can make a newly authenticated user send the old token.
  for (const target of [localStorage, sessionStorage]) {
    target.removeItem("phurai_token");
    target.removeItem("token");
    target.removeItem("authToken");
  }
  storage.setItem("phurai_token", token);
}

export function loadAuthUser() {
  const raw =
    localStorage.getItem(AUTH_STORAGE_KEY) || sessionStorage.getItem(AUTH_STORAGE_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function clearAuthUser() {
  localStorage.removeItem(AUTH_STORAGE_KEY);
  sessionStorage.removeItem(AUTH_STORAGE_KEY);
  for (const storage of [localStorage, sessionStorage]) {
    storage.removeItem("phurai_token");
    storage.removeItem("token");
    storage.removeItem("authToken");
  }
}

export function createApiError(message, { status, code, data } = {}) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.data = data;
  return error;
}

function sanitizeResponseMessage(text, status) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;

  const looksLikeHtml =
    trimmed.startsWith("<!DOCTYPE") ||
    trimmed.startsWith("<html") ||
    trimmed.includes("<body") ||
    /Cannot (GET|POST|PUT|DELETE|PATCH) /i.test(trimmed);

  if (looksLikeHtml) {
    if (status === 404) return "Request failed. API endpoint not found.";
    return "Request failed.";
  }

  if (trimmed.length > 240) return "Request failed.";
  return trimmed;
}

async function parseResponseBody(response) {
  const contentType = response.headers.get("content-type") || "";

  if (contentType.includes("application/json")) {
    try {
      return await response.json();
    } catch {
      return {};
    }
  }

  const text = await response.text().catch(() => "");
  if (!text) return {};

  try {
    return JSON.parse(text);
  } catch {
    const message = sanitizeResponseMessage(text, response.status);
    return message ? { message } : {};
  }
}

export async function request(path, options = {}) {
  const { headers: customHeaders, body, ...rest } = options;
  const headers = { ...(customHeaders || {}) };

  if (body && !(body instanceof FormData) && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  let response;

  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...rest,
      headers,
      body,
    });
  } catch {
    throw createApiError("Cannot connect to server.", {
      status: 0,
      code: "NETWORK_ERROR",
      data: { message: "Cannot connect to server." },
    });
  }

  const data = await parseResponseBody(response);

  if (!response.ok) {
    if (response.status === 401 && !path.includes("/login") && !path.includes("/auth")) {
      const sentAuth = String(headers.Authorization || headers.authorization || "").replace(/^Bearer /, "");
      const sessionDead =
        ["ACCOUNT_NOT_FOUND", "ACCOUNT_DEACTIVATED", "SESSION_REVOKED"].includes(data?.code) ||
        /invalid (user|or expired) session/i.test(String(data?.error || data?.message || ""));
      // Only drop the session when the server says the session itself is dead,
      // and the rejected token is still the current one (another tab may have re-logged in).
      if (sessionDead && (!sentAuth || sentAuth === getAuthToken())) {
        if (data?.code === "ACCOUNT_NOT_FOUND") {
          try { sessionStorage.setItem(AUTH_NOTICE_KEY, "1"); } catch { /* ignore */ }
        }
        clearAuthUser();
        window.location.href = "/";
        return;
      }
      console.warn("[auth] 401 on", path, data);
    }

    const rawMessage = data.message || data.error || null;
    const message =
      sanitizeResponseMessage(rawMessage, response.status) ||
      (typeof data.errors === "object"
        ? Object.values(data.errors).find(Boolean)
        : null) ||
      `Request failed (${response.status}).`;

    throw createApiError(message, {
      status: response.status,
      code: data.code,
      data,
    });
  }

  return data;
}

export function getAuthToken() {
  return (
    sessionStorage.getItem("phurai_token") ||
    localStorage.getItem("phurai_token") ||
    // Backward compatibility for users who have not logged in again yet.
    sessionStorage.getItem("token") ||
    sessionStorage.getItem("authToken") ||
    localStorage.getItem("token") ||
    localStorage.getItem("authToken") ||
    ""
  );
}

export function authHeaders(extra = {}) {
  const headers = { ...extra };
  const token = getAuthToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  // Inject user ID header automatically if a session exists in local dev
  const user = loadAuthUser();
  const userId = user?.id ?? user?.userId ?? user?.user_id;
  if (userId) {
    headers["X-User-Id"] = String(userId);
  }
  return headers;
}

export function profileRequestHeaders(userId, extra = {}) {
  const headers = authHeaders(extra);
  const resolvedId = userId ?? loadAuthUser()?.id ?? loadAuthUser()?.userId ?? loadAuthUser()?.user_id;
  if (resolvedId) {
    headers["X-User-Id"] = String(resolvedId);
  }
  return headers;
}

export async function apiGet(path, options = {}) {
  return request(path, { ...options, method: "GET", headers: { ...authHeaders(), ...(options.headers || {}) } });
}

export async function apiPatch(path, body, options = {}) {
  return request(path, { ...options, method: "PATCH", body: body ? JSON.stringify(body) : undefined, headers: { ...authHeaders(), ...(options.headers || {}) } });
}

export async function apiPost(path, body, options = {}) {
  return request(path, { ...options, method: "POST", body: body ? JSON.stringify(body) : undefined, headers: { ...authHeaders(), ...(options.headers || {}) } });
}

export async function apiPut(path, body, options = {}) {
  return request(path, { ...options, method: "PUT", body: body ? JSON.stringify(body) : undefined, headers: { ...authHeaders(), ...(options.headers || {}) } });
}

export async function apiDelete(path, options = {}) {
  return request(path, { ...options, method: "DELETE", headers: { ...authHeaders(), ...(options.headers || {}) } });
}
