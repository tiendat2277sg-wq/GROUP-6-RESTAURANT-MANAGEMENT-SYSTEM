using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Fuku.Api.Auth;
using Fuku.Api.Data;

namespace Fuku.Api.Endpoints;

public static partial class ReservationWriteEndpoints
{
    private sealed class CreateTable
    {
        public short table_id { get; set; }
        public short area_id { get; set; }
        public string table_number { get; set; } = "";
        public string area_name { get; set; } = "";
        public string table_status { get; set; } = "";
        public bool is_active { get; set; }
        public int capacity { get; set; }
        public int merged_capacity { get; set; }
    }

    private sealed class CreateVoucher
    {
        public bool code_active { get; set; }
        public bool promo_active { get; set; }
        public string applicable_to { get; set; } = "";
        public DateTime start_at { get; set; }
        public DateTime end_at { get; set; }
        public int times_used { get; set; }
        public int usage_limit { get; set; }
        public decimal min_order_value { get; set; }
        public string discount_type { get; set; } = "";
        public decimal discount_value { get; set; }
        public decimal? max_discount { get; set; }
    }

    private sealed record CreateSetting(string setting_key, string setting_value);
    private static readonly HashSet<string> AllowedReservationStatuses = new(StringComparer.Ordinal)
    {
        "Pending Request", "Pending Payment", "Reserved", "Confirmed", "Cancelled", "Completed", "No Show",
        "Dining", "Cleaning", "Check-out", "Reject Check-in", "Reject Request", "Reject Check-out",
        "Paid", "PaymentFailed", "Pending", "Await Check-in", "Check-in", "Complete Paid", "Overdue", "Awaiting Deposit"
    };
    private const string ActiveHolds = """
        r.reservation_status IN (N'Pending Request',N'Awaiting Deposit',N'Await Check-in',N'Reserved',
          N'Confirmed',N'Paid',N'Check-in',N'Dining',N'Pending Payment',N'Overdue')
        AND NOT (r.reservation_status=N'Awaiting Deposit' AND r.created_at<=DATEADD(minute,-15,SYSDATETIME()))
        """;

    private static IResult Validation(string message) =>
        Results.BadRequest(new { success = false, error = "VALIDATION_FAILED", message });

