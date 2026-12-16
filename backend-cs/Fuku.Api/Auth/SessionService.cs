using System.Text;
using System.Text.Json;
using Dapper;
using Fuku.Api.Data;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace Fuku.Api.Auth;

public sealed class AccountRow
{
    public long user_id { get; set; }
    public long role_id { get; set; }
    public bool is_active { get; set; }
    public string? email { get; set; }
    public string? full_name { get; set; }
    public string? role_name { get; set; }
    public long? session_version { get; set; }
    public long? revoked_epoch { get; set; }
}

public sealed record SessionUser(long UserId, long RoleId, string? RoleName, string? FullName, string? Email);

public sealed class AuthException : Exception
{
    public int Status { get; }
    public string? Code { get; }
    public AuthException(string message, int status = 401, string? code = null) : base(message)
    {
        Status = status;
        Code = code;
    }
}

/// <summary>
/// Kiem tra token dang nhap giong backend Node (middleware/auth.js):
/// cung JWT_SECRET, HS256, doi chieu session_version / thu hoi phien trong DB.
/// </summary>
public sealed class SessionService
{
    private readonly Db _db;
    private readonly IMemoryCache _cache;
    private readonly string _secret;
    private readonly TimeSpan _ttl;

    public SessionService(Db db, IMemoryCache cache, IConfiguration config)
    {
        _db = db;
        _cache = cache;
        _secret = config["JWT_SECRET"] ?? "";
        var ms = double.TryParse(config["AUTH_CACHE_TTL_MS"], out var v) ? v : 3000;
        _ttl = TimeSpan.FromMilliseconds(Math.Max(0, ms));
    }

    public void Invalidate(long userId) => _cache.Remove(CacheKey(userId));

    private static string CacheKey(long userId) => $"acct:{userId}";

    private static long? AsLong(object? v)
    {
        if (v is null) return null;
        if (v is JsonElement je) return je.ValueKind == JsonValueKind.Number && je.TryGetInt64(out var l) ? l : null;
        try { return Convert.ToInt64(v, System.Globalization.CultureInfo.InvariantCulture); }
        catch { return null; }
    }

    private async Task<AccountRow?> LoadAccountAsync(long userId, CancellationToken ct)
    {
        await using var cn = await _db.OpenAsync(ct);
        return await cn.QueryFirstOrDefaultAsync<AccountRow>(new CommandDefinition(
            @"SELECT ua.session_version, ua.user_id, ua.role_id, ua.is_active, ua.email, ua.full_name, r.role_name,
                     DATEDIFF_BIG(SECOND, '1970-01-01', DATEADD(MINUTE, DATEDIFF(MINUTE, SYSDATETIME(), SYSUTCDATETIME()), ua.session_revoked_at)) AS revoked_epoch
              FROM dbo.UserAccounts ua JOIN dbo.Roles r ON r.role_id = ua.role_id
              WHERE ua.user_id = @id",
            new { id = userId }, cancellationToken: ct));
    }

    private async Task<AccountRow?> GetAccountAsync(long userId, bool fresh, CancellationToken ct)
    {
        if (!fresh && _cache.TryGetValue(CacheKey(userId), out AccountRow? hit)) return hit;
        var acct = await LoadAccountAsync(userId, ct);
        if (acct != null && !fresh && _ttl > TimeSpan.Zero) _cache.Set(CacheKey(userId), acct, _ttl);
        return acct;
    }

    public async Task<SessionUser> VerifyAsync(string token, bool fresh = false, CancellationToken ct = default)
    {
        if (string.IsNullOrEmpty(_secret)) throw new AuthException("Server auth is not configured.", 503);

        var result = await new JsonWebTokenHandler().ValidateTokenAsync(token, new TokenValidationParameters
        {
            ValidateIssuer = false,
            ValidateAudience = false,
            ValidateLifetime = true,
            RequireExpirationTime = false,
            ClockSkew = TimeSpan.FromSeconds(5),
            ValidAlgorithms = new[] { SecurityAlgorithms.HmacSha256 },
            IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(_secret)),
        });
        if (!result.IsValid) throw new AuthException("Invalid or expired session.");

        var claims = result.Claims;
        claims.TryGetValue("user_id", out var uidRaw);
        claims.TryGetValue("role_id", out var ridRaw);
        var userId = AsLong(uidRaw);
        if (userId is null || AsLong(ridRaw) is null) throw new AuthException("Invalid user session.");

        var account = await GetAccountAsync(userId.Value, fresh, ct);
        if (account is null) throw new AuthException("Account not found.", 401, "ACCOUNT_NOT_FOUND");
        if (!account.is_active) throw new AuthException("Account deactivated.", 401, "ACCOUNT_DEACTIVATED");

        claims.TryGetValue("sessionVersion", out var svRaw);
        claims.TryGetValue("iat", out var iatRaw);
        var claimVersion = AsLong(svRaw);
        var versionChanged = (account.session_version ?? 0) != (claimVersion ?? 0);
        var legacyExpired = claimVersion is null && (account.revoked_epoch ?? 0) > (AsLong(iatRaw) ?? 0);
        if (versionChanged || legacyExpired) throw new AuthException("Session revoked.", 401, "SESSION_REVOKED");

        return new SessionUser(account.user_id, account.role_id, account.role_name, account.full_name, account.email);
    }
}
