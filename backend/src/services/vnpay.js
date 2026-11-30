import { createHmac, timingSafeEqual } from 'node:crypto';
import { getRawPool } from '../db.js';

export const VNPAY_URL = 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html';
export function vnpayConfigured() {
  return Boolean(process.env.VNPAY_TMN_CODE && process.env.VNPAY_HASH_SECRET);
}
export function encodedParameters(params) {
  const sorted = Object.keys(params).sort().map(key => [key, String(params[key])]);
  return new URLSearchParams(sorted).toString();
}
export function signVnpay(params, secret) {
  return createHmac('sha512', secret).update(encodedParameters(params)).digest('hex');
}
export function verifyVnpay(query) {
  if (!vnpayConfigured()) return false;
  const params = {...query};
  const hash = params.vnp_SecureHash;
  delete params.vnp_SecureHash;
  delete params.vnp_SecureHashType;
  if (typeof hash !== 'string' || !/^[a-f0-9]{128}$/i.test(hash) ||
      Object.values(params).some(value => typeof value !== 'string')) return false;
  const expected = signVnpay(params, process.env.VNPAY_HASH_SECRET);
  return timingSafeEqual(Buffer.from(hash.toLowerCase()), Buffer.from(expected));
}
export function vnpayDate(date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone:'Asia/Ho_Chi_Minh', year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'
  }).formatToParts(date);
  const get = type => parts.find(part => part.type === type).value;
  return ['year','month','day','hour','minute','second'].map(get).join('');
}
let schema;
export function ensureVnpaySchema() {
  if (!schema) schema = (async () => {
    const pool = await getRawPool();
    await pool.request().query(`
      SET XACT_ABORT ON;
      BEGIN TRANSACTION;
      DECLARE @lock int;
      EXEC @lock=sp_getapplock @Resource='FUKU_VNPAY_SCHEMA',@LockMode='Exclusive',@LockOwner='Transaction';
      IF @lock<0 THROW 50001,'Cannot initialize VNPAY schema',1;
      IF OBJECT_ID('dbo.VnpayPaymentAttempts','U') IS NULL
        CREATE TABLE dbo.VnpayPaymentAttempts(
          txn_ref varchar(64) NOT NULL PRIMARY KEY,
          order_id int NOT NULL REFERENCES dbo.Orders(order_id),
          amount decimal(12,2) NOT NULL CHECK(amount>0),
          created_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
          expires_at datetime2 NOT NULL,
          payment_status varchar(12) NOT NULL DEFAULT 'Pending'
        );
      IF NOT EXISTS (SELECT 1 FROM dbo.PaymentMethods WHERE method_name=N'VNPAY')
        INSERT dbo.PaymentMethods(method_name,is_active) VALUES(N'VNPAY',1);
      COMMIT;
    `);
  })().catch(error => { schema=null; throw error; });
  return schema;
}
