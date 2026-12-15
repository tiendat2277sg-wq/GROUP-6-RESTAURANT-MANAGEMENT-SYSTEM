import jwt from 'jsonwebtoken';
import pool from '../db.js';

function unauthorized(message, code) {
  return Object.assign(new Error(message), { status:401, code });
}

// --- Account lookup cache -------------------------------------------------------
// Every authenticated request used to hit SQL Server just to re-read the account row.
// A few seconds of caching plus coalescing of concurrent lookups removes most of that
// load (dashboards fire many parallel requests) while keeping revocation near-instant.
// Call invalidateUserSession(userId) wherever an account is deactivated / re-roled /
// has its sessions revoked to make the change visible immediately.
// Set AUTH_CACHE_TTL_MS=0 to disable.
const ACCOUNT_CACHE_TTL_MS = Number.isFinite(Number(process.env.AUTH_CACHE_TTL_MS))
  ? Number(process.env.AUTH_CACHE_TTL_MS)
  : 3000;
const ACCOUNT_CACHE_MAX = 5000;
const accountCache = new Map(); // user_id -> { account, expires }
const inflight = new Map(); // user_id -> Promise<account|undefined>

export function invalidateUserSession(userId) {
  if (userId == null) {
    accountCache.clear();
    inflight.clear();
    return;
  }
  accountCache.delete(Number(userId));
  inflight.delete(Number(userId));
}

async function loadAccount(userId) {
  const [[account]] = await pool.query(`SELECT ua.session_version, ua.user_id, ua.role_id, ua.is_active, ua.email, ua.full_name, r.role_name,
    DATEDIFF_BIG(SECOND, '1970-01-01', DATEADD(MINUTE,DATEDIFF(MINUTE,SYSDATETIME(),SYSUTCDATETIME()),ua.session_revoked_at)) AS revoked_epoch
    FROM dbo.UserAccounts ua JOIN dbo.Roles r ON r.role_id=ua.role_id WHERE ua.user_id=?`, [userId]);
  return account;
}

async function getAccount(userId) {
  const key = Number(userId);
  const now = Date.now();
  const hit = accountCache.get(key);
  if (hit && hit.expires > now) return hit.account;

  let pending = inflight.get(key);
  if (!pending) {
    pending = loadAccount(userId)
      .then((account) => {
        if (account && inflight.get(key) === pending && ACCOUNT_CACHE_TTL_MS > 0) {
          if (accountCache.size >= ACCOUNT_CACHE_MAX) accountCache.delete(accountCache.keys().next().value);
          accountCache.set(key, { account, expires: Date.now() + ACCOUNT_CACHE_TTL_MS });
        }
        return account;
      })
      .finally(() => {
        if (inflight.get(key) === pending) inflight.delete(key);
      });
    inflight.set(key, pending);
  }
  return pending;
}

export async function verifyUserSession(token, {fresh = false} = {}) {
  let claims;
  try { claims = jwt.verify(token, process.env.JWT_SECRET, {algorithms:['HS256']}); }
  catch { throw unauthorized('Invalid or expired session.'); }
  if (!claims.user_id || !claims.role_id) throw unauthorized('Invalid user session.');
  const account = await (fresh ? loadAccount(claims.user_id) : getAccount(claims.user_id));
  if (!account) throw unauthorized('Account not found.', 'ACCOUNT_NOT_FOUND');
  if (!account.is_active) throw unauthorized('Account deactivated.', 'ACCOUNT_DEACTIVATED');
  // Session versions are authoritative for issued tokens; the timestamp covers older tokens without a version.
  const versionChanged = Number(account.session_version) !== Number(claims.sessionVersion ?? 0);
  const legacyExpired = claims.sessionVersion == null && Number(account.revoked_epoch) > Number(claims.iat || 0);
  if (versionChanged || legacyExpired) throw unauthorized('Session revoked.', 'SESSION_REVOKED');
  return {...claims, user_id:Number(account.user_id), role_id:Number(account.role_id), role_name:account.role_name,
    full_name:account.full_name,email:account.email};
}

export async function authMiddleware(req,res,next) {
  const token=req.headers.authorization?.replace(/^Bearer /,'');  // header only: tokens in URLs leak via logs/referrers
  if (!token) return res.status(401).json({error:'Authentication required.'});
  try { req.user=await verifyUserSession(token); }
  catch(error) {
    return res.status(error.status || 503).json({error:error.status ? error.message : 'Cannot verify account.', code:error.code});
  }
  next();
}

export const requireRole = (...allowedRoleIds) => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Not authenticated.' });
  }
  if (!allowedRoleIds.includes(req.user.role_id)) {
    return res.status(403).json({
      error: `Access denied. Required role(s): ${allowedRoleIds.join(', ')}. Your role: ${req.user.role_id}.`
    });
  }
  next();
};

export const requireCustomer = requireRole(1);
export const requireStaff    = requireRole(2);
export const requireManager  = requireRole(3);
export const requireAdmin    = requireRole(4);
export const requireAny      = requireRole(1, 2, 3, 4);


export const verifyAdmin = requireAdmin;
