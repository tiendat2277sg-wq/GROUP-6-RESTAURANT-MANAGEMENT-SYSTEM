import { getRawPool } from '../db.js';
import { TABLE_HOLD_MINUTES } from '../../../shared/reservationDeposit.js';

// GET /api/admin/settings
export const getSettings = async (req, res) => {
    try {
        const pool = await getRawPool();
        const result = await pool.request().query('SELECT setting_key, setting_value, description FROM dbo.RestaurantSettings');
        return res.json({ success: true, data: result.recordset });
    } catch (error) {
        console.error('[adminSettingsController] getSettings error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// PUT /api/admin/settings
export const updateSettings = async (req, res) => {
    try {
        const settings = req.body; // Expecting an array of { setting_key, setting_value } or object
        
        if (!Array.isArray(settings)) {
            return res.status(400).json({ success: false, message: 'Invalid input format. Expected array.' });
        }
        if (settings.some(item => !item || typeof item !== 'object' ||
            typeof item.setting_key !== 'string' || !item.setting_key.trim() || item.setting_key.length>100 ||
            !['string','number','boolean'].includes(typeof item.setting_value))) {
            return res.status(400).json({success:false,message:'Each setting needs a valid key and a scalar value.'});
        }

        const pool = await getRawPool();
        const transaction = pool.transaction();
        await transaction.begin();

        try {
            for (let { setting_key, setting_value } of settings) {
                // The table hold time is fixed; whatever the client sends is ignored.
                if (setting_key === 'table_hold_min' || setting_key === 'no_show_grace_default_min') setting_value = String(TABLE_HOLD_MINUTES);
                await transaction.request()
                    .input('key', setting_key)
                    .input('value', setting_value)
                    .query(`
                        MERGE dbo.RestaurantSettings AS target
                        USING (SELECT @key AS setting_key, @value AS setting_value) AS src
                        ON (target.setting_key = src.setting_key)
                        WHEN MATCHED THEN
                            UPDATE SET setting_value = src.setting_value, updated_at = SYSDATETIME()
                        WHEN NOT MATCHED THEN
                            INSERT (setting_key, setting_value, updated_at)
                            VALUES (src.setting_key, src.setting_value, SYSDATETIME());
                    `);
            }
            await transaction.request()
                .input('actor',req.user.user_id)
                .input('keys',JSON.stringify({setting_keys:settings.map(item=>item.setting_key)}))
                .query(`INSERT dbo.AuditLogs(user_id,action_name,target_table,new_value_json,created_at)
                  VALUES(@actor,N'ADMIN_SETTINGS_UPDATE',N'RestaurantSettings',@keys,SYSDATETIME())`);
            await transaction.commit();
            const io = req.app.get('io');
            if (io) {
              io.emit('settings:updated');
            }
            return res.json({ success: true, message: 'Settings updated successfully' });
        } catch (txnError) {
            await transaction.rollback();
            throw txnError;
        }
    } catch (error) {
        console.error('[adminSettingsController] updateSettings error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};
