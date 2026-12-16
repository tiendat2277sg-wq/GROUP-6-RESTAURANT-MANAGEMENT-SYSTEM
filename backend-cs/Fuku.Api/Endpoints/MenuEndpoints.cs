using Dapper;
using Fuku.Api.Data;

namespace Fuku.Api.Endpoints;

public sealed class MenuDish
{
    public long dish_id { get; set; }
    public string? name { get; set; }
    public string? category { get; set; }
    public decimal price { get; set; }
    public string? description { get; set; }
    public bool is_preorderable { get; set; }
    public int? spicy_level { get; set; }
    public int? prep_time_minutes { get; set; }
    public bool is_available { get; set; }
    public bool is_recommended { get; set; }
    public string image_url => $"/api/dishes/{dish_id}/image";
}

/// <summary>Module 1: thuc don (chi doc). Tuong duong GET /api/menu, /api/public/menu, /api/manager/menu cua Node.</summary>
public static class MenuEndpoints
{
    private const string MenuSql = @"
        SELECT d.dish_id,
               d.dish_name AS name,
               c.category_name AS category,
               d.price,
               d.description,
               d.is_preorderable,
               d.spicy_level,
               d.prep_time_min AS prep_time_minutes,
               d.is_available,
               d.is_recommended
        FROM dbo.Dishes d
        JOIN dbo.MenuCategories c ON d.category_id = c.category_id
        WHERE c.is_active = 1
        ORDER BY c.display_order, d.dish_name";

    public static void MapMenu(this WebApplication app)
    {
        // Chi GET. POST/PUT/PATCH/DELETE van chuyen tiep sang Node.
        foreach (var path in new[] { "/api/menu", "/api/public/menu", "/api/manager/menu" })
            app.MapGet(path, GetMenu).RequireCors("native");
    }

    private static async Task<IResult> GetMenu(Db db, ILoggerFactory logs, CancellationToken ct)
    {
        try
        {
            await using var cn = await db.OpenAsync(ct);
            var dishes = (await cn.QueryAsync<MenuDish>(new CommandDefinition(MenuSql, cancellationToken: ct))).ToList();
            return Results.Ok(new { success = true, data = dishes });
        }
        catch (Exception e)
        {
            logs.CreateLogger("Menu").LogError(e, "GET menu failed");
            return Results.Json(new { success = false, message = "Failed to fetch menu" }, statusCode: 500);
        }
    }
}
