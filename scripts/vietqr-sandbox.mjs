import '../backend/src/config.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import sql from '../backend/src/sql-driver.js';
import { getRawPool } from '../backend/src/db.js';
import { createSandboxQr, sendSandboxCallback } from '../backend/src/services/vietqrSandbox.js';

const file = new URL('../local-data/vietqr-sandbox.json', import.meta.url);
const command = process.argv[2] || 'status';
if (process.env.LOCAL_ONLY !== 'true') throw new Error('Sandbox fixture requires local mode');
const pool = await getRawPool();
try {
  if (command === 'prepare') {
    if (fs.existsSync(file)) throw new Error('Fixture already exists. Use status or callback.');
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    let fixture;
    try {
      const token = randomUUID();
      const result = await transaction.request().input('token', sql.NVarChar(255), token).query(`
        DECLARE @area smallint=(SELECT TOP 1 area_id FROM dbo.RestaurantAreas ORDER BY area_id);
        INSERT dbo.RestaurantTables(area_id,table_number,capacity,table_status,notes)
          VALUES(@area,N'UAT-VIETQR',2,N'Occupied',N'VietQR Sandbox fixture');
        DECLARE @table smallint=SCOPE_IDENTITY();
        INSERT dbo.QROrderSessions(table_id,token,session_status,expires_at)
          VALUES(@table,@token,N'Active',DATEADD(DAY,1,SYSDATETIME()));
        DECLARE @session int=SCOPE_IDENTITY();
        INSERT dbo.Orders(table_id,qr_session_id,subtotal,total_amount,order_note)
          VALUES(@table,@session,10000,10000,N'VIETQR SANDBOX TEST - simulated payment');
        SELECT CAST(SCOPE_IDENTITY() AS int) AS orderId,@table AS tableId,@session AS sessionId;
      `);
      fixture = {...result.recordset[0], token, amount:10000};
      await transaction.commit();
    } catch (error) { await transaction.rollback(); throw error; }
    fs.writeFileSync(file, JSON.stringify(fixture, null, 2));
    fixture.qr = await createSandboxQr(fixture.orderId, fixture.amount);
    fs.writeFileSync(file, JSON.stringify(fixture, null, 2));
    console.log('Created isolated Sandbox fixture', fixture.orderId);
  } else {
    const fixture = JSON.parse(fs.readFileSync(file));
    if (command === 'cleanup') {
      await pool.request().input('order',sql.Int,fixture.orderId)
        .input('table',sql.SmallInt,fixture.tableId).input('session',sql.Int,fixture.sessionId).query(`
        SET XACT_ABORT ON;
        BEGIN TRANSACTION;
        IF NOT EXISTS (SELECT 1 FROM dbo.Orders WHERE order_id=@order AND table_id=@table
          AND qr_session_id=@session AND order_note=N'VIETQR SANDBOX TEST - simulated payment')
          THROW 50001,'Sandbox marker does not match. Cleanup cancelled.',1;
        DELETE dbo.Payments WHERE order_id=@order AND transaction_ref LIKE 'VQR:%';
        DELETE dbo.Orders WHERE order_id=@order;
        DELETE dbo.QROrderSessions WHERE qr_session_id=@session AND table_id=@table;
        DELETE dbo.RestaurantTables WHERE table_id=@table AND notes=N'VietQR Sandbox fixture';
        COMMIT;`);
      fs.renameSync(file, new URL('../local-data/vietqr-sandbox-completed.json', import.meta.url));
      console.log('Removed only the marked Sandbox fixture and its simulated payment.');
    } else if (command === 'callback') {
      const result = await sendSandboxCallback(fixture.qr);
      console.log('VietQR callback', result);
    } else if (command === 'refresh') {
      fixture.qr = await createSandboxQr(fixture.orderId, fixture.amount);
      fs.writeFileSync(file, JSON.stringify(fixture, null, 2));
      console.log('Sandbox QR refreshed');
    }
    const result = await pool.request().input('order',sql.Int,fixture.orderId).query(`
      SELECT order_id,order_status,total_amount,amount_paid FROM dbo.Orders WHERE order_id=@order;
      SELECT payment_id,amount_paid,transaction_ref FROM dbo.Payments WHERE order_id=@order;
    `);
    console.log(JSON.stringify(result.recordsets));
  }
} finally { await pool.close(); }
