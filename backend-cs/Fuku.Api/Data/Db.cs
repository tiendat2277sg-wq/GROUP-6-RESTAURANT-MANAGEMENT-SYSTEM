using Microsoft.Data.SqlClient;

namespace Fuku.Api.Data;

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
        var b = new SqlConnectionStringBuilder
        {
            DataSource = $"{server},{port}",
            InitialCatalog = config["DB_DATABASE"] ?? "System_Restaurant",
            UserID = config["DB_USER"] ?? "",
            Password = config["DB_PASSWORD"] ?? "",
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
}
