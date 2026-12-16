using Dapper;
using Fuku.Api.Auth;
using Fuku.Api.Data;
using Microsoft.Data.SqlClient;

namespace Fuku.Api.Endpoints;

public static partial class ManagerPromotionEndpoints
{
    public static void MapManagerPromotions(this WebApplication app)
    {
        var group = app.MapGroup("/api/manager/promotions").RequireCors("native")
            .AddEndpointFilter(new AuthFilter())
            .AddEndpointFilter(async (context, next) =>
                context.HttpContext.CurrentUser().RoleId is 3 or 4
                    ? await next(context)
                    : Error("Manager or Admin access is required.", 403));
        group.MapGet("", List);
        group.MapPost("", Create);
        group.MapPut("/{id}", Update);
        group.MapPatch("/{id}/toggle", Toggle);
        group.MapDelete("/{id}", Delete);
    }

    private static async Task<IResult> List(Db db, ILoggerFactory logs, CancellationToken ct)
    {
        try
        {
            var data = await db.QueryAsync<dynamic>("""
                SELECT p.promotion_id, p.promotion_name, p.description, v.promo_code, v.promo_code_id,
                       UPPER(p.discount_type) AS discount_type, p.discount_value,
                       p.max_discount AS max_discount_amount, p.min_order_value,
                       CONVERT(varchar(19), p.start_at, 126) AS valid_from,
                       CONVERT(varchar(19), p.end_at, 126) AS valid_until,
                       v.usage_limit, v.times_used AS used_count, COALESCE(v.is_active, p.is_active) AS is_active,
                       p.applicable_to, p.points_required, p.total_quantity, p.remaining_quantity,
                       p.validity_duration_hours, p.created_at, p.updated_at
                FROM dbo.Promotions p LEFT JOIN dbo.PromoCodes v ON p.promotion_id = v.promotion_id
                ORDER BY p.created_at DESC
                """, null, ct);
            return Results.Ok(new { success = true, data });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ManagerPromotionEndpoints)).LogError(e, "Promotion list failed");
            return Error("Failed to fetch promotions", 500);
        }
    }

    private static async Task<IResult> Toggle(string id, Db db, ILoggerFactory logs, CancellationToken ct)
    {
        if (!int.TryParse(id, out var promotionId) || promotionId <= 0) return Error("Invalid promotion ID.", 400);
        try
        {
            await using var connection = await db.OpenAsync(ct);
            await using var transaction = await connection.BeginTransactionAsync(System.Data.IsolationLevel.Serializable, ct);
            const string sql = """
                DECLARE @updated TABLE (is_active bit);
                IF EXISTS (SELECT 1 FROM dbo.PromoCodes WITH (UPDLOCK, HOLDLOCK) WHERE promotion_id = @promotionId)
                    UPDATE dbo.PromoCodes SET is_active = is_active ^ 1, updated_at = SYSDATETIME()
                    OUTPUT inserted.is_active INTO @updated WHERE promotion_id = @promotionId;
                ELSE
                    UPDATE dbo.Promotions SET is_active = is_active ^ 1, updated_at = SYSDATETIME()
                    OUTPUT inserted.is_active INTO @updated WHERE promotion_id = @promotionId;
                SELECT TOP (1) is_active FROM @updated;
                """;
            var value = await connection.QuerySingleOrDefaultAsync<bool?>(
                new CommandDefinition(VnClock.Rewrite(sql), new { promotionId }, transaction, cancellationToken: ct));
            await transaction.CommitAsync(ct);
            return value is null
                ? Error("Promotion/PromoCode not found", 404)
                : Results.Ok(new { success = true, message = "Promotion status updated", is_active = value.Value });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ManagerPromotionEndpoints)).LogError(e, "Promotion toggle failed");
            return Error("Failed to update promotion status", 500);
        }
    }

    private static async Task<IResult> Delete(string id, Db db, ILoggerFactory logs, CancellationToken ct)
    {
        if (!int.TryParse(id, out var promotionId) || promotionId <= 0) return Error("Invalid promotion ID.", 400);
        try
        {
            await using var connection = await db.OpenAsync(ct);
            var count = await connection.ExecuteAsync(new CommandDefinition(
                "DELETE FROM dbo.Promotions WHERE promotion_id = @promotionId", new { promotionId }, cancellationToken: ct));
            return count == 0
                ? Error("Promotion/PromoCode not found", 404)
                : Results.Ok(new { success = true, message = "Promotion deleted successfully" });
        }
        catch (SqlException e) when (e.Number == 547)
        {
            return Error("Cannot delete this promotion because it has been issued or used. Turn it off instead.", 409);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ManagerPromotionEndpoints)).LogError(e, "Promotion deletion failed");
            return Error("Failed to delete promotion", 500);
        }
    }

    private static IResult Error(string message, int status) =>
        Results.Json(new { success = false, message }, statusCode: status);
}
