import { getRawPool } from '../db.js';
import sql from '../sql-driver.js';

// Checkout writes only the remaining balance to Payments after staff collect shares.
const receiptRows = `
    SELECT paid_at, amount_paid-COALESCE(change_given,0) AS amount
    FROM dbo.Payments WHERE payment_status=N'Completed'
    UNION ALL
    SELECT paid_at, split_amount FROM dbo.BillSplits WHERE payment_status=N'Paid' AND paid_at IS NOT NULL
`;

// GET /api/admin/analytics/reservations
export const getReservationsAnalytics = async (req, res) => {
    const { startDate, endDate } = req.query;
    try {
        const pool = await getRawPool();
        const request = pool.request();
        let query = `
            SELECT reservation_status, COUNT(*) as count 
            FROM dbo.Reservations 
        `;
        if (startDate && endDate) {
            query += ` WHERE created_at >= @startDate AND created_at < DATEADD(DAY,1,CONVERT(date,@endDate)) `;
            request.input('startDate', startDate);
            request.input('endDate', endDate);
        }
        query += ` GROUP BY reservation_status `;
        const result = await request.query(query);
        return res.json({ success: true, data: result.recordset });
    } catch (error) {
        console.error('[adminAnalyticsController] getReservationsAnalytics error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// GET /api/admin/analytics/revenue
export const getRevenueAnalytics = async (req, res) => {
    const { startDate, endDate } = req.query;
    try {
        const pool = await getRawPool();
        const request = pool.request();
        let query = `
            SELECT CAST(paid_at AS DATE) as date, ISNULL(SUM(amount), 0) as daily_revenue
            FROM (${receiptRows}) receipts
        `;
        if (startDate && endDate) {
            query += ` WHERE paid_at >= @startDate AND paid_at < DATEADD(DAY,1,CONVERT(date,@endDate)) `;
            request.input('startDate', startDate);
            request.input('endDate', endDate);
        }
        query += ` GROUP BY CAST(paid_at AS DATE) ORDER BY date ASC `;
        const result = await request.query(query);
        return res.json({ success: true, data: result.recordset });
    } catch (error) {
        console.error('[adminAnalyticsController] getRevenueAnalytics error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// GET /api/admin/analytics/orders
export const getOrdersAnalytics = async (req, res) => {
    const { startDate, endDate } = req.query;
    try {
        const pool = await getRawPool();
        const request = pool.request();
        let query = `
            SELECT order_status, COUNT(*) as count, ISNULL(AVG(total_amount), 0) as avg_value 
            FROM dbo.Orders 
            WHERE 1=1
        `;
        if (startDate && endDate) {
            query += ` AND created_at >= @startDate AND created_at < DATEADD(DAY,1,CONVERT(date,@endDate)) `;
            request.input('startDate', startDate);
            request.input('endDate', endDate);
        }
        query += ` GROUP BY order_status `;
        const result = await request.query(query);
        return res.json({ success: true, data: result.recordset });
    } catch (error) {
        console.error('[adminAnalyticsController] getOrdersAnalytics error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// GET /api/admin/analytics/reviews
export const getReviewsAnalytics = async (req, res) => {
    const { range, startDate, endDate } = req.query;
    try {
        const pool = await getRawPool();
        const request = pool.request();
        let query = `
            SELECT overall_rating, COUNT(*) as count 
            FROM dbo.CustomerReviews 
            WHERE 1=1
        `;
        if (startDate && endDate) {
            query += ` AND created_at >= @startDate AND created_at < DATEADD(DAY,1,CONVERT(date,@endDate)) `;
            request.input('startDate', startDate);
            request.input('endDate', endDate);
        } else if (range && range !== 'all') {
            const daysMap = { '7d': 7, '30d': 30, '90d': 90 };
            const days = daysMap[range] || 30;
            query += ` AND created_at >= DATEADD(day, -${days}, SYSDATETIME()) `;
        }
        query += ` GROUP BY overall_rating `;
        
        const result = await request.query(query);
        return res.json({ success: true, data: result.recordset });
    } catch (error) {
        console.error('[adminAnalyticsController] getReviewsAnalytics error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

export const getStaffPerformanceAnalytics = async (req, res) => {
    try {
        const pool = await getRawPool();
        const { range, startDate, endDate } = req.query;
        const request = pool.request();
        let periodFilter;
        if (startDate && endDate) {
            request.input('startDate', startDate);
            request.input('endDate', endDate);
            periodFilter = 'w.started_at >= @startDate AND w.started_at < DATEADD(DAY, 1, CONVERT(date, @endDate))';
        } else {
            const days = { '7d': 7, '30d': 30, '90d': 90 }[String(range || '30d')] || 30;
            request.input('days', sql.Int, days);
            periodFilter = 'w.started_at >= DATEADD(day, -@days, SYSDATETIME())';
        }
        // total_shifts = number of clock-in work periods per staff member in the range.
        const result = await request.query(`
            SELECT sp.staff_code, COUNT(w.period_id) AS total_shifts
            FROM dbo.StaffProfiles sp
            LEFT JOIN dbo.StaffWorkPeriods w
                   ON w.user_id = sp.user_id AND ${periodFilter}
            GROUP BY sp.staff_code
            ORDER BY COUNT(w.period_id) DESC, sp.staff_code
        `);
        return res.json({ success: true, data: result.recordset });
    } catch (error) {
        console.error('[adminAnalyticsController] getStaffPerformanceAnalytics error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

/**
 * GET /api/admin/analytics/overview
 * UC-A04 — Admin analytics overview: a single endpoint returning the full dashboard payload.
 */
export const getAdminOverview = async (req, res) => {
    try {
        const pool = await getRawPool();

        const [revenueRes, orderStatusRes, reservationStatusRes, topDishesRes, reviewRes, staffRes, tableRes] = await Promise.all([
            // Revenue: last 30 days + all time
            pool.request().query(`
                SELECT
                    ISNULL(SUM(CASE WHEN paid_at >= DATEADD(day, -30, SYSDATETIME()) THEN amount ELSE 0 END), 0) AS revenue_30d,
                    ISNULL(SUM(amount), 0) AS revenue_all_time
                FROM (${receiptRows}) receipts
            `),
            // Orders breakdown by status
            pool.request().query(`
                SELECT order_status, COUNT(*) AS count, ISNULL(AVG(total_amount), 0) AS avg_value
                FROM dbo.Orders
                GROUP BY order_status
            `),
            // Reservations breakdown by status
            pool.request().query(`
                SELECT reservation_status, COUNT(*) AS count
                FROM dbo.Reservations
                GROUP BY reservation_status
            `),
            // Top 5 dishes by order count (all time)
            pool.request().query(`
                SELECT TOP 5
                    d.dish_id,
                    d.dish_name,
                    mc.category_name,
                    SUM(oi.quantity) AS total_ordered,
                    ISNULL(SUM(oi.quantity * oi.unit_price), 0) AS total_revenue
                FROM dbo.OrderItems oi
                JOIN dbo.Dishes d ON oi.dish_id = d.dish_id
                JOIN dbo.MenuCategories mc ON d.category_id = mc.category_id
                JOIN dbo.Orders o ON oi.order_id = o.order_id
                WHERE o.order_status NOT IN (N'Cancelled')
                GROUP BY d.dish_id, d.dish_name, mc.category_name
                ORDER BY total_ordered DESC
            `),
            // Reviews: average + distribution
            pool.request().query(`
                SELECT
                    ISNULL(AVG(CAST(overall_rating AS DECIMAL(4,2))), 0) AS average_rating,
                    COUNT(*) AS total_reviews
                FROM dbo.CustomerReviews
                WHERE is_visible = 1
            `),
            // Active staff count (same definition as the admin dashboard: active staff profiles)
            pool.request().query(`
                SELECT COUNT(*) AS active_staff_count
                FROM dbo.StaffProfiles
                WHERE employment_status = N'Active'
            `),
            // Table occupancy. "Reserved" mirrors the floor view: a table counts as reserved only
            // when it has an Await Check-in reservation today, so stale table_status flags are ignored.
            pool.request().query(`
                WITH t AS (
                    SELECT rt.table_status,
                           CASE WHEN EXISTS (
                               SELECT 1
                               FROM dbo.Reservations r
                               JOIN dbo.ReservationTables x ON x.reservation_id = r.reservation_id
                               WHERE x.table_id = rt.table_id
                                 AND r.reservation_status = N'Await Check-in'
                                 AND CAST(r.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)
                           ) THEN 1 ELSE 0 END AS has_reservation
                    FROM dbo.RestaurantTables rt
                )
                SELECT
                    COUNT(*) AS total_tables,
                    SUM(CASE WHEN table_status = N'Occupied' THEN 1 ELSE 0 END) AS occupied_tables,
                    SUM(CASE WHEN table_status IN (N'Available', N'Reserved') AND has_reservation = 0 THEN 1 ELSE 0 END) AS available_tables,
                    SUM(CASE WHEN table_status IN (N'Available', N'Reserved') AND has_reservation = 1 THEN 1 ELSE 0 END) AS reserved_tables,
                    SUM(CASE WHEN table_status = N'Cleaning' THEN 1 ELSE 0 END) AS cleaning_tables
                FROM t
            `)
        ]);

        return res.json({
            success: true,
            data: {
                revenue: revenueRes.recordset[0],
                orders: orderStatusRes.recordset,
                reservations: reservationStatusRes.recordset,
                top_dishes: topDishesRes.recordset,
                reviews: reviewRes.recordset[0],
                staff: staffRes.recordset[0],
                tables: tableRes.recordset[0]
            }
        });
    } catch (error) {
        console.error('[adminAnalyticsController] getAdminOverview error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};
