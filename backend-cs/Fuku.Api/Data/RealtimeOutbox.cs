using System.Data.Common;
using System.Text.Json;
using Dapper;
using Microsoft.Data.SqlClient;

namespace Fuku.Api.Data;

// Outbox cho cau noi Node (email + Socket.IO). Hang duoc ghi trong CUNG giao dich voi quyet dinh, nen commit thanh cong
// thi thong bao chac chan ton tai; gui loi thi worker thu lai theo cap so nhan (15s, 30s, 60s ... toi da 10 phut, 25 lan).
// Gui theo kieu "it nhat mot lan": phia Node tu chong email trung (trong bo nho, moi instance).
public sealed class RealtimeOutbox(Db db, ReservationRealtime realtime, IConfiguration config, ILogger<RealtimeOutbox> log)
{
    private sealed class OutboxRow
    {
        public long outbox_id { get; set; }
        public string route { get; set; } = "";
        public string payload { get; set; } = "";
        public int attempts { get; set; }
    }

    public bool Enabled => ReservationRealtime.Configured(config);

    public async Task EnsureSchema(CancellationToken ct)
    {
        await using var cn = await db.OpenAsync(ct);
        await cn.ExecuteAsync(new CommandDefinition("""
            IF OBJECT_ID(N'dbo.RealtimeOutbox', N'U') IS NULL
              CREATE TABLE dbo.RealtimeOutbox (
                outbox_id bigint IDENTITY(1,1) PRIMARY KEY,
                route varchar(100) NOT NULL,
                payload nvarchar(max) NOT NULL,
                attempts int NOT NULL CONSTRAINT DF_RealtimeOutbox_attempts DEFAULT 0,
                next_attempt_at datetime2 NOT NULL,
                created_at datetime2 NOT NULL,
                sent_at datetime2 NULL,
                last_error varchar(100) NULL,
                INDEX IX_RealtimeOutbox_pending (next_attempt_at) WHERE sent_at IS NULL
              );
            """, cancellationToken: ct));
    }

    // Goi trong giao dich quyet dinh. Tra null khi cau noi chua cau hinh (khong co gi de gui).
    public async Task<long?> Enqueue(SqlConnection cn, DbTransaction tx, string route, object body, CancellationToken ct)
    {
        if (!Enabled) return null;
        return await cn.ExecuteScalarAsync<long>(new CommandDefinition(VnClock.Rewrite("""
            INSERT dbo.RealtimeOutbox (route, payload, attempts, next_attempt_at, created_at)
            OUTPUT inserted.outbox_id
            VALUES (@route, @payload, 0, SYSDATETIME(), SYSDATETIME())
            """), new { route, payload = JsonSerializer.Serialize(body) }, tx, cancellationToken: ct));
    }

    // Nhan hang (cap nhat nguyen tu de nhieu instance khong gui trung), gui, danh dau da gui. Khong nem loi.
    public async Task<bool> TryDeliver(long id, CancellationToken ct = default)
    {
        OutboxRow? row = null;
        try
        {
            await using var cn = await db.OpenAsync(ct);
            row = await cn.QuerySingleOrDefaultAsync<OutboxRow>(new CommandDefinition(VnClock.Rewrite("""
                UPDATE dbo.RealtimeOutbox
                SET attempts = attempts + 1,
                    next_attempt_at = DATEADD(second, CASE WHEN attempts >= 6 THEN 600 ELSE 15 * POWER(2, attempts) END, SYSDATETIME())
                OUTPUT inserted.outbox_id, inserted.route, inserted.payload, inserted.attempts
                WHERE outbox_id = @id AND sent_at IS NULL AND attempts < 25 AND next_attempt_at <= SYSDATETIME()
                """), new { id }, cancellationToken: ct));
            if (row is null) return false;
            await realtime.Deliver(row.route, row.payload, ct);
            await cn.ExecuteAsync(new CommandDefinition(VnClock.Rewrite(
                "UPDATE dbo.RealtimeOutbox SET sent_at = SYSDATETIME(), last_error = NULL WHERE outbox_id = @id"),
                new { id }, cancellationToken: ct));
            return true;
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            // Chi ghi loai loi, khong ghi noi dung (co the chua email / ten khach).
            log.LogWarning("Realtime outbox delivery failed ({ErrorType}) id {OutboxId} attempt {Attempt}",
                e.GetType().Name, id, row?.attempts);
            try
            {
                await using var cn = await db.OpenAsync(CancellationToken.None);
                await cn.ExecuteAsync(new CommandDefinition(
                    "UPDATE dbo.RealtimeOutbox SET last_error = @error WHERE outbox_id = @id",
                    new { id, error = e.GetType().Name }));
            }
            catch (Exception) { /* khong lam hong luong chinh */ }
            return false;
        }
    }

    public async Task<int> DeliverDue(CancellationToken ct)
    {
        var due = await db.QueryAsync<long>("""
            SELECT TOP (20) outbox_id FROM dbo.RealtimeOutbox
            WHERE sent_at IS NULL AND attempts < 25 AND next_attempt_at <= SYSDATETIME() ORDER BY outbox_id
            """, null, ct);
        var sent = 0;
        foreach (var id in due) if (await TryDeliver(id, ct)) sent++;
        return sent;
    }
}

public sealed class RealtimeOutboxWorker(RealtimeOutbox outbox, ILogger<RealtimeOutboxWorker> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try { await outbox.EnsureSchema(stoppingToken); }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            log.LogError("Realtime outbox schema check failed ({ErrorType})", e.GetType().Name);
        }
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(10));
        while (await timer.WaitForNextTickAsync(stoppingToken).ConfigureAwait(false))
        {
            if (!outbox.Enabled) continue;
            try { await outbox.DeliverDue(stoppingToken); }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                log.LogWarning("Realtime outbox sweep failed ({ErrorType})", e.GetType().Name);
            }
        }
    }
}
