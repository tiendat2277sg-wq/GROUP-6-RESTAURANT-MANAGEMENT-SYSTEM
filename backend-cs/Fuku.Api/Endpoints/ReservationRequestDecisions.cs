using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Dapper;
using Fuku.Api.Auth;
using Fuku.Api.Data;

namespace Fuku.Api.Endpoints;

// Manager duyet / tu choi theo ma yeu cau (manager.routes.js b3a16c6):
//   POST  /api/manager/reservation-requests/:id/approve
//   POST  /api/manager/reservation-requests/:id/reject
//   PATCH /api/manager/reservations/:id/resolve-cancel
// Bat cung co ReservationNativeDecision. Khac Node (co chu y): xem README-decision.md.
public static partial class ReservationWriteEndpoints
{
    private sealed class QueueRequestRow
    {
        public long request_id { get; set; }
        public int reservation_id { get; set; }
        public string request_type { get; set; } = "";
        public string request_status { get; set; } = "";
        public bool requires_financial_approval { get; set; }
        public int? requested_table_id { get; set; }
        public DateTime? requested_start_at { get; set; }
        public DateTime? requested_end_at { get; set; }
        public int? requested_party_size { get; set; }
        public string? reason { get; set; }
        public decimal deposit_amount { get; set; }
        public string reservation_status { get; set; } = "";
        public DateTime reservation_start_at { get; set; }
        public DateTime reservation_end_at { get; set; }
        public int guest_count { get; set; }
    }

    private sealed class DecisionException(int status, string message, string? code = null) : Exception(message)
    {
        public int Status { get; } = status;
        public string? Code { get; } = code;
    }

    private static IResult DecisionFailure(DecisionException e) => e.Code is null
        ? Error(e.Message, e.Status)
        : Results.Json(new { success = false, code = e.Code, message = e.Message }, statusCode: e.Status);

    public static void MapReservationRequestDecisions(this WebApplication app)
    {
        var manager = app.MapGroup("/api/manager").RequireCors("native");
        manager.MapPost("/reservation-requests/{id}/approve",
                (string id, HttpContext http, Db db, RealtimeOutbox outbox, ILoggerFactory logs, CancellationToken ct) =>
                    ManagerApproveRequest(id, null, http, db, outbox, logs, ct))
            .AddEndpointFilter(new AuthFilter(3, 4));
        manager.MapPost("/reservation-requests/{id}/reject",
                (string id, HttpContext http, Db db, RealtimeOutbox outbox, ILoggerFactory logs, CancellationToken ct) =>
                    ManagerRejectRequest(id, null, http, db, outbox, logs, ct))
            .AddEndpointFilter(new AuthFilter(3, 4));
        manager.MapPatch("/reservations/{id}/resolve-cancel", ManagerResolveCancel)
            .AddEndpointFilter(new AuthFilter(3, 4));
    }

    private static async Task<JsonObject> ReadBody(HttpContext http, CancellationToken ct)
    {
        if (!http.Request.HasJsonContentType()) return new JsonObject();
        try { return await http.Request.ReadFromJsonAsync<JsonObject>(ct) ?? new JsonObject(); }
        catch (JsonException) { return new JsonObject(); }
    }

    private static Task<QueueRequestRow?> LoadRequest(Microsoft.Data.SqlClient.SqlConnection cn, System.Data.Common.DbTransaction tx,
        long requestId, CancellationToken ct) => cn.QuerySingleOrDefaultAsync<QueueRequestRow>(new CommandDefinition("""
            SELECT rcr.request_id, rcr.reservation_id, rcr.request_type, rcr.request_status, rcr.requires_financial_approval,
              rcr.requested_table_id, rcr.requested_start_at, rcr.requested_end_at, rcr.requested_party_size, rcr.reason,
              r.deposit_amount, r.reservation_status, r.reservation_start_at, r.reservation_end_at, r.guest_count
            FROM dbo.ReservationChangeRequests rcr WITH (UPDLOCK, ROWLOCK)
            JOIN dbo.Reservations r WITH (UPDLOCK, ROWLOCK) ON r.reservation_id = rcr.reservation_id
            WHERE rcr.request_id = @requestId
            """, new { requestId }, tx, cancellationToken: ct));

