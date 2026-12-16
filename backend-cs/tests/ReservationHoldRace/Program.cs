using System.Globalization;
using Dapper;
using Fuku.Api.Data;
using Microsoft.Extensions.Configuration;

var config = new ConfigurationBuilder().AddEnvironmentVariables().Build();
var database = config["DB_DATABASE"] ?? "";
if (config["DB_SERVER"] != "localhost" || config["DB_TRUSTED_CONNECTION"] != "true" ||
    !System.Text.RegularExpressions.Regex.IsMatch(database, "^FukuCsAbort_[a-f0-9]{12}$") ||
    !string.IsNullOrEmpty(config["DB_CONNECTION_STRING"]))
    throw new InvalidOperationException("This test requires the disposable SQL Server fixture.");

var db = new Db(config);
var start = DateTime.ParseExact(args[0], "yyyy-MM-ddTHH:mm:ss", CultureInfo.InvariantCulture);
var table = short.Parse(args[1], CultureInfo.InvariantCulture);
var area = short.Parse(args[2], CultureInfo.InvariantCulture);
var dish = int.Parse(args[3], CultureInfo.InvariantCulture);
var prepared = new PreparedReservationHold(null, "QA-HoldRace", "0901234567", "qa-race@example.invalid",
    start, start.AddMinutes(120), 2, area, "Standard Area", [table], args[4], null, null,
    50000, 70000, null, 100000, 0, false, "Confirmed", [new(dish, 1, 100000, "QA-Race")]);
using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
var ct = timeout.Token;
var go = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var one = Attempt();
var two = Attempt();
go.SetResult();
var attempts = await Task.WhenAll(one, two);
var winner = attempts.Single(attempt => attempt.Booking is not null).Booking!;
if (attempts.Single(attempt => attempt.Booking is null).Code != "SLOT_CONFLICT")
    throw new InvalidOperationException("Expected a slot conflict.");
var notified = await ReservationHold.NotifyStaff(db, winner.ReservationId, prepared.ContactName, ct);
await using var verify = await db.OpenAsync(ct);
var valid = await verify.ExecuteScalarAsync<int>(new CommandDefinition("""
    SELECT COUNT(*) FROM dbo.Reservations r
    WHERE r.reservation_id=@ReservationId AND r.order_code=@OrderCode AND r.payos_access_token=@AccessToken
      AND r.reservation_status=N'Awaiting Deposit' AND r.deposit_amount=50000 AND r.final_total=70000
      AND (SELECT COUNT(*) FROM dbo.ReservationTables WHERE reservation_id=r.reservation_id AND table_id=@table)=1
      AND (SELECT COUNT(*) FROM dbo.PreorderItems WHERE reservation_id=r.reservation_id AND dish_id=@dish)=1
      AND (SELECT COUNT(*) FROM dbo.Orders WHERE reservation_id=r.reservation_id AND order_type=N'Preorder')=1
      AND (SELECT COUNT(*) FROM dbo.AuditLogs WHERE action_name=N'RESERVATION_CREATED'
           AND target_table=N'Reservations' AND target_id=r.reservation_id)=1;
    """, new { winner.ReservationId, winner.OrderCode, winner.AccessToken, table, dish }, cancellationToken: ct));
if (valid != 1) throw new InvalidOperationException("The winning reservation was not written consistently.");
var notificationCount = await verify.ExecuteScalarAsync<int>(new CommandDefinition("""
    SELECT COUNT(*) FROM dbo.Notifications n JOIN dbo.UserAccounts u ON u.user_id=n.user_id
    WHERE u.role_id IN (2,3,4) AND u.is_active=1 AND n.message_body=@message AND n.notification_type=N'System';
    """, new { message = FormattableString.Invariant($"New reservation #{winner.ReservationId:D6} created by QA-HoldRace.") },
    cancellationToken: ct));
var staffCount = await verify.ExecuteScalarAsync<int>(new CommandDefinition(
    "SELECT COUNT(*) FROM dbo.UserAccounts WHERE role_id IN (2,3,4) AND is_active=1;", cancellationToken: ct));
if (notified != staffCount || notificationCount != staffCount)
    throw new InvalidOperationException("Active staff did not receive one notification each.");
Console.WriteLine("C# reservation transaction: one winner, one table conflict, one complete booking.");

var customerId = int.Parse(args[5], CultureInfo.InvariantCulture);
var voucher = prepared with { PromoCode = "QA-HOLD-LIMIT", Start = start.AddDays(1), End = start.AddDays(1).AddHours(2) };
var guest = await ReservationHold.Save(db, voucher, 15, ct);
if (guest.Code != "VOUCHER_SIGN_IN_REQUIRED") throw new InvalidOperationException("A guest could hold a voucher.");
voucher = voucher with { CustomerId = customerId, Discount = 1000, Deposit = 49700, Remaining = 69300 };
var voucherAttempts = await Task.WhenAll(
    ReservationHold.Save(db, voucher, 15, ct),
    ReservationHold.Save(db, voucher with { Start = start.AddDays(2), End = start.AddDays(2).AddHours(2) }, 15, ct));
if (voucherAttempts.Count(attempt => attempt.Booking is not null) != 1 ||
    voucherAttempts.Single(attempt => attempt.Booking is null).Error != "This promo code has no remaining uses.")
    throw new InvalidOperationException("A single-use voucher did not allow exactly one hold.");
Console.WriteLine("C# reservation transaction: guest voucher denied and one of two voucher holds accepted.");

async Task<ReservationHoldResult> Attempt()
{
    await go.Task.WaitAsync(ct);
    return await ReservationHold.Save(db, prepared, 15, ct);
}
