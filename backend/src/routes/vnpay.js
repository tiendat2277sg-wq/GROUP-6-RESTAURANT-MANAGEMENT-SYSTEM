import express from 'express';
import { randomBytes } from 'node:crypto';
import sql from '../sql-driver.js';
import { getRawPool } from '../db.js';
import { resolveUserId } from '../middleware/authMiddleware.js';
import { requireOrderAccess } from '../middleware/orderAccess.js';
import { processBankTransfer } from '../controllers/paymentController.js';
import { VNPAY_URL, vnpayConfigured, encodedParameters, signVnpay, verifyVnpay, vnpayDate, ensureVnpaySchema } from '../services/vnpay.js';

const router = express.Router();
const frontend = () => (process.env.VNPAY_FRONTEND_URL ||
  (process.env.LOCAL_ONLY === 'true' ? 'http://localhost:5173' : process.env.APP_URL || 'http://localhost:5173'))
  .split(',')[0].trim().replace(/\/$/,'');
router.post('/create_vnpay_url', resolveUserId, (req, _res, next) => {
  req.body = {...(req.body || {}),orderId:req.body?.order_id ?? req.body?.orderId};
  next();
}, requireOrderAccess, async (req, res) => {
  if (!vnpayConfigured()) return res.status(503).json({
    message:'VNPAY Sandbox chưa được cấu hình. Cần VNPAY_TMN_CODE và VNPAY_HASH_SECRET trong backend.',
    code:'VNPAY_NOT_CONFIGURED'
  });
  const order = req.paymentOrder;
  if (['Paid','Cancelled'].includes(order.order_status) || Number(order.total_amount)<=0)
    return res.status(409).json({message:'Order is closed or has no payable amount.'});
  await ensureVnpaySchema();
  const now = new Date();
  const expires = new Date(now.getTime()+15*60*1000);
  const reference = 'DH'+order.order_id+'X'+randomBytes(8).toString('hex');
  const pool = await getRawPool();
  const current = (await pool.request().input('id',sql.Int,order.order_id)
    .query('SELECT total_amount,amount_paid FROM dbo.Orders WHERE order_id=@id')).recordset[0];
  // VND payments must be whole dong, matching the displayed invoice amount.
  const amount = Math.round(Number(current.total_amount)-Number(current.amount_paid));
  if (!Number.isFinite(amount) || amount<=0) return res.status(409).json({message:'No outstanding balance.'});
  await pool.request().input('ref',sql.VarChar(64),reference).input('order',sql.Int,order.order_id)
    .input('amount',sql.Decimal(12,2),amount).input('expires',sql.DateTime2,expires)
    .query('INSERT dbo.VnpayPaymentAttempts(txn_ref,order_id,amount,expires_at) VALUES(@ref,@order,@amount,@expires)');
  const params = {
    vnp_Version:'2.1.0',vnp_Command:'pay',vnp_TmnCode:process.env.VNPAY_TMN_CODE,
    vnp_Amount:String(Math.round(amount*100)),vnp_CurrCode:'VND',vnp_TxnRef:reference,
    vnp_OrderInfo:'Thanh toan hoa don DH'+order.order_id,vnp_OrderType:'other',vnp_Locale:'vn',
    vnp_ReturnUrl:process.env.VNPAY_RETURN_URL || frontend()+'/api/payments/vnpay_return',
    vnp_IpAddr:(req.ip || '127.0.0.1').replace(/^::ffff:/,'').replace(/^::1$/,'127.0.0.1'),
    vnp_CreateDate:vnpayDate(now),vnp_ExpireDate:vnpayDate(expires)
  };
  const paymentUrl=VNPAY_URL+'?'+encodedParameters(params)+'&vnp_SecureHash='+signVnpay(params,process.env.VNPAY_HASH_SECRET);
  res.json({success:true,paymentUrl});
});

