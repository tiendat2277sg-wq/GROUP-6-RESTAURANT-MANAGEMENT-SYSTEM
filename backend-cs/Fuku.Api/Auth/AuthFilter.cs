namespace Fuku.Api.Auth;

/// <summary>
/// Tuong duong authMiddleware + requireRole(...) cua Node.
/// Dung: app.MapGet(...).AddEndpointFilter(new AuthFilter(2, 3, 4));
/// Khong truyen role nao = chi can dang nhap.
/// </summary>
public sealed class AuthFilter : IEndpointFilter
{
    public const string UserKey = "fuku.user";
    private readonly long[] _roles;

    public AuthFilter(params long[] allowedRoleIds) => _roles = allowedRoleIds;

    public async ValueTask<object?> InvokeAsync(EndpointFilterInvocationContext ctx, EndpointFilterDelegate next)
    {
        var http = ctx.HttpContext;
        var header = http.Request.Headers.Authorization.ToString();
        var token = header.StartsWith("Bearer ", StringComparison.Ordinal) ? header[7..] : header;
        if (string.IsNullOrWhiteSpace(token))
            return Results.Json(new { error = "Authentication required." }, statusCode: 401);

        SessionUser user;
        try
        {
            user = await http.RequestServices.GetRequiredService<SessionService>()
                .VerifyAsync(token, ct: http.RequestAborted);
        }
        catch (AuthException e)
        {
            return Results.Json(new { error = e.Message, code = e.Code }, statusCode: e.Status);
        }
        catch (Exception)
        {
            return Results.Json(new { error = "Cannot verify account." }, statusCode: 503);
        }

        if (_roles.Length > 0 && !_roles.Contains(user.RoleId))
            return Results.Json(new
            {
                error = $"Access denied. Required role(s): {string.Join(", ", _roles)}. Your role: {user.RoleId}.",
            }, statusCode: 403);

        http.Items[UserKey] = user;
        return await next(ctx);
    }
}

public static class HttpContextExtensions
{
    public static SessionUser CurrentUser(this HttpContext http)
        => (SessionUser)http.Items[AuthFilter.UserKey]!;
}
