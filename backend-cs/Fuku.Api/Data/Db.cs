using System.Collections.Concurrent;
using System.Text.RegularExpressions;
using Dapper;
using Microsoft.Data.SqlClient;

namespace Fuku.Api.Data;

/// <summary>
/// Giong db.js cua Node: may chu SQL dat o gio My nen moi ham gio cua SQL phai doi sang gio Viet Nam
/// (UTC + 7). Moi cau SQL chay qua Db.QueryAsync deu duoc doi tu dong.
/// </summary>
public static partial class VnClock
{
    private const string VnNow = "DATEADD(HOUR, 7, SYSUTCDATETIME())";
    private static readonly ConcurrentDictionary<string, string> Cache = new();

    [GeneratedRegex(@"\bSYSDATETIME\s*\(\s*\)", RegexOptions.IgnoreCase)] private static partial Regex SysDateTime();
    [GeneratedRegex(@"\b(?:GETDATE|CURRENT_TIMESTAMP)\s*\(\s*\)", RegexOptions.IgnoreCase)] private static partial Regex GetDate();
    [GeneratedRegex(@"\bGETUTCDATE\s*\(\s*\)", RegexOptions.IgnoreCase)] private static partial Regex GetUtcDate();

    public static string Rewrite(string sql) => Cache.GetOrAdd(sql, s =>
    {
        s = SysDateTime().Replace(s, VnNow);
        s = GetDate().Replace(s, $"CAST({VnNow} AS datetime)");
        s = GetUtcDate().Replace(s, "CAST(SYSUTCDATETIME() AS datetime)");
        return s;
    });
}

/// <summary>Mo ket noi MSSQL. Dung cung bien moi truong voi backend Node (DB_SERVER, DB_PORT…).</summary>
public sealed class Db
{
    private readonly string _connectionString;

    public Db(IConfiguration config)
    {
        var full = config["DB_CONNECTION_STRING"];
        if (!string.IsNullOrWhiteSpace(full))
        {
            _connectionString = full;
            return;
        }

        var server = config["DB_SERVER"] ?? "localhost";
        var port = int.TryParse(config["DB_PORT"], out var p) ? p : 1433;
        var useIntegratedSecurity = string.Equals(config["DB_TRUSTED_CONNECTION"], "true", StringComparison.OrdinalIgnoreCase);
        var b = new SqlConnectionStringBuilder
        {
            DataSource = useIntegratedSecurity ? server : $"{server},{port}",
            InitialCatalog = config["DB_DATABASE"] ?? "System_Restaurant",
            UserID = config["DB_USER"] ?? "",
            Password = config["DB_PASSWORD"] ?? "",
            IntegratedSecurity = useIntegratedSecurity,
            // Node chi bat encrypt khi DB_ENCRYPT=true; giu nguyen hanh vi do.
            Encrypt = string.Equals(config["DB_ENCRYPT"], "true", StringComparison.OrdinalIgnoreCase),
            TrustServerCertificate = !string.Equals(config["DB_TRUST_SERVER_CERTIFICATE"], "false", StringComparison.OrdinalIgnoreCase),
            ConnectTimeout = 20,
            ApplicationName = "fuku-api-cs",
        };
        _connectionString = b.ConnectionString;
    }

    public async Task<SqlConnection> OpenAsync(CancellationToken ct = default)
    {
        var cn = new SqlConnection(_connectionString);
        await cn.OpenAsync(ct);
        return cn;
    }

    /// <summary>Chay SELECT, tu doi ham gio sang gio Viet Nam.</summary>
    public async Task<List<T>> QueryAsync<T>(string sql, object? param = null, CancellationToken ct = default)
    {
        await using var cn = await OpenAsync(ct);
        var rows = await cn.QueryAsync<T>(new CommandDefinition(VnClock.Rewrite(sql), param, cancellationToken: ct));
        return rows.ToList();
    }
}
