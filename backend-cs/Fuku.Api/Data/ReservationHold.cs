using System.Data.Common;
using System.Security.Cryptography;
using System.Text.Json;
using Dapper;

namespace Fuku.Api.Data;

internal sealed record HoldItem(int DishId, short Quantity, decimal UnitPrice, string? Notes);

internal sealed record PreparedReservationHold(int? CustomerId, string? ContactName, string? ContactPhone,
    string? ContactEmail, DateTime Start, DateTime End, byte GuestCount, short AreaId, string AreaName,
    short[] TableIds, string PrimaryTableNumber, string? SpecialRequest, string? DiningPurpose,
    decimal Deposit, decimal Remaining, string? PromoCode, decimal FoodSubtotal, decimal Discount,
    bool EntireArea, string AssignmentStatus, IReadOnlyList<HoldItem> Items);

internal sealed record SavedReservationHold(int ReservationId, string OrderCode, string AccessToken);
internal sealed record ReservationHoldResult(SavedReservationHold? Booking, string? Code, string? Error);

internal static class ReservationHold
{
    internal static async Task<ReservationHoldResult> Save(Db db, PreparedReservationHold hold,
        int bufferMinutes, CancellationToken ct)
    {
        if (!string.IsNullOrEmpty(hold.PromoCode) && hold.CustomerId is null)
            return new(null, "VOUCHER_SIGN_IN_REQUIRED", "Please sign in to use a voucher.");

        await using var cn = await db.OpenAsync(ct);
        await using var tx = await cn.BeginTransactionAsync(ct);
        if (!await CanHoldTables(tx, hold.TableIds, hold.Start, hold.End, bufferMinutes, null, ct))
            return new(null, "SLOT_CONFLICT",
                "One or more selected tables are no longer available for this time. Please choose another table or time.");

        if (!string.IsNullOrEmpty(hold.PromoCode))
        {
            var unavailable = await PromoUnavailableReason(tx, hold.PromoCode, ct);
            if (unavailable is not null) return new(null, "VOUCHER_UNAVAILABLE", unavailable);
        }

        var booking = await Insert(tx, hold, ct);
        await tx.CommitAsync(ct);
        return new(booking, null, null);
    }

    private static async Task<string?> PromoUnavailableReason(DbTransaction tx, string code, CancellationToken ct)
    {
        var cn = tx.Connection ?? throw new InvalidOperationException("Reservation transaction is closed.");
        var status = await cn.QuerySingleOrDefaultAsync<int?>(new CommandDefinition(VnClock.Rewrite("""
            SELECT CASE WHEN pc.is_active = 0 THEN 0 WHEN pc.times_used + (
                SELECT COUNT(*) FROM dbo.Reservations r
                WHERE r.applied_promo_code = pc.promo_code AND r.applied_promotion_id IS NULL
                  AND r.reservation_status = N'Awaiting Deposit'
                  AND r.created_at > DATEADD(minute, -15, SYSDATETIME())
            ) < pc.usage_limit THEN 2 ELSE 1 END
            FROM dbo.PromoCodes pc WITH (UPDLOCK, HOLDLOCK) WHERE pc.promo_code = @code;
            """), new { code }, tx, cancellationToken: ct));
        return status switch
        {
            2 => null,
            1 => "This promo code has no remaining uses.",
            _ => "This promo code is invalid or no longer active."
        };
    }

