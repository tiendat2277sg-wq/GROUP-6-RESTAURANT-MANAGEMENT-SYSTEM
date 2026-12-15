import { revokeUserRealtime } from "../socket.js";
import bcrypt from "bcryptjs";
import { hashPassword } from "./password.js";
import pool from "../db.js";

export const OTP_EXPIRES_IN_SECONDS = 5 * 60;
export const OTP_EXPIRES_IN_MS = OTP_EXPIRES_IN_SECONDS * 1000;
export const OTP_RESEND_COOLDOWN_SECONDS = 60;
export const PENDING_ACCOUNT_EXPIRES_IN_SECONDS = 5 * 60;
export const PENDING_ACCOUNT_EXPIRES_IN_MS = PENDING_ACCOUNT_EXPIRES_IN_SECONDS * 1000;

const OTP_TABLE = "[dbo].[OtpTokens]";
const USERS_TABLE = "[dbo].[UserAccounts]";

/** Values allowed by CK_OtpTokens_purpose on dbo.OtpTokens */
const ALLOWED_PURPOSES = new Set([
  "EMAIL_VERIFY",
  "PASSWORD_RESET",
  "LOGIN_VERIFY",
  "CHANGE_PASSWORD",
]);

const PURPOSE_ALIASES = {
  verify_account: "EMAIL_VERIFY",
  email_verification: "EMAIL_VERIFY",
  email_verify: "EMAIL_VERIFY",
  EMAIL_VERIFY: "EMAIL_VERIFY",
  EmailVerification: "EMAIL_VERIFY",
  reset_password: "PASSWORD_RESET",
  forgot_password: "PASSWORD_RESET",
  reset: "PASSWORD_RESET",
  PASSWORD_RESET: "PASSWORD_RESET",
  ForgotPassword: "PASSWORD_RESET",
  google_registration: "EMAIL_VERIFY",
  login_mfa: "LOGIN_VERIFY",
  LOGIN_VERIFY: "LOGIN_VERIFY",
  profile_update: "CHANGE_PASSWORD",
  phone_update: "CHANGE_PASSWORD",
  CHANGE_PASSWORD: "CHANGE_PASSWORD",
};

export function normalizeOtpPurpose(purpose) {
  const key = String(purpose || "EMAIL_VERIFY").trim();
  const normalized = PURPOSE_ALIASES[key] || "EMAIL_VERIFY";
  return ALLOWED_PURPOSES.has(normalized) ? normalized : "EMAIL_VERIFY";
}

export function isVerifyAccountPurpose(purpose) {
  return normalizeOtpPurpose(purpose) === "EMAIL_VERIFY";
}

export function getOtpResendRemainingSeconds(createdAt) {
  if (!createdAt) return 0;
  const elapsed = (Date.now() - new Date(createdAt).getTime()) / 1000;
  return Math.max(0, Math.ceil(OTP_RESEND_COOLDOWN_SECONDS - elapsed));
}

export function isVerificationSentExpired(sentAt) {
  if (!sentAt) return false;
  return Date.now() - new Date(sentAt).getTime() > OTP_EXPIRES_IN_MS;
}

export function isOtpExpired(record) {
  const expiresAt = record?.expires_at;
  if (!expiresAt) return true;
  return new Date(expiresAt).getTime() < Date.now();
}

function isPendingVerificationUser(user) {
  if (!user) return false;
  return !user.email_verified;
}

export async function cleanupExpiredOtps() {
  await pool.query(
    `UPDATE ${OTP_TABLE}
     SET consumed_at = SYSDATETIME()
     WHERE consumed_at IS NULL
       AND verified_at IS NULL
       AND expires_at < SYSDATETIME()`
  );

  await pool.query(
    `DELETE FROM ${OTP_TABLE}
     WHERE consumed_at IS NOT NULL
       AND expires_at < DATEADD(DAY, -7, SYSDATETIME())`
  );
}

export async function cleanupExpiredPendingUsers() {
  await pool.query(
    `DELETE FROM ${OTP_TABLE}
     WHERE consumed_at IS NOT NULL
       AND expires_at < DATEADD(DAY, -7, SYSDATETIME())`
  );
}

export async function runOtpLifecycleCleanup() {
  await cleanupExpiredOtps();
  await cleanupExpiredPendingUsers();
}

