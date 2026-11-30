import { PayOS } from '@payos/node';
import { randomBytes } from 'node:crypto';
import sql from '../sql-driver.js';
import { getRawPool } from '../db.js';
import { processBankTransfer } from '../controllers/paymentController.js';

export function payosConfigured() {
  return Boolean(process.env.PAYOS_CLIENT_ID && process.env.PAYOS_API_KEY && process.env.PAYOS_CHECKSUM_KEY);
}
export function payosClient() {
  if (!payosConfigured()) throw Object.assign(new Error('payOS chưa được cấu hình đủ Client ID, API Key và Checksum Key.'),{status:503});
  return new PayOS({clientId:process.env.PAYOS_CLIENT_ID,apiKey:process.env.PAYOS_API_KEY,
    checksumKey:process.env.PAYOS_CHECKSUM_KEY,timeout:15000,maxRetries:0,logLevel:'off'});
}
let schema;
export function ensurePayosSchema() {
  if (!schema) schema=(async()=>{
    const pool=await getRawPool();
    await pool.request().query(`SET XACT_ABORT ON; BEGIN TRANSACTION;
      DECLARE @lock int; EXEC @lock=sp_getapplock @Resource='FUKU_PAYOS_SCHEMA',@LockMode='Exclusive',@LockOwner='Transaction';
      IF @lock<0 THROW 50001,'Cannot initialize payOS',1;
      IF OBJECT_ID('dbo.PayosPaymentAttempts','U') IS NULL
        CREATE TABLE dbo.PayosPaymentAttempts(
          order_code bigint IDENTITY(1000000000,1) PRIMARY KEY,
          target_type varchar(16) NOT NULL,target_id nvarchar(64) NOT NULL,
          transfer_content nvarchar(64) NOT NULL,amount decimal(12,2) NOT NULL CHECK(amount>0),
          payment_link_id varchar(64) NULL,checkout_url nvarchar(500) NULL,qr_code nvarchar(max) NULL,
          account_name nvarchar(200) NULL,account_number varchar(40) NULL,bank_bin varchar(20) NULL,
          payment_status varchar(16) NOT NULL DEFAULT 'Creating',
          created_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),expires_at datetime2 NOT NULL);
      IF COL_LENGTH('dbo.Reservations','payos_access_token') IS NULL
        ALTER TABLE dbo.Reservations ADD payos_access_token varchar(64) NULL;
      IF NOT EXISTS(SELECT 1 FROM dbo.PaymentMethods WHERE method_name=N'payOS')
        INSERT dbo.PaymentMethods(method_name,is_active) VALUES(N'payOS',1);
      COMMIT;`);
  })().catch(e=>{schema=null;throw e;});
  return schema;
}
export async function issueReservationPayosToken(id,transaction=null) {
  if(!transaction)await ensurePayosSchema();
  const pool=transaction || await getRawPool();
  const row=(await pool.request().input('id',sql.Int,id).input('token',sql.VarChar(64),randomBytes(32).toString('hex'))
    .query(`UPDATE dbo.Reservations SET payos_access_token=COALESCE(payos_access_token,@token)
      OUTPUT inserted.payos_access_token WHERE reservation_id=@id`)).recordset[0];
  return row?.payos_access_token;
}
export function publicPayosAttempt(row) {
  return {orderCode:Number(row.order_code),amount:Number(row.amount),status:row.payment_status,
    checkoutUrl:row.checkout_url,qrCode:row.qr_code,accountName:row.account_name,
    accountNumber:row.account_number,bin:row.bank_bin,expiresAt:row.expires_at};
}
export async function createPayosAttempt(target) {
  const client=payosClient();
  await ensurePayosSchema();
  const amount=Math.round(Number(target.amount));
  if (!Number.isSafeInteger(amount) || amount<=0) throw Object.assign(new Error('Không có số tiền cần thanh toán.'),{status:409});
  const pool=await getRawPool();
  const tx=new sql.Transaction(pool); await tx.begin();
  try {
    const request=new sql.Request(tx);
    const locked=await request.input('resource',sql.NVarChar(255),'PAYOS:'+target.kind+':'+target.id)
      .query(`DECLARE @r int; EXEC @r=sp_getapplock @Resource=@resource,@LockMode='Exclusive',@LockOwner='Transaction',@LockTimeout=5000; SELECT @r result;`);
    if(locked.recordset[0].result<0) throw Object.assign(new Error('Đang tạo link thanh toán, vui lòng thử lại.'),{status:409});
    const read=()=>new sql.Request(tx).input('kind',sql.VarChar(16),target.kind).input('id',sql.NVarChar(64),String(target.id));
    const existing=(await read().input('amount',sql.Decimal(12,2),amount).query(`SELECT TOP 1 * FROM dbo.PayosPaymentAttempts
      WHERE target_type=@kind AND target_id=@id AND amount=@amount AND payment_status='Pending'
        AND expires_at>SYSUTCDATETIME() ORDER BY order_code DESC`)).recordset[0];
    if(existing){await tx.commit();return publicPayosAttempt(existing);}
    const expires=new Date(Date.now()+15*60000);
    const created=(await read().input('content',sql.NVarChar(64),target.reference).input('amount',sql.Decimal(12,2),amount)
      .input('expires',sql.DateTime2,expires).query(`INSERT dbo.PayosPaymentAttempts(target_type,target_id,transfer_content,amount,expires_at)
        OUTPUT inserted.* VALUES(@kind,@id,@content,@amount,@expires)`)).recordset[0];
    const origin=(process.env.PAYOS_FRONTEND_URL || 'http://localhost:5173').replace(/\/$/,'');
    // Keep customers in their original tab; this checkout opens separately.
    const callback=origin+'/payment/payos-result';
    const payment=await client.paymentRequests.create({orderCode:Number(created.order_code),amount,
      description:'F'+created.order_code.toString().slice(-8),returnUrl:callback,cancelUrl:callback,
      expiredAt:Math.floor(expires.getTime()/1000)});
    const checkout=new URL(payment.checkoutUrl);
    if(checkout.protocol!=='https:' || !['pay.payos.vn','payos.vn'].includes(checkout.hostname)) throw new Error('Unexpected payOS checkout URL');
    if(Number(payment.orderCode)!==Number(created.order_code)||Number(payment.amount)!==amount) throw new Error('payOS amount mismatch');
    const saved=(await new sql.Request(tx).input('code',sql.BigInt,created.order_code)
      .input('link',sql.VarChar(64),payment.paymentLinkId).input('url',sql.NVarChar(500),payment.checkoutUrl)
      .input('qr',sql.NVarChar(sql.MAX),payment.qrCode).input('name',sql.NVarChar(200),payment.accountName || '')
      .input('account',sql.VarChar(40),payment.accountNumber || '').input('bin',sql.VarChar(20),payment.bin || '')
      .query(`UPDATE dbo.PayosPaymentAttempts SET payment_link_id=@link,checkout_url=@url,qr_code=@qr,
        account_name=@name,account_number=@account,bank_bin=@bin,payment_status='Pending'
        OUTPUT inserted.* WHERE order_code=@code`)).recordset[0];
    await tx.commit();return publicPayosAttempt(saved);
  } catch(e){try{await tx.rollback();}catch{}throw e;}
}

