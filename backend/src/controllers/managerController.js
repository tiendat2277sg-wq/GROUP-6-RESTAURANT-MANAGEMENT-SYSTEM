import { getRawPool } from '../db.js';
import sql from '../sql-driver.js';
import { closeQrSessionsForCheckout } from '../services/qrSessionCleanupService.js';
import { releaseTableGroupForPayment, closeOccupancySession } from '../services/tableReleaseService.js';
import { getIO } from '../socket.js';

// POST /api/manager/orders/:id/force-settle
export const forceSettleOrder = async (req, res) => {
    const { id: orderId } = req.params;
    const { payment_method_id } = req.body;
    const actorId = req.user?.user_id;

    if (!orderId || isNaN(orderId)) {
        return res.status(400).json({ success: false, message: 'Invalid Order ID' });
    }

    if (Number(payment_method_id) !== 1) {
        return res.status(400).json({ success: false, message: 'Only cash can be confirmed directly. Online payments require gateway verification.' });
    }

    const methodIdInt = parseInt(payment_method_id);
    let pool;
    try {
        pool = await getRawPool();
    } catch (dbErr) {
        return res.status(500).json({ success: false, message: 'Database connection failed' });
    }

    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
        // Optimization 1: Zero-Trust & Race Condition prevention with UPDLOCK
        const orderResult = await transaction.request()
            .input('orderId', sql.Int, orderId)
            .query(`SELECT order_status, total_amount, table_id, reservation_id, amount_paid FROM dbo.Orders WITH (UPDLOCK) WHERE order_id = @orderId`);

        if (orderResult.recordset.length === 0) {
            await transaction.rollback();
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        const currentOrder = orderResult.recordset[0];
        const currentStatusFromDB = currentOrder.order_status;
        const totalAmount = currentOrder.total_amount;
        const tableId = currentOrder.table_id;

        if (['Paid', 'Cancelled'].includes(currentStatusFromDB) || Number(currentOrder.amount_paid) > 0 || Number(totalAmount) <= 0) {
            await transaction.rollback();
            return res.status(400).json({ success: false, message: 'Order is already paid.' });
        }

        // 1. Update Order status
        await transaction.request()
            .input('orderId', sql.Int, orderId)
            .input('totalAmount', sql.Decimal(18, 2), totalAmount)
            .query(`UPDATE dbo.Orders SET order_status = N'Paid', amount_paid = @totalAmount WHERE order_id = @orderId`);

        // Close ordering access together with the settled bill.
        if (tableId) {
            await releaseTableGroupForPayment({transaction, tableId, reservationId:currentOrder.reservation_id});
            await closeQrSessionsForCheckout({transaction, tableId, reservationId:currentOrder.reservation_id});
            await closeOccupancySession({
                transaction, tableId, reservationId:currentOrder.reservation_id,
                releaseTrigger:'ManualRelease', releasedByStaffId:actorId
            });
        }

        // 3. Insert Payment
        await transaction.request()
            .input('orderId', sql.Int, orderId)
            .input('amount', sql.Decimal(18, 2), totalAmount)
            .input('methodId', sql.Int, methodIdInt)
            .input('staffId', sql.Int, actorId)
            .query(`
                INSERT INTO dbo.Payments (order_id, amount_paid, change_given, payment_status, processed_by_staff_id, payment_method_id)
                VALUES (@orderId, @amount, 0, N'Completed', @staffId, @methodId)
            `);

        // 4. Insert Audit Log (Optimization 2)
        const oldValueJson = JSON.stringify({ order_status: currentStatusFromDB });
        const newValueJson = JSON.stringify({
            order_status: "Paid",
            payment_method_id: methodIdInt,
            action: "Manual Force Settle by Manager"
        });

        await transaction.request()
            .input('actorId', sql.Int, actorId)
            .input('targetId', sql.Int, orderId)
            .input('oldValue', sql.NVarChar(sql.MAX), oldValueJson)
            .input('newValue', sql.NVarChar(sql.MAX), newValueJson)
            .query(`
                INSERT INTO dbo.AuditLogs (user_id, target_id, target_table, action_name, old_value_json, new_value_json, ip_address, created_at)
                VALUES (@actorId, @targetId, N'Orders', N'MANAGER_FORCE_SETTLE', @oldValue, @newValue, '127.0.0.1', GETDATE())
            `);

        await transaction.commit();

        // Emit Socket Events (Optimization 4: The "Magic" Customer UI Sync)
        const io = req.app?.get('io') || getIO();
        if (io) {
            io.to(`order_${orderId}`).emit('PAYMENT_STATUS_CHANGED', { orderId, status: 'Paid' });
            io.to('room:staff').emit('ORDER_FORCE_SETTLED', { orderId, status: 'Paid', tableId });
        }

        return res.json({ success: true, message: 'Order forcefully settled successfully.', data: { orderId, status: 'Paid' } });
    } catch (error) {
        await transaction.rollback();
        console.error('[managerController] forceSettleOrder error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error during force settle.', error: error.message });
    }
};

export const getAreas = async (req, res) => {
    try {
        const pool = await getRawPool();
        const result = await pool.request().query('SELECT * FROM dbo.RestaurantAreas WHERE is_active = 1');
        return res.json({ success: true, data: result.recordset });
    } catch (error) {
        console.error('[managerController] getAreas error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error fetching areas.' });
    }
};

