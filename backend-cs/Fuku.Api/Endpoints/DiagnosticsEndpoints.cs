using Dapper;
using Fuku.Api.Auth;
using Fuku.Api.Data;

namespace Fuku.Api.Endpoints;

/// <summary>Endpoint thu nghiem cua backend C#. Khong anh huong API Node.</summary>
public static class DiagnosticsEndpoints
{
    public static void MapDiagnostics(this WebApplication app)
    {
        var g = app.MapGroup("/api/cs").RequireCors("native");

        // Kiem tra backend C# song + ket noi DB (khong can dang nhap).
        g.MapGet("/health", async (Db db, CancellationToken ct) =>
        {
            try
            {
                await using var cn = await db.OpenAsync(ct);
                var now = await cn.QuerySingleAsync<DateTime>(
                    new CommandDefinition("SELECT DATEADD(HOUR, 7, SYSUTCDATETIME())", cancellationToken: ct));
                return Results.Ok(new { ok = true, backend = "csharp", db = "ok", vn_now = now.ToString("yyyy-MM-dd HH:mm:ss") });
            }
            catch (Exception e)
            {
                return Results.Json(new { ok = false, backend = "csharp", db = "error", message = e.Message }, statusCode: 503);
            }
        });

        // Kiem tra token cua backend Node co duoc backend C# chap nhan khong.
        g.MapGet("/whoami", (HttpContext http) =>
        {
            var u = http.CurrentUser();
            return Results.Ok(new { user_id = u.UserId, role_id = u.RoleId, role_name = u.RoleName, full_name = u.FullName, email = u.Email });
        }).AddEndpointFilter(new AuthFilter());
    }
}
