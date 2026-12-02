import { getRawPool } from '../db.js';
import sql from '../sql-driver.js';
import { getIO } from '../socket.js';

// GET /api/admin/roles
export const getRoles = async (req, res) => {
    try {
        const pool = await getRawPool();
        const result = await pool.request().query('SELECT * FROM dbo.Roles ORDER BY role_id ASC');
        return res.json({ success: true, data: result.recordset });
    } catch (error) {
        console.error('[adminRoleController] getRoles error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// POST /api/admin/roles
export const createRole = async (req, res) => {
    try {
        const { role_name, description } = req.body;

        if (!role_name || typeof role_name !== 'string' || role_name.trim().length < 2) {
            return res.status(400).json({ success: false, message: 'Role name is required (min 2 characters).' });
        }

        const trimmedRoleName = role_name.trim();
        const pool = await getRawPool();

        // Check if role name already exists (case-insensitive)
        const checkRes = await pool.request()
            .input('roleName', trimmedRoleName)
            .query('SELECT 1 FROM dbo.Roles WHERE LOWER(role_name) = LOWER(@roleName)');

        if (checkRes.recordset.length > 0) {
            return res.status(409).json({ success: false, message: `Role "${trimmedRoleName}" already exists.` });
        }

        // Insert new role
        const result = await pool.request()
            .input('roleName', trimmedRoleName)
            .input('description', description ? description.trim() : null)
            .query(`
                INSERT INTO dbo.Roles (role_name, description)
                OUTPUT INSERTED.role_id, INSERTED.role_name, INSERTED.description
                VALUES (@roleName, @description)
            `);

        // Insert audit log
        const adminUserId = req.user?.user_id || req.userId;
        if (adminUserId) {
            await pool.request()
                .input('userId', adminUserId)
                .input('actionName', 'ROLE_CREATE')
                .input('targetTable', 'Roles')
                .input('targetId', result.recordset[0].role_id)
                .input('newValue', JSON.stringify(result.recordset[0]))
                .input('ip', req.ip || '127.0.0.1')
                .query(`
                    INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, new_value_json, ip_address)
                    VALUES (@userId, @actionName, @targetTable, @targetId, @newValue, @ip)
                `);
        }

        return res.status(201).json({
            success: true,
            message: 'Role created successfully',
            data: result.recordset[0]
        });
    } catch (error) {
        console.error('[adminRoleController] createRole error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// PUT /api/admin/roles/:id
export const updateRole = async (req, res) => {
    try {
        const { id } = req.params;
        const { role_name, description } = req.body;

        if (!role_name || typeof role_name !== 'string' || role_name.trim().length < 2) {
            return res.status(400).json({ success: false, message: 'Role name is required (min 2 characters).' });
        }

        const trimmedRoleName = role_name.trim();
        const parsedId = Number(id);
        if (!Number.isSafeInteger(parsedId) || parsedId <= 0 || parsedId > 255) {
            return res.status(400).json({success:false,message:'Invalid role ID.'});
        }

        if (parsedId <= 4) {
            // System roles cannot be renamed
            const systemRoleNames = {
                1: 'Customer',
                2: 'Restaurant Staff',
                3: 'Manager',
                4: 'Admin'
            };
            const defaultName = systemRoleNames[parsedId];
            if (trimmedRoleName.toLowerCase() !== defaultName.toLowerCase()) {
                return res.status(403).json({ success: false, message: `System default role name "${defaultName}" cannot be renamed.` });
            }
        }

        const pool = await getRawPool();

        // Check duplicate name (if name is changed)
        const checkRes = await pool.request()
            .input('id', parsedId)
            .input('roleName', trimmedRoleName)
            .query('SELECT 1 FROM dbo.Roles WHERE LOWER(role_name) = LOWER(@roleName) AND role_id <> @id');

        if (checkRes.recordset.length > 0) {
            return res.status(409).json({ success: false, message: `Another role named "${trimmedRoleName}" already exists.` });
        }

        // Fetch old value for audit logging
        const oldRes = await pool.request()
            .input('id', parsedId)
            .query('SELECT role_id, role_name, description FROM dbo.Roles WHERE role_id = @id');

        if (oldRes.recordset.length === 0) {
            return res.status(404).json({ success: false, message: 'Role not found' });
        }

        const oldVal = oldRes.recordset[0];

        await pool.request()
            .input('id', parsedId)
            .input('roleName', trimmedRoleName)
            .input('description', description ? description.trim() : null)
            .query(`
                UPDATE dbo.Roles 
                SET role_name = @roleName, description = @description
                WHERE role_id = @id
            `);

        // Insert audit log
        const adminUserId = req.user?.user_id || req.userId;
        if (adminUserId) {
            await pool.request()
                .input('userId', adminUserId)
                .input('actionName', 'ROLE_UPDATE')
                .input('targetTable', 'Roles')
                .input('targetId', parsedId)
                .input('oldValue', JSON.stringify(oldVal))
                .input('newValue', JSON.stringify({ role_id: parsedId, role_name: trimmedRoleName, description }))
                .input('ip', req.ip || '127.0.0.1')
                .query(`
                    INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, old_value_json, new_value_json, ip_address)
                    VALUES (@userId, @actionName, @targetTable, @targetId, @oldValue, @newValue, @ip)
                `);
        }

        return res.json({ success: true, message: 'Role updated successfully' });
    } catch (error) {
        console.error('[adminRoleController] updateRole error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

/**
 * PATCH /api/admin/users/:userId/role
 * UC-A02 — Admin assigns/changes a user's role.
 *
 * Rules:
 *  - Cannot promote to Admin (role_id 5) via this endpoint.
 *  - Cannot change your own role (self-lockout prevention).
 *  - Active duty check: KitchenTickets (role 3), Reservations (role 2/4).
 *  - Updates UserAccounts + StaffProfiles, inserts AuditLogs, emits force-logout socket event.
 */
export const assignUserRole = async (req, res) => {
    try {
        const targetUserId = Number(req.params.userId);
        const { role_id: newRoleId, job_title } = req.body;
        const adminUserId = req.user?.user_id;

        if (!Number.isFinite(targetUserId) || targetUserId <= 0) {
            return res.status(400).json({ success: false, message: 'Invalid userId.' });
        }
        if (!Number.isFinite(Number(newRoleId)) || Number(newRoleId) <= 0) {
            return res.status(400).json({ success: false, message: 'role_id is required.' });
        }
        const parsedNewRoleId = Number(newRoleId);

        // Prevent escalation to Admin through this endpoint
        if (parsedNewRoleId === 4) {
            return res.status(403).json({ success: false, message: 'Cannot promote a user to Admin via this endpoint. Contact the system owner.' });
        }
        // Prevent valid role IDs outside system range
        if (![1, 2, 3].includes(parsedNewRoleId)) {
            return res.status(400).json({ success: false, message: 'role_id must be 1 (Customer), 2 (Restaurant Staff), or 3 (Manager).' });
        }

        // Prevent self-role-change
        if (targetUserId === adminUserId) {
            return res.status(403).json({ success: false, message: 'You cannot change your own role.' });
        }

        const pool = await getRawPool();
        const transaction = new sql.Transaction(pool);
        await transaction.begin();

        try {
            // Fetch current user info
            const userRes = await transaction.request()
                .input('userId', sql.Int, targetUserId)
                .query(`
                    SELECT ua.user_id, ua.role_id AS current_role_id, ua.full_name, r.role_name AS current_role_name
                    FROM dbo.UserAccounts ua
                    JOIN dbo.Roles r ON ua.role_id = r.role_id
                    WHERE ua.user_id = @userId
                `);

            if (userRes.recordset.length === 0) {
                await transaction.rollback();
                return res.status(404).json({ success: false, message: 'User not found.' });
            }

            const { current_role_id, current_role_name, full_name } = userRes.recordset[0];

            if (current_role_id === parsedNewRoleId) {
                await transaction.rollback();
                return res.status(409).json({ success: false, message: `User is already assigned to role_id ${parsedNewRoleId}.` });
            }

            // Active duty check
            if ([2, 3].includes(current_role_id)) {
                // Restaurant Staff / Manager: check for active reservations assigned
                const resCheck = await transaction.request()
                    .input('userId', sql.Int, targetUserId)
                    .query(`
                        SELECT 1 AS has_active FROM dbo.Reservations r
                        LEFT JOIN dbo.ReservationTables rt ON r.reservation_id = rt.reservation_id
                        WHERE r.reservation_status IN (N'Check-in', N'Dining', N'Payment Pending')
                          AND (r.confirmed_by_staff_id = @userId OR rt.assigned_by_staff_id = @userId)
                    `);
                if (resCheck.recordset.length > 0) {
                    await transaction.rollback();
                    return res.status(409).json({ success: false, message: 'Cannot change role. Staff is assigned to active reservations. Reassign them first.' });
                }
            }


            // Fetch new role name for job_title
            const newRoleRes = await transaction.request()
                .input('newRoleId', sql.TinyInt, parsedNewRoleId)
                .query('SELECT role_name FROM dbo.Roles WHERE role_id = @newRoleId');
            const newRoleName = job_title || newRoleRes.recordset[0]?.role_name || `Role ${parsedNewRoleId}`;

            // Update UserAccounts
            await transaction.request()
                .input('userId', sql.Int, targetUserId)
                .input('newRoleId', sql.TinyInt, parsedNewRoleId)
                .query('UPDATE dbo.UserAccounts SET role_id = @newRoleId, session_version=COALESCE(session_version,0)+1, session_revoked_at=SYSDATETIME(), updated_at = SYSDATETIME() WHERE user_id = @userId');

            // Upsert StaffProfiles (non-Customer roles need a profile)
            if (parsedNewRoleId !== 1) {
                const profileExists = await transaction.request()
                    .input('userId', sql.Int, targetUserId)
                    .query('SELECT staff_id FROM dbo.StaffProfiles WHERE user_id = @userId');

                if (profileExists.recordset.length > 0) {
                    await transaction.request()
                        .input('userId', sql.Int, targetUserId)
                        .input('jobTitle', sql.NVarChar(80), newRoleName)
                        .query('UPDATE dbo.StaffProfiles SET job_title = @jobTitle, has_system_account=1, updated_at = SYSDATETIME() WHERE user_id = @userId');
                } else {
                    // Generate staff code
                    const codeRes = await transaction.request()
                        .query("SELECT ISNULL(MAX(staff_id), 0) + 1 AS nextId FROM dbo.StaffProfiles");
                    const staffCode = `STF${String(codeRes.recordset[0].nextId).padStart(3, '0')}`;
                    await transaction.request()
                        .input('userId', sql.Int, targetUserId)
                        .input('staffCode', sql.VarChar(30), staffCode)
                        .input('jobTitle', sql.NVarChar(80), newRoleName)
                        .query(`
                            INSERT INTO dbo.StaffProfiles (user_id, staff_code, job_title, hire_date, employment_status, has_system_account)
                            VALUES (@userId, @staffCode, @jobTitle, CAST(GETDATE() AS DATE), N'Active',1)
                        `);
                }
            }

            // Audit log
            await transaction.request()
                .input('adminId', sql.Int, adminUserId)
                .input('targetId', sql.Int, targetUserId)
                .input('oldValue', sql.NVarChar(sql.MAX), JSON.stringify({ role_id: current_role_id, role_name: current_role_name }))
                .input('newValue', sql.NVarChar(sql.MAX), JSON.stringify({ role_id: parsedNewRoleId, role_name: newRoleName }))
                .input('ip', sql.NVarChar(45), req.ip || '127.0.0.1')
                .query(`
                    INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, old_value_json, new_value_json, ip_address, created_at)
                    VALUES (@adminId, N'ADMIN_ROLE_CHANGE', N'UserAccounts', @targetId, @oldValue, @newValue, @ip, SYSDATETIME())
                `);

            await transaction.commit();

            // Emit force-logout to affected user
            const io = req.app?.get('io') || getIO();
            if (io) {
                io.to(`user_${targetUserId}`).emit('auth:force_logout', {
                    message: 'Your account role has been changed by an administrator. Please log in again.'
                });
            }

            return res.json({
                success: true,
                message: `Role for "${full_name}" updated to ${newRoleName} (role_id: ${parsedNewRoleId}).`,
                data: { user_id: targetUserId, new_role_id: parsedNewRoleId, new_role_name: newRoleName }
            });

        } catch (innerError) {
            await transaction.rollback();
            throw innerError;
        }
    } catch (error) {
        console.error('[adminRoleController] assignUserRole error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

/**
 * GET /api/admin/employees?name=&email=&phone=&role=&page=1&limit=20
 * UC-A03 — Admin searches and lists employees with pagination.
 */
export const searchEmployees = async (req, res) => {
    try {
        const { name, email, phone, role, page = 1, limit = 20 } = req.query;
        const parsedPage = Math.max(1, parseInt(page, 10) || 1);
        const parsedLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
        const offset = (parsedPage - 1) * parsedLimit;

        const pool = await getRawPool();
        const request = pool.request();

        const whereClauses = [];

        if (name && name.trim()) {
            request.input('name', sql.NVarChar(120), `%${name.trim()}%`);
            whereClauses.push('ua.full_name LIKE @name');
        }
        if (email && email.trim()) {
            request.input('email', sql.NVarChar(180), `%${email.trim()}%`);
            whereClauses.push('ua.email LIKE @email');
        }
        if (phone && phone.trim()) {
            request.input('phone', sql.VarChar(25), `%${phone.trim()}%`);
            whereClauses.push('ua.phone LIKE @phone');
        }
        if (role && role.trim()) {
            request.input('roleName', sql.NVarChar(50), role.trim());
            whereClauses.push('r.role_name = @roleName');
        }

        const whereSQL = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

        request.input('offset', sql.Int, offset);
        request.input('limit', sql.Int, parsedLimit);

        const countResult = await pool.request().query(`
            SELECT COUNT(*) AS total
            FROM dbo.UserAccounts ua
            JOIN dbo.Roles r ON ua.role_id = r.role_id
            LEFT JOIN dbo.StaffProfiles sp ON ua.user_id = sp.user_id
            ${whereSQL}
        `);

        const result = await request.query(`
            SELECT
                ua.user_id,
                ua.full_name,
                ua.email,
                ua.phone,
                ua.is_active,
                ua.created_at,
                r.role_id,
                r.role_name,
                sp.staff_id,
                sp.staff_code,
                sp.job_title,
                sp.employment_status,
                sp.hire_date
            FROM dbo.UserAccounts ua
            JOIN dbo.Roles r ON ua.role_id = r.role_id
            LEFT JOIN dbo.StaffProfiles sp ON ua.user_id = sp.user_id
            ${whereSQL}
            ORDER BY ua.full_name ASC
            OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY
        `);

        return res.json({
            success: true,
            data: result.recordset,
            meta: {
                total: countResult.recordset[0].total,
                page: parsedPage,
                limit: parsedLimit,
                total_pages: Math.ceil(countResult.recordset[0].total / parsedLimit)
            }
        });
    } catch (error) {
        console.error('[adminRoleController] searchEmployees error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};
