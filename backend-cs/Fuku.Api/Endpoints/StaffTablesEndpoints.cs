using Fuku.Api.Auth;
using Fuku.Api.Data;

namespace Fuku.Api.Endpoints;

public sealed class StaffTableRow
{
    public object? table_id { get; set; }
    public object? area_id { get; set; }
    public string? table_number { get; set; }
    public object? capacity { get; set; }
    public string? table_status { get; set; }
    public string? static_qr_code { get; set; }
    public object? merged_into_table_id { get; set; }
    public bool? is_counter { get; set; }
    public string? area_name { get; set; }
    public object? active_session_id { get; set; }
    public object? active_reservation_id { get; set; }
    public string? active_reservation_customer_name { get; set; }
    public object? next_reservation_guest_count { get; set; }
    public DateTime? next_reservation_start_at { get; set; }
    public object? active_occupancy_reservation_id { get; set; }
    public DateTime? occupied_since { get; set; }
    public object? estimated_duration_min { get; set; }
    public object? buffer_min { get; set; }
    public DateTime? estimated_release_at { get; set; }
    public bool? overrun_alerted { get; set; }
    public int? upcoming_count { get; set; }
    public object? active_order_id { get; set; }
    public string? active_order_status { get; set; }
    public int? active_order_item_count { get; set; }
    public string? course_stage { get; set; }
    public string? course_stage_detail { get; set; }
}

/// <summary>Thu tu thuoc tinh giong mapTableRow() cua Node.</summary>
public sealed class StaffTableDto
{
    public object? table_id { get; init; }
    public string? table_number { get; init; }
    public object? area_id { get; init; }
    public string? area_name { get; init; }
    public object? capacity { get; init; }
    public string? table_status { get; init; }
    public string? status { get; init; }
    public string? raw_table_status { get; init; }
    public string? qr_code { get; init; }
    public object? merged_into_table_id { get; init; }
    public bool is_counter { get; init; }
    public object? active_session_id { get; init; }
    public object? active_reservation_id { get; init; }
    public string? active_reservation_customer_name { get; init; }
    public object? next_reservation_guest_count { get; init; }
    public DateTime? next_reservation_start_at { get; init; }
    public object? active_occupancy_reservation_id { get; init; }
    public DateTime? occupied_since { get; init; }
    public object? estimated_duration_min { get; init; }
    public object? buffer_min { get; init; }
    public DateTime? estimated_release_at { get; init; }
    public bool overrun_alerted { get; init; }
    public int upcoming_count { get; init; }
    public object? active_order_id { get; init; }
    public string? active_order_status { get; init; }
    public int active_order_item_count { get; init; }
    public string? course_stage { get; init; }
    public string? course_stage_detail { get; init; }
}

/// <summary>Module 2 (phan 1): danh sach ban cho Staff/Manager/Admin. Tuong duong GET /api/staff/tables.</summary>
public static class StaffTablesEndpoints
{
    public static void MapStaffTables(this WebApplication app)
    {
        app.MapGet("/api/staff/tables", ListStaffTables)
            .RequireCors("native")
            .AddEndpointFilter(new AuthFilter(2, 3, 4));
    }

