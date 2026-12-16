using System.Text.Json;
using Fuku.Api.Auth;
using Fuku.Api.Data;
using Fuku.Api.Endpoints;
using Fuku.Api.Json;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddSingleton<Db>();
builder.Services.AddMemoryCache();
builder.Services.AddSingleton<SessionService>();

// JSON giong Node: giu nguyen ten cot snake_case, gio Viet Nam -> ISO UTC.
builder.Services.ConfigureHttpJsonOptions(o =>
{
    o.SerializerOptions.PropertyNamingPolicy = null;
    o.SerializerOptions.DictionaryKeyPolicy = null;
    o.SerializerOptions.Converters.Add(new VnDateTimeConverter());
    o.SerializerOptions.Converters.Add(new PlainDecimalConverter());
});

// CORS chi ap dung cho endpoint viet bang C# (RequireCors("native")).
// API con chay bang Node di qua proxy -> Node tu tra header CORS, tranh bi trung header.
var origins = (builder.Configuration["CORS_ORIGINS"] ?? builder.Configuration["CORS_ORIGIN"] ?? "")
    .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
builder.Services.AddCors(o => o.AddPolicy("native", p =>
{
    if (origins.Length > 0) p.WithOrigins(origins).AllowCredentials();
    else p.AllowAnyOrigin();
    p.WithHeaders("Content-Type", "Authorization", "X-User-Id", "X-Table-Token", "X-Reservation-Token")
     .WithMethods("GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS");
}));

// Cong vao: API nao chua viet bang C# thi chuyen tiep sang backend Node.
builder.Services.AddReverseProxy().LoadFromConfig(builder.Configuration.GetSection("ReverseProxy"));

var app = builder.Build();

app.UseCors();

app.MapGet("/healthz", () => Results.Ok(new { ok = true }));   // cho Render/Railway
app.MapDiagnostics();
app.MapMenu();          // Module 1: thuc don (chi doc)
// === Cac module chuyen sang C# se them o day: app.MapAuth(); app.MapTables(); ... ===

app.MapReverseProxy();   // luon de cuoi cung

app.Run();