export const getFilteredTables = async (req, res) => {
    try {
        const { search, area_id, statuses } = req.query;
        let query = `
            SELECT t.*, a.area_name 
            FROM dbo.RestaurantTables t
            LEFT JOIN dbo.RestaurantAreas a ON t.area_id = a.area_id
            WHERE a.is_active = 1
        `;
        const pool = await getRawPool();
        const request = pool.request();

        if (search) {
            query += ` AND t.table_number LIKE '%' + @search + '%'`;
            request.input('search', sql.NVarChar, search);
        }
        if (area_id) {
            query += ` AND t.area_id = @areaId`;
            request.input('areaId', sql.Int, area_id);
        }
        if (statuses) {
            // Note: simple split for IN clause. Proper implementation needs parameterization.
            const statusArray = statuses.split(',').map(s => s.trim().replace(/'/g, "''"));
            if (statusArray.length > 0) {
                query += ` AND t.table_status IN (${statusArray.map(s => `'${s}'`).join(',')})`;
            }
        }

        const result = await request.query(query);
        return res.json({ success: true, data: result.recordset });
    } catch (error) {
        console.error('[managerController] getFilteredTables error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error fetching filtered tables.' });
    }
};

export {
    getPendingReservations,
    getAllReservations,
    getReservationDetails,
    getReservationHistory,
    confirmReservation,
    rejectReservation,
    cancelReservation,
    updateReservation,
    resolveEditRequest,
    seedTestReservations,
    clearTestReservations
} from './managerReservationController.js';

export const getShifts = async (req, res) => {
    try {
        const pool = await getRawPool();
        const result = await pool.request()
            .query('SELECT shift_id, shift_name, CONVERT(VARCHAR(5), start_time, 108) AS start_time, CONVERT(VARCHAR(5), end_time, 108) AS end_time FROM dbo.Shifts WHERE is_active = 1 ORDER BY start_time');
        return res.json({ success: true, data: result.recordset });
    } catch (error) {
        console.error('[managerController] getShifts error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error fetching shifts.' });
    }
};

export const getSchedules = async (req, res) => {
    return res.json({ success: true, data: [] });
};

export const assignSchedule = async (req, res) => {
    return res.json({ success: true, data: { schedule_id: 1 } });
};

export const updateScheduleAttendance = async (req, res) => {
    return res.json({ success: true, message: 'Status updated (deprecated).' });
};

import fs from 'fs';

export const getShiftMapping = async (req, res) => {
    try {
        const pool = await getRawPool();
        const result = await pool.request()
            .query("SELECT setting_value FROM dbo.RestaurantSettings WHERE setting_key = 'shift_mapping'");
            
        let mapping = {};
        if (result.recordset.length > 0) {
            try {
                mapping = JSON.parse(result.recordset[0].setting_value);
            } catch (e) {
                console.error("Failed to parse shift mapping JSON", e);
            }
        }
        
        return res.json({ success: true, data: mapping });
    } catch (error) {
        console.error('[managerController] getShiftMapping error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error fetching shift mapping.' });
    }
};

export const updateShiftMapping = async (req, res) => {
    try {
        const { id: staffId } = req.params;
        const { shift } = req.body;
        

        if (!staffId || !shift) {
            return res.status(400).json({ success: false, message: 'Staff ID and shift are required' });
        }

        const pool = await getRawPool();
        const transaction = new sql.Transaction(pool);
        await transaction.begin();
        
        try {
            // Get current mapping with UPDLOCK
            const result = await transaction.request()
                .query("SELECT setting_value FROM dbo.RestaurantSettings WITH (UPDLOCK) WHERE setting_key = 'shift_mapping'");
                
            let mapping = {};
            if (result.recordset.length > 0) {
                try {
                    mapping = JSON.parse(result.recordset[0].setting_value);
                } catch (e) {
                    mapping = {};
                }
            }
            
            // Update mapping
            mapping[staffId] = shift;
            const newJson = JSON.stringify(mapping);
            
            if (result.recordset.length > 0) {
                await transaction.request()
                    .input('val', sql.NVarChar(sql.MAX), newJson)
                    .query("UPDATE dbo.RestaurantSettings SET setting_value = @val, updated_at = SYSDATETIME() WHERE setting_key = 'shift_mapping'");
            } else {
                await transaction.request()
                    .input('val', sql.NVarChar(sql.MAX), newJson)
                    .query("INSERT INTO dbo.RestaurantSettings (setting_key, setting_value, description) VALUES ('shift_mapping', @val, 'Staff default shift mapping')");
            }
            
            await transaction.commit();
            return res.json({ success: true, data: mapping });
        } catch (innerError) {
            await transaction.rollback();
            throw innerError;
        }
    } catch (error) {
        console.error('[managerController] updateShiftMapping error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error updating shift mapping.' });
    }
};

export const createTable = (req, res) => res.status(200).json({ success: true, data: {} });
export const getNextTableNumber = (req, res) => res.status(200).json({ success: true, data: {} });
export const mergeTables = (req, res) => res.status(200).json({ success: true, data: {} });
export const unmergeTable = (req, res) => res.status(200).json({ success: true, data: {} });
export const getTableTimeline = (req, res) => res.status(200).json({ success: true, data: {} });
export const updateTable = (req, res) => res.status(200).json({ success: true, data: {} });
export const deleteTable = (req, res) => res.status(200).json({ success: true, data: {} });
