import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import dotenv from "dotenv";
import { googleLoginConfigured } from "./utils/googleAuth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const backendEnvLocalPath = path.join(__dirname, "../.env.local");
const rootEnvLocalPath = path.join(__dirname, "../../.env.local");
const backendEnvPath = path.join(__dirname, "../.env");
const rootEnvPath = path.join(__dirname, "../../.env");

const localOnlyRequested = process.argv.includes('--local-only');
const localEnvPath = fs.existsSync(backendEnvLocalPath) ? backendEnvLocalPath : rootEnvLocalPath;
export let localHostedDatabase = false;
if (localOnlyRequested) {
  if (process.env.VERCEL === '1') throw new Error('Local startup is unavailable in a deployment.');
  const hasExplicitDatabase = Boolean(process.env.DB_SERVER || process.env.DB_DATABASE);
  if (fs.existsSync(localEnvPath)) dotenv.config({path: localEnvPath});
  localHostedDatabase = process.env.FUKU_LOCAL_HOSTED_DB === 'true'
    && !hasExplicitDatabase
    && path.resolve(process.argv[1] || '') === path.join(__dirname, 'index.js');
  if (localHostedDatabase) {
    const hosted = dotenv.parse(fs.readFileSync(path.join(__dirname, '../../.env.vercel.local')));
    for (const key of ['DB_SERVER', 'DB_DATABASE', 'DB_USER', 'DB_PASSWORD']) {
      if (!hosted[key]) throw new Error(`Missing ${key} in .env.vercel.local`);
      process.env[key] = hosted[key];
    }
    process.env.DB_PORT = hosted.DB_PORT || '1433';
    process.env.DB_TRUSTED_CONNECTION = 'false';
    process.env.DB_ENCRYPT = 'true';
    process.env.DB_TRUST_SERVER_CERTIFICATE = 'false';
  }
  process.env.LOCAL_ONLY = 'true';
  process.env.DB_SERVER ||= 'localhost';
  process.env.DB_DATABASE ||= 'System_Restaurant';
  process.env.DB_TRUSTED_CONNECTION ||= 'true';
  process.env.HOST = '127.0.0.1';
  if (localHostedDatabase || !process.env.JWT_SECRET) {
    const directory = path.join(__dirname, '../../local-data');
    const filename = path.join(directory, localHostedDatabase ? 'jwt-secret-fuku-online' : 'jwt-secret');
    fs.mkdirSync(directory, {recursive:true});
    try { fs.writeFileSync(filename, randomBytes(32).toString('hex'), {flag:'wx', mode:0o600}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    process.env.JWT_SECRET = fs.readFileSync(filename, 'utf8').trim();
  }
} else if (process.env.VERCEL !== '1') {
  if (fs.existsSync(localEnvPath)) dotenv.config({path: localEnvPath});
  if (fs.existsSync(backendEnvPath)) dotenv.config({path: backendEnvPath});
  else dotenv.config({path: rootEnvPath});
} else {
  process.env.DB_TRUSTED_CONNECTION = 'false';
  process.env.LOCAL_ONLY = 'false';
  process.env.NODE_ENV = 'production';
}

if (process.env.LOCAL_ONLY === 'true') {
  if (!localHostedDatabase && !['localhost', '127.0.0.1', '::1'].includes(process.env.DB_SERVER || 'localhost')) {
    throw new Error('LOCAL_ONLY requires a SQL Server on this computer.');
  }
  if (process.env.DB_DATABASE && !/^[a-zA-Z][a-zA-Z0-9_]{0,127}$/.test(process.env.DB_DATABASE)) {
    throw new Error('Invalid local database name.');
  }
  // Defense in depth: integrations cannot silently send data to the cloud.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, options = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const googleIdentity = googleLoginConfigured() && (
      (url.origin === 'https://oauth2.googleapis.com' && url.pathname === '/tokeninfo') ||
      (url.origin === 'https://www.googleapis.com' && url.pathname === '/oauth2/v3/userinfo')
    );
    const vietqrSandbox = process.env.VIETQR_SANDBOX_ENABLED === 'true' &&
      url.origin === 'https://dev.vietqr.org' &&
      ['/vqr/api/token_generate', '/vqr/api/qr/generate-customer', '/vqr/bank/api/test/transaction-callback'].includes(url.pathname);
    const payos = Boolean(process.env.PAYOS_CLIENT_ID && process.env.PAYOS_API_KEY && process.env.PAYOS_CHECKSUM_KEY) &&
      url.origin==='https://api-merchant.payos.vn' &&
      (/^\/v2\/payment-requests(?:\/\d+(?:\/cancel)?)?$/.test(url.pathname) || url.pathname==='/confirm-webhook');
    if (!googleIdentity && !vietqrSandbox && !payos && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      return Promise.reject(new Error('External requests are disabled in local mode.'));
    }
    return originalFetch(input, {...options, redirect: 'error'});
  };
}

