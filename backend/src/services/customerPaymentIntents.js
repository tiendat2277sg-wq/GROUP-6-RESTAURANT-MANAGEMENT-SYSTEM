import { paymentQrUrl } from '../../../shared/bankTransfer.js';
import { randomBytes } from 'node:crypto';
import sql from '../sql-driver.js';
import { getRawPool } from '../db.js';
import { BASE_TABLE_FEE, getAreaDeposit } from '../utils/areaDepositConfig.js';

export async function createPaymentIntent(customerId, amount, reservationId = null) {
  const code = (reservationId ? 'UPG' : 'GFT') + randomBytes(12).toString('hex').toUpperCase();
  const pool = await getRawPool();
  const result = await pool.request().input('code',sql.VarChar(32),code).input('customer',sql.Int,customerId)
    .input('reservation',sql.Int,reservationId).input('amount',sql.Decimal(12,2),amount)
    .query(`
      SET XACT_ABORT ON;
      BEGIN TRANSACTION;
      DECLARE @existing varchar(32);
      IF @reservation IS NOT NULL
        SELECT TOP 1 @existing=code FROM dbo.CustomerPaymentIntents WITH (UPDLOCK,HOLDLOCK)
        WHERE customer_id=@customer AND reservation_id=@reservation AND amount=@amount
          AND edit_request_id IS NULL AND (transfer_ref IS NOT NULL OR created_at>DATEADD(DAY,-1,SYSDATETIME()))
        ORDER BY CASE WHEN transfer_ref IS NOT NULL THEN 0 ELSE 1 END, created_at DESC;
      IF @existing IS NULL
        INSERT INTO dbo.CustomerPaymentIntents(code,customer_id,reservation_id,amount) VALUES (@code,@customer,@reservation,@amount);
      COMMIT;
      SELECT COALESCE(@existing,@code) AS code;`);
  return result.recordset[0].code;
}

export function paymentDetails(code, amount) {
  const account = process.env.SEPAY_ACCOUNT_NO || '';
  const bank = process.env.SEPAY_BANK || '';
  const params = new URLSearchParams({acc:account,bank,amount:String(amount),des:code});
  return {sepay_account_no:account,sepay_bank:bank,sepay_qr_url:process.env.LOCAL_ONLY==='true' ? paymentQrUrl(amount, code) : 'https://qr.sepay.vn/img?'+params};
}

function invalid(message) { throw Object.assign(new Error(message),{status:400}); }

export async function priceUpgrade(executor, reservationId, customerId, changes) {
  const read = await executor.request().input('id',sql.Int,reservationId).input('user',sql.Int,customerId).query(`
    SELECT r.guest_count,r.preferred_area_id,r.deposit_amount,r.final_total,
      COALESCE((SELECT TOP 1 a.area_name FROM dbo.ReservationTables rt
        JOIN dbo.RestaurantTables t ON t.table_id=rt.table_id
        JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id
        WHERE rt.reservation_id=r.reservation_id ORDER BY rt.table_id), pa.area_name) AS original_area_name,
      (SELECT COUNT(*) FROM dbo.ReservationTables WHERE reservation_id=r.reservation_id) table_count,
      (SELECT TOP 1 table_id FROM dbo.ReservationTables WHERE reservation_id=r.reservation_id ORDER BY table_id) table_id,
      (SELECT ISNULL(SUM(quantity*unit_price),0) FROM dbo.PreorderItems WHERE reservation_id=r.reservation_id) preorder_total,
      (SELECT ISNULL(SUM(amount_paid-change_given),0) FROM dbo.Payments WHERE reservation_id=r.reservation_id AND order_id IS NULL AND payment_status='Completed') paid
    FROM dbo.Reservations r LEFT JOIN dbo.RestaurantAreas pa ON pa.area_id=r.preferred_area_id
    WHERE r.reservation_id=@id AND (r.customer_id=@user OR
      (r.customer_id IS NULL AND EXISTS (SELECT 1 FROM dbo.UserAccounts u WHERE u.user_id=@user AND u.email_verified=1 AND u.email=r.contact_email)))`);
  const booking=read.recordset[0];
  if (!booking) throw Object.assign(new Error('Reservation not found.'),{status:404});
  const guests=Number(changes.guest_count ?? booking.guest_count);
  if (!Number.isSafeInteger(guests)||guests<1) invalid('Invalid guest count.');
  if (changes.table_ids && (!Array.isArray(changes.table_ids)||!changes.table_ids.length)) invalid('Select a target table.');
  const table=Number(changes.table_ids?.[0] ?? booking.table_id);
  const area=Number(changes.area_id ?? booking.preferred_area_id);
  let name='Standard Area',capacity=guests;
  if (table) {
    const row=(await executor.request().input('id',sql.Int,table).query('SELECT t.capacity,a.area_name,t.area_id FROM dbo.RestaurantTables t JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id WHERE table_id=@id')).recordset[0];
    if (!row || (changes.area_id && Number(changes.area_id)!==row.area_id)) invalid('Invalid table or area.');
    name=row.area_name;capacity=row.capacity;
  } else if(area) {
    const row=(await executor.request().input('id',sql.Int,area).query('SELECT area_name FROM dbo.RestaurantAreas WHERE area_id=@id')).recordset[0];
    if (!row) invalid('Invalid area.');
    name=row.area_name;
  }
  let total=Number(booking.preorder_total);
  if(changes.preorder_items!==undefined) {
    if(!Array.isArray(changes.preorder_items)||changes.preorder_items.length>100) invalid('Invalid preorder list.');
    total=0;
    const items=[];
    for(const item of changes.preorder_items) {
      const qty=Number(item?.quantity),id=Number(item?.dish_id);
      if(!Number.isSafeInteger(qty)||qty<1||qty>32767||!Number.isSafeInteger(id)||id<1) invalid('Choose a menu item and a valid quantity.');
      const row=(await executor.request().input('id',sql.Int,id).query('SELECT price,dish_name FROM dbo.Dishes WHERE dish_id=@id AND is_available=1')).recordset[0];
      if(!row) invalid('Dish unavailable.');
      total+=qty*row.price;
      items.push({dish_id:id,item_name:row.dish_name,quantity:qty,base_price:row.price,unit_price:row.price,notes:String(item.notes??'').slice(0,255)});
    }
    changes.preorder_items=items;
  }
  const tableCount = changes.table_ids ? changes.table_ids.length : Math.max(1, Number(booking.table_count));
  const areaDeposit = getAreaDeposit(name);
  const surcharge = (areaDeposit - BASE_TABLE_FEE) * tableCount;
  const originalFees = getAreaDeposit(booking.original_area_name) * Math.max(1, Number(booking.table_count));
  const originalDiscount = Math.max(0, Number(booking.preorder_total) - (Number(booking.deposit_amount) + Number(booking.final_total) - originalFees));
  const foodTotal = Math.max(0, total - originalDiscount);
  const required = areaDeposit * tableCount + Math.round(foodTotal * 0.3);
  const collectedDeposit = Math.max(required, Number(booking.paid));
  return {previous_deposit_paid:booking.paid,target_area_name:name,target_capacity:capacity,area_surcharge:surcharge,
    new_required_deposit:required,upgrade_amount:Math.max(0,required-booking.paid),
    remaining_balance:Math.max(0,areaDeposit * tableCount + foodTotal - collectedDeposit)};
}