export async function confirmPayosPayment(row,data) {
  if(Number(data.orderCode)!==Number(row.order_code) || data.paymentLinkId!==row.payment_link_id ||
      Number(data.amount)!==Number(row.amount) || data.currency!=='VND' || !data.reference ||
      String(data.reference).length>100 || data.code!=='00')
    throw Object.assign(new Error('payOS payment data does not match this bill.'),{status:409});
  if(row.payment_status==='Completed') return;
  const pool=await getRawPool();
  let rounding;
  if(row.target_type==='order'){
    const order=(await pool.request().input('id',sql.Int,Number(row.target_id)).query('SELECT total_amount,amount_paid,order_status FROM dbo.Orders WHERE order_id=@id')).recordset[0];
    if(!order || order.order_status==='Cancelled') throw Object.assign(new Error('Order is closed.'),{status:409});
    if(order.order_status==='Paid'){
      const recorded=(await pool.request().input('id',sql.Int,Number(row.target_id)).input('reference',sql.NVarChar(255),'PAYOS:'+data.reference)
        .query('SELECT payment_id FROM dbo.Payments WHERE order_id=@id AND transaction_ref=@reference')).recordset[0];
      if(!recorded){
        await pool.request().input('code',sql.BigInt,row.order_code).query("UPDATE dbo.PayosPaymentAttempts SET payment_status='Review' WHERE order_code=@code");
        throw Object.assign(new Error('Hóa đơn đã được thanh toán bằng giao dịch khác. Cần quản lý đối soát, không thanh toán lại.'),{status:409});
      }
    }else{
      const outstanding=Number(order.total_amount)-Number(order.amount_paid);
      if(Math.round(outstanding)!==Number(row.amount)) throw Object.assign(new Error('Bill amount changed.'),{status:409});
      rounding={expectedOutstandingCents:Math.round(outstanding*100),paymentAmount:Number(row.amount)};
    }
  }
  const method=(await pool.request().query("SELECT payment_method_id FROM dbo.PaymentMethods WHERE method_name=N'payOS'")).recordset[0];
  let status=200;
  const adapter={status(code){status=code;return this;},async json(result){
    const accepted=['Webhook received and processed','Transfer already recorded.','Webhook received, order is already Paid','Webhook received, reservation is already confirmed/paid'];
    if(status>=400 || !result.success || (result.message && !accepted.includes(result.message)))
      throw Object.assign(new Error('Could not record payOS payment.'),{status:409});
    await pool.request().input('code',sql.BigInt,row.order_code)
      .query("UPDATE dbo.PayosPaymentAttempts SET payment_status='Completed' WHERE order_code=@code");
  }};
  await processBankTransfer({paymentMethodId:method.payment_method_id,verifiedOnlineRounding:rounding,
    body:{transferType:'in',transferAmount:Number(row.amount),content:row.transfer_content,referenceCode:'PAYOS:'+data.reference}},adapter);
}
