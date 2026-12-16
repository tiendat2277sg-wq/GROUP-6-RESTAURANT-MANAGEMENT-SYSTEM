using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Fuku.Api.Json;

/// <summary>Viet decimal giong JavaScript: 240000.00 -> 240000, 12.50 -> 12.5.</summary>
public sealed class PlainDecimalConverter : JsonConverter<decimal>
{
    public override decimal Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        => reader.GetDecimal();

    public override void Write(Utf8JsonWriter writer, decimal value, JsonSerializerOptions options)
        => writer.WriteRawValue(value.ToString("0.############################", CultureInfo.InvariantCulture));
}
