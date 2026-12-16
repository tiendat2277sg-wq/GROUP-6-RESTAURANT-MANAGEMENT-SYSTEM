using System.Globalization;
using Dapper;
using Fuku.Api.Auth;
using Fuku.Api.Data;

namespace Fuku.Api.Endpoints;

public static class TableQueriesEndpoints
{
    public static void MapTableQueries(this WebApplication app)
    {
        app.MapGet("/api/staff/tables/{tableId}/upcoming-reservations", Upcoming)
            .RequireCors("native").AddEndpointFilter(new AuthFilter(2, 3, 4));
        foreach (var suffix in new[] { "upcoming-reservations", "queue" })
            app.MapGet($"/api/manager/tables/{{tableId}}/{suffix}", Upcoming)
                .RequireCors("native").AddEndpointFilter(new AuthFilter(3, 4));
        app.MapGet("/api/manager/tables-filtered", Filtered)
            .RequireCors("native").AddEndpointFilter(new AuthFilter(3, 4));
    }

    private static async Task<IResult> Filtered(string? search, string? area_id, string? statuses, Db db,
        ILoggerFactory logs, CancellationToken ct)
    {
        try
        {
            var sql = "SELECT t.*, a.area_name FROM dbo.RestaurantTables t LEFT JOIN dbo.RestaurantAreas a ON t.area_id = a.area_id WHERE a.is_active = 1";
            var args = new DynamicParameters();
            if (!string.IsNullOrEmpty(search))
            {
                sql += " AND t.table_number LIKE '%' + @search + '%'";
                args.Add("search", search);
            }
            if (!string.IsNullOrEmpty(area_id))
            {
                sql += " AND t.area_id = @areaId";
                args.Add("areaId", int.Parse(area_id, CultureInfo.InvariantCulture));
            }
            if (!string.IsNullOrEmpty(statuses))
            {
                sql += " AND t.table_status IN @statuses";
                args.Add("statuses", statuses.Split(',').Select(s => s.Trim()).ToArray());
            }
            return Results.Ok(new { success = true, data = await db.QueryAsync<dynamic>(sql, args, ct) });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(TableQueriesEndpoints)).LogError(e, "Manager table filtering failed");
            return Failure("Internal server error fetching filtered tables.", 500);
        }
    }

    private static async Task<IResult> Upcoming(string tableId, string? date, Db db,
        ILoggerFactory logs, CancellationToken ct)
    {
        if (!int.TryParse(tableId, NumberStyles.Integer, CultureInfo.InvariantCulture, out var id) || id <= 0)
            return Failure("Invalid table ID", 400);

        DateTime? target = null;
        if (!string.IsNullOrEmpty(date))
        {
            if (!DateTime.TryParseExact(date, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var parsed))
                return Failure("Invalid date format. Use YYYY-MM-DD.", 400);
            target = parsed.Date;
        }

        try
        {
            var rows = await db.QueryAsync<UpcomingRow>(UpcomingSql, new { tableId = id, date = target }, ct);
            var data = rows.Select(r => new
            {
                r.reservation_id, r.customer_id, r.contact_name, r.contact_phone, r.guest_count,
                r.reservation_start_at,
                start_time = FormatTime(r.reservation_start_at),
                r.reservation_end_at,
                end_time = FormatTime(r.reservation_end_at),
                duration_minutes = r.reservation_start_at is { } start && r.reservation_end_at is { } end
                    ? Math.Max(0, Math.Floor((end - start).TotalMinutes + 0.5))
                    : 60,
                r.reservation_status,
                r.is_preference,
                table_assignment_status = r.is_preference ? "Preferred" : "Confirmed",
                dining_purpose = OrDefault(r.dining_purpose, "Casual Dining"),
                special_request = r.special_request ?? "",
                area_name = OrDefault(r.area_name, "Standard Area"),
                table_number = r.table_number ?? "",
            });
            return Results.Ok(new { success = true, data });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(TableQueriesEndpoints)).LogError(e, "Table reservation query failed");
            return Failure("Could not fetch upcoming reservations for table.", 500);
        }
    }

    private static IResult Failure(string message, int status) =>
        Results.Json(new { success = false, message }, statusCode: status);

    private static string? FormatTime(DateTime? value) => value?.ToString("HH:mm", CultureInfo.InvariantCulture);
    private static string OrDefault(string? value, string fallback) => string.IsNullOrEmpty(value) ? fallback : value;

    private sealed class UpcomingRow
    {
        public long reservation_id { get; set; }
        public long? customer_id { get; set; }
        public string? contact_name { get; set; }
        public string? contact_phone { get; set; }
        public int guest_count { get; set; }
        public DateTime? reservation_start_at { get; set; }
        public DateTime? reservation_end_at { get; set; }
        public string? reservation_status { get; set; }
        public bool is_preference { get; set; }
        public string? dining_purpose { get; set; }
        public string? special_request { get; set; }
        public string? area_name { get; set; }
        public string? table_number { get; set; }
    }

    private const string UpcomingSql = """
SELECT
         q.reservation_id,
         q.customer_id,
         q.contact_name,
         q.contact_phone,
         q.guest_count,
         q.reservation_start_at,
         q.reservation_end_at,
         q.reservation_status,
         q.dining_purpose,
         q.special_request,
         q.area_name,
         q.table_number,
         q.is_preference
       FROM (
         SELECT
           r.reservation_id,
           r.customer_id,
           COALESCE(ua.full_name, r.contact_name, N'Guest') AS contact_name,
           COALESCE(ua.phone, r.contact_phone) AS contact_phone,
           r.guest_count,
           r.reservation_start_at,
           r.reservation_end_at,
           r.reservation_status,
           r.dining_purpose,
           r.special_request,
           COALESCE(a.area_name, ta.area_name) AS area_name,
           t.table_number,
           CAST(0 AS BIT) AS is_preference
         FROM dbo.Reservations r
         INNER JOIN dbo.ReservationTables rt ON r.reservation_id = rt.reservation_id
         INNER JOIN dbo.RestaurantTables t ON t.table_id = rt.table_id
         LEFT JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
         LEFT JOIN dbo.RestaurantAreas ta ON ta.area_id = r.preferred_area_id
         LEFT JOIN dbo.UserAccounts ua ON ua.user_id = r.customer_id
         WHERE rt.table_id = @tableId
           AND r.reservation_status IN (
                 N'Confirmed', N'Await Check-in', N'Pending', N'Dining',
                 N'Completed', N'No Show', N'Cancelled'
               )
           AND CAST(r.reservation_start_at AS date) = COALESCE(@date, CAST(SYSDATETIME() AS date))

         UNION ALL

         SELECT
           r.reservation_id,
           r.customer_id,
           COALESCE(ua.full_name, r.contact_name, N'Guest') AS contact_name,
           COALESCE(ua.phone, r.contact_phone) AS contact_phone,
           r.guest_count,
           r.reservation_start_at,
           r.reservation_end_at,
           r.reservation_status,
           r.dining_purpose,
           r.special_request,
           COALESCE(a.area_name, ta.area_name) AS area_name,
           t.table_number,
           CAST(1 AS BIT) AS is_preference
         FROM dbo.Reservations r
         INNER JOIN dbo.RestaurantTables t ON t.table_id = @tableId
         LEFT JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
         LEFT JOIN dbo.RestaurantAreas ta ON ta.area_id = r.preferred_area_id
         LEFT JOIN dbo.UserAccounts ua ON ua.user_id = r.customer_id
         WHERE CHARINDEX(CONCAT(N'[PreferredTableId: ', CAST(t.table_id AS NVARCHAR(20)), N']'), ISNULL(r.special_request, N'')) > 0
           AND NOT EXISTS (SELECT 1 FROM dbo.ReservationTables rt_existing WHERE rt_existing.reservation_id = r.reservation_id)
           AND r.reservation_status IN (N'Confirmed', N'Await Check-in', N'Pending')
           AND CAST(r.reservation_start_at AS date) = COALESCE(@date, CAST(SYSDATETIME() AS date))
       ) q
       ORDER BY q.reservation_start_at ASC;
""";
}
