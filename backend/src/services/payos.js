import { PayOS } from '@payos/node';
import { randomBytes } from 'node:crypto';
import { DEPOSIT_HOLD_EXPIRED_SQL, DEPOSIT_HOLD_MINUTES } from '../constants/reservationStatus.js';
import sql from '../sql-driver.js';
import { getRawPool } from '../db.js';
import { processBankTransfer } from '../controllers/paymentController.js';
import { readOrderPaymentBalance } from './orderPaymentBalance.js';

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
      IF NOT EXISTS(SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.Reservations') AND name=N'UX_Reservations_order_code')
        AND NOT EXISTS(SELECT order_code FROM dbo.Reservations WHERE order_code IS NOT NULL GROUP BY order_code HAVING COUNT(*)>1)
        CREATE UNIQUE INDEX UX_Reservations_order_code ON dbo.Reservations(order_code) WHERE order_code IS NOT NULL;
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
  const showQr = row.payment_status === 'Pending';
  return {orderCode:Number(row.order_code),amount:Number(row.amount),status:row.payment_status,
    checkoutUrl:showQr ? row.checkout_url : null,qrCode:showQr ? row.qr_code : null,accountName:row.account_name,
    accountNumber:row.account_number,bin:row.bank_bin,expiresAt:row.expires_at};
}
export async function createPayosAttempt(target, client=payosClient()) {
  await ensurePayosSchema();
  const pool=await getRawPool();
  let tx=new sql.Transaction(pool); await tx.begin();
  const resource = 'PAYOS:' + target.kind + ':' + target.id;
  const lockTarget = async () => {
    const locked = await tx.request().input('resource',sql.NVarChar(255),resource)
      .query(`DECLARE @r int; EXEC @r=sp_getapplock @Resource=@resource,@LockMode='Exclusive',@LockOwner='Transaction',@LockTimeout=5000; SELECT @r result;`);
    if (locked.recordset[0].result < 0) throw Object.assign(new Error('Đang tạo link thanh toán, vui lòng thử lại.'), {status:409});
  };
  try {
    await lockTarget();
    const order = target.kind === 'order' ? await readOrderPaymentBalance(tx, target.id) : null;
    const reservation = target.kind === 'reservation' ? (await tx.request().input('id',sql.Int,target.id)
      .query(`SELECT deposit_amount, reservation_status,
          CASE WHEN ${DEPOSIT_HOLD_EXPIRED_SQL} THEN 1 ELSE 0 END AS hold_expired,
          CASE WHEN reservation_status=N'Awaiting Deposit' THEN
            CONVERT(varchar(33), DATEADD(minute,
              ${DEPOSIT_HOLD_MINUTES} - 420, created_at), 126)
          END AS hold_expires_utc
        FROM dbo.Reservations r WHERE reservation_id=@id`)).recordset[0] : null;
    const amount = Math.round(Number(target.kind === 'order' ? order?.outstanding : reservation?.deposit_amount ?? target.amount));
    const reservationClosed = target.kind === 'reservation'
      && (!reservation || reservation.hold_expired || !['Awaiting Deposit','Pending Request'].includes(reservation.reservation_status));
    if (!Number.isSafeInteger(amount) || amount<=0 || reservationClosed || ['Paid','Cancelled'].includes(order?.order_status))
      throw Object.assign(new Error('Không có số tiền cần thanh toán.'),{status:409});
    const read=()=>new sql.Request(tx).input('kind',sql.VarChar(16),target.kind).input('id',sql.NVarChar(64),String(target.id));
    // A reservation has one deadline in SQL, independent of which request reaches payOS first.
    const existing=(await read().input('amount',sql.Decimal(12,2),amount).query(`SELECT TOP 1 * FROM dbo.PayosPaymentAttempts
      WHERE target_type=@kind AND target_id=@id AND amount=@amount AND payment_status IN ('Pending','Creating')
        AND expires_at > SYSUTCDATETIME() ORDER BY order_code DESC`)).recordset[0];
    if (order || target.kind === 'reservation') {
      const { recordset: stale } = await read().input('amount',sql.Decimal(12,2),amount).query(`
        SELECT order_code FROM dbo.PayosPaymentAttempts
        WHERE target_type=@kind AND target_id=@id AND amount<>@amount AND payment_status='Pending' AND expires_at>SYSUTCDATETIME();
      `);
      for (const attempt of stale) {
        const cancelled = await client.paymentRequests.cancel(Number(attempt.order_code), 'Bill amount changed');
        if (!['CANCELLED', 'EXPIRED'].includes(cancelled.status))
          throw Object.assign(new Error('Cần kiểm tra giao dịch payOS cũ trước khi tạo mã mới.'),{status:409});
        await tx.request().input('code',sql.BigInt,attempt.order_code)
          .query("UPDATE dbo.PayosPaymentAttempts SET payment_status='Cancelled' WHERE order_code=@code AND payment_status='Pending'");
      }
    }
    if (existing?.payment_status === 'Pending') { await tx.commit(); return publicPayosAttempt(existing); }

    const created=existing ?? (await read().input('content',sql.NVarChar(64),target.reference).input('amount',sql.Decimal(12,2),amount)
      .input('expiry',sql.VarChar(33),reservation?.hold_expires_utc ?? null).query(`INSERT dbo.PayosPaymentAttempts(target_type,target_id,transfer_content,amount,expires_at)
        OUTPUT inserted.* VALUES(@kind,@id,@content,@amount,COALESCE(CONVERT(datetime2,@expiry,126),DATEADD(minute,15,SYSUTCDATETIME())))`)).recordset[0];
    // The order code must survive any provider or database failure after this point.
    await tx.commit();
    tx = new sql.Transaction(pool);
    await tx.begin();
    await lockTarget();
    const { recordset: [current] } = await tx.request().input('code', sql.BigInt, created.order_code)
      .query(`SELECT *, CONVERT(varchar(20), DATEDIFF_BIG(second, CONVERT(datetime2,'19700101'), expires_at)) AS expiry_epoch,
        CASE WHEN expires_at <= SYSUTCDATETIME() THEN 1 ELSE 0 END AS expired
        FROM dbo.PayosPaymentAttempts WHERE order_code=@code`);
    if (current.payment_status !== 'Creating') {
      await tx.commit();
      return publicPayosAttempt(current);
    }
    if (current.expired)
      throw Object.assign(new Error('Thời gian thanh toán đã hết.'), {status:409});
    const expiryEpoch = Number(current.expiry_epoch);
    if (!Number.isSafeInteger(expiryEpoch)) throw new Error('Invalid payOS attempt expiry.');
    const origin=(process.env.PAYOS_FRONTEND_URL || 'http://localhost:5173').replace(/\/$/,'');
    // Keep customers in their original tab; this checkout opens separately.
    const callback=origin+'/payment/payos-result';
    let payment;
    try { payment=await client.paymentRequests.create({orderCode:Number(created.order_code),amount,
      description:'F'+created.order_code.toString().slice(-8),returnUrl:callback,cancelUrl:callback,
      expiredAt:expiryEpoch});
    } catch (error) {
      // A failed response can still mean payOS created the link.
      const recovered = await client.paymentRequests.get?.(Number(created.order_code)).catch(() => null);
      if (!recovered || Number(recovered.orderCode) !== Number(created.order_code)
        || Number(recovered.amount) !== amount || !recovered.id) throw error;
      if (recovered.status === 'PAID' && Number(recovered.amountPaid) === amount && recovered.transactions?.[0]?.reference) {
        await tx.commit();
        const transfer = recovered.transactions[0];
        const status = await confirmPayosPayment(current, {
          orderCode: recovered.orderCode, paymentLinkId: recovered.id, amount, currency:'VND',
          reference: transfer.reference, transactionDateTime: transfer.transactionDateTime, code:'00',
        });
        return publicPayosAttempt({...current,payment_status:status});
      }
      let status = recovered.status;
      if (status === 'PENDING' && Number(recovered.amountPaid) === 0)
        status = (await client.paymentRequests.cancel(Number(created.order_code), 'Recover interrupted checkout')).status;
      if (!['CANCELLED','EXPIRED'].includes(status) || Number(recovered.amountPaid) !== 0) throw error;
      await tx.request().input('code', sql.BigInt, created.order_code).input('link', sql.VarChar(64), recovered.id)
        .query("UPDATE dbo.PayosPaymentAttempts SET payment_status='Cancelled',payment_link_id=@link WHERE order_code=@code AND payment_status='Creating'");
      await tx.commit();
      throw Object.assign(new Error('Đã khôi phục phiên thanh toán. Vui lòng tạo lại mã QR.'), {status:409});
    }
    const checkout=new URL(payment.checkoutUrl);
    if(checkout.protocol!=='https:' || !['pay.payos.vn','payos.vn'].includes(checkout.hostname)) throw new Error('Unexpected payOS checkout URL');
    if(Number(payment.orderCode)!==Number(created.order_code)||Number(payment.amount)!==amount) throw new Error('payOS amount mismatch');
    const saved=(await new sql.Request(tx).input('code',sql.BigInt,created.order_code)
      .input('link',sql.VarChar(64),payment.paymentLinkId).input('url',sql.NVarChar(500),payment.checkoutUrl)
      .input('qr',sql.NVarChar(sql.MAX),payment.qrCode).input('name',sql.NVarChar(200),payment.accountName || '')
      .input('account',sql.VarChar(40),payment.accountNumber || '').input('bin',sql.VarChar(20),payment.bin || '')
      .query(`UPDATE dbo.PayosPaymentAttempts SET payment_link_id=@link,checkout_url=@url,qr_code=@qr,
        account_name=@name,account_number=@account,bank_bin=@bin,
        payment_status=CASE WHEN payment_status='Creating' THEN 'Pending' ELSE payment_status END
        OUTPUT inserted.* WHERE order_code=@code AND (payment_link_id IS NULL OR payment_link_id=@link)`)).recordset[0];
    await tx.commit();return publicPayosAttempt(saved);
  } catch(e){try{await tx.rollback();}catch{}throw e;}
}

