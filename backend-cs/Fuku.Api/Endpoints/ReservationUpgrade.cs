using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Dapper;
using Fuku.Api.Auth;
using Fuku.Api.Data;

namespace Fuku.Api.Endpoints;

public static partial class ReservationWriteEndpoints
{
    private sealed class UpgradeBooking
    {
        public int guest_count { get; set; }
        public int? preferred_area_id { get; set; }
        public decimal deposit_amount { get; set; }
        public decimal final_total { get; set; }
        public string? original_area_name { get; set; }
        public int table_count { get; set; }
        public int? table_id { get; set; }
        public decimal preorder_total { get; set; }
        public decimal paid { get; set; }
    }

    private sealed class UpgradeTable
    {
        public int capacity { get; set; }
        public string area_name { get; set; } = "";
        public int area_id { get; set; }
    }
    private sealed record UpgradeDish(decimal price);

    private static int AreaDeposit(string? name) => name?.Trim().ToLowerInvariant() switch
    {
        "omakase area" => 50000,
        "premium area" or "private room" => 100000,
        "vip lounge" => 200000,
        _ => 20000
    };

    private static int PositiveId(JsonNode? value) => int.TryParse(value?.ToString(), NumberStyles.Integer,
        CultureInfo.InvariantCulture, out var id) && id > 0 ? id : 0;

    private static IResult QuoteError(string message, int status = 400) => Results.Json(new { message }, statusCode: status);