    private static StaffTableDto Map(StaffTableRow r)
    {
        var raw = string.IsNullOrEmpty(r.table_status) ? "Available" : r.table_status;
        var display = raw;
        if (raw == "Reserved" && r.active_reservation_id is null) display = "Available";
        else if (raw == "Available" && r.active_reservation_id is not null) display = "Reserved";

        return new StaffTableDto
        {
            table_id = r.table_id,
            table_number = r.table_number,
            area_id = r.area_id,
            area_name = r.area_name,
            capacity = r.capacity,
            table_status = display,
            status = display,
            raw_table_status = raw,
            qr_code = string.IsNullOrEmpty(r.static_qr_code) ? null : r.static_qr_code,
            merged_into_table_id = r.merged_into_table_id,
            is_counter = r.is_counter == true,
            active_session_id = r.active_session_id,
            active_reservation_id = r.active_reservation_id,
            active_reservation_customer_name = r.active_reservation_customer_name,
            next_reservation_guest_count = r.next_reservation_guest_count,
            next_reservation_start_at = r.next_reservation_start_at,
            active_occupancy_reservation_id = r.active_occupancy_reservation_id,
            occupied_since = r.occupied_since,
            estimated_duration_min = r.estimated_duration_min,
            buffer_min = r.buffer_min,
            estimated_release_at = r.estimated_release_at,
            overrun_alerted = r.overrun_alerted == true,
            upcoming_count = r.upcoming_count ?? 0,
            active_order_id = r.active_order_id,
            active_order_status = r.active_order_status,
            active_order_item_count = r.active_order_item_count ?? 0,
            course_stage = r.course_stage,
            course_stage_detail = r.course_stage_detail,
        };
    }

    private static async Task<IResult> ListStaffTables(Db db, ILoggerFactory logs, CancellationToken ct)
    {
        try
        {
            var rows = await db.QueryAsync<StaffTableRow>(TablesSql, null, ct);
            return Results.Ok(new { success = true, data = rows.Select(Map).ToList() });
        }
        catch (Exception e)
        {
            logs.CreateLogger("StaffTables").LogError(e, "GET /api/staff/tables failed");
            return Results.Json(new { success = false, message = "Could not load restaurant tables." }, statusCode: 500);
        }
    }