    internal static async Task<int> NotifyStaff(Db db, int reservationId, string? contactName, CancellationToken ct)
    {
        await using var cn = await db.OpenAsync(ct);
        var message = FormattableString.Invariant($"New reservation #{reservationId:D6} created by {(string.IsNullOrEmpty(contactName) ? "Guest" : contactName)}.");
        return await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite("""
            INSERT dbo.Notifications (user_id, notification_type, title, message_body, is_read, sent_at)
            SELECT user_id, N'System', N'New Reservation Created 📅', @message, 0, SYSDATETIME()
            FROM dbo.UserAccounts WHERE role_id IN (2,3,4) AND is_active=1;
            """), new { message }, cancellationToken: ct));
    }

    // The caller keeps this transaction open through quota validation and the reservation insert.
    internal static async Task<bool> CanHoldTables(DbTransaction tx, short[] tableIds, DateTime start,
        DateTime end, int bufferMinutes, int? excludeReservationId, CancellationToken ct)
    {
        if (tableIds.Length == 0) return false;
        var cn = tx.Connection ?? throw new InvalidOperationException("Reservation transaction is closed.");
        using var result = await cn.QueryMultipleAsync(new CommandDefinition(VnClock.Rewrite("""
            SELECT table_id FROM dbo.RestaurantTables WITH (UPDLOCK, HOLDLOCK)
            WHERE table_id IN @tableIds AND table_status <> N'Inactive'
              AND NOT (table_status IN (N'Cleaning', N'Occupied') AND @start <= SYSDATETIME())
              AND NOT EXISTS (
                SELECT 1 FROM dbo.TableOccupancySessions tos
                WHERE tos.table_id = dbo.RestaurantTables.table_id AND tos.released_at IS NULL
                  AND (tos.estimated_release_at > @start OR @start <= SYSDATETIME())
              );

            SELECT TOP (1) 1
            FROM dbo.ReservationTables rt WITH (UPDLOCK, HOLDLOCK)
            JOIN dbo.Reservations r WITH (UPDLOCK, HOLDLOCK) ON r.reservation_id = rt.reservation_id
            WHERE rt.table_id IN @tableIds
              AND (@excludeReservationId IS NULL OR r.reservation_id <> @excludeReservationId)
              AND r.reservation_status IN (N'Pending Request', N'Awaiting Deposit', N'Await Check-in', N'Reserved',
                N'Confirmed', N'Paid', N'Check-in', N'Dining', N'Pending Payment', N'Overdue')
              AND NOT (r.reservation_status = N'Awaiting Deposit' AND r.created_at <= DATEADD(minute, -15, SYSDATETIME()))
              AND r.reservation_start_at < DATEADD(minute, @bufferMinutes, @end)
              AND r.reservation_end_at > DATEADD(minute, -@bufferMinutes, @start);
            """), new { tableIds, start, end, bufferMinutes, excludeReservationId }, tx, cancellationToken: ct));
        var heldTables = (await result.ReadAsync<short>()).Count();
        return heldTables == tableIds.Length && !(await result.ReadAsync<int>()).Any();
    }

    // Writes only prepared data, after table and promotion locks have been acquired.
    private static async Task<SavedReservationHold> Insert(DbTransaction tx, PreparedReservationHold hold, CancellationToken ct)
    {
        var cn = tx.Connection ?? throw new InvalidOperationException("Reservation transaction is closed.");
        CommandDefinition Command(string sql, object args) => new(VnClock.Rewrite(sql), args, tx, cancellationToken: ct);
        var id = await cn.ExecuteScalarAsync<int>(Command("""
            INSERT INTO dbo.Reservations (
              customer_id, contact_name, contact_phone, contact_email, reservation_start_at, reservation_end_at,
              guest_count, preferred_area_id, special_request, dining_purpose, deposit_amount, final_total,
              applied_promo_code, reservation_status, reservation_source, created_at, updated_at, reminder_sent, edit_used_count)
            OUTPUT inserted.reservation_id
            VALUES (@CustomerId, @ContactName, @ContactPhone, @ContactEmail, @Start, @End,
              @GuestCount, @AreaId, @SpecialRequest, @DiningPurpose, @Deposit, @Remaining, @PromoCode,
              N'Awaiting Deposit', N'Online', SYSDATETIME(), SYSDATETIME(), 0, 0);
            """, hold));
        var orderCode = FormattableString.Invariant($"FUKU{id:D10}");
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
        await cn.ExecuteAsync(Command("""
            UPDATE dbo.Reservations SET order_code=@orderCode, payos_access_token=@token WHERE reservation_id=@id;
            """, new { id, orderCode, token }));
        foreach (var tableId in hold.TableIds)
            await cn.ExecuteAsync(Command("""
                INSERT dbo.ReservationTables(reservation_id, table_id) VALUES (@id, @tableId);
                """, new { id, tableId }));
        foreach (var item in hold.Items)
            await cn.ExecuteAsync(Command("""
                INSERT dbo.PreorderItems(reservation_id, dish_id, quantity, unit_price, notes, created_at)
                VALUES (@id, @DishId, @Quantity, @UnitPrice, @Notes, SYSDATETIME());
                """, new { id, item.DishId, item.Quantity, item.UnitPrice, item.Notes }));
        if (hold.Items.Count > 0)
            await cn.ExecuteAsync(Command("""
                INSERT dbo.Orders(reservation_id, table_id, customer_id, order_type, order_status, subtotal, total_amount, amount_paid)
                VALUES (@id, @primaryTable, @CustomerId, N'Preorder', N'Open', @FoodSubtotal, @total, 0);
                """, new { id, primaryTable = hold.TableIds[0], hold.CustomerId, hold.FoodSubtotal,
                    total = Math.Max(0, hold.FoodSubtotal - hold.Discount) }));
        var audit = JsonSerializer.Serialize(new
        {
            reservation_id = id, reservation_status = "Awaiting Deposit", table_assignment_status = hold.AssignmentStatus,
            preferred_table_id = hold.TableIds[0], preferred_table_number = hold.PrimaryTableNumber,
            preferred_area_id = hold.AreaId, preferred_area_name = hold.AreaName, book_entire_area = hold.EntireArea,
            order_code = orderCode, deposit_amount = hold.Deposit, final_total = hold.Remaining
        });
        await cn.ExecuteAsync(Command("""
            INSERT dbo.AuditLogs(user_id, action_name, target_table, target_id, new_value_json, created_at)
            VALUES (@CustomerId, N'RESERVATION_CREATED', N'Reservations', @id, @audit, SYSDATETIME());
            """, new { hold.CustomerId, id, audit }));
        return new(id, orderCode, token);
    }
}
