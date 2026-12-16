using System.Globalization;
using Fuku.Api.Data;

namespace Fuku.Api.Endpoints;

public static class ReservationReadEndpoints
{
    private const int MaxGuests = 10;
    private const int HoldMinutes = 15;

    public static void MapReservationReads(this WebApplication app)
    {
        var routes = app.MapGroup("/api/reservations").RequireCors("native");
        routes.MapGet("/settings", Settings);
        routes.MapGet("/menu", Menu);
        routes.MapGet("/table-bookings", TableBookings);
        routes.MapGet("/status", PaymentStatus);
    }

    private static async Task<IResult> Settings(Db db, ILoggerFactory logs, CancellationToken ct)
    {
        try
        {
            var rows = await db.QueryAsync<Setting>("SELECT setting_key, setting_value FROM dbo.RestaurantSettings", null, ct);
            var values = rows.ToDictionary(r => r.setting_key, r => r.setting_value, StringComparer.Ordinal);
            string Text(string key, string fallback) =>
                values.TryGetValue(key, out var value) && !string.IsNullOrEmpty(value) ? value : fallback;
            double Number(string key, double fallback) =>
                double.TryParse(Text(key, ""), NumberStyles.Float, CultureInfo.InvariantCulture, out var value)
                && double.IsFinite(value) && value != 0 ? value : fallback;
            return Results.Ok(new { success = true, settings = new
            {
                open_time = Text("open_time", "10:00"),
                close_time = Text("close_time", "22:00"),
                max_guests = Math.Min(Number("max_guests", MaxGuests), MaxGuests),
                table_hold_min = HoldMinutes,
                cancel_deadline_h = Number("cancel_deadline_h", 2),
                restaurant_name = Text("restaurant_name", "FUKU"),
                restaurant_address = Text("restaurant_address", ""),
                restaurant_phone = Text("restaurant_phone", ""),
                restaurant_email = Text("restaurant_email", ""),
                hours_mon_thu = Text("hours_mon_thu", "7:00 AM — 12:00 AM"),
                hours_fri_sat = Text("hours_fri_sat", "7:00 AM — 12:00 AM"),
                hours_sunday = Text("hours_sunday", "7:00 PM — 10:00 PM"),
                hours_happy = Text("hours_happy", "4:00 PM — 7:00 PM Daily"),
                closed_days = Text("closed_days", ""),
            }});
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ReservationReadEndpoints)).LogError(e, "Load reservation settings failed");
            return Results.Ok(new { success = true, settings = new
            {
                open_time = "10:00", close_time = "22:00", max_guests = MaxGuests, cancel_deadline_h = 2,
            }});
        }
    }

    private static async Task<IResult> Menu(Db db, ILoggerFactory logs, CancellationToken ct)
    {
        try
        {
            var dishes = await db.QueryAsync<dynamic>("""
                SELECT d.dish_id, d.dish_name, d.price, c.category_name,
                       CAST(COALESCE(d.is_available, 0) AS bit) AS is_available
                FROM dbo.Dishes d JOIN dbo.MenuCategories c ON d.category_id = c.category_id
                WHERE c.is_active = 1 ORDER BY c.display_order, d.dish_name
                """, null, ct);
            return Results.Ok(new { success = true, dishes });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ReservationReadEndpoints)).LogError(e, "Load preorder menu failed");
            return Results.Json(new { success = false, message = "Could not load the preorder menu." }, statusCode: 500);
        }
    }

    private sealed record Setting(string setting_key, string? setting_value);

    private static async Task<IResult> TableBookings(HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct)
    {
        var table = http.Request.Query["tableId"].ToString();
        var date = http.Request.Query["date"].ToString();
        if (table.Length == 0 || date.Length == 0)
            return Results.BadRequest(new { success = false, message = "tableId and date are required." });
        try
        {
            if (!double.TryParse(table, NumberStyles.Float, CultureInfo.InvariantCulture, out var tableId) ||
                !double.IsFinite(tableId) || !DateOnly.TryParseExact(date, "yyyy-MM-dd",
                    CultureInfo.InvariantCulture, DateTimeStyles.None, out var day))
                return Results.Json(new { success = false, message = "Could not load table bookings." }, statusCode: 500);
            var rows = await db.QueryAsync<BookedSlot>("""
                SELECT r.reservation_start_at AS start, r.reservation_end_at AS [end]
                FROM dbo.Reservations r
                JOIN dbo.ReservationTables rt ON r.reservation_id = rt.reservation_id
                WHERE rt.table_id = @tableId
                  AND r.reservation_status IN (N'Await Check-in', N'Dining')
                  AND r.reservation_start_at >= @start AND r.reservation_start_at <= @end
                ORDER BY r.reservation_start_at ASC;
                """, new { tableId, start = day.ToDateTime(TimeOnly.MinValue), end = day.ToDateTime(new TimeOnly(23, 59, 59)) }, ct);
            return Results.Ok(new { success = true, bookings = rows });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ReservationReadEndpoints)).LogError(e, "Load table bookings failed");
            return Results.Json(new { success = false, message = "Could not load table bookings." }, statusCode: 500);
        }
    }

    private static async Task<IResult> PaymentStatus(HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct)
    {
        var reference = http.Request.Query["txn_ref"].ToString();
        if (reference.Length == 0)
            return Results.BadRequest(new { success = false, message = "Missing txn_ref parameter." });
        try
        {
            var rows = await db.QueryAsync<PaymentStatusRow>("""
                SELECT TOP (1) reservation_id, reservation_status FROM dbo.Reservations WHERE vnp_txn_ref=@reference;
                """, new { reference }, ct);
            var booking = rows.FirstOrDefault();
            if (booking is null)
                return Results.NotFound(new { success = false, message = "Reservation not found for the given transaction reference." });
            if (booking.reservation_status is "Await Check-in" or "Pending Request")
                return Results.Redirect("/payment/vnpay_return" + http.Request.QueryString);
            return Results.Ok(new { success = true,
                status = booking.reservation_status == "Cancelled" ? "PaymentFailed" : "Pending", booking.reservation_id });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ReservationReadEndpoints)).LogError(e, "Load reservation payment status failed");
            return Results.Json(new { success = false, message = "Internal server error." }, statusCode: 500);
        }
    }

    private sealed record BookedSlot(DateTime start, DateTime end);
    private sealed record PaymentStatusRow(int reservation_id, string reservation_status);
}
