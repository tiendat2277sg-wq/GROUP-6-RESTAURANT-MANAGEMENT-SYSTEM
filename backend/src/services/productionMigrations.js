import { normalizeOmakaseReservationDurations } from "../utils/omakaseAreaSeeder.js";
import { readFile } from 'node:fs/promises';
import { ensureOmakaseSchema } from './omakaseSchema.js';
import { ensurePayosSchema } from './payos.js';

export async function applyProductionMigrations(pool, expectedDatabase) {
  const {recordset:[target]} = await pool.request().query(`
    SELECT DB_NAME() AS database_name,
      OBJECT_ID(N'dbo.UserAccounts', N'U') AS user_accounts,
      OBJECT_ID(N'dbo.RestaurantTables', N'U') AS restaurant_tables,
      OBJECT_ID(N'dbo.KitchenDevices', N'U') AS kitchen_devices;`);
  if (target.database_name !== expectedDatabase || !target.user_accounts || !target.restaurant_tables || !target.kitchen_devices)
    throw new Error('Restore the restaurant database before applying incremental migrations.');

  await pool.request().batch(await readFile(new URL('../../../database/migrations/005_realtime_session_versions.sql', import.meta.url), 'utf8'));
  await pool.request().batch(await readFile(new URL('../../../database/2026-11-08-payment-intents.sql', import.meta.url), 'utf8'));
  await ensurePayosSchema();
  await ensureOmakaseSchema(pool);
  await normalizeOmakaseReservationDurations(pool);
}
