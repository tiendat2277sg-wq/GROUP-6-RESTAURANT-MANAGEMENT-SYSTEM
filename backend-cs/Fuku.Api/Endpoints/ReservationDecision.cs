using System.Globalization;
using System.Data.Common;
using System.Text.Json;
using System.Text.Json.Nodes;
using Dapper;
using Fuku.Api.Auth;
using Fuku.Api.Data;
using Microsoft.Data.SqlClient;

namespace Fuku.Api.Endpoints;

// Duyet / tu choi yeu cau sua dat ban (Staff + Manager). Port tu Node b3a16c6:
//   POST /api/staff/reservation-requests/:id/resolve        (staff.js resolveStaffChangeRequest)
//   POST /api/staff/reservations/:id/resolve-change         (cung ham, tim theo reservation)
//   POST /api/manager/reservations/:id/resolve-edit         (managerReservationController.resolveEditRequest)
// Chi bat khi ReservationNativeDecision=true (mac dinh TAT, request di qua YARP sang Node).
// Email + su kien realtime van do Node gui qua cau noi /internal/reservations/edit-resolved, nhung di qua outbox (RealtimeOutbox) de gui lai khi loi.
public static partial class ReservationWriteEndpoints
{
    private sealed class DecisionRow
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
        public int? requested_by_customer_id { get; set; }
        public string reservation_status { get; set; } = "";
        public DateTime reservation_start_at { get; set; }
        public DateTime reservation_end_at { get; set; }
        public int guest_count { get; set; }
    }

    private sealed class ManagerBooking
    {
        public string reservation_status { get; set; } = "";
        public int has_pending_request { get; set; }
        public string? request_type { get; set; }
        public string? pending_changes_json { get; set; }
        public DateTime reservation_start_at { get; set; }
        public DateTime reservation_end_at { get; set; }
        public int guest_count { get; set; }
    }

    private sealed class SeatRow
    {
        public int table_id { get; set; }
        public int capacity { get; set; }
        public int area_id { get; set; }
        public string? area_name { get; set; }
    }

    private sealed class DishPolicyRow
    {
        public int dish_id { get; set; }
        public string? dish_name { get; set; }
        public string? category_name { get; set; }
    }

    private sealed class RefundIntent
    {
        public long edit_request_id { get; set; }
        public decimal amount { get; set; }
    }

    private sealed record DecisionQuote(decimal PreviousPaid, decimal Required, decimal UpgradeAmount, decimal Remaining);

    public static void MapReservationDecisions(this WebApplication app)
    {
        var staff = app.MapGroup("/api/staff").RequireCors("native");
        staff.MapPost("/reservation-requests/{id}/resolve",
                (string id, HttpContext http, Db db, RealtimeOutbox outbox, ILoggerFactory logs, CancellationToken ct) =>
                    StaffDecision(id, false, http, db, outbox, logs, ct))
            .AddEndpointFilter(new AuthFilter(2, 3, 4));
        staff.MapPost("/reservations/{id}/resolve-change",
                (string id, HttpContext http, Db db, RealtimeOutbox outbox, ILoggerFactory logs, CancellationToken ct) =>
                    StaffDecision(id, true, http, db, outbox, logs, ct))
            .AddEndpointFilter(new AuthFilter(2, 3, 4));
        app.MapPost("/api/manager/reservations/{id}/resolve-edit", ManagerResolveEdit)
            .RequireCors("native")
            .AddEndpointFilter(new AuthFilter(3, 4));
    }

    // ---------------------------------------------------------------- helpers

    private static double Truthy(params JsonNode?[] nodes)
    {
        foreach (var node in nodes)
            if (node is not null && double.TryParse(node.ToString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var v)
                && double.IsFinite(v) && v != 0) return v;
        return 0;
    }

    private static JsonObject ParseChanges(string? reasonJson)
    {
        try { return (JsonNode.Parse(reasonJson ?? "") as JsonObject)?["changes"] as JsonObject ?? new JsonObject(); }
        catch (JsonException) { return new JsonObject(); }
    }

    private static string PolicyMessage(string code) => code switch
    {
        "OMAKASE_ONLY_AT_OMAKASE_AREA" => "Omakase sets can only be ordered at tables in the Omakase Area.",
        "OMAKASE_AREA_RESTRICTED" => "At an Omakase counter, orders are limited to Omakase sets, drinks and desserts.",
        "OMAKASE_NO_TRANSFER" => "A reservation cannot be moved between the Omakase Area and other areas.",
        "OMAKASE_NO_MIXED_AREAS" => "Omakase Area tables cannot be combined with tables from other areas.",
        _ => "This item is not available for the selected table."
    };

    private static IResult PolicyResult(string code, string? dish)
    {
        var body = new Dictionary<string, object?> { ["success"] = false, ["code"] = code, ["message"] = PolicyMessage(code) };
        if (!string.IsNullOrEmpty(dish)) body["dish"] = dish;
        return Results.Json(body, statusCode: 400);
    }

    private static async Task<(bool Omakase, bool Mixed, bool Known)> SeatKindOf(
        SqlConnection cn, DbTransaction tx, int[] ids, CancellationToken ct)
    {
        var list = ids.Where(i => i > 0).Distinct().ToArray();
        if (list.Length == 0) return (false, false, false);
        var areas = (await cn.QueryAsync<string?>(new CommandDefinition("""
            SELECT a.area_name FROM dbo.RestaurantTables t
            LEFT JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id WHERE t.table_id IN @list
            """, new { list }, tx, cancellationToken: ct))).ToList();
        if (areas.Count == 0) return (false, false, false);
        var flags = areas.Select(Omakase).ToList();
        var all = flags.All(f => f);
        return (all, !all && flags.Any(f => f), true);
    }

    // Omakase seating policy (areaDishPolicy.js). items = mang yeu cau hoac null -> lay mon dang dat.
    private static async Task<IResult?> CheckSeatingPolicy(SqlConnection cn, DbTransaction tx, int reservationId,
        int[] currentTables, int[] finalTables, bool tableChange, JsonNode? requestedItems, CancellationToken ct)
    {
        if (tableChange)
        {
            var before = await SeatKindOf(cn, tx, currentTables, ct);
            var after = await SeatKindOf(cn, tx, finalTables, ct);
            if (after.Mixed) return PolicyResult("OMAKASE_NO_MIXED_AREAS", null);
            if (before.Known && after.Known && before.Omakase != after.Omakase) return PolicyResult("OMAKASE_NO_TRANSFER", null);
        }
        var seating = await SeatKindOf(cn, tx, finalTables, ct);
        if (seating.Mixed) return PolicyResult("OMAKASE_NO_MIXED_AREAS", null);

        int[] dishIds;
        if (requestedItems is JsonArray array)
            dishIds = array.Select(item => item is JsonObject o
                ? PositiveId(o["dish_id"] ?? o["menu_item_id"] ?? o["dishId"] ?? o["id"]) : PositiveId(item))
                .Where(i => i > 0).Distinct().ToArray();
        else
            dishIds = (await cn.QueryAsync<int>(new CommandDefinition(
                "SELECT dish_id FROM dbo.PreorderItems WHERE reservation_id=@reservationId",
                new { reservationId }, tx, cancellationToken: ct))).Distinct().ToArray();
        if (dishIds.Length == 0) return null;

        var dishes = await cn.QueryAsync<DishPolicyRow>(new CommandDefinition("""
            SELECT d.dish_id, d.dish_name, c.category_name FROM dbo.Dishes d
            LEFT JOIN dbo.MenuCategories c ON c.category_id = d.category_id WHERE d.dish_id IN @dishIds
            """, new { dishIds }, tx, cancellationToken: ct));
        foreach (var dish in dishes)
        {
            var set = Omakase(dish.dish_name) || Omakase(dish.category_name);
            string? code;
            if (seating.Omakase)
            {
                var drinkOrDessert = (dish.dish_name ?? "").Contains("surcharge", StringComparison.OrdinalIgnoreCase)
                    || DrinksAndDesserts.IsMatch(dish.category_name ?? "");
                code = drinkOrDessert || set ? null : "OMAKASE_AREA_RESTRICTED";
            }
            else code = set ? "OMAKASE_ONLY_AT_OMAKASE_AREA" : null;
            if (code is not null) return PolicyResult(code, dish.dish_name);
        }
        return null;
    }

    private static async Task<bool> TargetTablesAvailable(SqlConnection cn, DbTransaction tx, int reservationId,
        int[] tableIds, int guests, DateTime start, DateTime end, List<SeatRow> seats, CancellationToken ct)
    {
        if (tableIds.Any(i => i < 1 || i > short.MaxValue)) return false;
        var capacity = seats.Sum(s => s.capacity);
        if (seats.Count != tableIds.Length || capacity < guests) return false;
        if (seats.Any(s => Omakase(s.area_name)) && tableIds.Length != guests) return false;
        return await ReservationHold.CanHoldTables(tx, tableIds.Select(i => (short)i).ToArray(), start, end, 15, reservationId, ct);
    }

    private static async Task<List<SeatRow>> LoadSeats(SqlConnection cn, DbTransaction tx, int[] ids, CancellationToken ct) =>
        (await cn.QueryAsync<SeatRow>(new CommandDefinition("""
            SELECT t.table_id, t.capacity, t.area_id, a.area_name FROM dbo.RestaurantTables t
            JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
            WHERE a.is_active = 1 AND t.table_id IN @ids ORDER BY t.table_id
            """, new { ids }, tx, cancellationToken: ct))).ToList();

    // customerPaymentIntents.priceUpgrade (khong kiem tra chu so huu: nguoi duyet la nhan vien).
    private static async Task<(DecisionQuote? Quote, string? Error)> PriceDecision(SqlConnection cn, DbTransaction tx,
        int reservationId, JsonObject changes, CancellationToken ct)
    {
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
            WHERE r.reservation_id=@reservationId
            """, new { reservationId }, tx, cancellationToken: ct));
        if (booking is null) return (null, "Reservation not found.");
        var guests = changes["guest_count"] is null ? booking.guest_count : PositiveId(changes["guest_count"]);
        if (guests < 1) return (null, "Invalid guest count.");
        var tableIds = changes["table_ids"] as JsonArray;
        if (changes["table_ids"] is not null && (tableIds is null || tableIds.Count == 0)) return (null, "Select a target table.");
        var tableId = tableIds is not null ? PositiveId(tableIds[0]) : booking.table_id ?? 0;
        var areaId = changes["area_id"] is { } area ? PositiveId(area) : booking.preferred_area_id ?? 0;
        var name = "Standard Area";
        if (tableId > 0)
        {
            var table = await cn.QuerySingleOrDefaultAsync<UpgradeTable>(new CommandDefinition("""
                SELECT t.capacity,a.area_name,t.area_id FROM dbo.RestaurantTables t
                JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id WHERE t.table_id=@tableId
                """, new { tableId }, tx, cancellationToken: ct));
            if (table is null || (changes["area_id"] is not null && areaId != table.area_id)) return (null, "Invalid table or area.");
            name = table.area_name;
        }
        else if (areaId > 0)
        {
            var areaName = await cn.QuerySingleOrDefaultAsync<string>(new CommandDefinition(
                "SELECT area_name FROM dbo.RestaurantAreas WHERE area_id=@areaId", new { areaId }, tx, cancellationToken: ct));
            if (areaName is null) return (null, "Invalid area.");
            name = areaName;
        }
        var total = booking.preorder_total;
        if (changes.ContainsKey("preorder_items"))
        {
            if (changes["preorder_items"] is not JsonArray items || items.Count > 100) return (null, "Invalid preorder list.");
            total = 0;
            foreach (var entry in items)
            {
                var item = entry as JsonObject;
                var dishId = PositiveId(item?["dish_id"]);
                var quantity = PositiveId(item?["quantity"]);
                if (dishId == 0 || quantity is 0 or > short.MaxValue) return (null, "Choose a menu item and a valid quantity.");
                var price = await cn.QuerySingleOrDefaultAsync<decimal?>(new CommandDefinition(
                    "SELECT price FROM dbo.Dishes WHERE dish_id=@dishId AND is_available=1", new { dishId }, tx, cancellationToken: ct));
                if (price is null) return (null, "Dish unavailable.");
                total += quantity * price.Value;
            }
        }
        var originalCount = Math.Max(1, booking.table_count);
        var tableCount = tableIds?.Count ?? originalCount;
        var tableDeposit = (decimal)AreaDeposit(name) * tableCount;
        var originalFees = (decimal)AreaDeposit(booking.original_area_name) * originalCount;
        var discount = Math.Max(0, booking.preorder_total - (booking.deposit_amount + booking.final_total - originalFees));
        var food = Math.Max(0, total - discount);
        var required = tableDeposit + decimal.Round(food * 0.3m, 0, MidpointRounding.AwayFromZero);
        var collected = Math.Max(required, booking.paid);
        return (new DecisionQuote(booking.paid, required, Math.Max(0, required - booking.paid),
            Math.Max(0, tableDeposit + food - collected)), null);
    }

    private static async Task<JsonObject> InsertPendingRefund(SqlConnection cn, DbTransaction tx, int reservationId,
        long managerId, decimal amount, string pendingRef, CancellationToken ct)
    {
        var paymentId = await cn.ExecuteScalarAsync<int>(new CommandDefinition("""
            DECLARE @Queued TABLE(payment_id int);
            INSERT @Queued SELECT payment_id FROM dbo.Payments WITH (UPDLOCK,HOLDLOCK) WHERE transaction_ref=@pendingRef;
            IF NOT EXISTS (SELECT 1 FROM @Queued)
            BEGIN
              IF NOT EXISTS (SELECT 1 FROM dbo.PaymentMethods WITH (UPDLOCK,HOLDLOCK) WHERE method_name=N'Refund')
                INSERT dbo.PaymentMethods(method_name,is_active) VALUES(N'Refund',0);
              INSERT dbo.Payments(reservation_id,payment_method_id,amount_paid,payment_status,transaction_ref,processed_by_staff_id)
              OUTPUT inserted.payment_id INTO @Queued
              SELECT @reservationId,payment_method_id,@amount,N'Pending',@pendingRef,@managerId
              FROM dbo.PaymentMethods WHERE method_name=N'Refund';
            END;
            SELECT TOP 1 payment_id FROM @Queued;
            """, new { reservationId, managerId, amount, pendingRef }, tx, cancellationToken: ct));
        return new JsonObject { ["payment_id"] = paymentId, ["amount"] = amount, ["status"] = "Pending" };
    }

    // refundService.queueRejectedUpgradeRefund: chi hoan khi co chuyen khoan da xac minh gan voi yeu cau bi tu choi.
    private static async Task<JsonObject?> QueueRejectedUpgradeRefund(SqlConnection cn, DbTransaction tx,
        int reservationId, long? requestId, long managerId, CancellationToken ct)
    {
        var intent = await cn.QuerySingleOrDefaultAsync<RefundIntent>(new CommandDefinition("""
            SELECT TOP 1 i.edit_request_id, i.amount
            FROM dbo.CustomerPaymentIntents i
            JOIN dbo.ReservationChangeRequests rcr ON rcr.request_id=i.edit_request_id
            WHERE i.reservation_id=@reservationId AND rcr.reservation_id=@reservationId
              AND (@requestId IS NULL OR rcr.request_id=@requestId)
              AND rcr.request_status IN (N'Pending',N'PendingManagerApproval')
              AND i.transfer_ref IS NOT NULL AND i.amount>0
            ORDER BY rcr.request_id DESC
            """, new { reservationId, requestId }, tx, cancellationToken: ct));
        if (intent is null) return null;
        return await InsertPendingRefund(cn, tx, reservationId, managerId, intent.amount,
            "REFUND-PENDING:UPGRADE:" + intent.edit_request_id.ToString(CultureInfo.InvariantCulture), ct);
    }

    // refundService.queueDepositRefund. Tra (null, loi) khi so tien khong hop le.
    private static async Task<(JsonObject? Refund, string? Error)> QueueDepositRefund(SqlConnection cn, DbTransaction tx,
        int reservationId, long requestId, long managerId, JsonNode? amountNode, decimal deposit, CancellationToken ct)
    {
        var available = Math.Max(0, await cn.ExecuteScalarAsync<decimal>(new CommandDefinition("""
            SELECT COALESCE(SUM(CASE
              WHEN payment_status=N'Completed' THEN amount_paid-ISNULL(change_given,0)
              WHEN payment_status=N'Refunded' AND COALESCE(transaction_ref,N'') NOT LIKE N'UPGRADE-REFUND:%' THEN -amount_paid
              WHEN payment_status=N'Pending' AND transaction_ref LIKE N'REFUND-PENDING:%' AND transaction_ref NOT LIKE N'REFUND-PENDING:UPGRADE:%' THEN -amount_paid
              ELSE 0 END),0)
            FROM dbo.Payments WITH(UPDLOCK,HOLDLOCK) WHERE reservation_id=@reservationId AND order_id IS NULL
            """, new { reservationId }, tx, cancellationToken: ct)));
        decimal requested;
        if (amountNode is null) requested = Math.Min(deposit, available);
        else if (!decimal.TryParse(amountNode.ToString(), NumberStyles.Number, CultureInfo.InvariantCulture, out requested)
                 || requested != decimal.Truncate(requested) || requested < 0 || requested > available)
            return (null, "Refund amount must be a whole VND amount within the collected deposit.");
        if (requested == 0) return (null, null);
        return (await InsertPendingRefund(cn, tx, reservationId, managerId, requested,
            "REFUND-PENDING:" + requestId.ToString(CultureInfo.InvariantCulture), ct), null);
    }

    private static async Task ReplacePreorders(SqlConnection cn, DbTransaction tx, int reservationId, JsonArray items,
        bool managerSource, CancellationToken ct)
    {
        await cn.ExecuteAsync(new CommandDefinition("DELETE FROM dbo.PreorderItems WHERE reservation_id=@reservationId",
            new { reservationId }, tx, cancellationToken: ct));
        foreach (var entry in items)
        {
            var item = (JsonObject)entry!;
            var dishId = (int)Truthy(item["dish_id"], item["dishId"], item["id"]);
            var quantityValue = managerSource ? Truthy(item["quantity"], item["qty"]) : Truthy(item["quantity"], item["qty"]);
            var quantity = (int)Math.Max(1, quantityValue == 0 ? 1 : quantityValue);
            if (dishId <= 0) continue;
            var price = await cn.QuerySingleOrDefaultAsync<decimal?>(new CommandDefinition(
                "SELECT price FROM dbo.Dishes WHERE dish_id=@dishId AND is_available=1", new { dishId }, tx, cancellationToken: ct));
            if (price is null) continue;
            var notes = managerSource ? (item["note"] ?? item["notes"])?.ToString() : item["notes"]?.ToString();
            await cn.ExecuteAsync(new CommandDefinition("""
                INSERT INTO dbo.PreorderItems (reservation_id, dish_id, quantity, unit_price, notes)
                VALUES (@reservationId, @dishId, @quantity, @price, @notes)
                """, new { reservationId, dishId, quantity, price = price.Value, notes = string.IsNullOrEmpty(notes) ? null : notes },
                tx, cancellationToken: ct));
        }
    }

    private static async Task ReplaceTables(SqlConnection cn, DbTransaction tx, int reservationId, int[] tableIds,
        long actorId, CancellationToken ct)
    {
        await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
            UPDATE dbo.RestaurantTables SET table_status = N'Available', updated_at = SYSDATETIME()
            WHERE table_status = N'Reserved'
              AND table_id IN (SELECT table_id FROM dbo.ReservationTables WHERE reservation_id = @reservationId);
            DELETE FROM dbo.ReservationTables WHERE reservation_id = @reservationId;
            """), new { reservationId }, tx, cancellationToken: ct));
        foreach (var tableId in tableIds)
            await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
                INSERT INTO dbo.ReservationTables (reservation_id, table_id, assigned_by_staff_id, assigned_at)
                VALUES (@reservationId, @tableId, @actorId, SYSDATETIME())
                """), new { reservationId, tableId, actorId }, tx, cancellationToken: ct));
    }

    // Ghi vao outbox TRONG giao dich quyet dinh: neu commit thanh cong thi chac chan co thong bao can gui.
    private static Task<long?> EnqueueResolved(RealtimeOutbox outbox, SqlConnection cn, DbTransaction tx, int reservationId,
        long? requestId, string actor, string decision, string? note, string source, bool cancel, CancellationToken ct) =>
        outbox.Enqueue(cn, tx, "/internal/reservations/edit-resolved",
            new { reservation_id = reservationId, request_id = requestId, actor, decision, note, source, cancel }, ct);

    // ------------------------------------------------------------------ Staff

    private static async Task<IResult> StaffDecision(string id, bool byReservation, HttpContext http, Db db,
        RealtimeOutbox outbox, ILoggerFactory logs, CancellationToken ct)
    {
        var log = logs.CreateLogger(nameof(ReservationWriteEndpoints));
        var body = new JsonObject();
        if (http.Request.HasJsonContentType())
        {
            try { body = await http.Request.ReadFromJsonAsync<JsonObject>(ct) ?? new JsonObject(); }
            catch (JsonException) { return Error("Invalid request or decision.", 400); }
        }
        var decision = body["decision"] is { } raw ? raw.ToString() : "confirm";
        var approved = decision == "confirm";
        if ((!approved && decision != "reject") ||
            !long.TryParse(id, NumberStyles.None, CultureInfo.InvariantCulture, out var key) || key < 1)
            return Error("Invalid request or decision.", 400);
        var note = (body["staff_note"]?.ToString() ?? "").Trim();
        if (note.Length > 500) note = note[..500];

        try
        {
            for (var attempt = 0; attempt < 3; attempt++)
            {
                try { return await StaffDecisionOnce(key, byReservation, approved, decision, note, http, db, outbox, log, ct); }
                catch (SqlException e) when (e.Number == 1205) { /* deadlock victim: doc lai trong giao dich moi */ }
            }
            return Results.Json(new { success = false, code = "CHANGE_REQUEST_BUSY",
                message = "Another booking change is in progress. Please try again." }, statusCode: 409);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            log.LogError(e, "Staff change request decision failed");
            return Error("Could not resolve change request.", 500);
        }
    }

    private static async Task<IResult> StaffDecisionOnce(long key, bool byReservation, bool approved, string decision,
        string note, HttpContext http, Db db, RealtimeOutbox outbox, ILogger log, CancellationToken ct)
    {
        var staffId = http.CurrentUser().UserId;
        await using var cn = await db.OpenAsync(ct);
        await using var tx = await cn.BeginTransactionAsync(ct);
        var rcr = await cn.QuerySingleOrDefaultAsync<DecisionRow>(new CommandDefinition($"""
            SELECT TOP (1) rcr.request_id, rcr.reservation_id, rcr.request_type, rcr.request_status,
              rcr.requires_financial_approval, rcr.requested_table_id, rcr.requested_start_at, rcr.requested_end_at,
              rcr.requested_party_size, rcr.reason, rcr.requested_by_customer_id,
              r.reservation_status, r.reservation_start_at, r.reservation_end_at, r.guest_count
            FROM dbo.ReservationChangeRequests rcr WITH (UPDLOCK, ROWLOCK)
            JOIN dbo.Reservations r WITH (UPDLOCK, ROWLOCK) ON r.reservation_id = rcr.reservation_id
            WHERE {(byReservation ? "rcr.reservation_id = @key AND rcr.request_status IN (N'Pending', N'PendingManagerApproval')" : "rcr.request_id = @key")}
            ORDER BY rcr.request_id DESC
            """, new { key }, tx, cancellationToken: ct));
        if (rcr is null)
            return Results.Json(new { success = false, code = "NOT_FOUND", message = "Request not found." }, statusCode: 404);
        if (rcr.request_status is not ("Pending" or "PendingManagerApproval"))
            return Results.Json(new { success = false, code = "ALREADY_RESOLVED", message = "This request has already been resolved." }, statusCode: 409);
        if (rcr.requires_financial_approval || rcr.request_status == "PendingManagerApproval" ||
            rcr.request_type.Equals("cancel", StringComparison.OrdinalIgnoreCase))
            return Results.Json(new { success = false, code = "REQUIRES_MANAGER_APPROVAL",
                message = "This request requires Manager financial approval. Staff cannot resolve it directly." }, statusCode: 403);

        var changes = ParseChanges(rcr.reason);
        var reservationId = rcr.reservation_id;
        if (approved)
        {
            if (rcr.reservation_status is not ("Await Check-in" or "Confirmed" or "Reserved"))
                return Error("Only a reservation awaiting check-in can be changed.", 409);
            var current = (await cn.QueryAsync<int>(new CommandDefinition(
                "SELECT table_id FROM dbo.ReservationTables WHERE reservation_id=@reservationId ORDER BY table_id",
                new { reservationId }, tx, cancellationToken: ct))).ToArray();
            var tableChange = rcr.request_type == "TableChange" && rcr.requested_table_id is not null;
            var finalIds = current;
            if (tableChange)
            {
                var wanted = (changes["table_ids"] as JsonArray)?.Select(PositiveId).ToArray() ?? Array.Empty<int>();
                finalIds = wanted.Length > 0 ? wanted : new[] { rcr.requested_table_id!.Value };
            }
            var policy = await CheckSeatingPolicy(cn, tx, reservationId, current, finalIds, tableChange,
                changes["preorder_items"] is JsonArray ? changes["preorder_items"] : null, ct);
            if (policy is not null) return policy;

            var resultSeats = new List<SeatRow>();
            var timeOrSizeChange = rcr.requested_start_at is not null || rcr.requested_end_at is not null || rcr.requested_party_size is not null;
            if (finalIds.Length > 0 && (tableChange || timeOrSizeChange))
            {
                resultSeats = await LoadSeats(cn, tx, finalIds, ct);
                if (!await TargetTablesAvailable(cn, tx, reservationId, finalIds, rcr.requested_party_size ?? rcr.guest_count,
                        rcr.requested_start_at ?? rcr.reservation_start_at, rcr.requested_end_at ?? rcr.reservation_end_at,
                        resultSeats, ct))
                    return Results.Json(new { success = false, code = "SLOT_CONFLICT",
                        message = "The requested tables are no longer available for this party at that time." }, statusCode: 409);
            }

            // Kiem tra lai coc: yeu cau khong co thanh toan khong duoc lam tang coc (khac Node: Node bo qua buoc nay).
            if (tableChange || changes["preorder_items"] is JsonArray || changes["guest_count"] is not null || rcr.requested_party_size is not null)
            {
                var priced = (JsonObject)changes.DeepClone();
                if (tableChange) priced["table_ids"] = new JsonArray(finalIds.Select(i => (JsonNode?)JsonValue.Create(i)).ToArray());
                if (priced["guest_count"] is null && rcr.requested_party_size is not null)
                    priced["guest_count"] = JsonValue.Create(rcr.requested_party_size.Value);
                var (quote, error) = await PriceDecision(cn, tx, reservationId, priced, ct);
                if (quote is null) return Error(error ?? "Could not calculate the deposit.", 400);
                if (quote.UpgradeAmount > 0)
                    return Results.Json(new { success = false, code = "DEPOSIT_CHANGED",
                        message = "This change needs an additional deposit. A Manager must review it." }, statusCode: 409);
            }

            var sets = new List<string>();
            var p = new DynamicParameters();
            void Set(string column, object? value)
            {
                var name = "v" + sets.Count.ToString(CultureInfo.InvariantCulture);
                sets.Add($"{column} = @{name}");
                p.Add(name, value);
            }
            if (tableChange)
            {
                await ReplaceTables(cn, tx, reservationId, finalIds, staffId, ct);
                Set("preferred_area_id", resultSeats.First(s => s.table_id == finalIds[0]).area_id);
            }
            if (rcr.requested_start_at is not null) Set("reservation_start_at", rcr.requested_start_at.Value);
            if (rcr.requested_end_at is not null) Set("reservation_end_at", rcr.requested_end_at.Value);
            if (rcr.requested_party_size is not null) Set("guest_count", rcr.requested_party_size.Value);
            foreach (var field in new[] { "contact_phone", "special_request", "dining_purpose" })
                if (changes.ContainsKey(field))
                {
                    var value = changes[field]?.ToString();
                    Set(field, string.IsNullOrEmpty(value) ? null : value);
                }
            if (rcr.reservation_status is "Confirmed" or "Reserved") sets.Add("reservation_status = N'Await Check-in'");
            sets.Add("pending_changes_json = NULL");
            sets.Add("request_type = NULL");
            sets.Add("resolved_at = SYSDATETIME()");
            sets.Add("resolved_by = @staffId");
            sets.Add("updated_at = SYSDATETIME()");
            p.Add("staffId", staffId);
            p.Add("reservationId", reservationId);
            await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite(
                $"UPDATE dbo.Reservations SET {string.Join(", ", sets)} WHERE reservation_id = @reservationId"),
                p, tx, cancellationToken: ct));
            if (changes["preorder_items"] is JsonArray items && items.All(i => i is JsonObject))
                await ReplacePreorders(cn, tx, reservationId, items, false, ct);
        }
        else
        {
            await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
                UPDATE dbo.Reservations
                SET pending_changes_json=NULL, request_type=NULL, rejected_at=SYSDATETIME(), rejected_by=@staffId, updated_at=SYSDATETIME()
                WHERE reservation_id=@reservationId
                """), new { staffId, reservationId }, tx, cancellationToken: ct));
        }

        var requestStatus = approved ? "StaffResolved" : "Rejected";
        var title = approved ? "Change Request Approved" : "Change Request Rejected";
        var message = $"Your change request for reservation #{reservationId:D6} has been {(approved ? "approved." : "rejected.")}";
        await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
            UPDATE dbo.ReservationChangeRequests
            SET request_status = @requestStatus, resolved_by_staff_id = @staffId, manager_reason = @note, resolved_at = SYSDATETIME()
            WHERE request_id = @requestId
            """), new { requestStatus, staffId, note = note.Length == 0 ? null : note, requestId = rcr.request_id },
            tx, cancellationToken: ct));
        if (rcr.requested_by_customer_id is not null)
            await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
                INSERT INTO dbo.Notifications (user_id, notification_type, title, message_body, is_read, sent_at)
                VALUES (@customerId, N'Booking Changed', @title, @message, 0, SYSDATETIME())
                """), new { customerId = rcr.requested_by_customer_id, title, message }, tx, cancellationToken: ct));
        await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
            INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, old_value_json, new_value_json, ip_address, created_at)
            VALUES (@staffId, @action, N'ReservationChangeRequests', @requestId, NULL, @json, @ip, SYSDATETIME())
            """), new
        {
            staffId, action = approved ? "STAFF_RESOLVED_CHANGE_REQUEST" : "STAFF_REJECTED_CHANGE_REQUEST",
            requestId = rcr.request_id,
            json = JsonSerializer.Serialize(new { rcr.request_type, decision, note }),
            ip = http.Connection.RemoteIpAddress?.ToString()
        }, tx, cancellationToken: ct));
        var outboxId = await EnqueueResolved(outbox, cn, tx, reservationId, rcr.request_id, "staff",
            approved ? "confirm" : "reject", note, "edit", false, ct);
        await tx.CommitAsync(ct);
        if (outboxId is not null) await outbox.TryDeliver(outboxId.Value);
        return Results.Ok(new { success = true, data = new {
            message = approved ? "Change request approved." : "Change request rejected.", decision = requestStatus } });
    }

    // ---------------------------------------------------------------- Manager

    private static async Task<IResult> ManagerResolveEdit(string id, HttpContext http, Db db, RealtimeOutbox outbox,
        ILoggerFactory logs, CancellationToken ct)
    {
        var log = logs.CreateLogger(nameof(ReservationWriteEndpoints));
        if (!int.TryParse(id, NumberStyles.None, CultureInfo.InvariantCulture, out var reservationId) || reservationId <= 0)
            return Error("Invalid reservation ID.", 400);
        var body = new JsonObject();
        if (http.Request.HasJsonContentType())
        {
            try { body = await http.Request.ReadFromJsonAsync<JsonObject>(ct) ?? new JsonObject(); }
            catch (JsonException) { body = new JsonObject(); }
        }
        var decision = (body["decision"]?.ToString() ?? "").ToLowerInvariant();
        if (decision is not ("confirm" or "reject")) return Error("decision must be 'confirm' or 'reject'.", 400);
        var confirm = decision == "confirm";
        var rejectReason = (body["reject_reason"]?.ToString() ?? "").Trim();
        var managerId = http.CurrentUser().UserId;

        try
        {
            await using var cn = await db.OpenAsync(ct);
            await using var tx = await cn.BeginTransactionAsync(ct);
            var booking = await cn.QuerySingleOrDefaultAsync<ManagerBooking>(new CommandDefinition("""
                SELECT r.reservation_status, r.has_pending_request, r.request_type, r.pending_changes_json,
                  r.reservation_start_at, r.reservation_end_at, r.guest_count
                FROM dbo.Reservations r WITH (UPDLOCK, ROWLOCK) WHERE r.reservation_id = @reservationId
                """, new { reservationId }, tx, cancellationToken: ct));
            if (booking is null) return Error("Reservation not found.", 404);
            if (booking.has_pending_request == 0) return Error("No pending edit request on this reservation.", 409);
            if (booking.reservation_status != "Await Check-in") return Error("Only reservations awaiting check-in can be changed.", 409);

            JsonObject changes;
            try { changes = JsonNode.Parse(string.IsNullOrWhiteSpace(booking.pending_changes_json) ? "{}" : booking.pending_changes_json) as JsonObject ?? new JsonObject(); }
            catch (JsonException) { changes = new JsonObject(); }
            var requestId = await cn.QuerySingleOrDefaultAsync<long?>(new CommandDefinition("""
                SELECT TOP 1 request_id FROM dbo.ReservationChangeRequests WITH (UPDLOCK, ROWLOCK)
                WHERE reservation_id = @reservationId AND request_status IN (N'Pending', N'PendingManagerApproval')
                ORDER BY request_id DESC
                """, new { reservationId }, tx, cancellationToken: ct));
            var newTableIds = (changes["table_ids"] as JsonArray)?.Select(PositiveId).ToArray() ?? Array.Empty<int>();

            if (!confirm)
            {
                var refund = await QueueRejectedUpgradeRefund(cn, tx, reservationId, null, managerId, ct);
                var safeReason = rejectReason.Length == 0 ? "Request could not be accommodated" : rejectReason;
                await WriteStatusTransition(cn, tx, reservationId, managerId, "MANAGER_RESOLVE_REQUEST",
                    ", rejected_at = SYSDATETIME(), rejected_by = @managerId", ct);
                await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
                    INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, old_value_json, new_value_json, ip_address, created_at)
                    VALUES (@managerId, N'MANAGER_DECLINE_REQUEST', N'Reservations', @reservationId, @oldJson, @newJson, @ip, SYSDATETIME());
                    UPDATE dbo.ReservationChangeRequests
                    SET request_status = N'ManagerRejected', resolved_by_manager_id = @managerId, resolved_at = SYSDATETIME()
                    WHERE reservation_id = @reservationId AND request_status IN (N'Pending', N'PendingManagerApproval');
                    """), new
                {
                    managerId, reservationId, oldJson = "{\"reservation_status\":\"Request\"}",
                    newJson = JsonSerializer.Serialize(new { reservation_status = "Await Check-in", reject_reason = safeReason,
                        rejected_by = managerId, refund }),
                    ip = http.Connection.RemoteIpAddress?.ToString()
                }, tx, cancellationToken: ct));
                var rejectOutbox = await EnqueueResolved(outbox, cn, tx, reservationId, requestId, "manager", "reject",
                    safeReason, "edit", false, ct);
                await tx.CommitAsync(ct);
                if (rejectOutbox is not null) await outbox.TryDeliver(rejectOutbox.Value);
                return Results.Json(new { success = true, decision = "reject", refund,
                    message = $"Edit request for reservation #{reservationId} has been rejected.",
                    reservation_id = reservationId, reservation_status = "Await Check-in" });
            }

            if (string.Equals(booking.request_type, "cancel", StringComparison.Ordinal))
            {
                // Node: updateReservationStatus(Cancelled) + nha ban + tra voucher chua tra coc. Node khong xep hoan tien o duong nay.
                var cancelReason = changes["cancel_reason"]?.ToString();
                if (string.IsNullOrEmpty(cancelReason)) cancelReason = "Customer requested cancellation";
                await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
                    UPDATE dbo.Reservations SET reservation_status = N'Cancelled', updated_at = SYSDATETIME(),
                      pending_changes_json = NULL, request_type = NULL, resolved_at = SYSDATETIME(), resolved_by = @managerId,
                      cancelled_at = SYSDATETIME(), cancel_reason = @cancelReason
                    WHERE reservation_id = @reservationId;
                    UPDATE cp SET status = CASE WHEN cp.expires_at <= SYSDATETIME() THEN N'expired' ELSE N'active' END,
                      used_at = NULL, used_in_reservation_id = NULL
                    FROM dbo.CustomerPromotions cp JOIN dbo.Reservations r ON r.reservation_id = cp.used_in_reservation_id
                    WHERE cp.status = N'used' AND cp.used_in_order_id IS NULL AND r.reservation_status = N'Cancelled'
                      AND r.reservation_id = @reservationId AND NOT EXISTS (
                        SELECT 1 FROM dbo.Payments p WHERE p.reservation_id = r.reservation_id
                          AND p.order_id IS NULL AND p.payment_status = N'Completed' AND p.amount_paid > 0);
                    INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, old_value_json, new_value_json)
                    VALUES (@managerId, N'MANAGER_RESOLVE_CANCEL_REQUEST', N'Reservations', @reservationId, @oldJson, @newJson);
                    INSERT INTO dbo.ReservationTimelines (reservation_id, event_type, performed_by, notes, created_at)
                    VALUES (@reservationId, N'MANAGER_RESOLVE_CANCEL_REQUEST', @managerId, @cancelReason, SYSDATETIME());
                    UPDATE dbo.RestaurantTables SET table_status = N'Available', updated_at = SYSDATETIME()
                    WHERE table_id IN (SELECT table_id FROM dbo.ReservationTables WHERE reservation_id = @reservationId);
                    UPDATE dbo.ReservationChangeRequests
                    SET request_status = N'ManagerApproved', resolved_by_manager_id = @managerId, resolved_at = SYSDATETIME()
                    WHERE reservation_id = @reservationId AND request_status IN (N'Pending', N'PendingManagerApproval');
                    """), new { managerId, reservationId, cancelReason,
                        oldJson = "{\"reservation_status\":\"Await Check-in\"}", newJson = "{\"reservation_status\":\"Cancelled\"}" },
                    tx, cancellationToken: ct));
                var cancelOutbox = await EnqueueResolved(outbox, cn, tx, reservationId, requestId, "manager", "confirm",
                    null, "edit", true, ct);
                await tx.CommitAsync(ct);
                if (cancelOutbox is not null) await outbox.TryDeliver(cancelOutbox.Value);
                return Results.Json(new { success = true, decision = "confirm",
                    message = $"Edit request for reservation #{reservationId} has been confirmed.",
                    reservation_id = reservationId, reservation_status = "Cancelled", applied_changes = changes });
            }

            DateTime? requestedStart = null, requestedEnd = null;
            if (!TryEditTime(changes["reservation_start_at"], out requestedStart) || !TryEditTime(changes["reservation_end_at"], out requestedEnd))
                return Error("Invalid requested time.", 400);
            var start = requestedStart ?? booking.reservation_start_at;
            var end = requestedEnd ?? booking.reservation_end_at;
            if (newTableIds.Length > 0 || requestedStart is not null || requestedEnd is not null || Truthy(changes["guest_count"]) != 0)
            {
                var assigned = (await cn.QueryAsync<int>(new CommandDefinition(
                    "SELECT table_id FROM dbo.ReservationTables WHERE reservation_id=@reservationId ORDER BY table_id",
                    new { reservationId }, tx, cancellationToken: ct))).ToArray();
                var tableIds = newTableIds.Length > 0 ? newTableIds : assigned;
                var seats = await LoadSeats(cn, tx, tableIds, ct);
                var guests = changes["guest_count"] is null ? booking.guest_count : (int)Truthy(changes["guest_count"]);
                if (tableIds.Length > 0 && !await TargetTablesAvailable(cn, tx, reservationId, tableIds, guests, start, end, seats, ct))
                    return Results.Json(new { success = false, code = "SLOT_CONFLICT",
                        message = "The requested tables are no longer available for the party at this time." }, statusCode: 409);
                if (newTableIds.Length > 0) changes["preferred_area_id"] = seats[0].area_id;
            }

            var sets = new List<string>();
            var p = new DynamicParameters();
            void Set(string column, object? value)
            {
                var name = "v" + sets.Count.ToString(CultureInfo.InvariantCulture);
                sets.Add($"{column} = @{name}");
                p.Add(name, value);
            }
            if (newTableIds.Length > 0 || (changes["preorder_items"] is not null) || (changes["upgrade_payment"] is not null))
            {
                var (quote, error) = await PriceDecision(cn, tx, reservationId, (JsonObject)changes.DeepClone(), ct);
                if (quote is null) return Error(error ?? "Could not calculate the deposit.", 400);
                var paid = changes["upgrade_payment"] as JsonObject;
                var paidAmount = decimal.TryParse(paid?["upgrade_amount"]?.ToString(), NumberStyles.Number, CultureInfo.InvariantCulture, out var pa) ? pa : 0m;
                if (quote.UpgradeAmount != paidAmount)
                    return Error("The recorded upgrade payment does not match the current deposit.", 409);
                if (paid is not null)
                    await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
                        INSERT dbo.Payments (reservation_id, payment_method_id, amount_paid, payment_status, transaction_ref, paid_at)
                        SELECT @reservationId, payment_method_id, @amount, N'Completed', @ref, SYSDATETIME()
                        FROM dbo.PaymentMethods
                        WHERE ((method_name = N'payOS' AND @ref LIKE 'PAYOS:%') OR (payment_method_id = 3 AND @ref NOT LIKE 'PAYOS:%'))
                          AND NOT EXISTS (SELECT 1 FROM dbo.Payments WHERE reservation_id = @reservationId AND transaction_ref = @ref)
                        """), new { reservationId, amount = quote.UpgradeAmount, @ref = paid["transaction_ref"]?.ToString() },
                        tx, cancellationToken: ct));
                Set("deposit_amount", Math.Max(quote.Required, quote.PreviousPaid));
                Set("final_total", quote.Remaining);
            }
            foreach (var field in changes)
            {
                var text = field.Value?.ToString();
                switch (field.Key)
                {
                    case "guest_count": Set("guest_count", (int)Math.Truncate(Truthy(field.Value))); break;
                    case "reservation_start_at": Set("reservation_start_at", start); break;
                    case "reservation_end_at": Set("reservation_end_at", end); break;
                    case "special_request": Set("special_request", text); break;
                    case "contact_phone": Set("contact_phone", string.IsNullOrEmpty(text) ? null : text); break;   // Node bo qua truong nay (loi): C# ap dung
                    case "preferred_area_id": Set("preferred_area_id", (int)Math.Truncate(Truthy(field.Value))); break;
                    case "dining_purpose" or "occasion": Set("dining_purpose", text); break;
                }
            }

            await WriteStatusTransition(cn, tx, reservationId, managerId, "MANAGER_RESOLVE_REQUEST",
                ", resolved_at = SYSDATETIME(), resolved_by = @managerId", ct);
            if (sets.Count > 0)
            {
                p.Add("reservationId", reservationId);
                await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite(
                    $"UPDATE dbo.Reservations SET {string.Join(", ", sets)} WHERE reservation_id = @reservationId"),
                    p, tx, cancellationToken: ct));
            }

            var current = (await cn.QueryAsync<int>(new CommandDefinition(
                "SELECT table_id FROM dbo.ReservationTables WHERE reservation_id=@reservationId ORDER BY table_id",
                new { reservationId }, tx, cancellationToken: ct))).ToArray();
            var finalTables = newTableIds.Length > 0 ? newTableIds : current;
            var policy = await CheckSeatingPolicy(cn, tx, reservationId, current, finalTables, newTableIds.Length > 0,
                changes["preorder_items"] is JsonArray ? changes["preorder_items"] : null, ct);
            if (policy is not null) return policy;

            if (newTableIds.Length > 0) await ReplaceTables(cn, tx, reservationId, newTableIds, managerId, ct);
            if (changes["preorder_items"] is JsonArray items && items.All(i => i is JsonObject))
                await ReplacePreorders(cn, tx, reservationId, items, true, ct);
            await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
                UPDATE dbo.ReservationChangeRequests
                SET request_status = N'ManagerApproved', resolved_by_manager_id = @managerId, resolved_at = SYSDATETIME()
                WHERE reservation_id = @reservationId AND request_status IN (N'Pending', N'PendingManagerApproval')
                """), new { managerId, reservationId }, tx, cancellationToken: ct));
            var confirmOutbox = await EnqueueResolved(outbox, cn, tx, reservationId, requestId, "manager", "confirm",
                null, "edit", false, ct);
            await tx.CommitAsync(ct);
            if (confirmOutbox is not null) await outbox.TryDeliver(confirmOutbox.Value);
            return Results.Json(new { success = true, decision = "confirm",
                message = $"Edit request for reservation #{reservationId} has been confirmed.",
                reservation_id = reservationId, reservation_status = "Await Check-in", applied_changes = changes });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            log.LogError(e, "Manager resolve-edit failed");
            return Error("Server error", 500);
        }
    }

    // updateReservationStatus(Await Check-in -> Await Check-in, allowSameStatus) + audit + timeline.
    private static async Task WriteStatusTransition(SqlConnection cn, DbTransaction tx, int reservationId, long actorId,
        string auditAction, string extraUpdates, CancellationToken ct) =>
        await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite(
            "UPDATE dbo.Reservations SET reservation_status = N'Await Check-in', updated_at = SYSDATETIME(), " +
            "pending_changes_json = NULL, request_type = NULL" + extraUpdates + " WHERE reservation_id = @reservationId; " +
            """
            INSERT INTO dbo.AuditLogs (user_id, action_name, target_table, target_id, old_value_json, new_value_json)
            VALUES (@managerId, @auditAction, N'Reservations', @reservationId, @stateJson, @stateJson);
            INSERT INTO dbo.ReservationTimelines (reservation_id, event_type, performed_by, notes, created_at)
            VALUES (@reservationId, @auditAction, @managerId, N'Status transitioned to Await Check-in via system', SYSDATETIME());
            """), new { reservationId, managerId = actorId, auditAction, stateJson = "{\"reservation_status\":\"Await Check-in\"}" },
            tx, cancellationToken: ct));
}
