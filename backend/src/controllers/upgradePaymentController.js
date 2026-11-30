import { getRawPool } from '../db.js';
import { payosConfigured } from '../services/payos.js';
import { createPaymentIntent, paymentDetails, priceUpgrade } from '../services/customerPaymentIntents.js';
import { submitEditRequest } from '../services/reservationRequestService.js';

export async function getUpgradeQuote(req,res) {
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||id<1) return res.status(400).json({message:'Invalid reservation.'});
  try {
    const {changes,new_table_id,new_area_id,guest_count,preorder_items}=req.body??{};
    const target=changes??{table_ids:new_table_id?[new_table_id]:undefined,area_id:new_area_id,guest_count,preorder_items};
    const quote=await priceUpgrade(await getRawPool(),id,req.userId,target);
    if (!target.table_ids && !target.guest_count && target.preorder_items===undefined && !target.area_id) quote.upgrade_amount=0;
    const amount=quote.upgrade_amount;
    if (amount>0 && !payosConfigured())
      return res.status(503).json({message:'Bank payments for reservation upgrades are unavailable.'});
    const code=amount>0?await createPaymentIntent(req.userId,amount,id):null;
    res.json({success:true,data:{reservation_id:id,...quote,upgrade_order_code:code,requires_payment:amount>0,...paymentDetails(code??'',amount)}});
  } catch(error) {res.status(error.status??500).json({message:error.status?error.message:'Could not calculate the deposit.'});}
}

export async function verifyUpgradePayment(req,res) {
  const code=String(req.body.upgrade_order_code??'');
  if(!/^UPG[A-F0-9]{24}$/.test(code)) return res.status(400).json({message:'A valid upgrade quote is required.'});
  try {
    const result=await submitEditRequest(Number(req.params.id),req.userId,req.body.pending_changes,req.ip,code);
    if(!result.success) return res.status(({NOT_FOUND:404,FORBIDDEN:403,PAYMENT_REQUIRED:402,NO_VALID_CHANGES:400,INVALID_FIELDS:400})[result.code]??409).json(result);
    res.json({...result,payment_status:'PAID'});
  } catch(error) {res.status(error.status??500).json({message:error.status?error.message:'Could not verify the upgrade.'});}
}