export async function saveOtpToken({ email, purpose, otp, userId }) {
  const normalizedEmail = email.trim().toLowerCase();
  const normalizedPurpose = normalizeOtpPurpose(purpose);
  const otpHash = await bcrypt.hash(otp, 10);
  const conn = await pool.getConnection();
  await conn.beginTransaction();
  try {
    const [users] = await conn.query(
      "SELECT user_id FROM dbo.UserAccounts WITH (UPDLOCK) WHERE user_id=? AND email=?", [userId, normalizedEmail]);
    if (!users.length) throw new Error("Account unavailable.");
    const cooldown = await checkOtpResendCooldown({email:normalizedEmail, purpose:normalizedPurpose}, conn);
    if (!cooldown.allowed) {
      await conn.commit();
      return {retryAfter:cooldown.retryAfter};
    }
    await conn.query(
      "UPDATE dbo.OtpTokens SET consumed_at=SYSDATETIME() WHERE email=? AND purpose=? AND consumed_at IS NULL",
      [normalizedEmail, normalizedPurpose]);
    const [rows] = await conn.query(
      `INSERT INTO dbo.OtpTokens(user_id,email,purpose,otp_hash,expires_at,created_at)
       OUTPUT inserted.otp_id VALUES(?,?,?,?,DATEADD(SECOND,?,SYSDATETIME()),SYSDATETIME())`,
      [userId, normalizedEmail, normalizedPurpose, otpHash, OTP_EXPIRES_IN_SECONDS]);
    await conn.commit();
    return {otpId:rows[0].otp_id, expiresIn:OTP_EXPIRES_IN_SECONDS, resendCooldown:OTP_RESEND_COOLDOWN_SECONDS};
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally { conn.release(); }
}

export async function findLatestValidOtpForVerify({ email, purpose }) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const normalizedPurpose = normalizeOtpPurpose(purpose);

  const [rows] = await pool.query(
    `SELECT TOP 1
       otp_id,
       user_id,
       email,
       purpose,
       otp_hash,
       expires_at,
       CASE WHEN expires_at > SYSDATETIME() THEN 0 ELSE 1 END AS expired,
       DATEDIFF_BIG(MILLISECOND, created_at, SYSDATETIME()) AS age_ms,
       verified_at,
       consumed_at,
       created_at
     FROM ${OTP_TABLE}
     WHERE LOWER(email) = LOWER(?)
       AND purpose = ?
       AND consumed_at IS NULL
       AND verified_at IS NULL
     ORDER BY otp_id DESC`,
    [normalizedEmail, normalizedPurpose]
  );

  return rows[0] || null;
}

async function markOtpUsed(otpId, connection = pool) {
  const [used] = await connection.query(
    `UPDATE ${OTP_TABLE}
     SET consumed_at = SYSDATETIME(), verified_at = SYSDATETIME()
     OUTPUT inserted.otp_id WHERE otp_id = ? AND consumed_at IS NULL AND expires_at > SYSDATETIME()`,
    [otpId]
  );
  return used.length === 1;
}

export async function markOtpExpired(otpId) {
  await pool.query(
    `UPDATE ${OTP_TABLE}
     SET consumed_at = SYSDATETIME()
     WHERE otp_id = ?`,
    [otpId]
  );
}

export async function assertPendingVerificationUser(email) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const [rows] = await pool.query(
    `SELECT TOP 1 user_id, email, email_verified, is_active, created_at
     FROM ${USERS_TABLE}
     WHERE LOWER(email) = LOWER(?)`,
    [normalizedEmail]
  );
  const row = rows[0];
  if (!row) {
    return {
      ok: false,
      status: 410,
      message: "Verification session expired. Please register again.",
    };
  }

  if (!isPendingVerificationUser(row)) {
    return {
      ok: false,
      status: 400,
      message: "This account is already verified.",
    };
  }

  if (
    row.created_at &&
    Date.now() - new Date(row.created_at).getTime() > PENDING_ACCOUNT_EXPIRES_IN_MS
  ) {
    await cleanupExpiredPendingUsers();
    return {
      ok: false,
      status: 410,
      message: "Verification session expired. Please register again.",
    };
  }

  return { ok: true, user: row };
}

export async function checkOtpResendCooldown({ email, purpose }, connection = pool) {
  const [rows] = await connection.query(
    `SELECT TOP 1 DATEDIFF_BIG(MILLISECOND,created_at,SYSDATETIME()) AS age_ms, verified_at FROM dbo.OtpTokens
     WHERE email=? AND purpose=? ORDER BY otp_id DESC`, [email,normalizeOtpPurpose(purpose)]);
  const retryAfter = rows.length && !rows[0].verified_at ? Math.max(0, Math.ceil(OTP_RESEND_COOLDOWN_SECONDS - Number(rows[0].age_ms)/1000)) : 0;
  if (retryAfter > 0) {
    return {
      allowed: false,
      retryAfter,
      message: "Please wait before requesting another OTP.",
    };
  }

  return { allowed: true, retryAfter: 0 };
}