    private static bool Actionable(QueueRequestRow rcr) =>
        rcr.request_status == "PendingManagerApproval" || (rcr.request_status == "Pending" && rcr.requires_financial_approval);

    private static async Task<IResult> ManagerApproveRequest(string id, long? forcedId, HttpContext http, Db db,
        RealtimeOutbox outbox, ILoggerFactory logs, CancellationToken ct)
    {
        var log = logs.CreateLogger(nameof(ReservationWriteEndpoints));
        var requestId = forcedId ?? (long.TryParse(id, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed) ? parsed : 0);
        var body = await ReadBody(http, ct);
        var reason = body["reason"]?.ToString() ?? "";
        if (reason.Trim().Length == 0)
            return Results.Json(new { success = false, code = "REASON_REQUIRED", message = "A reason is required for Manager approval." }, statusCode: 400);
        var managerId = http.CurrentUser().UserId;
        try
        {
            await using var cn = await db.OpenAsync(ct);
            await using var tx = await cn.BeginTransactionAsync(ct);
            var rcr = requestId < 1 ? null : await LoadRequest(cn, tx, requestId, ct);
            if (rcr is null)
                return Results.Json(new { success = false, code = "NOT_FOUND", message = "Request not found." }, statusCode: 404);
            if (!Actionable(rcr))
                return Results.Json(new { success = false, code = "WRONG_STATE",
                    message = $"Request is in status '{rcr.request_status}', cannot approve." }, statusCode: 409);

            var reservationId = rcr.reservation_id;
            var changes = ParseChanges(rcr.reason);
            var cancellation = rcr.request_type.Equals("cancel", StringComparison.OrdinalIgnoreCase);
            JsonObject? refund = null;
            var sets = new List<string>();
            var p = new DynamicParameters();
            p.Add("managerId", managerId);
            p.Add("reservationId", reservationId);
            void Set(string column, object? value)
            {
                var name = "v" + sets.Count.ToString(CultureInfo.InvariantCulture);
                sets.Add($"{column} = @{name}");
                p.Add(name, value);
            }

            if (cancellation)
            {
                if (rcr.reservation_status is not ("Await Check-in" or "Confirmed" or "Reserved"))
                    throw new DecisionException(409, "Only a reservation awaiting check-in can be cancelled here.");
                await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
                    UPDATE dbo.Reservations SET reservation_status = N'Cancelled', cancelled_at = SYSDATETIME(),
                      cancel_reason = @cancelReason, updated_at = SYSDATETIME() WHERE reservation_id = @reservationId;
                    UPDATE dbo.RestaurantTables SET table_status = N'Available', updated_at = SYSDATETIME()
                    WHERE table_status = N'Reserved' AND table_id IN (SELECT table_id FROM dbo.ReservationTables WHERE reservation_id = @reservationId);
                    """), new { reservationId, cancelReason = "Manager approved cancellation: " + reason }, tx, cancellationToken: ct));
                var queued = await QueueDepositRefund(cn, tx, reservationId, requestId, managerId, body["refund_amount"],
                    rcr.deposit_amount, ct);
                if (queued.Error is not null) throw new DecisionException(400, queued.Error);
                refund = queued.Refund;
            }
            else
            {
                // Duong nay cua Node khong ghi nhan thanh toan bo sung: yeu cau co upgrade_payment phai di qua resolve-edit.
                if (changes["upgrade_payment"] is not null)
                    throw new DecisionException(409, "This request carries an upgrade payment. Approve it from the reservation edit screen.", "USE_RESOLVE_EDIT");
                var current = (await cn.QueryAsync<int>(new CommandDefinition(
                    "SELECT table_id FROM dbo.ReservationTables WHERE reservation_id=@reservationId ORDER BY table_id",
                    new { reservationId }, tx, cancellationToken: ct))).ToArray();
                var tableChange = rcr.request_type == "TableChange" && rcr.requested_table_id is not null;
                var finalIds = tableChange ? new[] { rcr.requested_table_id!.Value } : current;
                // Kiem tra lai (Node khong kiem tra o duong nay): Omakase, suc chua, ban dich con trong.
                var policy = await CheckSeatingPolicy(cn, tx, reservationId, current, finalIds, tableChange, null, ct);
                if (policy is not null) return policy;
                if (finalIds.Length > 0 && (tableChange || rcr.requested_start_at is not null || rcr.requested_end_at is not null
                    || rcr.requested_party_size is not null))
                {
                    var seats = await LoadSeats(cn, tx, finalIds, ct);
                    if (!await TargetTablesAvailable(cn, tx, reservationId, finalIds, rcr.requested_party_size ?? rcr.guest_count,
                            rcr.requested_start_at ?? rcr.reservation_start_at, rcr.requested_end_at ?? rcr.reservation_end_at, seats, ct))
                        return Results.Json(new { success = false, code = "SLOT_CONFLICT",
                            message = "The requested tables are no longer available for this party at that time." }, statusCode: 409);
                }
                if (tableChange)
                {
                    await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
                        UPDATE dbo.RestaurantTables SET table_status = N'Available', updated_at = SYSDATETIME()
                        WHERE table_id IN (SELECT table_id FROM dbo.ReservationTables WHERE reservation_id = @reservationId)
                          AND table_status = N'Reserved';
                        DELETE FROM dbo.ReservationTables WHERE reservation_id = @reservationId;
                        INSERT INTO dbo.ReservationTables (reservation_id, table_id, assigned_by_staff_id, assigned_at)
                        VALUES (@reservationId, @tableId, @managerId, SYSDATETIME());
                        UPDATE dbo.RestaurantTables SET table_status = N'Reserved', updated_at = SYSDATETIME()
                        WHERE table_id = @tableId AND table_status NOT IN (N'Occupied', N'Cleaning', N'Inactive');
                        """), new { reservationId, tableId = rcr.requested_table_id, managerId }, tx, cancellationToken: ct));
                }
                else
                {
                    if (rcr.requested_start_at is not null) Set("reservation_start_at", rcr.requested_start_at.Value);
                    if (rcr.requested_end_at is not null) Set("reservation_end_at", rcr.requested_end_at.Value);
                    if (rcr.requested_party_size is not null) Set("guest_count", rcr.requested_party_size.Value);
                }
                if (rcr.reservation_status is "Confirmed" or "Reserved" or "Pending Request")
                    sets.Add("reservation_status = N'Await Check-in'");
            }

            sets.Add("pending_changes_json = NULL");
            sets.Add("request_type = NULL");
            sets.Add("resolved_at = SYSDATETIME()");
            sets.Add("resolved_by = @managerId");
            sets.Add("updated_at = SYSDATETIME()");
            await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite(
                $"UPDATE dbo.Reservations SET {string.Join(", ", sets)} WHERE reservation_id = @reservationId"),
                p, tx, cancellationToken: ct));
            await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
                UPDATE dbo.ReservationChangeRequests SET request_status = N'ManagerApproved', resolved_by_manager_id = @managerId,
                  manager_reason = @reason, resolved_at = SYSDATETIME() WHERE request_id = @requestId;
                INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, old_value_json, new_value_json, ip_address, created_at)
                VALUES (@managerId, N'MANAGER_APPROVED_CHANGE_REQUEST', N'ReservationChangeRequests', @requestId, NULL, @json, @ip, SYSDATETIME());
                """), new
            {
                managerId, reason, requestId,
                json = JsonSerializer.Serialize(new { rcr.request_type, reason, refund }),
                ip = http.Connection.RemoteIpAddress?.ToString()
            }, tx, cancellationToken: ct));
            var outboxId = await EnqueueResolved(outbox, cn, tx, reservationId, requestId, "manager", "confirm", reason, "request", cancellation, ct);
            await tx.CommitAsync(ct);
            if (outboxId is not null) await outbox.TryDeliver(outboxId.Value);
            return Results.Json(new { success = true, message = "Change request approved.", refund });
        }
        catch (DecisionException e) { return DecisionFailure(e); }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            log.LogError(e, "Manager approve request failed");
            return Error("Could not approve change request.", 500);
        }
    }

    private static async Task<IResult> ManagerRejectRequest(string id, long? forcedId, HttpContext http, Db db,
        RealtimeOutbox outbox, ILoggerFactory logs, CancellationToken ct)
    {
        var log = logs.CreateLogger(nameof(ReservationWriteEndpoints));
        var requestId = forcedId ?? (long.TryParse(id, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed) ? parsed : 0);
        var body = await ReadBody(http, ct);
        var reason = body["reason"]?.ToString() ?? "";
        if (reason.Trim().Length == 0)
            return Results.Json(new { success = false, code = "REASON_REQUIRED", message = "A reason is required for Manager rejection." }, statusCode: 400);
        var managerId = http.CurrentUser().UserId;
        try
        {
            await using var cn = await db.OpenAsync(ct);
            await using var tx = await cn.BeginTransactionAsync(ct);
            var rcr = requestId < 1 ? null : await LoadRequest(cn, tx, requestId, ct);
            if (rcr is null)
                return Results.Json(new { success = false, code = "NOT_FOUND", message = "Request not found." }, statusCode: 404);
            if (!Actionable(rcr))
                return Results.Json(new { success = false, code = "WRONG_STATE",
                    message = $"Request is in status '{rcr.request_status}', cannot reject." }, statusCode: 409);
            var reservationId = rcr.reservation_id;
            var refund = await QueueRejectedUpgradeRefund(cn, tx, reservationId, requestId, managerId, ct);
            await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
                UPDATE dbo.Reservations SET pending_changes_json = NULL, request_type = NULL, rejected_at = SYSDATETIME(),
                  rejected_by = @managerId, updated_at = SYSDATETIME() WHERE reservation_id = @reservationId;
                UPDATE dbo.ReservationChangeRequests SET request_status = N'ManagerRejected', resolved_by_manager_id = @managerId,
                  manager_reason = @reason, resolved_at = SYSDATETIME() WHERE request_id = @requestId;
                INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, old_value_json, new_value_json, ip_address, created_at)
                VALUES (@managerId, N'MANAGER_REJECTED_CHANGE_REQUEST', N'ReservationChangeRequests', @requestId, NULL, @json, @ip, SYSDATETIME());
                """), new
            {
                managerId, reservationId, reason, requestId,
                json = JsonSerializer.Serialize(new { rcr.request_type, reason, refund }),
                ip = http.Connection.RemoteIpAddress?.ToString()
            }, tx, cancellationToken: ct));
            var outboxId = await EnqueueResolved(outbox, cn, tx, reservationId, requestId, "manager", "reject", reason, "request", false, ct);
            await tx.CommitAsync(ct);
            if (outboxId is not null) await outbox.TryDeliver(outboxId.Value);
            return Results.Json(new { success = true, message = "Change request rejected.", refund });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            log.LogError(e, "Manager reject request failed");
            return Error("Could not reject change request.", 500);
        }
    }

    private static async Task<IResult> ManagerResolveCancel(string id, HttpContext http, Db db, RealtimeOutbox outbox,
        ILoggerFactory logs, CancellationToken ct)
    {
        var body = await ReadBody(http, ct);
        var decision = body["decision"]?.ToString();
        if (!int.TryParse(id, NumberStyles.None, CultureInfo.InvariantCulture, out var reservationId) || reservationId < 1
            || decision is not ("process" or "reject"))
            return Error("Invalid cancellation decision.", 400);
        var requestId = (await db.QueryAsync<long>("""
            SELECT TOP 1 request_id FROM dbo.ReservationChangeRequests
            WHERE reservation_id=@reservationId AND LOWER(request_type)=N'cancel' AND request_status IN (N'Pending',N'PendingManagerApproval')
            ORDER BY request_id DESC
            """, new { reservationId }, ct)).FirstOrDefault();
        if (requestId == 0) return Error("No pending cancellation request.", 409);
        // Node gan lai body.reason mac dinh roi goi thang ham approve/reject.
        var text = (body["reason"]?.ToString() ?? "").Trim();
        if (text.Length == 0) text = decision == "process" ? "Cancellation approved" : "Cancellation declined";
        http.Request.Body = new MemoryStream(JsonSerializer.SerializeToUtf8Bytes(new { reason = text, refund_amount = body["refund_amount"] }));
        http.Request.ContentType = "application/json";
        return decision == "process"
            ? await ManagerApproveRequest("", requestId, http, db, outbox, logs, ct)
            : await ManagerRejectRequest("", requestId, http, db, outbox, logs, ct);
    }
}
