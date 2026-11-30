import express from 'express';
import fs from 'node:fs';
import jwt from 'jsonwebtoken';
import { createHash, timingSafeEqual } from 'node:crypto';
import { receivingBank } from '../../../shared/bankTransfer.js';
import { processBankTransfer } from '../controllers/paymentController.js';

const router = express.Router();
const options = { algorithms: ['HS256'], issuer: 'fuku-vietqr', audience: 'vietqr-callback' };
const equal = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
function fail(res, status, reason) {
  return res.status(status).json({error:true,errorReason:reason,toastMessage:reason,object:null});
}
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!process.env.VIETQR_USERNAME || !process.env.VIETQR_PASSWORD || !process.env.VIETQR_TOKEN_SECRET) return fail(res, 503, 'NOT_CONFIGURED');
  next();
});
router.post('/api/token_generate', (req, res) => {
  const expected = 'Basic ' + Buffer.from(process.env.VIETQR_USERNAME + ':' + process.env.VIETQR_PASSWORD).toString('base64');
  if (!equal(req.get('Authorization') || '', expected)) return fail(res, 401, 'INVALID_CREDENTIALS');
  const token = jwt.sign({}, process.env.VIETQR_TOKEN_SECRET, {
    algorithm: 'HS256', issuer: options.issuer, audience: options.audience, expiresIn: 300
  });
  return res.json({access_token:token,token_type:'Bearer',expires_in:300});
});
router.post('/bank/api/transaction-sync', async (req, res) => {
  try {
    const auth = req.get('Authorization') || '';
    if (!auth.startsWith('Bearer ')) return fail(res, 401, 'INVALID_TOKEN');
    jwt.verify(auth.slice(7), process.env.VIETQR_TOKEN_SECRET, options);
  } catch { return fail(res, 401, 'INVALID_TOKEN'); }
  const body = req.body || {};
  const reference = String(body.transactionid || '');
  if (String(body.bankaccount) !== receivingBank.account) return fail(res, 400, 'WRONG_ACCOUNT');
  if (!reference || reference.length > 80 || !Number.isSafeInteger(body.amount) || body.amount <= 0 ||
      !Number.isSafeInteger(body.transactiontime) || body.transactiontime <= 0 ||
      typeof body.referencenumber !== 'string' || !body.referencenumber.trim() ||
      (body.orderId != null && typeof body.orderId !== 'string') ||
      !['C', 'D'].includes(body.transType) || typeof body.content !== 'string' || body.content.length > 1000) {
    console.warn('[VietQR] Invalid callback fields', {
      transactionIdPresent: Boolean(reference), transactionTimeType: typeof body.transactiontime,
      transactionTimeValid: Number.isSafeInteger(body.transactiontime) && body.transactiontime > 0,
      referencePresent: typeof body.referencenumber === 'string' && Boolean(body.referencenumber.trim()),
      orderIdPresent: typeof body.orderId === 'string' && Boolean(body.orderId.trim()),
      amountType: typeof body.amount, transType: body.transType
    });
    return fail(res, 400, 'INVALID_TRANSACTION');
  }
  if (body.transType === 'D') return res.json({error:false,errorReason:null,toastMessage:'Debit ignored',object:{reftransactionid:reference}});
  const codes = body.content.toUpperCase().match(/\b(?:FUKU\d+|PHURAI\d+|RES\d+|DH\d+|ORD\d+|(?:GFT|UPG)[0-9A-F]{24})\b/g);
  if (!codes || new Set(codes).size !== 1) return fail(res, 400, 'UNMATCHED_REFERENCE');
  // Sandbox callback replays can omit orderId. A unique content reference is
  // still required, and a supplied orderId must agree with that reference.
  if (body.orderId?.trim() && body.orderId.toUpperCase() !== codes[0]) return fail(res, 400, 'ORDER_REFERENCE_MISMATCH');
  if (process.env.VIETQR_ENVIRONMENT !== 'production') {
    const fixtureFile = new URL('../../../local-data/vietqr-sandbox.json', import.meta.url);
    if (process.env.LOCAL_ONLY !== 'true' || !fs.existsSync(fixtureFile)) return fail(res, 409, 'SANDBOX_FIXTURE_REQUIRED');
    const fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
    if (codes[0] !== 'DH' + fixture.orderId || body.amount !== fixture.amount ||
        body.content !== fixture.qr?.content) return fail(res, 409, 'SANDBOX_TRANSACTION_MISMATCH');
  }
  // The shared payment processor owns transaction locks and duplicate protection.
  const adapter = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(result) {
      if (this.statusCode >= 400 || !result.success || (result.message && !['Webhook received and processed', 'Transfer already recorded.', 'Webhook received, order is already Paid', 'Webhook received, reservation is already confirmed/paid'].includes(result.message))) return fail(res, this.statusCode >= 400 ? this.statusCode : 409, 'PAYMENT_NOT_RECORDED');
      return res.json({error:false,errorReason:null,toastMessage:result.message || 'Recorded',object:{reftransactionid:reference}});
    }
  };
  return processBankTransfer({
    receivingAccount: receivingBank.account,
    body: {transferAmount:body.amount,content:codes[0],referenceCode:'VQR:' + reference,transferType:'in',accountNumber:body.bankaccount}
  }, adapter);
});
export default router;