router.get('/vnpay_ipn', async (req, res) => {
  const q=req.query;
  const reply=(RspCode,Message)=>{
    // Log only diagnostic fields; never signatures, keys, or the full callback URL.
    console.info('[VNPAY IPN]', JSON.stringify({reference:String(q.vnp_TxnRef || '').slice(0,64),amount:String(q.vnp_Amount || '').slice(0,20),code:RspCode,message:Message}));
    return res.json({RspCode,Message});
  };
  if (!verifyVnpay(q) || q.vnp_TmnCode!==process.env.VNPAY_TMN_CODE) return reply('97','Invalid signature');
  await ensureVnpaySchema();
  const pool=await getRawPool();
  const row=(await pool.request().input('ref',sql.VarChar(64),q.vnp_TxnRef)
    .query(`SELECT a.*,o.order_status,o.total_amount,o.amount_paid
      FROM dbo.VnpayPaymentAttempts a JOIN dbo.Orders o ON o.order_id=a.order_id WHERE a.txn_ref=@ref`)).recordset[0];
  if (!row) return reply('01','Order not found');
  // Legacy attempts sent fractional VND; Sandbox truncates those fractions.
  // New attempts above always store an integer amount before signing the URL.
  const legacyFraction = !Number.isInteger(Number(row.amount));
  const settlementAmount = Math.trunc(Number(row.amount));
  if (!/^\d+$/.test(q.vnp_Amount || '') || settlementAmount<=0 || Number(q.vnp_Amount)!==settlementAmount*100)
    { console.warn('[VNPAY amount mismatch]',JSON.stringify({orderId:row.order_id,expected:settlementAmount*100,received:q.vnp_Amount})); return reply('04','Invalid amount'); }
  if (row.order_status==='Paid') return reply('02','Order already confirmed');
  if (row.order_status==='Cancelled' || row.payment_status!=='Pending') return reply('02','Order is closed');
  if (q.vnp_ResponseCode!=='00' || q.vnp_TransactionStatus!=='00') {
    await pool.request().input('ref',sql.VarChar(64),q.vnp_TxnRef)
      .query("UPDATE dbo.VnpayPaymentAttempts SET payment_status='Failed' WHERE txn_ref=@ref AND payment_status='Pending'");
    return reply('00','Failure recorded');
  }
  const outstanding = Number(row.total_amount)-Number(row.amount_paid);
  if (legacyFraction ? Math.round(outstanding*100)!==Math.round(Number(row.amount)*100)
    : Math.round(outstanding)!==settlementAmount) return reply('04','Bill amount changed');
  if (!/^\d{1,40}$/.test(q.vnp_TransactionNo || '')) return reply('99','Invalid transaction number');
  const method=(await pool.request().query("SELECT payment_method_id FROM dbo.PaymentMethods WHERE method_name=N'VNPAY'")).recordset[0];
  if (!method) return reply('99','VNPAY payment method missing');
  const adapter={
    statusCode:200,
    status(code){this.statusCode=code;return this;},
    async json(result){
      if(this.statusCode>=400 || !result.success ||
          (result.message && !['Webhook received and processed','Transfer already recorded.','Webhook received, order is already Paid'].includes(result.message)))
        return reply('99','Payment processing failed');
      await pool.request().input('ref',sql.VarChar(64),q.vnp_TxnRef)
        .query("UPDATE dbo.VnpayPaymentAttempts SET payment_status='Completed' WHERE txn_ref=@ref");
      return reply('00','Confirm Success');
    }
  };
  return processBankTransfer({
    paymentMethodId:method.payment_method_id,
    vnpayRounding:{expectedOutstandingCents:Math.round(outstanding*100),paymentAmount:settlementAmount},
    body:{transferType:'in',transferAmount:settlementAmount,content:'DH'+row.order_id,referenceCode:'VNP:'+q.vnp_TransactionNo}
  },adapter);
});

router.get('/vnpay_return', async (req,res)=>{
  if (!verifyVnpay(req.query) || req.query.vnp_TmnCode!==process.env.VNPAY_TMN_CODE)
    return res.status(400).json({message:'Invalid VNPAY signature'});
  await ensureVnpaySchema();
  const pool=await getRawPool();
  const row=(await pool.request().input('ref',sql.VarChar(64),req.query.vnp_TxnRef)
    .query('SELECT order_id FROM dbo.VnpayPaymentAttempts WHERE txn_ref=@ref')).recordset[0];
  if(!row) return res.status(404).json({message:'Payment attempt not found'});
  // The browser return never marks an invoice paid. IPN owns confirmation.
  const failed=req.query.vnp_ResponseCode!=='00' || req.query.vnp_TransactionStatus!=='00';
  console.info('[VNPAY return]', JSON.stringify({orderId:row.order_id,reference:req.query.vnp_TxnRef,code:req.query.vnp_ResponseCode,status:req.query.vnp_TransactionStatus}));
  res.redirect(frontend()+'/staff/payments?vnpay_order='+row.order_id+(failed?'&vnpay_failed=1':''));
});
export default router;
