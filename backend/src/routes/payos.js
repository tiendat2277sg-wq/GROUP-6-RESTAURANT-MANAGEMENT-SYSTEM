import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import sql from '../sql-driver.js';
import { getRawPool } from '../db.js';
import { resolveUserId } from '../middleware/authMiddleware.js';
import { requireOrderAccess } from '../middleware/orderAccess.js';
import { ensurePayosSchema,payosClient,createPayosAttempt,confirmPayosPayment,publicPayosAttempt } from '../services/payos.js';

const router=express.Router();
const fail=(res,e)=>res.status(e.status || 502).json({success:false,message:e.status ? e.message : 'Không kết nối được payOS. Vui lòng thử lại sau.'});
const secureToken=(a,b)=>typeof a==='string' && typeof b==='string' && /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a),Buffer.from(b));

async function authorizeTarget(req,res,next){
  await ensurePayosSchema();
  const {kind,targetId}=req.body || {};
  const staff=[2,3,4].includes(req.user?.role_id);
  const userId=req.user?.user_id;
  const pool=await getRawPool();
  if(kind==='order'){
    req.body.orderId=targetId;
    return requireOrderAccess(req,res,async()=>{
      const order=(await pool.request().input('id',sql.Int,Number(targetId)).query('SELECT order_id,order_status,total_amount,amount_paid FROM dbo.Orders WHERE order_id=@id')).recordset[0];
      req.payosTarget={kind,id:order.order_id,reference:'DH'+order.order_id,amount:Number(order.total_amount)-Number(order.amount_paid),closed:['Paid','Cancelled'].includes(order.order_status)};
      next();
    });
  }
  if(kind==='reservation'){
    const id=Number(targetId);
    if(!Number.isSafeInteger(id)||id<=0||id>2147483647) return res.status(400).json({message:'Invalid reservation.'});
    const row=(await pool.request().input('id',sql.Int,id)
      .query('SELECT reservation_id,customer_id,order_code,deposit_amount,reservation_status,payos_access_token FROM dbo.Reservations WHERE reservation_id=@id')).recordset[0];
    if(!row || (!staff && Number(row.customer_id)!==Number(userId || -1) && !secureToken(req.body.accessToken,row.payos_access_token)))
      return res.status(404).json({message:'Reservation unavailable.'});
    req.payosTarget={kind,id,reference:row.order_code,amount:Number(row.deposit_amount),closed:!['Awaiting Deposit','Pending Request'].includes(row.reservation_status)};
    return next();
  }
  if(kind==='intent'){
    if(!userId || typeof targetId!=='string'||!/^(GFT|UPG)[A-F0-9]{24}$/.test(targetId)) return res.status(404).json({message:'Payment unavailable.'});
    const row=(await pool.request().input('id',sql.VarChar(32),targetId).input('user',sql.Int,userId)
      .query('SELECT code,amount,transfer_ref FROM dbo.CustomerPaymentIntents WHERE code=@id AND customer_id=@user')).recordset[0];
    if(!row)return res.status(404).json({message:'Payment unavailable.'});
    req.payosTarget={kind,id:row.code,reference:row.code,amount:Number(row.amount),closed:Boolean(row.transfer_ref)};
    return next();
  }
  return res.status(400).json({message:'Invalid payment target.'});
}

router.post('/payos/payment-links',resolveUserId,authorizeTarget,async(req,res)=>{
  try{
    if(req.payosTarget.closed)return res.status(409).json({message:'Hóa đơn đã đóng hoặc không còn cần thanh toán.'});
    res.json({success:true,data:await createPayosAttempt(req.payosTarget)});
  }catch(e){return fail(res,e);}
});

router.post('/payos/payment-links/:code/status',resolveUserId,async(req,res,next)=>{
  await ensurePayosSchema();
  if(!/^\d{1,15}$/.test(req.params.code))return res.status(400).json({message:'Invalid payment code.'});
  const pool=await getRawPool();
  const row=(await pool.request().input('code',sql.BigInt,req.params.code)
    .query('SELECT * FROM dbo.PayosPaymentAttempts WHERE order_code=@code')).recordset[0];
  if(!row)return res.status(404).json({message:'Payment unavailable.'});
  req.payosAttempt=row;req.body={...req.body,kind:row.target_type,targetId:row.target_id};
  return authorizeTarget(req,res,next);
},async(req,res)=>{
  try{
    let row=req.payosAttempt;
    if(row.payment_status!=='Completed' && !req.payosTarget.closed){
      // Reconcile only on an explicit check, not every UI polling tick.
      if(req.body.reconcile===true){
        const payment=await payosClient().paymentRequests.get(Number(row.order_code));
        if(payment.status==='PAID'){
          if(payment.id!==row.payment_link_id || Number(payment.orderCode)!==Number(row.order_code) ||
              Number(payment.amount)!==Number(row.amount) || Number(payment.amountPaid)!==Number(row.amount))
            throw Object.assign(new Error('payOS payment mismatch.'),{status:409});
          const transfer=payment.transactions?.[0];
          if(!transfer?.reference)throw Object.assign(new Error('Chưa có mã giao dịch xác nhận từ payOS.'),{status:409});
          await confirmPayosPayment(row,{orderCode:Number(row.order_code),paymentLinkId:row.payment_link_id,
            amount:Number(payment.amountPaid),currency:'VND',reference:transfer.reference,code:'00'});
          row={...row,payment_status:'Completed'};
        }
      }
    }
    res.set('Cache-Control','private, no-store').json({success:true,data:publicPayosAttempt(row)});
  }catch(e){return fail(res,e);}
});

router.post('/payos/webhook',async(req,res)=>{
  let data;
  try{data=await payosClient().webhooks.verify(req.body);}catch(e){return res.status(e.status || 400).json({success:false,message:'Invalid payOS webhook signature.'});}
  try{
    await ensurePayosSchema();
    const pool=await getRawPool();
    const row=(await pool.request().input('code',sql.BigInt,Number(data.orderCode))
      .query('SELECT * FROM dbo.PayosPaymentAttempts WHERE order_code=@code')).recordset[0];
    // payOS confirmation sends signed example data. Unknown codes never pay a bill.
    if(!row)return res.json({success:true,ignored:true});
    if(data.code!=='00')return res.json({success:true,ignored:true});
    await confirmPayosPayment(row,data);
    console.info('[payOS webhook]',JSON.stringify({orderCode:Number(row.order_code),status:'Completed'}));
    return res.json({success:true});
  }catch(e){console.error('[payOS webhook]',e.message);return fail(res,e);}
});
export default router;
