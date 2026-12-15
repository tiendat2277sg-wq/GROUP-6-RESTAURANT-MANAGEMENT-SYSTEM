import fs from 'node:fs';
import dotenv from 'dotenv';

export function readDeployEnv(filename) {
  return fs.existsSync(filename) ? dotenv.parse(fs.readFileSync(filename)) : {};
}

// This module never loads the Windows/local application environment.
export function validateDeployEnv(env) {
  const issues = [];
  const placeholder = value => !value || /your-|example\.(com|net)|CHANGE_ME|REPLACE_ME/i.test(value);
  const required = ['APP_URL','DB_SERVER','DB_DATABASE','DB_USER','DB_PASSWORD',
    'JWT_SECRET','CRON_SECRET','REDIS_URL','SMTP_HOST','SMTP_PORT','SMTP_USER','SMTP_PASS','SMTP_FROM',
    'PAYOS_CLIENT_ID','PAYOS_API_KEY','PAYOS_CHECKSUM_KEY','PAYOS_FRONTEND_URL'];
  for (const key of required) if (placeholder(env[key])) issues.push(`${key}: missing or placeholder`);
  if (placeholder(env.BLOB_READ_WRITE_TOKEN) && placeholder(env.BLOB_STORE_ID)) issues.push('BLOB_READ_WRITE_TOKEN or BLOB_STORE_ID: required');
  for (const key of ['JWT_SECRET','CRON_SECRET']) if (env[key] && env[key].length < 32) issues.push(`${key}: use at least 32 characters`);
  if (env.JWT_SECRET && env.JWT_SECRET === env.CRON_SECRET) issues.push('JWT_SECRET and CRON_SECRET: use different values');
  if (env.NODE_ENV !== 'production') issues.push('NODE_ENV: must be production');
  if (env.LOCAL_ONLY === 'true' || env.DB_TRUSTED_CONNECTION === 'true') issues.push('Local/Windows authentication flags must not be enabled');
  if (env.DB_SERVER && /^(localhost|127\.0\.0\.1|::1|\(local\))($|[\\,])/i.test(env.DB_SERVER)) issues.push('DB_SERVER: remote SQL Server required');
  if (env.DB_ENCRYPT !== 'true' || env.DB_TRUST_SERVER_CERTIFICATE !== 'false') issues.push('SQL TLS: DB_ENCRYPT=true and DB_TRUST_SERVER_CERTIFICATE=false required');
  if (env.DB_PORT && (!/^\d+$/.test(env.DB_PORT) || +env.DB_PORT < 1 || +env.DB_PORT > 65535)) issues.push('DB_PORT: invalid port');
  let appOrigin;
  for (const key of ['APP_URL','PAYOS_FRONTEND_URL']) {
    if (!env[key]) continue;
    try {
      const url = new URL(env[key]);
      if (url.protocol !== 'https:' || /^(localhost|127\.0\.0\.1)$/.test(url.hostname) || url.username || url.password || url.search || url.hash || !['','/'].includes(url.pathname)) throw Error();
      if (key === 'APP_URL') appOrigin = url.origin;
      if (key === 'PAYOS_FRONTEND_URL' && appOrigin && url.origin !== appOrigin) issues.push('PAYOS_FRONTEND_URL: must match APP_URL');
    } catch { issues.push(`${key}: use one HTTPS origin without a path`); }
  }
  if (env.REDIS_URL) {
    try { const url = new URL(env.REDIS_URL); if (url.protocol !== 'rediss:' || !url.hostname || ['localhost','127.0.0.1'].includes(url.hostname)) throw Error(); }
    catch { issues.push('REDIS_URL: use a remote TLS Redis TCP URL (rediss://), not a REST URL'); }
  }
  if (env.GOOGLE_CLIENT_ID || env.VITE_GOOGLE_CLIENT_ID) {
    if (env.GOOGLE_CLIENT_ID !== env.VITE_GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_ID?.endsWith('.apps.googleusercontent.com')) issues.push('Google: both client IDs must match');
  }
  return [...new Set(issues)];
}
