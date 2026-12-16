using Dapper;
using Fuku.Api.Auth;
using Fuku.Api.Data;

namespace Fuku.Api.Endpoints;

public static class LoyaltyReadEndpoints
{
    public static void MapLoyaltyReads(this WebApplication app)
    {
        var routes = app.MapGroup("/api/loyalty").RequireCors("native")
            .AddEndpointFilter(async (context, next) =>
                string.IsNullOrEmpty(context.HttpContext.Request.Headers.Authorization)
                    ? Failure("Authentication required.", 401)
                    : await next(context))
            .AddEndpointFilter(new AuthFilter())
            .AddEndpointFilter(async (context, next) =>
                context.HttpContext.CurrentUser().RoleName == "Customer"
                    ? await next(context)
                    : Failure("Customer access required.", 403));

        routes.MapGet("/balance", Balance);
        routes.MapGet("/catalog", Catalog);
        routes.MapGet("/history", History);
        routes.MapGet("/my-promotions", MyPromotions);
    }

    private static Task<IResult> Balance(HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct) =>
        Run(logs, async () =>
        {
            var points = (await db.QueryAsync<Points>("""
                SELECT ISNULL(SUM(CASE WHEN points > 0 THEN points END), 0) AS totalEarned,
                       ISNULL(SUM(CASE WHEN points < 0 THEN -points END), 0) AS totalRedeemed,
                       ISNULL(SUM(points), 0) AS balance
                FROM dbo.LoyaltyTransactions WHERE customer_id = @customerId
                """, new { customerId = http.CurrentUser().UserId }, ct)).Single();
            return Results.Ok(new { success = true, points.totalEarned, points.totalRedeemed, points.balance });
        });

    private static Task<IResult> Catalog(Db db, ILoggerFactory logs, CancellationToken ct) =>
        Run(logs, async () => Results.Ok(new
        {
            success = true,
            catalog = await db.QueryAsync<dynamic>("""
                SELECT promotion_id, promotion_name, description, discount_type, discount_value,
                       min_order_value, max_discount, points_required, validity_duration_hours,
                       total_quantity, remaining_quantity, applicable_to
                FROM dbo.Promotions
                WHERE points_required > 0 AND is_active = 1
                  AND (start_at IS NULL OR start_at <= SYSDATETIME())
                  AND (end_at IS NULL OR end_at > SYSDATETIME())
                  AND (remaining_quantity IS NULL OR remaining_quantity > 0)
                ORDER BY points_required ASC
                """, null, ct),
        }));

    private static Task<IResult> History(HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct) =>
        Run(logs, async () => Results.Ok(new
        {
            success = true,
            history = await db.QueryAsync<dynamic>("""
                SELECT transaction_id, points, transaction_type, reference_type, reference_id, description, created_at
                FROM dbo.LoyaltyTransactions WHERE customer_id = @customerId ORDER BY created_at DESC
                """, new { customerId = http.CurrentUser().UserId }, ct),
        }));

    private static Task<IResult> MyPromotions(string? status, HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct) =>
        Run(logs, async () =>
        {
            await using var connection = await db.OpenAsync(ct);
            var sql = VnClock.Rewrite("""
                SET NOCOUNT ON;
                UPDATE dbo.CustomerPromotions SET status = N'expired'
                WHERE customer_id = @customerId AND status = N'active' AND expires_at < SYSDATETIME();

                SELECT cp.customer_promotion_id, cp.promotion_id, cp.points_spent, cp.promo_code,
                       cp.status, cp.redeemed_at, cp.expires_at, cp.used_at, p.promotion_name,
                       p.description, p.discount_type, p.discount_value, p.min_order_value,
                       p.applicable_to, p.validity_duration_hours
                FROM dbo.CustomerPromotions cp JOIN dbo.Promotions p ON cp.promotion_id = p.promotion_id
                WHERE cp.customer_id = @customerId AND (@status IS NULL OR cp.status = @status)
                ORDER BY cp.redeemed_at DESC;
                """);
            var promotions = await connection.QueryAsync(new CommandDefinition(sql,
                new { customerId = http.CurrentUser().UserId, status = string.IsNullOrEmpty(status) ? null : status },
                cancellationToken: ct));
            return Results.Ok(new { success = true, promotions });
        });

    private static async Task<IResult> Run(ILoggerFactory logs, Func<Task<IResult>> action)
    {
        try { return await action(); }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(LoyaltyReadEndpoints)).LogError(e, "Loyalty read failed");
            return Failure("Internal server error.", 500);
        }
    }

    private static IResult Failure(string message, int status) =>
        Results.Json(new { success = false, message }, statusCode: status);

    private sealed record Points(int totalEarned, int totalRedeemed, int balance);
}