    // Cau SQL lay nguyen van tu staffController.js (listStaffTables).
    private const string TablesSql = """
SELECT
         t.table_id,
         t.area_id,
         t.table_number,
         t.capacity,
         t.table_status,
         t.static_qr_code,
         t.merged_into_table_id,
         t.is_counter,
         a.area_name,
         (
           SELECT TOP 1 qs.qr_session_id
           FROM dbo.QROrderSessions AS qs
           WHERE qs.table_id = t.table_id
             AND qs.session_status = N'Active'
             AND (qs.expires_at IS NULL OR qs.expires_at > SYSDATETIME())
           ORDER BY qs.generated_at DESC
         ) AS active_session_id,
         (
           SELECT TOP 1 r.reservation_id
           FROM dbo.Reservations AS r
           INNER JOIN dbo.ReservationTables AS rt ON r.reservation_id = rt.reservation_id
           WHERE rt.table_id = t.table_id
             AND r.reservation_status IN (N'Await Check-in')
             AND CAST(r.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)
           ORDER BY r.reservation_start_at ASC
         ) AS active_reservation_id,
         (
           SELECT TOP 1 COALESCE(ua.full_name, r.contact_name, N'Guest')
           FROM dbo.Reservations AS r
           LEFT JOIN dbo.UserAccounts AS ua ON r.customer_id = ua.user_id
           INNER JOIN dbo.ReservationTables AS rt ON r.reservation_id = rt.reservation_id
           WHERE rt.table_id = t.table_id
             AND r.reservation_status IN (N'Confirmed', N'Await Check-in', N'Pending')
             AND r.reservation_start_at >= SYSDATETIME()
             AND CAST(r.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)
           ORDER BY r.reservation_start_at ASC
         ) AS active_reservation_customer_name,
         (
           SELECT TOP 1 r.guest_count
           FROM dbo.Reservations AS r
           INNER JOIN dbo.ReservationTables AS rt ON r.reservation_id = rt.reservation_id
           WHERE rt.table_id = t.table_id
             AND r.reservation_status IN (N'Confirmed', N'Await Check-in', N'Pending')
             AND r.reservation_start_at >= SYSDATETIME()
             AND CAST(r.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)
           ORDER BY r.reservation_start_at ASC
         ) AS next_reservation_guest_count,
         (
           SELECT TOP 1 r.reservation_start_at
           FROM dbo.Reservations AS r
           INNER JOIN dbo.ReservationTables AS rt ON r.reservation_id = rt.reservation_id
           WHERE rt.table_id = t.table_id
             AND r.reservation_status IN (N'Confirmed', N'Await Check-in', N'Pending')
             AND r.reservation_start_at >= SYSDATETIME()
             AND CAST(r.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)
           ORDER BY r.reservation_start_at ASC
         ) AS next_reservation_start_at,
         (
           SELECT TOP 1 tos.reservation_id
           FROM dbo.TableOccupancySessions AS tos
           WHERE tos.table_id = t.table_id
             AND tos.released_at IS NULL
           ORDER BY tos.check_in_at DESC
         ) AS active_occupancy_reservation_id,
         (
           SELECT TOP 1 COALESCE(r.seated_at, r.checked_in_at, tos.check_in_at)
           FROM dbo.TableOccupancySessions AS tos
           LEFT JOIN dbo.Reservations AS r ON r.reservation_id = tos.reservation_id
           WHERE tos.table_id = t.table_id
             AND tos.released_at IS NULL
           ORDER BY tos.check_in_at DESC
         ) AS occupied_since,
         (
           SELECT TOP 1 tos.estimated_duration_min
           FROM dbo.TableOccupancySessions AS tos
           WHERE tos.table_id = t.table_id
             AND tos.released_at IS NULL
           ORDER BY tos.check_in_at DESC
         ) AS estimated_duration_min,
         (
           SELECT TOP 1 tos.buffer_min
           FROM dbo.TableOccupancySessions AS tos
           WHERE tos.table_id = t.table_id
             AND tos.released_at IS NULL
           ORDER BY tos.check_in_at DESC
         ) AS buffer_min,
         (
           SELECT TOP 1 COALESCE(r.reservation_end_at, tos.estimated_release_at)
           FROM dbo.TableOccupancySessions AS tos
           LEFT JOIN dbo.Reservations AS r ON r.reservation_id = tos.reservation_id
           WHERE tos.table_id = t.table_id
             AND tos.released_at IS NULL
           ORDER BY tos.check_in_at DESC
         ) AS estimated_release_at,
         (
           SELECT TOP 1 tos.overrun_alerted
           FROM dbo.TableOccupancySessions AS tos
           WHERE tos.table_id = t.table_id
             AND tos.released_at IS NULL
           ORDER BY tos.check_in_at DESC
         ) AS overrun_alerted,
         (
           SELECT COUNT(1)
           FROM dbo.Reservations AS r_up
           INNER JOIN dbo.ReservationTables AS rt_up ON r_up.reservation_id = rt_up.reservation_id
           WHERE rt_up.table_id = t.table_id
             AND r_up.reservation_status IN (N'Confirmed', N'Await Check-in', N'Pending')
             AND r_up.reservation_start_at >= SYSDATETIME()
             AND CAST(r_up.reservation_start_at AS DATE) = CAST(SYSDATETIME() AS DATE)
         ) AS upcoming_count,
         active_order.order_id AS active_order_id,
         active_order.order_status AS active_order_status,
         ISNULL(order_stage.item_count, 0) AS active_order_item_count,
         CASE
           WHEN t.table_status <> N'Occupied' THEN NULL
           WHEN active_order.order_id IS NULL THEN N'Dining'
           WHEN active_order.order_status = N'Billed' THEN N'Bill Requested'
           WHEN ISNULL(order_stage.item_count, 0) = 0 THEN N'Dining'
           WHEN active_order.order_status = N'Served'
             OR ISNULL(order_stage.item_count, 0) = ISNULL(order_stage.served_count, 0) THEN N'Served'
           WHEN ISNULL(order_stage.ready_count, 0) > 0
             OR ISNULL(order_stage.kitchen_ready_count, 0) > 0 THEN N'Ready'
           WHEN ISNULL(order_stage.preparing_count, 0) > 0
             OR ISNULL(order_stage.kitchen_preparing_count, 0) > 0 THEN N'Preparing'
           WHEN ISNULL(order_stage.sent_count, 0) > 0
             OR active_order.order_status = N'Sent To Kitchen' THEN N'Sent to Kitchen'
           WHEN ISNULL(order_stage.pending_count, 0) > 0
             OR active_order.order_status = N'Open' THEN N'Order Placed'
           ELSE N'Dining'
         END AS course_stage,
         CASE
           WHEN t.table_status <> N'Occupied' THEN NULL
           WHEN active_order.order_id IS NULL THEN N'Waiting for order'
           WHEN active_order.order_status = N'Billed' THEN N'Bill requested; awaiting payment'
           WHEN ISNULL(order_stage.item_count, 0) = 0 THEN N'Waiting for order'
           WHEN active_order.order_status = N'Served'
             OR ISNULL(order_stage.item_count, 0) = ISNULL(order_stage.served_count, 0) THEN N'All active items served'
           WHEN ISNULL(order_stage.ready_count, 0) > 0
             OR ISNULL(order_stage.kitchen_ready_count, 0) > 0 THEN N'Kitchen item ready for service'
           WHEN ISNULL(order_stage.preparing_count, 0) > 0
             OR ISNULL(order_stage.kitchen_preparing_count, 0) > 0 THEN N'Kitchen is preparing items'
           WHEN ISNULL(order_stage.sent_count, 0) > 0
             OR active_order.order_status = N'Sent To Kitchen' THEN N'Order sent to kitchen'
           WHEN ISNULL(order_stage.pending_count, 0) > 0
             OR active_order.order_status = N'Open' THEN N'Order placed; not yet cooking'
           ELSE N'Dining'
         END AS course_stage_detail
       FROM dbo.RestaurantTables AS t
       INNER JOIN dbo.RestaurantAreas AS a ON a.area_id = t.area_id
       OUTER APPLY (
         SELECT TOP 1
           o.order_id,
           o.order_status,
           o.reservation_id,
           o.customer_id,
           o.created_by_staff_id,
           o.created_at
         FROM dbo.Orders AS o
         WHERE o.table_id = t.table_id
           AND o.order_status NOT IN (N'Paid', N'Cancelled')
           AND (
                        o.qr_session_id IS NULL
                        OR EXISTS (
                          SELECT 1 FROM dbo.QROrderSessions AS qs
                          WHERE qs.qr_session_id = o.qr_session_id
                            AND qs.session_status IN (N'Active', N'Pending')
                        )
                      )
         ORDER BY o.updated_at DESC, o.created_at DESC
       ) AS active_order
       OUTER APPLY (
         SELECT
           COUNT(1) AS item_count,
           SUM(CASE WHEN oi.item_status = N'Pending' THEN 1 ELSE 0 END) AS pending_count,
           SUM(CASE WHEN oi.item_status = N'Sent To Kitchen' THEN 1 ELSE 0 END) AS sent_count,
           SUM(CASE WHEN oi.item_status = N'Preparing' THEN 1 ELSE 0 END) AS preparing_count,
           SUM(CASE WHEN oi.item_status = N'Ready' THEN 1 ELSE 0 END) AS ready_count,
           SUM(CASE WHEN oi.item_status = N'Served' THEN 1 ELSE 0 END) AS served_count,
           SUM(CASE WHEN kt.kitchen_status = N'Preparing' THEN 1 ELSE 0 END) AS kitchen_preparing_count,
           SUM(CASE WHEN kt.kitchen_status = N'Ready' THEN 1 ELSE 0 END) AS kitchen_ready_count
         FROM dbo.OrderItems AS oi
         LEFT JOIN dbo.KitchenTickets AS kt ON kt.order_item_id = oi.order_item_id
         WHERE oi.order_id = active_order.order_id
           AND oi.item_status <> N'Cancelled'
       ) AS order_stage
       WHERE a.is_active = 1
       ORDER BY a.area_name ASC, t.table_number ASC;
""";
}
