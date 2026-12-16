using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Dapper;
using Fuku.Api.Auth;
using Fuku.Api.Data;

namespace Fuku.Api.Endpoints;

public static partial class ReservationWriteEndpoints
{
    private static readonly HashSet<string> RequestFields = new(StringComparer.Ordinal)
    {
        "reservation_start_at", "reservation_end_at", "guest_count", "special_request", "contact_phone",
        "preorder_items", "dining_purpose", "table_ids"
    };
    private sealed class EditableBooking
    {
        public int? customer_id { get; set; }
        public string reservation_status { get; set; } = "";
        public int edit_used_count { get; set; }
        public int has_pending_request { get; set; }
        public string? contact_email { get; set; }
        public string? recipient_email { get; set; }
        public string? recipient_name { get; set; }
        public DateTime reservation_start_at { get; set; }
        public DateTime reservation_end_at { get; set; }
        public string? area_name { get; set; }
        public int guest_count { get; set; }
        public string? dining_purpose { get; set; }
        public decimal deposit_amount { get; set; }
        public decimal final_total { get; set; }
        public decimal paid { get; set; }
        public decimal food_total { get; set; }
    }

    private static IResult EditFailure(string code, string message, int status) =>
        Results.Json(new { success = false, code, message }, statusCode: status);

    private sealed record PaidUpgrade(decimal amount, string? transfer_ref, long? edit_request_id);

    private static Task<IResult> RequestEdit(string id, HttpContext http, Db db, ReservationRealtime realtime,
        ILoggerFactory logs, CancellationToken ct) => SaveEdit(id, http, db, realtime, logs, false, ct);

    private static Task<IResult> VerifyEditUpgrade(string id, HttpContext http, Db db, ReservationRealtime realtime,
        ILoggerFactory logs, CancellationToken ct) => SaveEdit(id, http, db, realtime, logs, true, ct);

