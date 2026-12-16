using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Dapper;
using Fuku.Api.Auth;
using Fuku.Api.Data;
using Microsoft.Data.SqlClient;

namespace Fuku.Api.Endpoints;

public static partial class ReservationWriteEndpoints
{
    public static void MapReservationWrites(this WebApplication app)
    {
        var routes = app.MapGroup("/api/reservations").RequireCors("native");
        routes.MapPost("/{id}/review", Review)
            .AddEndpointFilter(async (context, next) =>
                string.IsNullOrEmpty(context.HttpContext.Request.Headers.Authorization)
                    ? Error("Authentication required.", 401)
                    : await next(context))
            .AddEndpointFilter(new AuthFilter());
        routes.MapPatch("/{id}/abort-payment", AbortPayment);
        if (app.Configuration.GetValue<bool>("ReservationNativeRequestEdit"))
        {
            routes.MapPost("/{id}/request-edit", RequestEdit)
                .AddEndpointFilter(async (context, next) =>
                    string.IsNullOrEmpty(context.HttpContext.Request.Headers.Authorization)
                        ? Error("Authentication required.", 401)
                        : await next(context))
                .AddEndpointFilter(new AuthFilter());
            routes.MapPost("/{id}/verify-upgrade", VerifyEditUpgrade)
                .AddEndpointFilter(async (context, next) =>
                    string.IsNullOrEmpty(context.HttpContext.Request.Headers.Authorization)
                        ? Error("Authentication required.", 401)
                        : await next(context))
                .AddEndpointFilter(new AuthFilter());
        }
        routes.MapPost("/{id}/preorder", SavePreorder)
            .AddEndpointFilter(async (context, next) =>
                string.IsNullOrEmpty(context.HttpContext.Request.Headers.Authorization)
                    ? Error("Authentication required.", 401)
                    : await next(context))
            .AddEndpointFilter(new AuthFilter());
        routes.MapPost("/{id}/upgrade-quote", QuoteUpgrade)
            .AddEndpointFilter(async (context, next) =>
                string.IsNullOrEmpty(context.HttpContext.Request.Headers.Authorization)
                    ? Error("Authentication required.", 401)
                    : await next(context))
            .AddEndpointFilter(new AuthFilter());
    }

