import { canHoldPromoCode, promoUnavailableMessage } from '../services/reservationPromoQuota.js';
import { paymentQrUrl } from '../../../shared/bankTransfer.js';
import { calculateReservationDeposit } from '../../../shared/reservationDeposit.js';
import { canAccessReservationPayment } from '../utils/reservationPaymentAccess.js';
import { releaseUnpaidReservationVouchersSql } from '../services/reservationVoucherRelease.js';
import { ensurePayosSchema,issueReservationPayosToken } from '../services/payos.js';
import { getRawPool } from "../db.js";
import sql from '../sql-driver.js';
import { DEPOSIT_HOLD_EXPIRED_SQL, DEPOSIT_HOLD_MINUTES, RESERVATION_STATUS } from '../constants/reservationStatus.js';
import { getIO } from "../socket.js";
import { notifyStaffNewCustomerAction } from "../services/notificationService.js";
import {
  appendPreferredTableTags,
  TABLE_ASSIGNMENT_STATUS,
} from "../utils/tableAssignmentPolicy.js";
import { getAreaDeposit, getAreaSurcharge } from "../utils/areaDepositConfig.js";
import { assertItemsAllowedForTables, sendPolicyError } from "../utils/areaDishPolicy.js";

import { checkTableCount } from "../utils/tableBookingRules.js";
import { checkBookingRules } from "../utils/bookingRules.js";
import { canHoldReservationTables } from "../utils/reservationTableLock.js";
import { sqlLocalDateTime } from "../utils/sqlLocalDateTime.js";