    public static async Task<IResult> PreSave(HttpContext http, Db db, SessionService sessions,
        ReservationRealtime realtime, ILoggerFactory logs, CancellationToken ct)
    {
        int? customer = null;
        var authorization = http.Request.Headers.Authorization.ToString();
        if (authorization.Length > 0)
        {
            try
            {
                var user = await sessions.VerifyAsync(authorization.StartsWith("Bearer ", StringComparison.Ordinal)
                    ? authorization[7..] : authorization, fresh: true, ct: ct);
                customer = checked((int)user.UserId);
            }
            catch (AuthException e) { return Results.Json(new { error = e.Message, code = e.Code }, statusCode: e.Status); }
            catch (Exception e) when (e is not OperationCanceledException)
            { return Results.Json(new { error = "Cannot verify account." }, statusCode: 503); }
        }

        try
        {
            var body = await http.Request.ReadFromJsonAsync<JsonObject>(ct) ?? new JsonObject();
            string? Value(string key) => body[key]?.ToString();
            string Contact(string primary, string alias) => (string.IsNullOrEmpty(Value(primary)) ? Value(alias) : Value(primary))?.Trim() ?? "";
            var name = Contact("contact_name", "guest_name");
            var phone = Contact("contact_phone", "guest_phone");
            var email = Contact("contact_email", "guest_email").ToLowerInvariant();
            if (customer is null && (name.Length == 0 || phone.Length == 0 || email.Length == 0))
                return Validation("Guest reservations require full name, email, and phone.");
            if (phone.Length > 0 && !Regex.IsMatch(Regex.Replace(phone, "[^0-9]", ""), "^0[0-9]{9}$"))
                return Validation("Enter a valid 10-digit phone number.");
            if (email.Length > 0 && !Regex.IsMatch(email, @"^[^\s@]+@[^\s@]+\.[^\s@]+$"))
                return Validation("Invalid email format.");
            var guests = PositiveId(body["guest_count"]);
            if (Number(Value("guest_count")) > 10) return Validation("Guest count cannot exceed 10. Please contact us for larger groups.");
            if (guests == 0) return Validation("Guest count must be an integer greater than 0.");
            if (Value("reservation_status") is { Length: > 0 } status && !AllowedReservationStatuses.Contains(status))
                return Validation($"Invalid reservation status: '{status}'");
            var dateText = Value("reservation_start_at") ?? $"{Value("date")}T{Value("time")}";
            var hasZone = Regex.IsMatch(dateText, @"(?:Z|[+-]\d\d:?\d\d)$", RegexOptions.IgnoreCase);
            if (!DateTimeOffset.TryParse(hasZone ? dateText : dateText + "+07:00", CultureInfo.InvariantCulture,
                DateTimeStyles.None, out var slot))
                return Validation("Invalid reservation date/time.");
            var now = DateTimeOffset.UtcNow;
            if (slot <= now) return Validation("Reservation time must be in the future.");
            var start = slot.ToOffset(TimeSpan.FromHours(7)).DateTime;
            if ((start.Hour * 60 + start.Minute) is not (>= 600 and < 900 or >= 1020 and < 1320))
                return Validation("Outside operating hours. FUKU serves 10:00-15:00 and 17:00-22:00.");
            var ids = (body["table_ids"] as JsonArray)?.Select(PositiveId).Where(x => x is > 0 and <= short.MaxValue)
                .Distinct().Select(x => (short)x).ToArray() ?? [];
            var preferredAreaId = PositiveId(body["preferred_area_id"]);
            var preferredArea = preferredAreaId == 0 ? null : (await db.QueryAsync<string>(
                "SELECT area_name FROM dbo.RestaurantAreas WHERE area_id=@preferredAreaId",
                new { preferredAreaId }, ct)).SingleOrDefault();
            if (ids.Length == 0 && preferredArea == "Kitchen View")
                return Error("Missing required fields or table_ids", 400);
            if (ids.Length == 0) return Validation("Please select at least one table.");
            var tables = await db.QueryAsync<CreateTable>("""
                SELECT t.table_id,t.area_id,t.table_number,a.area_name,t.table_status,a.is_active,t.capacity,
                  t.capacity+COALESCE((SELECT SUM(c.capacity) FROM dbo.RestaurantTables c
                    WHERE c.merged_into_table_id=t.table_id),0) AS merged_capacity
                FROM dbo.RestaurantTables t JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id
                WHERE t.table_id IN @ids ORDER BY t.table_id;
                """, new { ids }, ct);
            if (tables.Count != ids.Length) return Validation("One or more selected tables do not exist.");
            var capacity = tables.Sum(t => t.merged_capacity);
            if (capacity < guests) return Validation($"Selected tables capacity ({capacity}) cannot seat your party size ({guests}).");
            var purpose = Value("dining_purpose");
            var counter = tables.All(t => Omakase(t.area_name));
            var eventPurpose = purpose?.Trim().ToLowerInvariant() is
                "birthday" or "business meeting" or "family gathering" or "special occasion" or "private party";
            if (counter && ids.Length != guests) return Validation($"Omakase seats one guest each: select exactly {guests} seat(s).");
            if (!counter && !eventPurpose && ids.Length > (guests + 1) / 2)
                return Validation($"{guests} guest(s) can reserve at most {(guests + 1) / 2} table(s).");
            var primary = tables[0];
            if (tables.Any(t => t.area_id != primary.area_id)) return Validation("Selected tables must belong to the same area.");
            var durationArea = (preferredAreaId == 0 ? primary.area_name : preferredArea ?? "").ToLowerInvariant();
            var longSeating = Omakase(durationArea) || durationArea.Contains("private") ||
                durationArea.Contains("vip") || durationArea.Contains("premium");
            var validationEnd = start.AddMinutes(longSeating ? 150 : guests switch { <= 2 => 60, <= 4 => 90, _ => 120 });
            var areaId = primary.area_id;
            var areaCapacity = (await db.QueryAsync<int>("""
                SELECT COALESCE(SUM(CAST(capacity AS int)),0) FROM dbo.RestaurantTables
                WHERE area_id=@areaId AND table_status<>N'Inactive';
                """, new { areaId }, ct)).Single();
            var overlappingGuests = (await db.QueryAsync<int>($"""
                SELECT COALESCE(SUM(CAST(guest_count AS int)),0) FROM dbo.Reservations r
                WHERE preferred_area_id=@areaId AND {ActiveHolds}
                  AND reservation_start_at<@validationEnd AND reservation_end_at>@start;
                """, new { areaId, start, validationEnd }, ct)).Single();
            if (areaCapacity > 0 && overlappingGuests + guests > areaCapacity)
                return Results.Json(new { success = false, error = "AREA_FULL",
                    message = "This area is fully booked for the selected time. Please choose another time or area." }, statusCode: 409);
            var overlaps = await db.QueryAsync<int>($"""
                SELECT TOP (1) 1 FROM dbo.Reservations r
                JOIN dbo.ReservationTables rt ON r.reservation_id=rt.reservation_id
                WHERE rt.table_id IN @ids AND {ActiveHolds}
                  AND r.reservation_start_at<@validationEnd AND r.reservation_end_at>@start;
                """, new { ids, start, validationEnd }, ct);
            if (overlaps.Count > 0) return Results.BadRequest(new { success = false, error = "SLOT_CONFLICT",
                message = "Collision detected: One or more selected tables are already booked during this time." });
            var occupancy = await db.QueryAsync<DateTime>("""
                SELECT TOP (1) estimated_release_at FROM dbo.TableOccupancySessions WITH (NOLOCK)
                WHERE table_id IN @ids AND released_at IS NULL AND estimated_release_at>@start;
                """, new { ids, start }, ct);
            if (occupancy.Count > 0)
            {
                var release = occupancy[0];
                var display = release.ToString("HH:mm dd/MM/yyyy", CultureInfo.InvariantCulture);
                return Results.Json(new { success = false, error = "TABLE_OCCUPIED",
                    message = $"Table is currently occupied. Estimated available after {display}. Please choose a later time or a different table.",
                    estimatedReleaseAt = release }, statusCode: 409);
            }
            if (tables.Any(t => !t.is_active)) return Error("One or more selected tables were not found.", 400);
            var settings = (await db.QueryAsync<CreateSetting>("""
                SELECT setting_key,setting_value FROM dbo.RestaurantSettings
                WHERE setting_key IN (N'max_guests',N'closed_days');
                """, null, ct)).ToDictionary(row => row.setting_key, row => row.setting_value);
            var configured = Number(settings.GetValueOrDefault("max_guests"));
            if (double.IsFinite(configured) && configured != 0 && guests > configured)
                return Error($"Guest count cannot exceed {configured}. Please contact us for larger groups.", 400);
            if (slot > now.AddDays(90)) return Error("Reservations can only be made up to 90 days in advance.", 400);
            var closed = Regex.Split(settings.GetValueOrDefault("closed_days", "").ToLowerInvariant(), @"[\s,;]+");
            if (closed.Contains(start.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)) ||
                closed.Contains(start.DayOfWeek.ToString().ToLowerInvariant()))
                return Error("The restaurant is closed on the selected date.", 400);
            var unmergedCapacity = tables.Sum(t => t.capacity);
            if (unmergedCapacity < guests)
                return Error($"Selected tables seat {unmergedCapacity}, which is not enough for {guests} guest(s).", 400);
            var end = counter ? start.AddMinutes(150) : validationEnd;
            var entireArea = bool.TryParse(Value("book_entire_area"), out var buyout) && buyout;
            if (entireArea)
            {
                var areaTables = await db.QueryAsync<short>("""
                    SELECT table_id FROM dbo.RestaurantTables WHERE area_id=@areaId AND table_status<>N'Inactive';
                    """, new { areaId }, ct);
                if (!ids.ToHashSet().SetEquals(areaTables))
                    return Error("A full-area booking must include every active table in the selected area.", 400);
                var unavailable = await db.QueryAsync<string>("""
                    SELECT DISTINCT t.table_number FROM dbo.RestaurantTables t
                    LEFT JOIN dbo.ReservationTables rt ON rt.table_id=t.table_id
                    LEFT JOIN dbo.Reservations r ON r.reservation_id=rt.reservation_id AND
                      r.reservation_status IN (N'Pending Request',N'Awaiting Deposit',N'Await Check-in',N'Dining',N'Pending Payment')
                      AND NOT (r.reservation_status=N'Awaiting Deposit' AND r.created_at<=DATEADD(minute,-15,SYSDATETIME()))
                      AND r.reservation_start_at<@validationEnd AND r.reservation_end_at>@start
                    WHERE t.area_id=@areaId AND (t.table_status IN (N'Occupied',N'Cleaning') OR r.reservation_id IS NOT NULL);
                    """, new { areaId, start, validationEnd }, ct);
                if (unavailable.Count > 0) return Results.Json(new { success = false, code = "AREA_NOT_FULLY_AVAILABLE",
                    message = $"The full area is unavailable for this time. Unavailable table(s): {string.Join(", ", unavailable)}. You may select only the remaining individual tables."
                }, statusCode: 409);
            }

            var code = Value("promo_code");
            if (!string.IsNullOrEmpty(code) && customer is null) return Error("Please sign in to use a voucher.", 401);
            var items = new List<HoldItem>();
            if (body["preorder_items"] is JsonArray rawItems)
            {
                foreach (var node in rawItems.OfType<JsonObject>())
                {
                    var dishId = PositiveId(node["dish_id"] ?? node["dishId"] ?? node["id"]);
                    var quantity = PositiveId(node["quantity"] ?? node["qty"] ?? JsonValue.Create(1));
                    if (dishId == 0 || quantity is 0 or > short.MaxValue) continue;
                    var dish = (await db.QueryAsync<PreorderDish>("""
                        SELECT d.dish_id,d.dish_name,d.price,c.category_name,d.is_available FROM dbo.Dishes d
                        LEFT JOIN dbo.MenuCategories c ON c.category_id=d.category_id WHERE d.dish_id=@dishId;
                        """, new { dishId }, ct)).SingleOrDefault();
                    if (dish?.is_available != true) continue;
                    var set = Omakase(dish.dish_name) || Omakase(dish.category_name);
                    if (!counter && set) return Results.BadRequest(new { success = false, code = "OMAKASE_ONLY_AT_OMAKASE_AREA",
                        message = "Omakase sets can only be ordered at tables in the Omakase Area.", dish = dish.dish_name });
                    if (counter && !set && !DrinksAndDesserts.IsMatch(dish.category_name ?? "") &&
                        !dish.dish_name.Contains("surcharge", StringComparison.OrdinalIgnoreCase))
                        return Results.BadRequest(new { success = false, code = "OMAKASE_AREA_RESTRICTED",
                            message = "At an Omakase counter, orders are limited to Omakase sets, drinks and desserts.", dish = dish.dish_name });
                    items.Add(new(dishId, (short)quantity, dish.price, null));
                }
            }
            var subtotal = items.Sum(i => i.Quantity * i.UnitPrice);
            var discount = 0m;
            if (!string.IsNullOrEmpty(code))
            {
                var voucher = (await db.QueryAsync<CreateVoucher>("""
                    SELECT v.is_active AS code_active,p.is_active AS promo_active,p.applicable_to,p.start_at,p.end_at,
                      v.times_used,v.usage_limit,p.min_order_value,p.discount_type,p.discount_value,p.max_discount
                    FROM dbo.PromoCodes v JOIN dbo.Promotions p ON p.promotion_id=v.promotion_id WHERE v.promo_code=@code;
                    """, new { code }, ct)).SingleOrDefault();
                if (voucher is null) return Error("Invalid promo code.", 400);
                if (!voucher.code_active || !voucher.promo_active) return Error("This promo code is no longer active.", 400);
                if (voucher.applicable_to is not ("All" or "Both" or "Reservation"))
                    return Error($"This promo code is only applicable to {voucher.applicable_to.ToLowerInvariant()}s.", 400);
                var vnNow = now.ToOffset(TimeSpan.FromHours(7)).DateTime;
                if (vnNow < voucher.start_at || vnNow > voucher.end_at) return Error("This promo code is expired or not yet active.", 400);
                if (voucher.times_used >= voucher.usage_limit) return Error("This promo code has reached its usage limit.", 400);
                if (subtotal < voucher.min_order_value)
                    return Error($"A minimum order value of {voucher.min_order_value:G29} is required.", 400);
                var calculated = voucher.discount_type switch
                {
                    "Fixed" => voucher.discount_value,
                    "Percent" => subtotal * voucher.discount_value / 100m,
                    _ => -1m
                };
                if (calculated < 0) return Error("Invalid discount type configuration.", 400);
                discount = decimal.Round(Math.Min(subtotal, Math.Min(calculated, voucher.max_discount ?? calculated)), 2,
                    MidpointRounding.AwayFromZero);
            }
            var net = Math.Max(0, subtotal - discount);
            var foodDeposit = decimal.Round(net * 0.3m, 0, MidpointRounding.AwayFromZero);
            var tableDeposit = AreaDeposit(primary.area_name);
            var deposit = tableDeposit * ids.Length + foodDeposit;
            var notes = Value("special_request") ?? "";
            if (entireArea) notes = $"[Area Buyout: {primary.area_name}] {notes}";
            if (tableDeposit > 20000)
                notes = $"[Area Surcharge: {primary.area_name} table deposit: {tableDeposit.ToString("N0", CultureInfo.GetCultureInfo("vi-VN"))} VND] {notes}";
            notes = Regex.Replace(notes, @"\s*\[(?:PreferredTable|PreferredTableId|Assignment):[^\]]*\]",
                "", RegexOptions.IgnoreCase).Trim();
            notes = $"{notes} [PreferredTable: {primary.table_number.Trim()}] [PreferredTableId: {primary.table_id}] [Assignment: Confirmed]".Trim();
            notes = notes[..Math.Min(1000, notes.Length)];
            var holdExpiresAt = DateTimeOffset.UtcNow.AddMinutes(15).ToUnixTimeMilliseconds();
            var result = await ReservationHold.Save(db, new(customer, name, phone, email, start, end, (byte)guests, areaId,
                primary.area_name, ids, primary.table_number, notes, purpose, deposit, net - foodDeposit, code,
                subtotal, discount, entireArea, "Confirmed", items), 15, ct);
            if (result.Booking is not { } booking)
                return result.Code == "SLOT_CONFLICT"
                    ? Results.Json(new { success = false, code = result.Code, message = result.Error }, statusCode: 409)
                    : Error(result.Error!, 409);
            try { await ReservationHold.NotifyStaff(db, booking.ReservationId, name, CancellationToken.None); }
            catch (Exception e) { logs.CreateLogger(nameof(ReservationWriteEndpoints)).LogError(e, "Reservation notification failed"); }
            try { await realtime.PublishCreated(booking.ReservationId, CancellationToken.None); }
            catch (Exception e) { logs.CreateLogger(nameof(ReservationWriteEndpoints)).LogError("Reservation realtime publish failed ({ErrorType})", e.GetType().Name); }
            return Results.Json(new {
                success = true, reservation_id = booking.ReservationId, order_code = booking.OrderCode,
                items_total = subtotal, discount_amount = discount, deposit_amount = deposit, final_total = net - foodDeposit,
                vietqr_url = $"/api/local/payment?amount={deposit.ToString("G29", CultureInfo.InvariantCulture)}&des={booking.OrderCode}",
                payos_access_token = booking.AccessToken, customer_id = customer, table_assignment_status = "Confirmed",
                preferred_table_id = primary.table_id, preferred_table_number = primary.table_number,
                preferred_area_id = areaId, preferred_area_name = primary.area_name, payment_hold_expires_at = holdExpiresAt,
                table_assignment_message = "The selected tables are held for 15 minutes. Pay the deposit to confirm your reservation."
            }, statusCode: 201);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logs.CreateLogger(nameof(ReservationWriteEndpoints)).LogError(e, "Reservation creation failed");
            return Error("Failed to process reservation payment setup", 500);
        }
    }
}
