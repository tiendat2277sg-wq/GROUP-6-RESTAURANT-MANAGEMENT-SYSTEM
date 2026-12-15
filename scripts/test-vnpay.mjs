import '../backend/src/config.js';
import express from 'express';
import {once} from 'node:events';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import sql from '../backend/src/sql-driver.js';
import {getRawPool} from '../backend/src/db.js';
import vnpayRoutes from '../backend/src/routes/vnpay.js';
import {signVnpay,encodedParameters} from '../backend/src/services/vnpay.js';

if(process.env.LOCAL_ONLY!=='true') throw new Error('Local test only');
const pool=await getRawPool();
const results=[];
let fixture,server;
const check=(name,actual,expected)=>{
  results.push({name,pass:actual===expected});
  console.log(actual===expected?'PASS':'FAIL',name,actual);
};
try {
  const token=randomUUID();
  fixture=(await pool.request().input('token',sql.NVarChar(120),token).query(`
    SET XACT_ABORT ON; BEGIN TRANSACTION;
    DECLARE @area smallint=(SELECT TOP 1 area_id FROM dbo.RestaurantAreas WHERE is_active=1);
    INSERT dbo.RestaurantTables(area_id,table_number,capacity,table_status,notes,static_qr_code)
      VALUES(@area,N'QA-VNPAY',2,N'Occupied',N'QA VNPAY',@token);
    DECLARE @table smallint=SCOPE_IDENTITY();
    INSERT dbo.Orders(table_id,subtotal,total_amount,order_note)
      VALUES(@table,50724.4,50724.4,N'QA VNPAY');
    SELECT @table AS tableId,CAST(SCOPE_IDENTITY() AS int) AS orderId; COMMIT;
  `)).recordset[0];
  const login=await(await fetch('http://localhost:5001/api/auth/login',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({email:'phustaff1@phurai.vn',password:'Local@2026!'})
  })).json();
  const app=express();
  app.use(express.json());
  app.use('/api/payments',vnpayRoutes);
  server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port+'/api/payments';
  const create=()=>fetch(base+'/create_vnpay_url',{method:'POST',headers:{
    'Content-Type':'application/json',Authorization:'Bearer '+login.token
  },body:JSON.stringify({order_id:fixture.orderId,amount:1})});
  delete process.env.VNPAY_TMN_CODE;
  delete process.env.VNPAY_HASH_SECRET;
  check('Missing configuration returns actionable 503',(await create()).status,503);
  // Fake keys exist only in this isolated local process. No request is sent to VNPAY.
  process.env.VNPAY_TMN_CODE='LOCALTEST';
  process.env.VNPAY_HASH_SECRET='local-test-key-only';
  const created=await create();
  check('Authorized checkout creates URL',created.status,200);
  const url=new URL((await created.json()).paymentUrl);
  check('Only Sandbox destination',url.origin,'https://sandbox.vnpayment.vn');
  check('Fractional VND normalized before signing',url.searchParams.get('vnp_Amount'),'5072400');
  const txn=url.searchParams.get('vnp_TxnRef');
  const callback={
    vnp_TmnCode:'LOCALTEST',vnp_TxnRef:txn,vnp_Amount:'5072400',
    vnp_ResponseCode:'00',vnp_TransactionStatus:'00',vnp_TransactionNo:String(Date.now())
  };
  const signed=params=>encodedParameters(params)+'&vnp_SecureHash='+signVnpay(params,process.env.VNPAY_HASH_SECRET);
  const ipn=async(query)=>(await(await fetch(base+'/vnpay_ipn?'+query)).json()).RspCode;
  check('Bad signature rejected',await ipn(encodedParameters(callback)+'&vnp_SecureHash='+'0'.repeat(128)),'97');
  check('Wrong amount rejected',await ipn(signed({...callback,vnp_Amount:'1'})),'04');
  check('One whole dong underpayment rejected',await ipn(signed({...callback,vnp_Amount:'5072300'})),'04');
  const returned=await new Promise((resolve,reject)=>http.get(base+'/vnpay_return?'+signed(callback),response=>{
    response.resume(); resolve(response.statusCode);
  }).on('error',reject));
  check('Valid return redirects',returned,302);
  const before=(await pool.request().input('id',sql.Int,fixture.orderId)
    .query('SELECT order_status FROM dbo.Orders WHERE order_id=@id')).recordset[0];
  check('Browser return does not mark Paid',before.order_status,'Open');
  check('Valid signed IPN confirms',await ipn(signed(callback)),'00');
  check('Repeated IPN is idempotent',await ipn(signed(callback)),'02');
  const paid=(await pool.request().input('id',sql.Int,fixture.orderId).query(`
    SELECT o.order_status,o.amount_paid,o.total_amount,t.table_status FROM dbo.Orders o
      JOIN dbo.RestaurantTables t ON t.table_id=o.table_id WHERE o.order_id=@id;
    SELECT m.method_name,p.amount_paid FROM dbo.Payments p
      JOIN dbo.PaymentMethods m ON m.payment_method_id=p.payment_method_id WHERE p.order_id=@id;
  `)).recordsets;
  check('Order Paid',paid[0][0].order_status,'Paid');
  check('Ledger agrees with rounded invoice',Number(paid[0][0].amount_paid),Number(paid[0][0].total_amount));
  check('Table Cleaning',paid[0][0].table_status,'Cleaning');
  check('Single ledger payment',paid[1].length,1);
  check('Correct payment method',paid[1][0].method_name,'VNPAY');
  // Regression: an already-issued fractional-VND URL must also accept the
  // actual whole-dong response from Sandbox, with no second payment.
  await pool.request().input('id',sql.Int,fixture.orderId).input('ref',sql.VarChar(64),txn).query(`
    IF NOT EXISTS(SELECT 1 FROM dbo.Orders WHERE order_id=@id AND order_note=N'QA VNPAY') THROW 50001,'QA marker missing',1;
    DELETE dbo.Payments WHERE order_id=@id;
    UPDATE dbo.Orders SET order_status='Open',amount_paid=0,total_amount=50724.4 WHERE order_id=@id;
    UPDATE dbo.VnpayPaymentAttempts SET amount=50724.4,payment_status='Pending' WHERE txn_ref=@ref;
  `);
  check('Legacy fractional attempt accepts Sandbox truncation',await ipn(signed(callback)),'00');
  check('Legacy retry remains idempotent',await ipn(signed(callback)),'02');
  const legacy=(await pool.request().input('id',sql.Int,fixture.orderId).query('SELECT amount_paid,total_amount FROM dbo.Orders WHERE order_id=@id')).recordset[0];
  check('Legacy invoice and ledger agree',Number(legacy.amount_paid),Number(legacy.total_amount));
} finally {
  if(server) await new Promise(resolve=>server.close(resolve));
  if(fixture) await pool.request().input('id',sql.Int,fixture.orderId).input('table',sql.SmallInt,fixture.tableId).query(`
    SET XACT_ABORT ON; BEGIN TRANSACTION;
    IF NOT EXISTS(SELECT 1 FROM dbo.Orders WHERE order_id=@id AND order_note=N'QA VNPAY') THROW 50001,'QA marker missing',1;
    DELETE dbo.VnpayPaymentAttempts WHERE order_id=@id;
    DELETE dbo.Payments WHERE order_id=@id;
    DELETE dbo.Orders WHERE order_id=@id;
    DELETE dbo.RestaurantTables WHERE table_id=@table AND notes=N'QA VNPAY';
    COMMIT;`);
  await pool.close();
}
if(results.some(result=>!result.pass)) process.exitCode=1;