export const createPreSaveReservation = async (req, res) => {
  try {
    await ensurePayosSchema();
    const {
      customer_id,
      contact_name,
      contact_phone,
      contact_email,
      reservation_start_at,
      reservation_end_at,
      durationMinutes,
      guest_count,
      special_request,
      preorder_items = [],
      promo_code,
      table_ids = [],
      dining_purpose,
      book_entire_area = false,
    } = req.body;

    if (!reservation_start_at || !guest_count || table_ids.length === 0) {
      return res.status(400).json({ success: false, message: "Missing required fields or table_ids" });
    }

    const pool = await getRawPool();
    const normalizedTableIds = [...new Set(
      (Array.isArray(table_ids) ? table_ids : [])
        .map((id) => Number(id))
        .filter((id) => Number.isSafeInteger(id) && id > 0 && id <= 32767)
    )];

    if (!normalizedTableIds.length) {
      return res.status(400).json({ success: false, message: "Please select at least one table for this reservation." });
    }

    const tableResult = await pool.request()
      .query(`
        SELECT
          t.table_id,
          t.table_number,
          t.capacity,
          t.table_status,
          a.area_id,
          a.area_name
        FROM dbo.RestaurantTables t
        INNER JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
        WHERE t.table_id IN (${normalizedTableIds.join(",")})
          AND a.is_active = 1
      `);

    const selectedTables = tableResult.recordset;
    const selectedTable = selectedTables[0];
    const requestedSlotStart = new Date(reservation_start_at);
    const requestedSlotEnd = reservation_end_at
      ? new Date(reservation_end_at)
      : new Date(requestedSlotStart.getTime() + (Number(durationMinutes) || 120) * 60 * 1000);
    let tableBufferMinutes;
    {
      const settingRows = await pool.request().query(
        `SELECT setting_key, setting_value FROM dbo.RestaurantSettings WHERE setting_key IN (N'max_guests', N'closed_days', N'table_hold_min')`
      );
      const settingMap = Object.fromEntries(settingRows.recordset.map((r) => [r.setting_key, r.setting_value]));
      tableBufferMinutes = Number(settingMap.table_hold_min) || 15;
      const ruleError = checkBookingRules({
        slotStart: requestedSlotStart,
        slotEnd: requestedSlotEnd,
        guestCount: guest_count,
        settings: {
          max_guests: settingMap.max_guests,
          closed_days: settingMap.closed_days,
        },
      });
      if (ruleError) return res.status(400).json({ success: false, message: ruleError });
    }
    if (selectedTables.length !== normalizedTableIds.length) {
      return res.status(400).json({
        success: false, message: "One or more selected tables were not found.",
      });
    }
    if (new Set(selectedTables.map((table) => table.area_id)).size > 1) {
      return res.status(400).json({ success: false, message: "Selected tables must be in the same dining area." });
    }
    const tableCountError = checkTableCount({
      tableCount: normalizedTableIds.length,
      guestCount: guest_count,
      areaNames: selectedTables.map((table) => table.area_name),
      diningPurpose: dining_purpose,
    });
    if (tableCountError) {
      return res.status(400).json({ success: false, message: tableCountError });
    }
    const totalSeats = selectedTables.reduce((sum, table) => sum + Number(table.capacity || 0), 0);
    if (totalSeats < Number(guest_count)) {
      return res.status(400).json({ success: false, message: `Selected tables seat ${totalSeats}, which is not enough for ${guest_count} guest(s).` });
    }

    // A full-area booking must reserve every active table in that area. This
    // prevents a client from labeling a partial selection as an area buyout.
    if (book_entire_area) {
      const areaId = selectedTables[0]?.area_id;
      const allAreaTables = await pool.request()
        .input('areaId', sql.SmallInt, areaId)
        .query(`SELECT table_id FROM dbo.RestaurantTables WHERE area_id = @areaId AND table_status <> N'Inactive'`);
      const allAreaIds = allAreaTables.recordset.map((table) => Number(table.table_id)).sort((a, b) => a - b);
      const selectedIds = [...normalizedTableIds].sort((a, b) => a - b);
      if (allAreaIds.length === 0 || allAreaIds.length !== selectedIds.length || allAreaIds.some((id, index) => id !== selectedIds[index])) {
        return res.status(400).json({ success: false, message: "A full-area booking must include every active table in the selected area." });
      }

      // A buyout is valid only when every table is free for this exact slot.
      // We check both current operational status and overlapping reservations
      // inside the transaction path, not merely the UI availability snapshot.
      const unavailable = await pool.request()
        .input('areaId', sql.SmallInt, areaId)
        .input('slotStart', sql.VarChar(19), sqlLocalDateTime(requestedSlotStart))
        .input('slotEnd', sql.VarChar(19), sqlLocalDateTime(requestedSlotEnd))
        .query(`
          SELECT DISTINCT t.table_number
          FROM dbo.RestaurantTables t
          LEFT JOIN dbo.ReservationTables rt ON rt.table_id = t.table_id
          LEFT JOIN dbo.Reservations r ON r.reservation_id = rt.reservation_id
            AND r.reservation_status IN (N'Pending Request', N'Awaiting Deposit', N'Await Check-in', N'Dining', N'Pending Payment')
            AND NOT (${DEPOSIT_HOLD_EXPIRED_SQL})
            AND r.reservation_start_at < @slotEnd AND r.reservation_end_at > @slotStart
          WHERE t.area_id = @areaId
            AND t.table_status IN (N'Occupied', N'Cleaning')
             OR (t.area_id = @areaId AND r.reservation_id IS NOT NULL)
        `);
      if (unavailable.recordset.length) {
        return res.status(409).json({
          success: false,
          code: 'AREA_NOT_FULLY_AVAILABLE',
          message: `The full area is unavailable for this time. Unavailable table(s): ${unavailable.recordset.map((row) => row.table_number).join(', ')}. You may select only the remaining individual tables.`,
        });
      }
    }

    const tableAssignmentStatus = TABLE_ASSIGNMENT_STATUS.CONFIRMED;
    const areaSurchargeInfo = selectedTables.reduce((total, table) => {
      const surcharge = getAreaSurcharge(table.area_name, table.capacity);
      return { surcharge: total.surcharge + surcharge.surcharge, isLuxury: total.isLuxury || surcharge.isLuxury, description: surcharge.description || total.description };
    }, { surcharge: 0, isLuxury: false, description: "" });

    let baseSpecialRequest = special_request || "";
    if (book_entire_area) {
      baseSpecialRequest = `[Area Buyout: ${selectedTable.area_name}] ${baseSpecialRequest}`.trim();
    }
    if (areaSurchargeInfo.isLuxury) {
      baseSpecialRequest = `[Area Surcharge: ${areaSurchargeInfo.description}] ${baseSpecialRequest}`.trim();
    }

    const finalSpecialRequest = appendPreferredTableTags(baseSpecialRequest, {
      tableId: selectedTable.table_id,
      tableNumber: selectedTable.table_number,
      assignmentMode: tableAssignmentStatus,
    });

    // Identity comes ONLY from the verified token. Never trust a client-sent customer_id
    // and never auto-link a guest booking to an account by e-mail.
    let resolvedCustomerId = Number(req.userId) || null;

    // Vouchers are for logged-in members only.
    if (promo_code && !resolvedCustomerId) {
      return res.status(401).json({ success: false, message: "Please sign in to use a voucher." });
    }

    if (resolvedCustomerId) {
      const activeAccount = await pool.request()
        .input('customerId', sql.Int, resolvedCustomerId)
        .query(`
          SELECT TOP 1 user_id
          FROM dbo.UserAccounts
          WHERE user_id = @customerId AND is_active = 1
        `);

      resolvedCustomerId = activeAccount.recordset.length ? resolvedCustomerId : null;
    }

    let items_total = 0;
    let discount_amount = 0;
    let final_total = 0;
    
    // Omakase seating policy: omakase sets only at Omakase Area tables; those tables only get omakase sets, drinks, desserts.
    try {
      await assertItemsAllowedForTables(normalizedTableIds, preorder_items);
    } catch (policyError) {
      if (policyError?.name === "PolicyError") return sendPolicyError(res, policyError);
      throw policyError;
    }

    // 1. Calculate items total securely from DB
    if (preorder_items && preorder_items.length > 0) {
      for (const item of preorder_items) {
        if (!item.dish_id || !item.quantity || item.quantity < 1) continue;
        const dishResult = await pool.request()
          .input('dish_id', sql.Int, item.dish_id)
          .query(`SELECT price FROM dbo.Dishes WHERE dish_id = @dish_id AND is_available = 1`);
        
        if (dishResult.recordset.length > 0) {
          const price = parseFloat(dishResult.recordset[0].price);
          items_total += price * item.quantity;
          item.unit_price = price; // store explicit verified price
          console.log(`[DEBUG TRACE 1 - PreSave] Added preorder item ${item.dish_id}, qty: ${item.quantity}, unitPrice: ${price}. Current items_total: ${items_total}`);
        } else {
          return res.status(400).json({ success: false, message: `Dish ID ${item.dish_id} is invalid or unavailable.` });
        }
      }
      console.log(`[DEBUG TRACE 2 - PreSave] Finished Preorder Items loop. Final items_total from preorder: ${items_total}`);
    }

    // 2. Validate Promo Code via voucher service (Discount applies ONLY to preorder food items subtotal)
    const BASE_TABLE_DEPOSIT = 20000 * normalizedTableIds.length;

    if (promo_code) {
       const { checkPromoCodeValidity } = await import("./promoCodesController.js");
       // Validate against items_total (the preorder items total only)
       const result = await checkPromoCodeValidity(promo_code, items_total, 'Reservation');
       
       if (!result.isValid) {
         return res.status(400).json({ success: false, message: result.message });
       }
       
       discount_amount = result.discount_amount;
    }

    // 3. Deposit Amount & Final Total Calculation (30% deposit, 70% remaining)
    // net_total includes base deposit (20,000) + area deposit surcharge + preorders minus promo discount
    // Table fee (base + area surcharge) is paid 100% upfront; the 30% rule applies to pre-ordered food only.
    const tableDeposit = BASE_TABLE_DEPOSIT + areaSurchargeInfo.surcharge;
    const { depositAmount: deposit_amount, remainingFood, foodNet } =
      calculateReservationDeposit(tableDeposit, items_total, discount_amount);
    const net_total = tableDeposit + foodNet;
    final_total = remainingFood;

    console.log(`[AUTOMATION CHECK] Preorder: ${items_total} | Discount: ${discount_amount} | Net Total: ${net_total} | QR Target (30%): ${deposit_amount} | Remaining (70%): ${final_total}`);

    // Calculate end time based on party size default if not provided
    let computed_end_at = reservation_end_at;
    if (!computed_end_at) {
      let diningDuration = 120;
      const count = Number(guest_count) || 1;
      if (count <= 2) diningDuration = 60;
      else if (count <= 4) diningDuration = 90;
      else if (count <= 6) diningDuration = 105;
      else diningDuration = 120;

      const start = new Date(reservation_start_at);
      start.setMinutes(start.getMinutes() + (Number(durationMinutes) || diningDuration));
      computed_end_at = start;
    }

    // Omakase counters: fixed 2.5-hour seating, whatever end time the client sent.
    if (selectedTables.length && selectedTables.every((t) => /omakase/i.test(String(t.area_name || "")))) {
      const startLocal = new Date(reservation_start_at);
      const endLocal = new Date(startLocal.getTime() + 150 * 60 * 1000);
      computed_end_at = endLocal.toISOString();
      const startMin = startLocal.getHours() * 60 + startLocal.getMinutes();
      const inWindow = [[600, 900], [1020, 1320]].some(([from, to]) => startMin >= from && startMin + 150 <= to);
      if (!inWindow) {
        return res.status(400).json({
          success: false,
          code: 'OMAKASE_SEATING_OUT_OF_HOURS',
          message: "Omakase seating lasts 2 hours 30 minutes and must finish by 15:00 or 22:00. Please choose an earlier start time.",
        });
      }
    }

    // 5. Insert into DB with status 'Pending Payment'
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      const canHoldTables = await canHoldReservationTables(
        transaction,
        normalizedTableIds,
        requestedSlotStart,
        new Date(computed_end_at),
        tableBufferMinutes,
      );
      if (!canHoldTables) {
        await transaction.rollback();
        return res.status(409).json({
          success: false,
          code: "SLOT_CONFLICT",
          message: "One or more selected tables are no longer available for this time. Please choose another table or time.",
        });
      }

      if (promo_code && !await canHoldPromoCode(transaction, promo_code)) {
        const promoMessage = await promoUnavailableMessage(transaction, promo_code);
        await transaction.rollback();
        return res.status(409).json({success:false, message: promoMessage});
      }

      const paymentHoldExpiresAt = Date.now() + DEPOSIT_HOLD_MINUTES * 60_000;
      const insertResult = await transaction.request()
        .input('customer_id', sql.Int, resolvedCustomerId || null)
        .input('contact_name', sql.NVarChar(100), contact_name || null)
        .input('contact_phone', sql.NVarChar(20), contact_phone || null)
        .input('contact_email', sql.NVarChar(100), contact_email || null)
        .input('reservation_start_at', sql.VarChar(19), sqlLocalDateTime(requestedSlotStart))
        .input('reservation_end_at', sql.VarChar(19), sqlLocalDateTime(new Date(computed_end_at)))
        .input('guest_count', sql.TinyInt, guest_count)
        .input('preferred_area_id', sql.SmallInt, selectedTable.area_id || null)
        .input('special_request', sql.NVarChar(1000), finalSpecialRequest)
        .input('dining_purpose', sql.NVarChar(100), dining_purpose || null)
        .input('deposit_amount', sql.Decimal(12, 2), deposit_amount)
        .input('final_total', sql.Decimal(12, 2), final_total)
        .input('applied_promo_code', sql.VarChar(50), promo_code || null)
        .input('reservation_status', sql.NVarChar(25), RESERVATION_STATUS.AWAITING_DEPOSIT)
        .input('reservation_source', sql.NVarChar(20), 'Online')
        .query(`
          INSERT INTO dbo.Reservations (
            customer_id, contact_name, contact_phone, contact_email,
            reservation_start_at, reservation_end_at, guest_count, preferred_area_id, special_request, dining_purpose,
            deposit_amount, final_total, applied_promo_code,
            reservation_status, reservation_source, created_at, updated_at,
            reminder_sent, edit_used_count
          )
          OUTPUT inserted.reservation_id
          VALUES (
            @customer_id, @contact_name, @contact_phone, @contact_email,
            @reservation_start_at, @reservation_end_at, @guest_count, @preferred_area_id, @special_request, @dining_purpose,
            @deposit_amount, @final_total, @applied_promo_code,
            @reservation_status, @reservation_source, SYSDATETIME(), SYSDATETIME(),
            0, 0
          )
        `);

      const reservation_id = insertResult.recordset[0].reservation_id;
      // Ten digits leave the historical six-digit FUKU codes intact.
      const order_code = 'FUKU' + String(reservation_id).padStart(10, '0');
      await transaction.request().input('id', sql.Int, reservation_id).input('code', sql.VarChar(50), order_code)
        .query('UPDATE dbo.Reservations SET order_code=@code WHERE reservation_id=@id');
      const payos_access_token = await issueReservationPayosToken(reservation_id,transaction);

      // Keep the selected tables linked during the deposit hold.
      for (const tableId of normalizedTableIds) {
        await transaction.request()
          .input('resId', sql.Int, reservation_id)
          .input('tableId', sql.SmallInt, tableId)
          .query(`
            INSERT INTO dbo.ReservationTables (reservation_id, table_id)
            VALUES (@resId, @tableId)
          `);
      }

      // Insert Preorder Items and Orders
      if (preorder_items && preorder_items.length > 0) {
        for (const item of preorder_items) {
          if (!item.dish_id || !item.quantity || item.quantity < 1) continue;
          await transaction.request()
            .input('resId', sql.Int, reservation_id)
            .input('dishId', sql.Int, item.dish_id)
            .input('qty', sql.SmallInt, item.quantity)
            .input('price', sql.Decimal(12, 2), item.unit_price)
            .input('notes', sql.NVarChar(255), item.customization_requests || null)
            .query(`
              INSERT INTO dbo.PreorderItems (reservation_id, dish_id, quantity, unit_price, notes, created_at)
              VALUES (@resId, @dishId, @qty, @price, @notes, SYSDATETIME())
            `);
        }

        const primaryTableId = normalizedTableIds[0] || null;
        await transaction.request()
          .input('resId', sql.Int, reservation_id)
          .input('tableId', sql.SmallInt, primaryTableId)
          .input('customerId', sql.Int, resolvedCustomerId || null)
          .input('subtotal', sql.Decimal(12, 2), items_total)
          .input('totalAmount', sql.Decimal(12, 2), Math.max(0, items_total - discount_amount))
          .query(`
            INSERT INTO dbo.Orders (reservation_id, table_id, customer_id, order_type, order_status, subtotal, total_amount, amount_paid)
            VALUES (@resId, @tableId, @customerId, N'Preorder', N'Open', @subtotal, @totalAmount, 0)
          `);
      }

      const safeValueJson = JSON.stringify({
        reservation_id,
        reservation_status: RESERVATION_STATUS.PENDING_PAYMENT,
        table_assignment_status: tableAssignmentStatus,
        preferred_table_id: selectedTable.table_id,
        preferred_table_number: selectedTable.table_number,
        preferred_area_id: selectedTable.area_id,
        preferred_area_name: selectedTable.area_name,
        book_entire_area: Boolean(book_entire_area),
        order_code,
        deposit_amount,
        final_total
      });

      await transaction.request()
        .input('userId', sql.Int, resolvedCustomerId || null)
        .input('actionName', sql.VarChar(100), 'RESERVATION_CREATED')
        .input('targetTable', sql.VarChar(128), 'Reservations')
        .input('targetId', sql.Int, reservation_id)
        .input('newValue', sql.NVarChar(sql.MAX), safeValueJson)
        .query(`
          INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, new_value_json, created_at)
          VALUES (@userId, @actionName, @targetTable, @targetId, @newValue, SYSDATETIME())
        `);

      await transaction.commit();

    // Emit real-time notification
    try {
      const io = getIO();
      if (io) {
        io.to("room:manager").to("room:staff").emit("reservation:new", {
          reservation_id,
          reservation_status: RESERVATION_STATUS.AWAITING_DEPOSIT,
          table_assignment_status: tableAssignmentStatus,
          preferred_table_id: selectedTable.table_id,
          preferred_table_number: selectedTable.table_number,
          preferred_area_id: selectedTable.area_id,
          preferred_area_name: selectedTable.area_name,
          customer_id: resolvedCustomerId || null,
          reservation_start_at,
          guest_count,
          customer_name: contact_name
        });
      }

      // Persist notification for all Staff & Manager users
      notifyStaffNewCustomerAction({
        actionType: "reservation_created",
        title: "New Reservation Created 📅",
        message: `New reservation #${String(reservation_id).padStart(6, "0")} created by ${contact_name || "Guest"}.`,
        payload: { reservation_id, customer_id: resolvedCustomerId || null }
      }).catch((e) => console.error("[createPreSaveReservation] Notification dispatch failed:", e?.message));
    } catch (socketErr) {
      console.warn("Socket emit failed for reservation:new", socketErr);
    }

    // 6. Formulate VietQR payload URL
    // Standard template based on the user's previously mentioned VietQR format:
    const vietqr_url = paymentQrUrl(deposit_amount, order_code);

    res.status(201).json({
      success: true,
      reservation_id,
      order_code,
      items_total,
      discount_amount,
      deposit_amount,
      final_total,
      vietqr_url,
      payos_access_token
      , customer_id: resolvedCustomerId || null,
      table_assignment_status: tableAssignmentStatus,
      preferred_table_id: selectedTable.table_id,
      preferred_table_number: selectedTable.table_number,
      preferred_area_id: selectedTable.area_id,
      preferred_area_name: selectedTable.area_name,
      payment_hold_expires_at: paymentHoldExpiresAt,
      table_assignment_message: "The selected tables are held for 15 minutes. Pay the deposit to confirm your reservation."
    });

    } catch (transactionError) {
      await transaction.rollback();
      console.error("[pre-save] Transaction error:", transactionError);
      throw transactionError;
    }

  } catch (error) {
    console.error("Error creating pre-save reservation:", error);
    res.status(500).json({
      success: false,
      message: "Failed to process reservation payment setup",
      detail: process.env.NODE_ENV !== 'production' ? (error?.message || String(error)) : undefined,
    });
  }
};