async function checkOtp({ email, purpose, otp }) {
  const normalizedPurpose = normalizeOtpPurpose(purpose);
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const submittedOtp = String(otp || "").trim();
  const record = await findLatestValidOtpForVerify({
    email: normalizedEmail,
    purpose: normalizedPurpose,
  });

  if (!record) {
    return {
      ok: false,
      status: 410,
      message: "Verification session expired. Please request a new code.",
    };
  }

  if (Number(record.expired)) {
    await markOtpExpired(record.otp_id);
    return {
      ok: false,
      status: 410,
      message: "Verification code expired. Please request a new code.",
    };
  }

  const otpMatches = await bcrypt.compare(submittedOtp, String(record.otp_hash || ""));
  if (!otpMatches) {
    const [rows] = await pool.query(`UPDATE dbo.OtpTokens SET failed_attempts=failed_attempts+1,
      consumed_at=CASE WHEN failed_attempts+1>=5 THEN SYSDATETIME() ELSE consumed_at END
      OUTPUT inserted.failed_attempts WHERE otp_id=? AND consumed_at IS NULL AND expires_at>SYSDATETIME()`, [record.otp_id]);
    if (!rows.length || rows[0].failed_attempts >= 5) {
      return { ok:false, status:410, message:"Code no longer valid. Please request a new code." };
    }
    return { ok:false, status:400, message:"Invalid verification code." };
  }
  return { ok:true, record };
}

export async function verifyOtpRecord(input) {
  const result = await checkOtp(input);
  if (!result.ok) return result;
  const alreadyUsed = {ok:false, status:410, message:"Code already used or expired."};
  if (!isVerifyAccountPurpose(input.purpose)) {
    return await markOtpUsed(result.record.otp_id) ? result : alreadyUsed;
  }
  const connection = await pool.getConnection();
  await connection.beginTransaction();
  try {
    const [accounts] = await connection.query(
      `UPDATE dbo.UserAccounts SET email_verified=1, updated_at=SYSDATETIME()
       OUTPUT inserted.user_id WHERE email=? AND is_active=1`, [input.email]);
    if (!accounts.length || !(await markOtpUsed(result.record.otp_id, connection))) {
      await connection.rollback();
      return alreadyUsed;
    }
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

export function buildOtpSuccessResponse(message) {
  return {
    success: true,
    message,
    expiresIn: OTP_EXPIRES_IN_SECONDS,
    resendCooldown: OTP_RESEND_COOLDOWN_SECONDS,
  };
}

export function verifyPasswordResetOtp({ email, otp }) {
  return checkOtp({ email, otp, purpose:"PASSWORD_RESET" });
}

export async function resetPasswordWithOtp({ email, otp, newPassword }) {
  const result = await verifyPasswordResetOtp({email, otp});
  if (!result.ok) return result;
  const passwordHash = hashPassword(newPassword);
  const connection = await pool.getConnection();
  await connection.beginTransaction();
  try {
    const [users] = await connection.query(
      "SELECT user_id FROM dbo.UserAccounts WITH (UPDLOCK) WHERE email=? AND is_active=1", [email]);
    const user = users[0];
    const [used] = user ? await connection.query(
      `UPDATE dbo.OtpTokens SET consumed_at=SYSDATETIME(), verified_at=SYSDATETIME()
       OUTPUT inserted.otp_id WHERE otp_id=? AND (user_id=? OR user_id IS NULL) AND email=? AND purpose=N'PASSWORD_RESET'
       AND consumed_at IS NULL AND expires_at>SYSDATETIME()`, [result.record.otp_id,user.user_id,email]) : [[]];
    if (!used.length) {
      await connection.rollback();
      return {ok:false,status:410,message:"Code already used or expired."};
    }
    await connection.query(
      `UPDATE dbo.UserAccounts SET password_hash=?, session_version=session_version+1,
       force_password_reset=0, updated_at=SYSDATETIME() WHERE user_id=?`, [passwordHash,user.user_id]);
    await connection.commit();
    revokeUserRealtime(user.user_id);
    return {ok:true};
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}
