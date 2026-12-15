// Restaurant clock: all wall-clock DATETIME values in SQL are Vietnam time (UTC+7).
// The mssql driver runs with useUTC:false, so Node must share that time zone or
// reservation times read back 7 hours off on hosts that run in UTC (Vercel).
// Keep this the FIRST import of the server entry so every Date uses it.
process.env.TZ = process.env.APP_TIMEZONE || "Asia/Ho_Chi_Minh";