export const applyPromoCodeToReservation = async (req, res) => {
  try {
    const reservationId = parseInt(req.params.id, 10);
    const { promo_code } = req.body;
    
    if (isNaN(reservationId) || reservationId <= 0 || !promo_code) {
      return res.status(400).json({ success: false, message: "Invalid input" });
    }

    const pool = await getRawPool();
    const resResult = await pool.request()
      .input('resId', sql.Int, reservationId)
      .query(`
        SELECT r.reservation_status, r.final_total, r.deposit_amount, r.applied_promo_code, r.applied_promotion_id, r.customer_id,
               COALESCE(a.area_name, pa.area_name) AS area_name,
               COALESCE(t.capacity, 2) AS capacity,
               CASE WHEN ${DEPOSIT_HOLD_EXPIRED_SQL} THEN 1 ELSE 0 END AS hold_expired
        FROM dbo.Reservations r
        LEFT JOIN dbo.ReservationTables rt ON rt.reservation_id = r.reservation_id
        LEFT JOIN dbo.RestaurantTables t ON t.table_id = rt.table_id
        LEFT JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
        LEFT JOIN dbo.RestaurantAreas pa ON pa.area_id = r.preferred_area_id
        WHERE r.reservation_id = @resId
      `);

    if (resResult.recordset.length === 0) {
      return res.status(404).json({ success: false, message: "Reservation not found" });
    }

    const reservation = resResult.recordset[0];
    // Ownership: a logged-in caller may only touch their own reservation; a guest
    // may only touch guest reservations (customer_id IS NULL), never a member's.
    const callerId = Number(req.userId) || null;
    const ownerId = reservation.customer_id == null ? null : Number(reservation.customer_id);
    if (ownerId !== callerId) {
      return res.status(404).json({ success: false, message: "Reservation not found" });
    }
    if (reservation.reservation_status !== RESERVATION_STATUS.AWAITING_DEPOSIT || reservation.hold_expired) {
      return res.status(400).json({ success: false, message: "Can only apply promo to Awaiting Deposit reservations" });
    }

    if (reservation.applied_promo_code || reservation.applied_promotion_id) {
      return res.status(400).json({ success: false, message: "A promo code has already been applied" });
    }

    const { checkPromoCodeValidity } = await import("./promoCodesController.js");
    
    // Calculate the preorder items total from PreorderItems in the DB
    const itemsTotalResult = await pool.request()
      .input('resId', sql.Int, reservationId)
      .query(`SELECT ISNULL(SUM(quantity * unit_price), 0) AS items_total FROM dbo.PreorderItems WHERE reservation_id = @resId`);
    const preorderItemsTotal = parseFloat(itemsTotalResult.recordset[0].items_total);

    if (preorderItemsTotal <= 0) {
      return res.status(400).json({ success: false, message: "Promotion can only be applied to reservations with food preorder." });
    }

    // Check if it's a customer-redeemed loyalty promotion
    const userPromoResult = await pool.request()
      .input('code', sql.NVarChar(50), promo_code)
      .input('userId', sql.Int, req.userId || 0)
      .query(`
        SELECT cp.customer_promotion_id, cp.status, p.discount_type, p.discount_value, p.applicable_to, p.min_order_value, p.promotion_name, cp.expires_at
        FROM dbo.CustomerPromotions cp
        JOIN dbo.Promotions p ON cp.promotion_id = p.promotion_id
        WHERE cp.promo_code = @code AND cp.customer_id = @userId
      `);

    let discount_amount = 0;
    let customerPromotionId = null;
    let promoName = null;

    if (userPromoResult.recordset.length > 0) {
      const promotion = userPromoResult.recordset[0];
      
      // Check status
      if (promotion.status !== 'active') {
        return res.status(400).json({ success: false, message: `Promotion is already ${promotion.status}` });
      }

      // Check expiry
      if (new Date(promotion.expires_at) <= new Date()) {
        await pool.request()
          .input('promoId', sql.Int, promotion.customer_promotion_id)
          .query("UPDATE dbo.CustomerPromotions SET status = N'expired' WHERE customer_promotion_id = @promoId");
        return res.status(400).json({ success: false, message: "Promotion has expired" });
      }

      // Check applicability
      if (promotion.applicable_to !== 'Both' && promotion.applicable_to !== 'Reservation') {
        return res.status(400).json({ success: false, message: "Promotion is only applicable to Orders" });
      }

      // Check minimum order value
      if (preorderItemsTotal < parseFloat(promotion.min_order_value)) {
        return res.status(400).json({ 
          success: false, 
          message: `Minimum order value of ${parseFloat(promotion.min_order_value).toLocaleString()} VND required to apply this promotion.` 
        });
      }

      // Calculate discount
      if (promotion.discount_type === 'Fixed') {
        discount_amount = parseFloat(promotion.discount_value);
      } else if (promotion.discount_type === 'Percent') {
        discount_amount = preorderItemsTotal * (parseFloat(promotion.discount_value) / 100);
      }
      discount_amount = Math.min(discount_amount, preorderItemsTotal);
      customerPromotionId = promotion.customer_promotion_id;
      promoName = promotion.promotion_name;
    } else {
      // Fallback to traditional promo code check
      const result = await checkPromoCodeValidity(promo_code, preorderItemsTotal, 'Reservation');
      if (!result.isValid) {
        return res.status(400).json({ success: false, message: result.message });
      }
      discount_amount = Number(result.discount_amount) || 0;
      promoName = result.promo.promotion_name;
    }

    const tableDepositNew = resResult.recordset.reduce((total, table) => total + getAreaDeposit(table.area_name), 0);
    const { depositAmount: new_deposit_amount, remainingFood: new_final_total, foodNet: foodNetNew } =
      calculateReservationDeposit(tableDepositNew, preorderItemsTotal, discount_amount);
    const net_total = tableDepositNew + foodNetNew;

    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      if (!customerPromotionId && !await canHoldPromoCode(transaction, promo_code)) {
        const promoMessage = await promoUnavailableMessage(transaction, promo_code);
        await transaction.rollback();
        return res.status(409).json({success:false, message: promoMessage});
      }
      // Update reservation
      const updated = await transaction.request()
        .input('resId', sql.Int, reservationId)
        .input('promo', sql.VarChar(50), promo_code)
        .input('promoId', sql.Int, customerPromotionId)
        .input('newDeposit', sql.Decimal(12,2), new_deposit_amount)
        .input('newFinalTotal', sql.Decimal(12,2), new_final_total)
        .query(`
          UPDATE r
          SET applied_promo_code = @promo, 
              applied_promotion_id = @promoId,
              deposit_amount = @newDeposit, 
              final_total = @newFinalTotal
          FROM dbo.Reservations r
          WHERE reservation_id = @resId AND r.reservation_status = N'Awaiting Deposit'
            AND r.applied_promo_code IS NULL AND r.applied_promotion_id IS NULL AND NOT (${DEPOSIT_HOLD_EXPIRED_SQL});
        `);
      if (updated.rowsAffected[0] !== 1) {
        await transaction.rollback();
        return res.status(409).json({ success: false, message: "The reservation no longer accepts a promotion." });
      }

      // If it's a customer-redeemed promotion, mark it used
      if (customerPromotionId) {
        const redemption = await transaction.request()
          .input('promoId', sql.Int, customerPromotionId)
          .input('resId', sql.Int, reservationId)
          .query(`
            UPDATE dbo.CustomerPromotions
            SET status = N'used',
                used_at = SYSDATETIME(),
                used_in_reservation_id = @resId
            WHERE customer_promotion_id = @promoId AND status = N'active' AND expires_at > SYSDATETIME()
          `);
        if (redemption.rowsAffected[0] !== 1) {
          await transaction.rollback();
          return res.status(409).json({ success: false, message: "This promotion is no longer available." });
        }
      }

      // Sync the preorder total_amount inside dbo.Orders
      await transaction.request()
        .input('resId', sql.Int, reservationId)
        .input('totalAmount', sql.Decimal(12, 2), foodNetNew)
        .query(`
          UPDATE dbo.Orders 
          SET total_amount = @totalAmount 
          WHERE reservation_id = @resId AND order_type = N'Preorder' AND order_status = 'Open'
        `);

      await transaction.commit();
    } catch (txErr) {
      await transaction.rollback();
      throw txErr;
    }

    return res.json({
      success: true,
      discount_amount,
      new_deposit_amount,
      new_final_total,
      discountAmount: discount_amount,
      newTotalAmount: new_deposit_amount,
      promotion_name: promoName
    });

  } catch (error) {
    console.error("Error applying promo to reservation:", error);
    res.status(500).json({ success: false, message: "Failed to apply promo code" });
  }
};

