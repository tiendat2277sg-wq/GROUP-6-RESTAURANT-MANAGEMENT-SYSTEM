// Isolated regression tests: fake provider transport never contacts payOS.
import '../backend/src/config.js';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {PayOS} from '@payos/node';
import sql from '../backend/src/sql-driver.js';
import {getRawPool} from '../backend/src/db.js';
import payosRoutes from '../backend/src/routes/payos.js';
const pool=await getRawPool();const results=[];
let fixture,server;const originalFetch=globalThis.fetch;
const assert=(name,actual,expected)=>{results.push(actual===expected);console.log(actual===expected?'PASS':'FAIL',name,actual);};
try{
  fixture=(await pool.request().input('token',sql.NVarChar(120),randomUUID()).query(`
    INSERT dbo.RestaurantTables(area_id,table_number,capacity,table_status,notes,static_qr_code)
      SELECT TOP 1 area_id,N'QA-PAYOS',2,N'Occupied',N'QA PAYOS',@token FROM dbo.RestaurantAreas WHERE is_active=1;
    DECLARE @t smallint=SCOPE_IDENTITY();
    INSERT dbo.Orders(table_id,subtotal,total_amount,order_note) VALUES(@t,50724.4,50724.4,N'QA PAYOS');
    SELECT CAST(SCOPE_IDENTITY() as int) orderId,@t tableId;`)).recordset[0];
  const login=await(await originalFetch('http://localhost:5001/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'phustaff1@phurai.vn',password:'Local@2026!'})})).json();
  const app=express();app.use(express.json());app.use('/api/payments',payosRoutes);
  app.use((e,req,res,next)=>{console.error(e.message);res.status(500).json({message:'Test error'});});
  server=app.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port+'/api/payments';
  const post=(path,body={},auth=true)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+login.token}:{})},body:JSON.stringify(body)});
  const target={kind:'order',targetId:fixture.orderId,amount:1};
  assert('Anonymous invoice cannot create link',(await post('/payos/payment-links',target,false)).status,401);
  delete process.env.PAYOS_CLIENT_ID;delete process.env.PAYOS_API_KEY;delete process.env.PAYOS_CHECKSUM_KEY;
  assert('Missing credentials actionable 503',(await post('/payos/payment-links',target)).status,503);
  process.env.PAYOS_CLIENT_ID='fake-test-client';process.env.PAYOS_API_KEY='fake-test-api';process.env.PAYOS_CHECKSUM_KEY='fake-test-checksum';
  const signer=new PayOS({clientId:'fake',apiKey:'fake',checksumKey:process.env.PAYOS_CHECKSUM_KEY,logLevel:'off'});
  let providerCreates=0;
  globalThis.fetch=async(input,options={})=>{
    const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);
    if(url.origin!=='https://api-merchant.payos.vn')return originalFetch(input,options);
    if(url.pathname!=='/v2/payment-requests'||options.method!=='POST')throw Error('Unexpected provider request in test');
    providerCreates++;
    const body=JSON.parse(options.body);
    const data={orderCode:body.orderCode,amount:body.amount,description:body.description,paymentLinkId:'qa-link-'+body.orderCode,
      checkoutUrl:'https://pay.payos.vn/web/qa-'+body.orderCode,qrCode:'QA-QR',accountName:'QA ACCOUNT',accountNumber:'0000000000',bin:'970422',currency:'VND',status:'PENDING'};
    return new Response(JSON.stringify({code:'00',desc:'success',data,signature:await signer.crypto.createSignatureFromObj(data,process.env.PAYOS_CHECKSUM_KEY)}),{status:200,headers:{'Content-Type':'application/json'}});
  };
  const created=await post('/payos/payment-links',target);const data=(await created.json()).data;
  assert('Authorized link creation',created.status,200);
  assert('Database amount rounded to whole VND',data.amount,50724);
  const repeated=(await(await post('/payos/payment-links',target)).json()).data;
  assert('Pending link reused',repeated.orderCode,data.orderCode);
  assert('Provider create called once',providerCreates,1);
  const webhook=async(overrides={},valid=true)=>{
    const body={orderCode:data.orderCode,paymentLinkId:'qa-link-'+data.orderCode,amount:50724,currency:'VND',reference:'QA-PAYOS-'+data.orderCode,code:'00',...overrides};
    return post('/payos/webhook',{code:'00',success:true,data:body,signature:valid?await signer.crypto.createSignatureFromObj(body,process.env.PAYOS_CHECKSUM_KEY):'bad'},false);
  };
  assert('Invalid signature rejected',(await webhook({},false)).status,400);
  assert('Underpayment rejected',(await webhook({amount:50723})).status,409);
  assert('Wrong payment link rejected',(await webhook({paymentLinkId:'another-link'})).status,409);
  assert('Wrong currency rejected',(await webhook({currency:'USD'})).status,409);
  assert('Signed confirmation sample acknowledged',(await webhook({orderCode:123})).status,200);
  const before=(await pool.request().input('id',sql.Int,fixture.orderId).query('SELECT order_status FROM dbo.Orders WHERE order_id=@id')).recordset[0];
  assert('Invalid callbacks leave invoice open',before.order_status,'Open');
  assert('Valid webhook accepted',(await webhook()).status,200);
  assert('Duplicate webhook acknowledged',(await webhook()).status,200);
  const paid=(await pool.request().input('id',sql.Int,fixture.orderId).query(`SELECT o.order_status,o.amount_paid,o.total_amount,t.table_status FROM dbo.Orders o JOIN dbo.RestaurantTables t ON t.table_id=o.table_id WHERE o.order_id=@id;
    SELECT p.amount_paid,m.method_name FROM dbo.Payments p JOIN dbo.PaymentMethods m ON m.payment_method_id=p.payment_method_id WHERE p.order_id=@id;`)).recordsets;
  assert('Invoice Paid',paid[0][0].order_status,'Paid');
  assert('Table released to Cleaning',paid[0][0].table_status,'Cleaning');
  assert('Ledger amount matches invoice',Number(paid[0][0].amount_paid),Number(paid[0][0].total_amount));
  assert('Exactly one ledger payment',paid[1].length,1);
  assert('Ledger payment method is payOS',paid[1][0].method_name,'payOS');
  const status=(await(await post('/payos/payment-links/'+data.orderCode+'/status')).json()).data;
  assert('Status confirms Completed',status.status,'Completed');
}finally{
  globalThis.fetch=originalFetch;
  if(server)await new Promise(resolve=>server.close(resolve));
  if(fixture)await pool.request().input('id',sql.Int,fixture.orderId).input('table',sql.SmallInt,fixture.tableId).query(`
    SET XACT_ABORT ON;BEGIN TRANSACTION;
    IF NOT EXISTS(SELECT 1 FROM dbo.Orders WHERE order_id=@id AND order_note=N'QA PAYOS') THROW 50001,'QA marker missing',1;
    DELETE dbo.PayosPaymentAttempts WHERE target_type='order' AND target_id=CAST(@id as nvarchar(64));
    DELETE dbo.Payments WHERE order_id=@id;DELETE dbo.Orders WHERE order_id=@id;
    DELETE dbo.RestaurantTables WHERE table_id=@table AND notes=N'QA PAYOS';COMMIT;`);
  await pool.close();
}
if(results.some(value=>!value))process.exitCode=1;
