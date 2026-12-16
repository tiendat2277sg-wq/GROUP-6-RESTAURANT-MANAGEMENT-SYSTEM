using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Dapper;
using Fuku.Api.Auth;
using Fuku.Api.Data;

namespace Fuku.Api.Endpoints;

public static partial class ReservationWriteEndpoints
{
    private sealed class PreorderBooking
    {
        public long? customer_id { get; set; }
        public string reservation_status { get; set; } = "";
    }
    private sealed record PreorderDish(int dish_id, string dish_name, decimal price, string? category_name, bool is_available);
    private sealed record SavedPreorder(int dish_id, string dish_name, double quantity, decimal unit_price);
    private static readonly Regex DrinksAndDesserts = new(
        @"bev|drink|wine|cocktail|sake|alcohol|dessert|tr[áa]ng\s*mi[eệ]ng|đồ\s*uống|rượu",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static double Number(string? value) => double.TryParse(value, NumberStyles.Float,
        CultureInfo.InvariantCulture, out var number) ? number : double.NaN;

    private static bool Omakase(string? name) => name?.Contains("omakase", StringComparison.OrdinalIgnoreCase) == true;

    private static async Task<IResult> SavePreorder(string id, HttpContext http, Db db,
        ILoggerFactory logs, CancellationToken ct)
    {
        var reservationId = Number(id);
        if (!double.IsFinite(reservationId) || reservationId <= 0) return Error("Invalid reservation id.", 400);

        try
        {
            var wanted = new Dictionary<double, double>();
            var notes = new Dictionary<double, string>();
            if (http.Request.HasJsonContentType())
            {
                var body = await http.Request.ReadFromJsonAsync<JsonElement>(ct);
                if (body.ValueKind == JsonValueKind.Object && body.TryGetProperty("items", out var items)
                    && items.ValueKind == JsonValueKind.Array)
                {
                    foreach (var item in items.EnumerateArray())
                    {
                        var dish = Number(Field(item, "dish_id"));
                        var quantity = Math.Floor(Number(Field(item, "quantity")));
                        if (!double.IsFinite(dish) || dish <= 0 || !double.IsFinite(quantity) || quantity <= 0) continue;
                        wanted[dish] = wanted.GetValueOrDefault(dish) + quantity;
                        var note = Field(item, "notes");
                        if (!string.IsNullOrEmpty(note)) notes.TryAdd(dish, note[..Math.Min(note.Length, 255)]);
                    }
                }
            }

            await using var cn = await db.OpenAsync(ct);
            await using var tx = await cn.BeginTransactionAsync(ct);
            CommandDefinition Command(string sql, object args) => new(sql, args, tx, cancellationToken: ct);
            var booking = await cn.QuerySingleOrDefaultAsync<PreorderBooking>(Command("""
                SELECT customer_id, reservation_status FROM dbo.Reservations WITH (UPDLOCK)
                WHERE reservation_id = TRY_CONVERT(int, @reservationId) AND reservation_id = @reservationId
                """, new { reservationId }));
            if (booking is null) return Error("Reservation not found.", 404);
            if (booking.customer_id != http.CurrentUser().UserId) return Error("You cannot modify this reservation.", 403);
            if (booking.reservation_status is not ("Pending Request" or "Await Check-in" or "Awaiting Deposit"))
                return Error($"Pre-orders can only be edited while a reservation is pending or confirmed (current: {booking.reservation_status}).", 400);

            var areas = (await cn.QueryAsync<string?>(Command("""
                SELECT a.area_name FROM dbo.ReservationTables rt
                JOIN dbo.RestaurantTables t ON t.table_id = rt.table_id
                LEFT JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
                WHERE rt.reservation_id = CONVERT(int, @reservationId)
                """, new { reservationId }))).Select(Omakase).ToArray();
            var counter = areas.Length > 0 && areas.All(x => x);
            if (!counter && areas.Any(x => x))
                return Results.BadRequest(new { success = false, code = "OMAKASE_NO_MIXED_AREAS",
                    message = "Omakase Area tables cannot be combined with tables from other areas." });

            var ids = wanted.Keys.Where(x => x <= int.MaxValue && x == Math.Truncate(x)).Select(x => (int)x).ToArray();
            var dishes = (await cn.QueryAsync<PreorderDish>(Command("""
                SELECT d.dish_id, d.dish_name, d.price, c.category_name, d.is_available
                FROM dbo.Dishes d LEFT JOIN dbo.MenuCategories c ON c.category_id = d.category_id
                JOIN OPENJSON(@ids) WITH (dish_id int '$') i ON i.dish_id = d.dish_id
                ORDER BY d.dish_id
                """, new { ids = JsonSerializer.Serialize(ids) }))).AsList();
            foreach (var dish in dishes)
            {
                var isSet = Omakase(dish.dish_name) || Omakase(dish.category_name);
                if (counter && !isSet && !DrinksAndDesserts.IsMatch(dish.category_name ?? "")
                    && !dish.dish_name.Contains("surcharge", StringComparison.OrdinalIgnoreCase))
                    return Results.BadRequest(new { success = false, code = "OMAKASE_AREA_RESTRICTED",
                        message = "At an Omakase counter, orders are limited to Omakase sets, drinks and desserts.", dish = dish.dish_name });
                if (!counter && isSet)
                    return Results.BadRequest(new { success = false, code = "OMAKASE_ONLY_AT_OMAKASE_AREA",
                        message = "Omakase sets can only be ordered at tables in the Omakase Area.", dish = dish.dish_name });
            }
            if (dishes.Count != wanted.Count || dishes.Any(dish => !dish.is_available))
                return Error("One or more selected dishes are not available.", 400);

            await cn.ExecuteAsync(Command("DELETE FROM dbo.PreorderItems WHERE reservation_id = CONVERT(int, @reservationId);",
                new { reservationId }));
            var saved = new List<SavedPreorder>();
            foreach (var dish in dishes)
            {
                var quantity = wanted[dish.dish_id];
                await cn.ExecuteAsync(Command("""
                    INSERT dbo.PreorderItems (reservation_id, dish_id, quantity, unit_price, notes)
                    VALUES (@reservationId, @dishId, @quantity, @price, @note);
                    """, new { reservationId, dishId = dish.dish_id, quantity, dish.price, note = notes.GetValueOrDefault(dish.dish_id) }));
                saved.Add(new(dish.dish_id, dish.dish_name, quantity, dish.price));
            }
            await tx.CommitAsync(ct);
            return Results.Ok(new { success = true, message = saved.Count > 0 ? "Pre-order saved." : "Pre-order cleared.",
                reservation_id = reservationId, preorders = saved, preorder_total = saved.Sum(dish => dish.unit_price * (decimal)dish.quantity) });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ReservationWriteEndpoints)).LogError(e, "Save preorder failed");
            return Error("Could not save pre-order. Please try again.", 500);
        }
    }
}