export const cancelPendingPayment = async (req, res) => {
  try {
    const reservationId = parseInt(req.params.id, 10);

    if (isNaN(reservationId) || reservationId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid reservation ID" });
    }

    await ensurePayosSchema();
    const pool = await getRawPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      const resResult = await transaction.request()
        .input('resId', sql.Int, reservationId)
        .query(`
          SELECT reservation_status, customer_id, payos_access_token
          FROM dbo.Reservations WITH (UPDLOCK, ROWLOCK)
          WHERE reservation_id = @resId
        `);

      if (!canAccessReservationPayment(req, resResult.recordset[0])) {
        await transaction.rollback();
        return res.status(404).json({ success: false, message: "Reservation not found or unauthorized" });
      }

      const reservation = resResult.recordset[0];
      if (reservation.reservation_status !== RESERVATION_STATUS.AWAITING_DEPOSIT) {
        await transaction.rollback();
        return res.status(400).json({ success: false, message: "Only 'Awaiting Deposit' reservations can be aborted." });
      }

      await transaction.request()
        .input('resId', sql.Int, reservationId)
        .input('resStatus', sql.NVarChar(25), 'Cancelled')
        .input('cancelReason', sql.NVarChar(255), 'Aborted by customer during checkout')
        .query(`
          UPDATE dbo.Reservations 
          SET reservation_status = @resStatus,
              cancel_reason = @cancelReason,
              cancelled_at = SYSDATETIME(),
              updated_at = SYSDATETIME()
          WHERE reservation_id = @resId
        `);

      await transaction.request()
        .input('actionName', sql.VarChar, 'PAYMENT_CANCELLED - Created by: Customer - Manual Abort')
        .input('targetTable', sql.VarChar, 'Reservations')
        .input('targetId', sql.Int, reservationId)
        .input('newValue', sql.VarChar, JSON.stringify({ reservation_status: RESERVATION_STATUS.CANCELLED }))
        .query(`
          ${releaseUnpaidReservationVouchersSql} AND r.reservation_id = @targetId;
          INSERT INTO dbo.AuditLogs (action_name, target_table, target_id, new_value_json, created_at)
          VALUES (@actionName, @targetTable, @targetId, @newValue, SYSDATETIME());

          INSERT INTO dbo.ReservationTimelines (reservation_id, event_type, performed_by, notes, created_at)
          VALUES (@targetId, 'PAYMENT_FAILED', NULL, 'Aborted by customer during checkout', SYSDATETIME());
        `);

      await transaction.commit();
      return res.json({ success: true, message: "Payment aborted successfully." });

    } catch (dbError) {
      await transaction.rollback();
      throw dbError;
    }

  } catch (error) {
    console.error("Error aborting payment:", error);
    return res.status(500).json({ success: false, message: "Internal server error." });
  }
};