    private static async Task<IResult> Review(string id, JsonElement body, HttpContext http, Db db,
        ILoggerFactory logs, CancellationToken ct)
    {
        if (!int.TryParse(id, out var reservationId) || reservationId <= 0 ||
            !byte.TryParse(Field(body, "rating"), NumberStyles.None, CultureInfo.InvariantCulture, out var rating) ||
            rating is < 1 or > 5)
            return Error("Invalid input", 400);

        try
        {
            await using var cn = await db.OpenAsync(ct);
            var added = await cn.ExecuteScalarAsync<int>(new CommandDefinition(VnClock.Rewrite("""
                INSERT dbo.CustomerReviews(customer_id,reservation_id,order_id,food_rating,service_rating,ambiance_rating,
                    comment,is_visible,created_at)
                SELECT r.customer_id,r.reservation_id,o.order_id,@rating,@rating,@rating,@notes,1,SYSDATETIME()
                FROM dbo.Reservations r
                OUTER APPLY (SELECT TOP (1) order_id FROM dbo.Orders WHERE reservation_id=r.reservation_id
                    ORDER BY created_at DESC) o
                WHERE r.reservation_id=@reservationId AND r.customer_id=@userId;
                SELECT @@ROWCOUNT;
                """), new { reservationId, userId = http.CurrentUser().UserId, rating, notes = Field(body, "notes") ?? "" },
                cancellationToken: ct));
            return added == 0 ? Error("Reservation not found", 404)
                : Results.Ok(new { success = true, message = "Review submitted successfully" });
        }
        catch (SqlException e) when (e.Number is 2601 or 2627)
        {
            return Error("Review already submitted.", 409);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ReservationWriteEndpoints)).LogError(e, "Reservation review failed");
            return Error("Internal server error.", 500);
        }
    }

    private static async Task<IResult> AbortPayment(string id, HttpContext http, Db db, SessionService sessions,
        ILoggerFactory logs, CancellationToken ct)
    {
        SessionUser? actor = null;
        var header = http.Request.Headers.Authorization.ToString();
        if (header.Length > 0)
        {
            try
            {
                actor = await sessions.VerifyAsync(header.StartsWith("Bearer ", StringComparison.Ordinal) ? header[7..] : header, ct: ct);
            }
            catch (AuthException e) { return Results.Json(new { error = e.Message, code = e.Code }, statusCode: e.Status); }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                return Results.Json(new { error = "Cannot verify account." }, statusCode: 503);
            }
        }

        if (!int.TryParse(id, out var reservationId) || reservationId <= 0) return Error("Invalid reservation ID", 400);

        try
        {
            var provided = http.Request.Headers["X-Reservation-Token"].FirstOrDefault();
            if (provided is null && http.Request.HasJsonContentType())
            {
                var body = await http.Request.ReadFromJsonAsync<JsonElement>(ct);
                if (body.ValueKind == JsonValueKind.Object && body.TryGetProperty("accessToken", out var value)
                    && value.ValueKind == JsonValueKind.String) provided = value.GetString();
            }
            await using var cn = await db.OpenAsync(ct);
            await using var tx = await cn.BeginTransactionAsync(ct);
            var booking = await cn.QuerySingleOrDefaultAsync<PaymentBooking>(new CommandDefinition("""
                SELECT reservation_status, customer_id, payos_access_token
                FROM dbo.Reservations WITH (UPDLOCK, ROWLOCK) WHERE reservation_id=@reservationId
                """, new { reservationId }, tx, cancellationToken: ct));
            if (booking is null || !(actor?.RoleId is 2 or 3 or 4 ||
                (actor is not null && actor.UserId == booking.customer_id) || MatchingToken(provided, booking.payos_access_token)))
                return Error("Reservation not found or unauthorized", 404);
            if (booking.reservation_status != "Awaiting Deposit")
                return Error("Only 'Awaiting Deposit' reservations can be aborted.", 400);

            await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
                UPDATE dbo.Reservations SET reservation_status=N'Cancelled', cancel_reason=N'Aborted by customer during checkout',
                    cancelled_at=SYSDATETIME(), updated_at=SYSDATETIME()
                WHERE reservation_id=@reservationId;

                UPDATE cp SET status=CASE WHEN cp.expires_at <= SYSDATETIME() THEN N'expired' ELSE N'active' END,
                    used_at=NULL, used_in_reservation_id=NULL
                FROM dbo.CustomerPromotions cp JOIN dbo.Reservations r ON r.reservation_id=cp.used_in_reservation_id
                WHERE cp.status=N'used' AND cp.used_in_order_id IS NULL AND r.reservation_status=N'Cancelled'
                    AND r.reservation_id=@reservationId AND NOT EXISTS (
                        SELECT 1 FROM dbo.Payments p WHERE p.reservation_id=r.reservation_id AND p.order_id IS NULL
                          AND p.payment_status=N'Completed' AND p.amount_paid > 0
                    );
                INSERT dbo.AuditLogs(action_name,target_table,target_id,new_value_json,created_at)
                VALUES('PAYMENT_CANCELLED - Created by: Customer - Manual Abort','Reservations',@reservationId,
                    '{"reservation_status":"Cancelled"}',SYSDATETIME());
                INSERT dbo.ReservationTimelines(reservation_id,event_type,performed_by,notes,created_at)
                VALUES(@reservationId,'PAYMENT_FAILED',NULL,'Aborted by customer during checkout',SYSDATETIME());
                """), new { reservationId }, tx, cancellationToken: ct));
            await tx.CommitAsync(ct);
            return Results.Ok(new { success = true, message = "Payment aborted successfully." });
        }
        catch (JsonException) { return Error("Invalid JSON body.", 400); }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ReservationWriteEndpoints)).LogError(e, "Abort reservation payment failed");
            return Error("Internal server error.", 500);
        }
    }

    private static string? Field(JsonElement body, string key) =>
        body.ValueKind == JsonValueKind.Object && body.TryGetProperty(key, out var value)
        && value.ValueKind is JsonValueKind.String or JsonValueKind.Number ? value.ToString() : null;

    private static bool MatchingToken(string? provided, string? expected) =>
        IsToken(provided) && IsToken(expected) &&
        CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(provided!), Encoding.ASCII.GetBytes(expected!));

    private static bool IsToken(string? value) =>
        value?.Length == 64 && value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static IResult Error(string message, int status) => Results.Json(new { success = false, message }, statusCode: status);
    private sealed record PaymentBooking(string reservation_status, int? customer_id, string? payos_access_token);
}