export async function confirmPayosPayment(row,data) {
  if(Number(data.orderCode)!==Number(row.order_code) || !data.paymentLinkId || String(data.paymentLinkId).length>64 ||
      (row.payment_link_id != null && data.paymentLinkId!==row.payment_link_id) ||
      Number(data.amount)!==Number(row.amount) || data.currency!=='VND' || !data.reference ||
      String(data.reference).length>100 || data.code!=='00')
    throw Object.assign(new Error('payOS payment data does not match this bill.'),{status:409});
  if(['Completed','Review'].includes(row.payment_status)) return row.payment_status;
  const pool=await getRawPool();
  if (!row.payment_link_id) {
    const {recordset: [bound]} = await pool.request().input('code',sql.BigInt,row.order_code)
      .input('link',sql.VarChar(64),data.paymentLinkId)
      .query(`UPDATE dbo.PayosPaymentAttempts SET payment_link_id=COALESCE(payment_link_id,@link)
        OUTPUT inserted.* WHERE order_code=@code AND (payment_link_id IS NULL OR payment_link_id=@link)`);
    if (!bound) throw Object.assign(new Error('payOS payment link changed.'),{status:409});
    row = bound;
    if (['Completed','Review'].includes(row.payment_status)) return row.payment_status;
  }
  async function markReview(reason) {
    const details = JSON.stringify({ order_code: String(row.order_code), order_id: Number(row.target_id), amount: Number(row.amount), transaction_ref: 'PAYOS:'+data.reference, paid_at: data.transactionDateTime || null, reason });
    const { recordset: [attempt] } = await pool.request().input('code',sql.BigInt,row.order_code).input('orderId',sql.Int,Number(row.target_id))
      .input('isOrder',sql.Bit,row.target_type==='order')
      .input('details',sql.NVarChar(sql.MAX),details).query(`
        SET XACT_ABORT ON; BEGIN TRANSACTION;
        UPDATE dbo.PayosPaymentAttempts SET payment_status='Review' WHERE order_code=@code AND payment_status NOT IN ('Completed','Review');
        IF @@ROWCOUNT = 1 AND @isOrder = 1
          INSERT dbo.AuditLogs(action_name,target_table,target_id,new_value_json)
          VALUES(N'PAYOS_ORDER_PAYMENT_REVIEW',N'Orders',@orderId,@details);
        SELECT payment_status FROM dbo.PayosPaymentAttempts WHERE order_code=@code;
        COMMIT;
      `);
    return attempt.payment_status;
  }
  let rounding;
  if(row.target_type==='order'){
    if (row.payment_status==='Cancelled') return markReview('LINK_CANCELLED');
    const order=await readOrderPaymentBalance(pool,Number(row.target_id));
    if(!order || order.order_status==='Cancelled') return markReview('ORDER_CLOSED');
    if(order.order_status==='Paid'){
      const recorded=(await pool.request().input('id',sql.Int,Number(row.target_id)).input('reference',sql.NVarChar(255),'PAYOS:'+data.reference)
        .query('SELECT payment_id FROM dbo.Payments WHERE order_id=@id AND transaction_ref=@reference')).recordset[0];
      if(!recorded){
        return markReview('ORDER_ALREADY_PAID');
      }
    }else{
      const outstanding=order.outstanding;
      if(Math.round(outstanding)!==Number(row.amount)) return markReview('BILL_AMOUNT_CHANGED');
      rounding={expectedOutstandingCents:Math.round(outstanding*100),paymentAmount:Number(row.amount)};
    }
  }
  const method=(await pool.request().query("SELECT payment_method_id FROM dbo.PaymentMethods WHERE method_name=N'payOS'")).recordset[0];
  let status=200;
  let resultStatus='Completed';
  const adapter={status(code){status=code;return this;},async json(result){
    if((row.target_type==='order' && ['BILL_AMOUNT_CHANGED','ORDER_ALREADY_PAID','ORDER_CLOSED'].includes(result.code))
      || (row.target_type==='reservation' && result.code==='DEPOSIT_REVIEW_REQUIRED')){
      resultStatus=await markReview(result.code);
      return;
    }
    const accepted=['Webhook received and processed','Transfer already recorded.','Webhook received, order is already Paid','Webhook received, reservation is already confirmed/paid'];
    if(status>=400 || !result.success || (result.message && !accepted.includes(result.message)))
      throw Object.assign(new Error('Could not record payOS payment.'),{status:409});
    await pool.request().input('code',sql.BigInt,row.order_code)
      .query("UPDATE dbo.PayosPaymentAttempts SET payment_status='Completed' WHERE order_code=@code AND payment_status<>'Review'");
  }};
  await processBankTransfer({paymentMethodId:method.payment_method_id,verifiedOnlineRounding:rounding,
    verifiedPayosTransactionTime: data.transactionDateTime || null,
    verifiedPayosReservationId: row.target_type === 'reservation' ? Number(row.target_id) : undefined,
    body:{transferType:'in',transferAmount:Number(row.amount),content:row.transfer_content,referenceCode:'PAYOS:'+data.reference}},adapter);
  return resultStatus;
}
