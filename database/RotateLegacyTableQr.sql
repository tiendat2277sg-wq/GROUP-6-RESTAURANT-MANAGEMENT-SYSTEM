-- Apply before enabling the new QR scanner. Reprint QR labels for changed tables.
UPDATE dbo.RestaurantTables
SET static_qr_code = CONVERT(varchar(64), CRYPT_GEN_RANDOM(32), 2),
    updated_at = SYSDATETIME()
OUTPUT inserted.table_number
WHERE static_qr_code IS NULL OR NOT (
  (LEN(static_qr_code) = 64 AND static_qr_code COLLATE Latin1_General_100_BIN2 NOT LIKE N'%[^0-9a-fA-F]%')
  OR (LEN(static_qr_code) = 36
      AND TRY_CONVERT(uniqueidentifier, static_qr_code) IS NOT NULL
      AND SUBSTRING(static_qr_code, 15, 1) = '4'
      AND SUBSTRING(LOWER(static_qr_code), 20, 1) IN ('8','9','a','b'))
);
