using System.Globalization;
using System.Text.Json;
using Dapper;
using Fuku.Api.Auth;
using Fuku.Api.Data;
using Microsoft.Data.SqlClient;

namespace Fuku.Api.Endpoints;

public static partial class ManagerPromotionEndpoints
{
    private static Task<IResult> Create(JsonElement body, HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct) =>
        Save(null, body, http, db, logs, ct);

    private static Task<IResult> Update(string id, JsonElement body, HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct) =>
        int.TryParse(id, out var codeId)
            ? Save(codeId, body, http, db, logs, ct)
            : Task.FromResult(Error("Promotion/PromoCode not found", 404));

    private static async Task<IResult> Save(int? codeId, JsonElement body, HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct)
    {
        JsonElement Field(string key) => body.ValueKind == JsonValueKind.Object && body.TryGetProperty(key, out var value) ? value : default;
        string? Text(string key) => Field(key).ValueKind is JsonValueKind.String or JsonValueKind.Number ? Field(key).ToString() : null;
        int? Integer(string key) => int.TryParse(Text(key), CultureInfo.InvariantCulture, out var value) ? value : null;
        decimal? Money(string key) => decimal.TryParse(Text(key), NumberStyles.Float, CultureInfo.InvariantCulture, out var value) ? value : null;
        var name = Text("promotion_name");
        var code = Text("promo_code");
        var type = Text("discount_type");
        var from = Text("valid_from");
        var until = Text("valid_until");
        if (string.IsNullOrEmpty(code) || string.IsNullOrEmpty(type) || string.IsNullOrEmpty(from) || string.IsNullOrEmpty(until)
            || Field("discount_value").ValueKind == JsonValueKind.Undefined || (codeId is null && string.IsNullOrEmpty(name)))
            return Error("Missing required fields", 400);
        var discount = Money("discount_value");
        if (discount is null or <= 0) return Error("Discount value must be a positive number", 400);
        var mode = type.Equals("Percent", StringComparison.OrdinalIgnoreCase) ? "Percent" : "Fixed";
        if (mode == "Percent" && discount > 100) return Error("Percentage discount cannot exceed 100%", 400);
        var start = WallTime(from);
        var end = WallTime(until);
        if (start is null || end is null || end <= start) return Error("End date must be after start date", 400);
        var limit = Integer("usage_limit");
        if (codeId is null && limit <= 0) return Error("Usage limit must be greater than 0", 400);
        var quantity = Integer("total_quantity");
        var rawQuantity = Text("total_quantity");
        if (!string.IsNullOrEmpty(rawQuantity) && (quantity is null or <= 0 || !rawQuantity.All(char.IsAsciiDigit)))
            return Error("Total quantity must be a positive integer.", 400);

        var applicable = Text("applicable_to") is "Order" or "Reservation" or "Both" ? Text("applicable_to") : "Both";
        var description = Text("description");
        var points = Integer("points_required");
        var hours = Integer("validity_duration_hours") ?? 24;
        var userId = http.CurrentUser().UserId;
        var parameters = new DynamicParameters(new
        {
            codeId, code, name = string.IsNullOrEmpty(name) ? $"Promo: {code}" : name,
            description = codeId is null && description == "" ? null : description,
            hasDescription = Field("description").ValueKind != JsonValueKind.Undefined,
            hasQuantity = Field("total_quantity").ValueKind != JsonValueKind.Undefined,
            mode, discount, maximum = Money("max_discount_amount") is 0 or null ? null : Money("max_discount_amount"),
            minimum = Money("min_order_value") ?? 0, start, end, applicable, points, hours, quantity,
            limit = limit is 0 or null ? 999999 : limit.Value, userId
        });
        var action = codeId is null ? "create" : "update";
        try
        {
            await using var cn = await db.OpenAsync(ct);
            await using var tx = await cn.BeginTransactionAsync(System.Data.IsolationLevel.Serializable, ct);
            CommandDefinition Command(string sql) => new(VnClock.Rewrite(sql), parameters, tx, cancellationToken: ct);
            var existing = codeId is null ? null : await cn.QuerySingleOrDefaultAsync<PromoReference>(Command("""
                SELECT promotion_id, promo_code FROM dbo.PromoCodes WITH (UPDLOCK, HOLDLOCK) WHERE promo_code_id=@codeId
                """));
            if (codeId is not null && existing is null) return Error("Promotion/PromoCode not found", 404);
            if (existing?.promo_code != code && await cn.ExecuteScalarAsync<int>(Command("""
                SELECT COUNT(*) FROM dbo.PromoCodes WITH (UPDLOCK, HOLDLOCK) WHERE promo_code=@code
                """)) > 0) return Error("Promotion code already exists", 409);

            if (existing is not null)
            {
                parameters.Add("promotionId", existing.promotion_id);
                if (Field("total_quantity").ValueKind != JsonValueKind.Undefined)
                {
                    var issued = await cn.QuerySingleAsync<int>(Command("""
                        SELECT CASE WHEN issued > spent THEN issued ELSE spent END FROM (
                            SELECT (SELECT COUNT(*) FROM dbo.CustomerPromotions WHERE promotion_id=@promotionId) AS issued,
                                   COALESCE(total_quantity,0)-COALESCE(remaining_quantity,total_quantity,0) AS spent
                            FROM dbo.Promotions WITH (UPDLOCK, HOLDLOCK) WHERE promotion_id=@promotionId
                        ) stock;
                        """));
                    if (quantity < issued) return Error("Total quantity cannot be lower than the number already issued.", 409);
                    parameters.Add("remaining", quantity - issued, System.Data.DbType.Int32);
                }
                else parameters.Add("remaining", null, System.Data.DbType.Int32);

                await cn.ExecuteAsync(Command("""
                    UPDATE dbo.Promotions SET promotion_name=@name,
                      description=CASE WHEN @hasDescription=1 THEN @description ELSE description END,
                      discount_type=@mode, discount_value=@discount, max_discount=@maximum, min_order_value=@minimum,
                      start_at=@start,end_at=@end,applicable_to=@applicable,points_required=@points,validity_duration_hours=@hours,
                      total_quantity=CASE WHEN @hasQuantity=1 THEN @quantity ELSE total_quantity END,
                      remaining_quantity=CASE WHEN @hasQuantity=1 THEN @remaining ELSE remaining_quantity END,
                      updated_at=SYSDATETIME() WHERE promotion_id=@promotionId;
                    UPDATE dbo.PromoCodes SET promo_code=@code,usage_limit=@limit,updated_at=SYSDATETIME() WHERE promo_code_id=@codeId;
                    """));
                await tx.CommitAsync(ct);
                return Results.Ok(new { success = true, message = "Promotion updated successfully" });
            }

            var promotionId = await cn.QuerySingleAsync<int>(Command("""
                DECLARE @inserted TABLE(id int);
                INSERT dbo.Promotions(promotion_name,description,discount_type,discount_value,max_discount,min_order_value,
                    start_at,end_at,applicable_to,points_required,total_quantity,remaining_quantity,validity_duration_hours,
                    created_by_staff_id,created_at,updated_at)
                OUTPUT inserted.promotion_id INTO @inserted
                VALUES(@name,@description,@mode,@discount,@maximum,@minimum,@start,@end,@applicable,@points,@quantity,@quantity,
                    @hours,@userId,SYSDATETIME(),SYSDATETIME());
                SELECT id FROM @inserted;
                """));
            parameters.Add("promotionId", promotionId);
            var insertedCode = await cn.QuerySingleAsync<int>(Command("""
                DECLARE @inserted TABLE(id int);
                INSERT dbo.PromoCodes(promotion_id,promo_code,usage_limit,created_at,updated_at)
                OUTPUT inserted.promo_code_id INTO @inserted
                VALUES(@promotionId,@code,@limit,SYSDATETIME(),SYSDATETIME());
                SELECT id FROM @inserted;
                """));
            parameters.Add("audit", JsonSerializer.Serialize(new
            {
                promotion_id = promotionId, promotion_name = name, description, discount_type = mode,
                discount_value = discount, max_discount = Money("max_discount_amount"), min_order_value = Money("min_order_value") ?? 0,
                start_at = from, end_at = until, promo_code = code, usage_limit = limit is 0 or null ? 999999 : limit.Value,
                applicable_to = applicable, points_required = points, total_quantity = quantity, validity_duration_hours = hours,
            }));
            parameters.Add("ip", http.Connection.RemoteIpAddress?.ToString() ?? "unknown");
            await cn.ExecuteAsync(Command("""
                INSERT dbo.AuditLogs(user_id,action_name,target_table,target_id,new_value_json,ip_address,created_at)
                VALUES(@userId,'CREATE_PROMOTION_CODE','Promotions/PromoCodes',@promotionId,@audit,@ip,SYSDATETIME());
                """));
            await tx.CommitAsync(ct);

            var data = new Dictionary<string, object?>
            {
                ["promotion_id"] = insertedCode, ["promo_code"] = code, ["discount_type"] = type,
                ["discount_value"] = Field("discount_value"), ["valid_from"] = from, ["valid_until"] = until,
                ["min_order_value"] = Money("min_order_value") is 0 or null ? 0 : Field("min_order_value"),
                ["usage_limit"] = limit is 0 or null ? 999999 : Field("usage_limit"), ["used_count"] = 0,
                ["is_active"] = 1, ["applicable_to"] = applicable, ["points_required"] = points,
                ["total_quantity"] = quantity, ["validity_duration_hours"] = hours,
            };
            if (Field("max_discount_amount").ValueKind != JsonValueKind.Undefined)
                data["max_discount_amount"] = Field("max_discount_amount");
            return Results.Json(new { success = true, message = "Promotion created successfully", data }, statusCode: 201);
        }
        catch (SqlException e) when (e.Number is 2601 or 2627)
        {
            return Error("Promotion code already exists", 409);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ManagerPromotionEndpoints)).LogError(e, "Promotion {Action} failed", action);
            return Error($"Failed to {action} promotion", 500);
        }
    }

    private static DateTime? WallTime(string input)
    {
        var match = System.Text.RegularExpressions.Regex.Match(input,
            @"^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?\z");
        if (!match.Success) return null;
        string Part(int index) => match.Groups[index].Success ? match.Groups[index].Value : "00";
        var clock = $"{Part(1)}T{Part(2)}:{Part(3)}:{Part(4)}";
        if (!DateTime.TryParseExact(clock, "yyyy-MM-dd'T'HH:mm:ss", CultureInfo.InvariantCulture, DateTimeStyles.None, out var local))
            return null;
        if (!match.Groups[5].Success) return local;
        return DateTimeOffset.TryParse(clock + match.Groups[5].Value, CultureInfo.InvariantCulture, DateTimeStyles.None, out var zoned)
            ? zoned.ToOffset(TimeSpan.FromHours(7)).DateTime : null;
    }

    private sealed record PromoReference(int promotion_id, string promo_code);
}