    private static async Task<IResult> QuoteUpgrade(string id, HttpContext http, Db db, IConfiguration config,
        ILoggerFactory logs, CancellationToken ct)
    {
        if (!int.TryParse(id, out var reservationId) || reservationId < 1) return QuoteError("Invalid reservation.");
        try
        {
            var body = http.Request.HasJsonContentType() ? await http.Request.ReadFromJsonAsync<JsonObject>(ct) : null;
            var target = body?["changes"] as JsonObject ?? new JsonObject();
            if (body?["changes"] is null && body is not null)
            {
                if (PositiveId(body["new_table_id"]) != 0)
                    target["table_ids"] = new JsonArray(body["new_table_id"]!.DeepClone());
                if (body.ContainsKey("new_area_id")) target["area_id"] = body["new_area_id"]?.DeepClone();
                if (body.ContainsKey("guest_count")) target["guest_count"] = body["guest_count"]?.DeepClone();
                if (body.ContainsKey("preorder_items")) target["preorder_items"] = body["preorder_items"]?.DeepClone();
            }
            var userId = http.CurrentUser().UserId;
            await using var cn = await db.OpenAsync(ct);
            var booking = await cn.QuerySingleOrDefaultAsync<UpgradeBooking>(new CommandDefinition("""
                SELECT r.guest_count,r.preferred_area_id,r.deposit_amount,r.final_total,
                  COALESCE((SELECT TOP 1 a.area_name FROM dbo.ReservationTables rt
                    JOIN dbo.RestaurantTables t ON t.table_id=rt.table_id JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id
                    WHERE rt.reservation_id=r.reservation_id ORDER BY rt.table_id), pa.area_name) AS original_area_name,
                  (SELECT COUNT(*) FROM dbo.ReservationTables WHERE reservation_id=r.reservation_id) table_count,
                  (SELECT TOP 1 table_id FROM dbo.ReservationTables WHERE reservation_id=r.reservation_id ORDER BY table_id) table_id,
                  (SELECT ISNULL(SUM(quantity*unit_price),0) FROM dbo.PreorderItems WHERE reservation_id=r.reservation_id) preorder_total,
                  (SELECT ISNULL(SUM(amount_paid-change_given),0) FROM dbo.Payments
                    WHERE reservation_id=r.reservation_id AND order_id IS NULL AND payment_status='Completed') paid
                FROM dbo.Reservations r LEFT JOIN dbo.RestaurantAreas pa ON pa.area_id=r.preferred_area_id
                WHERE r.reservation_id=@reservationId AND (r.customer_id=@userId OR
                  (r.customer_id IS NULL AND EXISTS (SELECT 1 FROM dbo.UserAccounts u
                    WHERE u.user_id=@userId AND u.email_verified=1 AND u.email=r.contact_email)))
                """, new { reservationId, userId }, cancellationToken: ct));
            if (booking is null) return QuoteError("Reservation not found.", 404);
            var guestCount = target["guest_count"] is null ? booking.guest_count : PositiveId(target["guest_count"]);
            if (guestCount < 1) return QuoteError("Invalid guest count.");
            var tableIds = target["table_ids"] as JsonArray;
            if (target["table_ids"] is not null && (tableIds is null || tableIds.Count == 0))
                return QuoteError("Select a target table.");
            var tableId = tableIds?[0] is { } selected ? PositiveId(selected) : booking.table_id ?? 0;
            var areaId = target["area_id"] is { } area ? PositiveId(area) : booking.preferred_area_id ?? 0;
            var name = "Standard Area";
            var capacity = guestCount;
            if (tableId > 0)
            {
                var table = await cn.QuerySingleOrDefaultAsync<UpgradeTable>(new CommandDefinition("""
                    SELECT t.capacity,a.area_name,t.area_id FROM dbo.RestaurantTables t
                    JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id WHERE t.table_id=@tableId
                    """, new { tableId }, cancellationToken: ct));
                if (table is null || (target["area_id"] is not null && areaId != table.area_id))
                    return QuoteError("Invalid table or area.");
                name = table.area_name;
                capacity = table.capacity;
            }
            else if (areaId > 0)
            {
                var areaName = await cn.QuerySingleOrDefaultAsync<string>(new CommandDefinition(
                    "SELECT area_name FROM dbo.RestaurantAreas WHERE area_id=@areaId", new { areaId }, cancellationToken: ct));
                if (areaName is null) return QuoteError("Invalid area.");
                name = areaName;
            }
            var foodSubtotal = booking.preorder_total;
            if (target.ContainsKey("preorder_items"))
            {
                if (target["preorder_items"] is not JsonArray items || items.Count > 100)
                    return QuoteError("Invalid preorder list.");
                foodSubtotal = 0;
                foreach (var entry in items)
                {
                    var item = entry as JsonObject;
                    var dishId = PositiveId(item?["dish_id"]);
                    var quantity = PositiveId(item?["quantity"]);
                    if (dishId == 0 || quantity is 0 or > short.MaxValue)
                        return QuoteError("Choose a menu item and a valid quantity.");
                    var dish = await cn.QuerySingleOrDefaultAsync<UpgradeDish>(new CommandDefinition(
                        "SELECT price FROM dbo.Dishes WHERE dish_id=@dishId AND is_available=1",
                        new { dishId }, cancellationToken: ct));
                    if (dish is null) return QuoteError("Dish unavailable.");
                    foodSubtotal += quantity * dish.price;
                }
            }
            var originalCount = Math.Max(1, booking.table_count);
            var tableCount = tableIds?.Count ?? originalCount;
            var areaDeposit = AreaDeposit(name);
            var tableDeposit = (decimal)areaDeposit * tableCount;
            var originalFees = (decimal)AreaDeposit(booking.original_area_name) * originalCount;
            var discount = Math.Max(0, booking.preorder_total - (booking.deposit_amount + booking.final_total - originalFees));
            var food = Math.Max(0, foodSubtotal - discount);
            var required = tableDeposit + decimal.Round(food * 0.3m, 0, MidpointRounding.AwayFromZero);
            var priceChanged = tableIds is not null || target["guest_count"] is not null ||
                target.ContainsKey("preorder_items") || target["area_id"] is not null;
            var amount = priceChanged ? Math.Max(0, required - booking.paid) : 0;
            string? code = null;
            if (amount > 0)
            {
                if (new[] { "PAYOS_CLIENT_ID", "PAYOS_API_KEY", "PAYOS_CHECKSUM_KEY" }.Any(key => string.IsNullOrEmpty(config[key])))
                    return QuoteError("Bank payments for reservation upgrades are unavailable.", 503);
                var generated = "UPG" + Convert.ToHexString(RandomNumberGenerator.GetBytes(12));
                await using var tx = await cn.BeginTransactionAsync(ct);
                code = await cn.ExecuteScalarAsync<string>(new CommandDefinition(VnClock.Rewrite("""
                    DECLARE @existing varchar(32);
                    SELECT TOP 1 @existing=code FROM dbo.CustomerPaymentIntents WITH (UPDLOCK,HOLDLOCK)
                    WHERE customer_id=@userId AND reservation_id=@reservationId AND amount=@amount
                      AND edit_request_id IS NULL AND (transfer_ref IS NOT NULL OR created_at>DATEADD(DAY,-1,SYSDATETIME()))
                    ORDER BY CASE WHEN transfer_ref IS NOT NULL THEN 0 ELSE 1 END, created_at DESC;
                    IF @existing IS NULL
                      INSERT dbo.CustomerPaymentIntents(code,customer_id,reservation_id,amount)
                      VALUES (@generated,@userId,@reservationId,@amount);
                    SELECT COALESCE(@existing,@generated);
                    """), new { userId, reservationId, amount, generated }, tx, cancellationToken: ct));
                await tx.CommitAsync(ct);
            }
            var account = config["SEPAY_ACCOUNT_NO"] ?? "";
            var bank = config["SEPAY_BANK"] ?? "";
            var query = $"amount={amount.ToString("G29", CultureInfo.InvariantCulture)}&des={code}";
            var qr = config["LOCAL_ONLY"] == "true" ? "/api/local/payment?" + query :
                $"https://qr.sepay.vn/img?acc={System.Net.WebUtility.UrlEncode(account)}&bank={System.Net.WebUtility.UrlEncode(bank)}&{query}";
            return Results.Ok(new { success = true, data = new {
                reservation_id = reservationId, previous_deposit_paid = booking.paid,
                target_area_name = name, target_capacity = capacity, area_surcharge = tableDeposit - 20000m * tableCount,
                new_required_deposit = required, upgrade_amount = amount,
                remaining_balance = Math.Max(0, tableDeposit + food - Math.Max(required, booking.paid)),
                upgrade_order_code = code, requires_payment = amount > 0,
                sepay_account_no = account, sepay_bank = bank, sepay_qr_url = qr
            } });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ReservationWriteEndpoints)).LogError(e, "Reservation upgrade quote failed");
            return QuoteError("Could not calculate the deposit.", 500);
        }
    }
}