export const submitReservationReview = async (req, res) => {
  try {
    const reservationId = parseInt(req.params.id, 10);
    const { rating, notes } = req.body;
    
    if (isNaN(reservationId) || reservationId <= 0 || !rating || rating < 1 || rating > 5) {
      return res.status(400).json({ success: false, message: "Invalid input" });
    }

    const { getRawPool } = await import("../db.js");
    const sql = (await import("../sql-driver.js")).default;
    const pool = await getRawPool();
    
    // Attempt to find the customer_id associated with the reservation
    const resResult = await pool.request()
      .input('resId', sql.Int, reservationId)
      .input('owner', sql.Int, req.userId)
      .query(`SELECT customer_id FROM dbo.Reservations WHERE reservation_id = @resId AND customer_id = @owner`);
      
    if (resResult.recordset.length === 0) {
      return res.status(404).json({ success: false, message: "Reservation not found" });
    }
    
    const customer_id = resResult.recordset[0].customer_id;
    
    // Attempt to find an order_id if it exists for this reservation (Preorder order)
    const orderResult = await pool.request()
      .input('resId', sql.Int, reservationId)
      .query(`SELECT TOP 1 order_id FROM dbo.Orders WHERE reservation_id = @resId ORDER BY created_at DESC`);
      
    const order_id = orderResult.recordset.length > 0 ? orderResult.recordset[0].order_id : null;

    await pool.request()
      .input('customerId', sql.Int, customer_id || null)
      .input('resId', sql.Int, reservationId)
      .input('orderId', sql.Int, order_id || null)
      .input('rating', sql.TinyInt, rating)
      .input('notes', sql.NVarChar(1000), notes || '')
      .query(`
        INSERT INTO dbo.CustomerReviews (
          customer_id, reservation_id, order_id, food_rating, service_rating, ambiance_rating, comment, is_visible, created_at
        ) VALUES (
          @customerId, @resId, @orderId, @rating, @rating, @rating, @notes, 1, SYSDATETIME()
        )
      `);

    return res.json({ success: true, message: "Review submitted successfully" });

  } catch (error) {
    if ([2601, 2627].includes(error.number) || /duplicate key/i.test(error.message)) return res.status(409).json({success:false, message:"Review already submitted."});
    console.error("Error submitting reservation review:", error);
    res.status(500).json({ success: false, message: "Internal server error." });
  }
};
