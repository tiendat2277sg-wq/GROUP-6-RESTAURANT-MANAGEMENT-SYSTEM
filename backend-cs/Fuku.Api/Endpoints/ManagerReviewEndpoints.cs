using Fuku.Api.Auth;
using Fuku.Api.Data;

namespace Fuku.Api.Endpoints;

public static class ManagerReviewEndpoints
{
    public static void MapManagerReviews(this WebApplication app) =>
        app.MapGet("/api/reviews/manager", List)
            .RequireCors("native")
            .AddEndpointFilter(new AuthFilter())
            .AddEndpointFilter(async (context, next) =>
                context.HttpContext.CurrentUser().RoleId is 3 or 4 or 5
                    ? await next(context)
                    : Results.Json(new { success = false, message = "Forbidden: Requires Manager or Admin role" }, statusCode: 403));

    private static async Task<IResult> List(string? startDate, string? endDate, Db db, ILoggerFactory logs, CancellationToken ct)
    {
        const string visible = "WHERE cr.is_visible = 1";
        var filter = string.IsNullOrEmpty(startDate) || string.IsNullOrEmpty(endDate)
            ? visible
            : visible + " AND cr.created_at >= @startDate AND cr.created_at <= @endOfDay";
        var args = new { startDate, endOfDay = endDate + " 23:59:59" };
        try
        {
            var reviews = await db.QueryAsync<dynamic>($"""
                SELECT cr.review_id, cr.food_rating, cr.service_rating, cr.ambiance_rating,
                       cr.overall_rating, cr.comment, cr.created_at, cr.order_id,
                       COALESCE(ua.full_name, r.contact_name, N'Guest') AS customer_name
                FROM dbo.CustomerReviews cr
                LEFT JOIN dbo.UserAccounts ua ON cr.customer_id = ua.user_id
                LEFT JOIN dbo.Reservations r ON cr.reservation_id = r.reservation_id
                {filter}
                ORDER BY cr.created_at DESC
                """, args, ct);
            var metrics = (await db.QueryAsync<dynamic>($"""
                SELECT COUNT(*) AS total_reviews, AVG(CONVERT(FLOAT, food_rating)) AS avg_food,
                       AVG(CONVERT(FLOAT, service_rating)) AS avg_service,
                       AVG(CONVERT(FLOAT, ambiance_rating)) AS avg_ambiance,
                       AVG(CONVERT(FLOAT, overall_rating)) AS avg_overall
                FROM dbo.CustomerReviews cr
                {filter}
                """, args, ct)).Single();
            return Results.Ok(new { success = true, data = reviews, metrics });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ManagerReviewEndpoints)).LogError(e, "Failed to fetch reviews");
            return Results.Json(new { success = false, message = "Failed to fetch reviews" }, statusCode: 500);
        }
    }
}
