using Fuku.Api.Auth;
using Fuku.Api.Data;
using Dapper;

namespace Fuku.Api.Endpoints;

public static class NotificationEndpoints
{
    private const string Columns = "notification_id, user_id, notification_type, title, message_body, is_read, sent_at";

    public static void MapNotifications(this WebApplication app)
    {
        var routes = app.MapGroup("/api/notifications").RequireCors("native")
            .AddEndpointFilter(async (context, next) =>
                string.IsNullOrEmpty(context.HttpContext.Request.Headers.Authorization)
                    ? Failure("Authentication required.", 401)
                    : await next(context))
            .AddEndpointFilter(new AuthFilter());
        routes.MapGet("", List);
        routes.MapPatch("/read-all", MarkAll);
        routes.MapPatch("/{id}/read", MarkOne);
        routes.MapDelete("/clear-all", Clear);
        routes.MapDelete("", Clear);
        routes.MapDelete("/{id}", Delete);
    }

    private static Task<IResult> List(string? limit, HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct)
    {
        var pageSize = int.TryParse(limit, out var parsed) && parsed != 0 ? Math.Clamp(parsed, 1, 100) : 50;
        var userId = http.CurrentUser().UserId;
        return Run(logs, "Could not load notifications.", async () =>
        {
            var items = await db.QueryAsync<dynamic>($"""
                SELECT TOP (@pageSize) {Columns} FROM dbo.Notifications
                WHERE user_id = @userId ORDER BY sent_at DESC, notification_id DESC
                """, new { userId, pageSize }, ct);
            var counts = (await db.QueryAsync<Counts>("""
                SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END), 0) AS unread
                FROM dbo.Notifications WHERE user_id = @userId
                """, new { userId }, ct)).Single();
            return Ok(new { items, counts.total, counts.unread });
        });
    }

    private static Task<IResult> MarkAll(HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct) =>
        Run(logs, "Could not mark all notifications as read.", async () =>
            Ok(new { updated = await Change(db, "UPDATE dbo.Notifications SET is_read = 1 WHERE user_id = @userId AND is_read = 0", new { userId = http.CurrentUser().UserId }, ct) }));

    private static Task<IResult> Clear(HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct) =>
        Run(logs, "Could not clear all notifications.", async () =>
            Ok(new { deleted = await Change(db, "DELETE FROM dbo.Notifications WHERE user_id = @userId", new { userId = http.CurrentUser().UserId }, ct) }));

    private static Task<IResult> MarkOne(string id, HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct) =>
        ForId(id, logs, "Could not update notification.", async notificationId =>
        {
            var rows = await db.QueryAsync<dynamic>("""
                DECLARE @changed TABLE (
                    notification_id int, user_id int, notification_type nvarchar(40), title nvarchar(200),
                    message_body nvarchar(2000), is_read bit, sent_at datetime2(0)
                );
                UPDATE dbo.Notifications SET is_read = 1
                OUTPUT inserted.notification_id, inserted.user_id, inserted.notification_type, inserted.title,
                       inserted.message_body, inserted.is_read, inserted.sent_at INTO @changed
                WHERE notification_id = @notificationId AND user_id = @userId;
                SELECT notification_id, user_id, notification_type, title, message_body, is_read, sent_at FROM @changed;
                """, new { notificationId, userId = http.CurrentUser().UserId }, ct);
            return rows.Count == 0 ? Failure("Notification not found.", 404) : Ok(rows[0]);
        });

    private static Task<IResult> Delete(string id, HttpContext http, Db db, ILoggerFactory logs, CancellationToken ct) =>
        ForId(id, logs, "Could not delete notification.", async notificationId =>
        {
            var deleted = await Change(db, "DELETE FROM dbo.Notifications WHERE notification_id = @notificationId AND user_id = @userId", new { notificationId, userId = http.CurrentUser().UserId }, ct);
            return deleted == 0 ? Failure("Notification not found.", 404) : Ok(null);
        });

    private static async Task<int> Change(Db db, string sql, object args, CancellationToken ct)
    {
        await using var connection = await db.OpenAsync(ct);
        return await connection.ExecuteAsync(new CommandDefinition(VnClock.Rewrite(sql), args, cancellationToken: ct));
    }

    private static Task<IResult> ForId(string id, ILoggerFactory logs, string message, Func<int, Task<IResult>> operation) =>
        int.TryParse(id, out var value) && value > 0
            ? Run(logs, message, () => operation(value))
            : Task.FromResult(Failure("Invalid notification id.", 400));

    private static async Task<IResult> Run(ILoggerFactory logs, string message, Func<Task<IResult>> operation)
    {
        try { return await operation(); }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(NotificationEndpoints)).LogError(e, "{Failure}", message);
            return Failure(message, 500);
        }
    }

    private static IResult Ok(object? data) => Results.Ok(new { success = true, data });
    private static IResult Failure(string message, int status) => Results.Json(new { success = false, message }, statusCode: status);
    private sealed record Counts(int total, int unread);
}
