using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Fuku.Api.Json;

/// <summary>
/// DB luu gio Viet Nam (datetime khong co mui gio). Backend Node tra ve ISO UTC
/// (vd 19:45 VN -> "…T12:45:00.000Z") va frontend doi lai ra gio may. Converter nay
/// tra ve dung dinh dang do de frontend khong can sua gi.
/// </summary>
public sealed class VnDateTimeConverter : JsonConverter<DateTime>
{
    private static readonly TimeSpan VnOffset = TimeSpan.FromHours(7);

    public override DateTime Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        => reader.GetDateTime();

    public override void Write(Utf8JsonWriter writer, DateTime value, JsonSerializerOptions options)
    {
        var utc = value.Kind == DateTimeKind.Utc
            ? value
            : DateTime.SpecifyKind(value - VnOffset, DateTimeKind.Utc);
        writer.WriteStringValue(utc.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture));
    }
}