    private static async Task<IResult> SaveEdit(string id, HttpContext http, Db db, ReservationRealtime realtime, ILoggerFactory logs,
        bool verifyPayment, CancellationToken ct)
    {
        if (!int.TryParse(id, out var reservationId) || reservationId <= 0)
            return Validation("Invalid reservation ID.");
        try
        {
            var body = await http.Request.ReadFromJsonAsync<JsonObject>(ct);
            if (body?[verifyPayment ? "pending_changes" : "changes"] is not JsonObject changes)
                return verifyPayment ? QuoteError("Reservation changes are required.")
                    : EditFailure("MISSING_CHANGES", "Request body must include a 'changes' object with the fields to update.", 400);
            var upgradeCode = verifyPayment ? body["upgrade_order_code"]?.ToString() ?? "" : null;
            if (verifyPayment && !Regex.IsMatch(upgradeCode!, @"\AUPG[A-F0-9]{24}\z", RegexOptions.CultureInvariant))
                return QuoteError("A valid upgrade quote is required.");
            if (changes.ContainsKey("contact_phone"))
            {
                var phone = changes["contact_phone"]?.ToString().Trim() ?? "null";
                if (phone.Length > 0 && !Regex.IsMatch(Regex.Replace(phone, "[^0-9]", ""), "^0[0-9]{9}$"))
                    return Validation("Enter a valid 10-digit phone number.");
                changes["contact_phone"] = phone;
            }
            if (!changes.Any(field => RequestFields.Contains(field.Key)))
                return EditFailure("NO_VALID_CHANGES", "No valid fields provided for the edit request.", 400);
            var rejected = changes.Where(field => !RequestFields.Contains(field.Key)).Select(field => field.Key).ToArray();
            if (rejected.Length > 0)
                return EditFailure("INVALID_FIELDS", $"These fields cannot be changed via an edit request: {string.Join(", ", rejected)}.", 400);
            int? guests = null;
            if (changes.ContainsKey("guest_count"))
            {
                if (Number(changes["guest_count"]?.ToString()) > 10)
                    return Validation("Guest count cannot exceed 10. Please contact us for larger groups.");
                guests = PositiveId(changes["guest_count"]);
                if (guests == 0) return Validation("Guest count must be an integer greater than 0.");
                changes["guest_count"] = guests;
            }

            var user = http.CurrentUser();
            await using var cn = await db.OpenAsync(ct);
            await using var tx = await cn.BeginTransactionAsync(ct);
            CommandDefinition Command(string sql, object args) => new(VnClock.Rewrite(sql), args, tx, cancellationToken: ct);
            var booking = await cn.QuerySingleOrDefaultAsync<EditableBooking>(Command("""
                SELECT r.customer_id,r.reservation_status,r.edit_used_count,r.contact_email,
                    COALESCE(u.email,r.contact_email,'') AS recipient_email,
                    COALESCE(u.full_name,r.contact_name,N'Guest') AS recipient_name,
                    r.reservation_start_at,r.reservation_end_at,a.area_name,r.guest_count,r.dining_purpose,
                    r.deposit_amount,r.final_total,
                    (SELECT COALESCE(SUM(p.amount_paid-p.change_given),0) FROM dbo.Payments p WHERE
                        p.reservation_id=r.reservation_id AND p.order_id IS NULL AND p.payment_status=N'Completed') AS paid,
                    (SELECT COALESCE(SUM(i.quantity*i.unit_price),0) FROM dbo.PreorderItems i
                        WHERE i.reservation_id=r.reservation_id) AS food_total,
                    CASE WHEN EXISTS (SELECT 1 FROM dbo.ReservationChangeRequests q
                        WHERE q.reservation_id=r.reservation_id AND q.request_status=N'Pending')
                      THEN 1 ELSE 0 END AS has_pending_request
                FROM dbo.Reservations r WITH (UPDLOCK,ROWLOCK)
                LEFT JOIN dbo.UserAccounts u ON u.user_id=r.customer_id
                LEFT JOIN dbo.RestaurantAreas a ON a.area_id=r.preferred_area_id
                WHERE r.reservation_id=@reservationId;
                """, new { reservationId }));
            var timeChange = changes.ContainsKey("reservation_start_at") || changes.ContainsKey("reservation_end_at");
            var tableChange = changes.ContainsKey("table_ids");
            var foodChange = changes.ContainsKey("preorder_items");
            if (booking is null)
                return timeChange || tableChange || guests.HasValue ? Results.Json(new { success = false, error = "VALIDATION_FAILED",
                    message = "Reservation not found." }, statusCode: 404)
                    : EditFailure("NOT_FOUND", "Reservation not found.", 404);
            var reservationEmail = (booking.contact_email ?? booking.recipient_email)?.Trim();
            var owns = booking.customer_id == user.UserId || (booking.customer_id is null &&
                !string.IsNullOrEmpty(reservationEmail) && string.Equals(user.Email?.Trim(), reservationEmail, StringComparison.OrdinalIgnoreCase));
            if (!owns) return EditFailure("FORBIDDEN", "You do not own this reservation.", 403);
            PaidUpgrade? paidUpgrade = null;
            if (verifyPayment)
            {
                paidUpgrade = await cn.QuerySingleOrDefaultAsync<PaidUpgrade>(Command("""
                    SELECT amount,transfer_ref,edit_request_id FROM dbo.CustomerPaymentIntents WITH (UPDLOCK,HOLDLOCK)
                    WHERE code=@upgradeCode AND reservation_id=@reservationId AND customer_id=@userId;
                    """, new { upgradeCode, reservationId, userId = user.UserId }));
                if (string.IsNullOrEmpty(paidUpgrade?.transfer_ref))
                    return EditFailure("PAYMENT_REQUIRED", "Payment has not been confirmed.", 402);
                if (paidUpgrade.edit_request_id is { } existing)
                    return Results.Ok(new { success = true, request_id = existing.ToString(CultureInfo.InvariantCulture), payment_status = "PAID" });
            }
            DateTime? requestedStart = null;
            DateTime? requestedEnd = null;
            var start = booking.reservation_start_at;
            var end = booking.reservation_end_at;
            if (timeChange)
            {
                if (!TryEditTime(changes["reservation_start_at"], out requestedStart) ||
                    !TryEditTime(changes["reservation_end_at"], out requestedEnd))
                    return Validation("Invalid reservation date/time.");
                start = requestedStart ?? booking.reservation_start_at;
                var inheritedMinutes = Math.Min((booking.reservation_end_at - booking.reservation_start_at).TotalMinutes, 90);
                end = requestedEnd ?? (requestedStart.HasValue ? start.AddMinutes(inheritedMinutes) : booking.reservation_end_at);
                if (end <= start) return Validation("End time must be after start time.");
                if (start <= DateTime.UtcNow.AddHours(7)) return Validation("Reservation time must be in the future.");
                if ((start.Hour * 60 + start.Minute) is not (>= 600 and < 900 or >= 1020 and < 1320))
                    return Validation("Outside operating hours. FUKU serves 10:00-15:00 and 17:00-22:00.");
                if (Omakase(booking.area_name)) end = start.AddMinutes(150);
                else
                {
                    var minutes = Math.Floor((end - start).TotalMinutes + 0.5);
                    if (minutes < 60) return Validation("Dining duration must be at least 1 hour (60 minutes).");
                    if (minutes > 90) return Validation("Dining duration cannot exceed 1.5 hours (90 minutes).");
                }
            }
            var currentTables = (await cn.QueryAsync<CreateTable>(Command("""
                SELECT t.table_id,t.area_id,a.area_name,t.capacity,
                    t.capacity+COALESCE((SELECT SUM(c.capacity) FROM dbo.RestaurantTables c
                      WHERE c.merged_into_table_id=t.table_id),0) AS merged_capacity
                FROM dbo.ReservationTables rt JOIN dbo.RestaurantTables t ON t.table_id=rt.table_id
                JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id
                WHERE rt.reservation_id=@reservationId ORDER BY t.table_id;
                """, new { reservationId }))).AsList();
            var tables = currentTables;
            var requestedTableIds = changes["table_ids"] as JsonArray;
            if (tableChange)
            {
                if (requestedTableIds is null || requestedTableIds.Count == 0) return QuoteError("Select a target table.");
                var ids = requestedTableIds.Select(PositiveId).Where(x => x > 0).Distinct().ToArray();
                if (ids.Length == 0) return QuoteError("Invalid table or area.");
                tables = (await cn.QueryAsync<CreateTable>(Command("""
                    SELECT t.table_id,t.area_id,a.area_name,t.capacity,
                        t.capacity+COALESCE((SELECT SUM(c.capacity) FROM dbo.RestaurantTables c
                            WHERE c.merged_into_table_id=t.table_id),0) AS merged_capacity
                    FROM dbo.RestaurantTables t LEFT JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id
                    WHERE t.table_id IN @ids ORDER BY t.table_id;
                    """, new { ids }))).AsList();
                if (tables.Count != ids.Length) return Validation("One or more selected tables do not exist.");
                var count = guests ?? booking.guest_count;
                if (tables.All(t => Omakase(t.area_name)))
                {
                    if (tables.Count != count) return Validation($"Omakase seats one guest each: select exactly {count} seat(s).");
                }
                else if ((changes["dining_purpose"]?.ToString() ?? booking.dining_purpose)?.Trim().ToLowerInvariant()
                    is not ("birthday" or "business meeting" or "family gathering" or "special occasion" or "private party")
                    && tables.Count > (count + 1) / 2)
                    return Validation($"{count} guest(s) can reserve at most {(count + 1) / 2} table(s).");
            }
            var counter = tables.Count > 0 && tables.All(t => Omakase(t.area_name));
            if (tables.Count > 0 && (tableChange || guests.HasValue || timeChange))
            {
                var count = guests ?? booking.guest_count;
                var capacity = tables.Sum(t => t.merged_capacity);
                if (capacity < count) return Validation($"Selected tables capacity ({capacity}) cannot seat your party size ({count}).");
                var tableIds = tables.Select(t => t.table_id).ToArray();
                var conflict = await cn.ExecuteScalarAsync<int?>(Command("""
                    SELECT TOP (1) 1 FROM dbo.Reservations r
                    JOIN dbo.ReservationTables assigned ON assigned.reservation_id=r.reservation_id
                    WHERE assigned.table_id IN @tableIds AND r.reservation_id<>@reservationId
                      AND r.reservation_status IN (N'Pending Request',N'Awaiting Deposit',N'Await Check-in',N'Reserved',
                          N'Confirmed',N'Paid',N'Check-in',N'Dining',N'Pending Payment',N'Overdue')
                      AND DATEADD(minute,-60,r.reservation_start_at)<@end
                      AND DATEADD(minute,60,r.reservation_end_at)>@start;
                    """, new { reservationId, start, end, tableIds }));
                if (conflict.HasValue)
                    return Validation("Collision detected: One or more selected tables are already booked during this time.");
            }
            if (!counter && tables.Any(t => Omakase(t.area_name)))
                return QuoteError("Omakase Area tables cannot be combined with tables from other areas.");
            if (tableChange && currentTables.Count > 0 && counter != currentTables.All(t => Omakase(t.area_name)))
                return QuoteError("A reservation cannot be moved between the Omakase Area and other areas.");

            var foodTotal = booking.food_total;
            if (foodChange || tableChange)
            {
                var normalized = new JsonArray();
                if (foodChange && changes["preorder_items"] is not JsonArray)
                    return QuoteError("Invalid preorder list.");
                var inputs = changes["preorder_items"] as JsonArray;
                if (inputs is { Count: > 100 }) return QuoteError("Invalid preorder list.");
                var existing = await cn.QueryAsync<int>(Command(
                    "SELECT dish_id FROM dbo.PreorderItems WHERE reservation_id=@reservationId;", new { reservationId }));
                var source = inputs is null ? existing.Select(i => (i, 1, (string?)null)) : inputs.OfType<JsonObject>()
                    .Select(i => (PositiveId(i["dish_id"] ?? i["dishId"] ?? i["id"]),
                        PositiveId(i["quantity"] ?? i["qty"] ?? JsonValue.Create(1)), i["notes"]?.ToString()));
                if (foodChange) foodTotal = 0;
                foreach (var (dishId, quantity, note) in source)
                {
                    if (dishId == 0 || quantity == 0) continue;
                    if (quantity > short.MaxValue) return QuoteError("Choose a menu item and a valid quantity.");
                    var dish = await cn.QuerySingleOrDefaultAsync<PreorderDish>(Command("""
                        SELECT d.dish_id,d.dish_name,d.price,c.category_name,d.is_available FROM dbo.Dishes d
                        LEFT JOIN dbo.MenuCategories c ON c.category_id=d.category_id WHERE d.dish_id=@dishId;
                        """, new { dishId }));
                    if (dish is null || (foodChange && !dish.is_available)) continue;
                    var set = Omakase(dish.dish_name) || Omakase(dish.category_name);
                    if (counter && !set && !DrinksAndDesserts.IsMatch(dish.category_name ?? "") &&
                        !dish.dish_name.Contains("surcharge", StringComparison.OrdinalIgnoreCase))
                        return QuoteError("At an Omakase counter, orders are limited to Omakase sets, drinks and desserts.");
                    if (!counter && set) return QuoteError("Omakase sets can only be ordered at tables in the Omakase Area.");
                    if (!foodChange) continue;
                    foodTotal += quantity * dish.price;
                    normalized.Add(new JsonObject
                    {
                        ["dish_id"] = dishId, ["item_name"] = dish.dish_name, ["quantity"] = quantity,
                        ["base_price"] = dish.price, ["unit_price"] = dish.price, ["notes"] = (note ?? "")[..Math.Min(255, note?.Length ?? 0)]
                    });
                }
                if (foodChange) changes["preorder_items"] = normalized;
            }
            if (booking.reservation_status.Trim() is not ("Confirmed" or "Await Check-in" or "AWAIT CHECK-IN" or
                "Reserved" or "Awaiting Deposit" or "Pending Payment" or "Pending Request"))
                return EditFailure("INVALID_STATUS", $"Edit requests can only be made on Confirmed bookings (current status: {booking.reservation_status}).", 409);
            if (booking.edit_used_count >= 1)
                return EditFailure("EDIT_LIMIT_REACHED", "This reservation has already used its one allowed edit.", 409);
            if (booking.has_pending_request != 0)
                return EditFailure("REQUEST_ALREADY_PENDING", "A request is already pending review for this booking. Please wait for it to be resolved.", 409);
            if (tableChange || guests.HasValue || foodChange || verifyPayment)
            {
                var originalFees = AreaDeposit(currentTables.FirstOrDefault()?.area_name ?? booking.area_name) * Math.Max(1, currentTables.Count);
                var selected = tableChange ? tables.Find(t => t.table_id == PositiveId(requestedTableIds?[0])) : tables.FirstOrDefault();
                if (tableChange && selected is null) return QuoteError("Invalid table or area.");
                var fees = AreaDeposit(selected?.area_name ?? booking.area_name) * (requestedTableIds?.Count ?? Math.Max(1, tables.Count));
                var discount = Math.Max(0, booking.food_total - (booking.deposit_amount + booking.final_total - originalFees));
                var required = fees + decimal.Round(Math.Max(0, foodTotal - discount) * 0.3m, 0, MidpointRounding.AwayFromZero);
                if (Math.Max(0, required - booking.paid) != (paidUpgrade?.amount ?? 0))
                    return EditFailure("PAYMENT_REQUIRED", "A confirmed payment matching the current upgrade quote is required.", 402);
            }
            if (paidUpgrade is not null)
                changes["upgrade_payment"] = new JsonObject { ["upgrade_order_code"] = upgradeCode,
                    ["upgrade_amount"] = paidUpgrade.amount, ["payment_status"] = "PAID",
                    ["transaction_ref"] = paidUpgrade.transfer_ref };

            var audit = new JsonObject();
            foreach (var change in changes)
                if (change.Key is not ("dining_purpose" or "upgrade_payment"))
                    audit[change.Key] = change.Value?.DeepClone();
            var reason = new JsonObject { ["changes"] = changes.DeepClone(), ["source"] = "customer_portal" };
            var requestId = await cn.ExecuteScalarAsync<long>(Command("""
                UPDATE dbo.Reservations SET pending_changes_json=@changesJson,request_type=N'edit',
                    edit_used_count=edit_used_count+1,updated_at=SYSDATETIME()
                WHERE reservation_id=@reservationId;
                DECLARE @inserted table(request_id bigint);
                INSERT dbo.ReservationChangeRequests (reservation_id,requested_by_customer_id,requested_by_contact_email,
                    request_type,requested_table_id,requested_party_size,requested_start_at,requested_end_at,
                    reason,request_status,requires_financial_approval,created_at)
                OUTPUT inserted.request_id INTO @inserted
                VALUES (@reservationId,@userId,@contactEmail,@requestType,@requestedTable,@guests,@requestedStart,@requestedEnd,
                    @reasonJson,N'Pending',@financialApproval,SYSDATETIME());
                IF @upgradeCode IS NOT NULL
                    UPDATE dbo.CustomerPaymentIntents SET edit_request_id=(SELECT request_id FROM @inserted)
                    WHERE code=@upgradeCode AND reservation_id=@reservationId AND customer_id=@userId;
                INSERT dbo.AuditLogs(user_id,action_name,target_table,target_id,new_value_json,ip_address,created_at)
                VALUES (@userId,N'CUSTOMER_EDIT_REQUEST',N'Reservations',@reservationId,@auditJson,@ip,SYSDATETIME());
                INSERT dbo.Notifications(user_id,notification_type,title,message_body,is_read,sent_at)
                SELECT user_id,N'System',N'New Change Request Submitted 📝',@notification,0,SYSDATETIME()
                FROM dbo.UserAccounts WHERE role_id IN (2,3,4) AND is_active=1;
                SELECT request_id FROM @inserted;
                """, new { reservationId, userId = user.UserId, contactEmail = booking.contact_email ?? booking.recipient_email,
                    changesJson = changes.ToJsonString(), reasonJson = reason.ToJsonString(), auditJson = audit.ToJsonString(),
                    requestType = tableChange ? "TableChange" : requestedStart.HasValue || requestedEnd.HasValue
                        ? "TimeChange" : guests.HasValue ? "PartySizeChange" : "edit",
                    requestedTable = tableChange ? (int?)PositiveId(requestedTableIds?[0]) : null,
                    guests, requestedStart, requestedEnd, financialApproval = paidUpgrade is not null, upgradeCode,
                    notification = FormattableString.Invariant(
                        $"Customer {(string.IsNullOrEmpty(booking.recipient_name) ? "Guest" : booking.recipient_name)} submitted a change request for reservation #{reservationId:D6}."),
                    ip = http.Connection.RemoteIpAddress?.ToString() }));
            await tx.CommitAsync(ct);
            try { await realtime.PublishEditRequested(requestId, CancellationToken.None); }
            catch (Exception e)
            {
                logs.CreateLogger(nameof(ReservationWriteEndpoints)).LogError(
                    "Reservation edit receipt failed ({ErrorType})", e.GetType().Name);
            }
            return verifyPayment ? Results.Ok(new { success = true, request_id = requestId, payment_status = "PAID" })
                : Results.Ok(new { success = true, request_id = requestId, message = "Edit request submitted successfully." });
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ReservationWriteEndpoints)).LogError(e, "Reservation edit request failed");
            return verifyPayment ? QuoteError("Could not verify the upgrade.", 500) : Error("Internal server error.", 500);
        }
    }

    private static bool TryEditTime(JsonNode? node, out DateTime? time)
    {
        time = null;
        if (node is null || node.ToString().Length == 0) return true;
        var value = node.ToString();
        var hasZone = Regex.IsMatch(value, @"(?:Z|[+-]\d\d:?\d\d)$", RegexOptions.IgnoreCase);
        if (!DateTimeOffset.TryParse(hasZone ? value : value + "+07:00", CultureInfo.InvariantCulture,
            DateTimeStyles.None, out var parsed)) return false;
        time = parsed.ToOffset(TimeSpan.FromHours(7)).DateTime;
        return true;
    }
}
