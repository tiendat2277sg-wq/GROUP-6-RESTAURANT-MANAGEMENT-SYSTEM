using System.Net.Http.Json;
using System.Text;

namespace Fuku.Api.Data;

public sealed class ReservationRealtime(IHttpClientFactory clients, IConfiguration config)
{
    private const string KeyName = "RESERVATION_REALTIME_KEY";
    private const string UrlName = "RESERVATION_REALTIME_URL";

    public static bool Configured(IConfiguration config) =>
        Encoding.UTF8.GetByteCount(config[KeyName] ?? "") >= 32 &&
        Uri.TryCreate(config[UrlName], UriKind.Absolute, out var uri) &&
        (uri.Scheme == Uri.UriSchemeHttps || (uri.IsLoopback && uri.Scheme == Uri.UriSchemeHttp));

    public Task PublishCreated(int reservationId, CancellationToken ct) =>
        Publish("/internal/reservations/created", new { reservation_id = reservationId }, ct);

    public Task PublishEditRequested(long requestId, CancellationToken ct) =>
        Publish("/internal/reservations/edit-requested", new { request_id = requestId }, ct);

    public Task PublishEditResolved(int reservationId, long? requestId, string actor, string decision, string? note, CancellationToken ct) =>
        Publish("/internal/reservations/edit-resolved",
            new { reservation_id = reservationId, request_id = requestId, actor, decision, note }, ct);

    // Gui mot payload JSON da dung san (dung cho outbox). Nem loi neu cau noi tra khac 2xx.
    public async Task Deliver(string path, string json, CancellationToken ct)
    {
        if (!Configured(config)) throw new InvalidOperationException("Realtime bridge is not configured.");
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(new Uri(config[UrlName]!), path));
        request.Headers.Add("X-Reservation-Realtime-Key", config[KeyName]);
        request.Content = new StringContent(json, Encoding.UTF8, "application/json");
        using var client = clients.CreateClient(nameof(ReservationRealtime));
        using var response = await client.SendAsync(request, ct);
        response.EnsureSuccessStatusCode();
    }

    private async Task Publish(string path, object body, CancellationToken ct)
    {
        if (!Configured(config)) return;
        using var request = new HttpRequestMessage(HttpMethod.Post,
            new Uri(new Uri(config[UrlName]!), path));
        request.Headers.Add("X-Reservation-Realtime-Key", config[KeyName]);
        request.Content = JsonContent.Create(body);
        using var client = clients.CreateClient(nameof(ReservationRealtime));
        using var response = await client.SendAsync(request, ct);
        response.EnsureSuccessStatusCode();
    }
}
