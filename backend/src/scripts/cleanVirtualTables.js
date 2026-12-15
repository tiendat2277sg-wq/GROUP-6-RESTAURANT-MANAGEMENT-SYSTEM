// Removes leftover "virtual" helper tables (K-01-V1, S-03-V2, V-01 ...) created by the old merge feature.
// Tables still used by reservations/orders (foreign keys) are skipped and only deactivated.
// Usage (from fuku-ui):  node backend/src/scripts/cleanVirtualTables.js
import { getRawPool } from "../db.js";

try {
  const pool = await getRawPool();
  const found = await pool.request().query(
    `SELECT table_id, table_number, merged_into_table_id FROM dbo.RestaurantTables
      WHERE table_number LIKE N'%-V[0-9]%' OR table_number LIKE N'V-[0-9]%'`
  );
  let deleted = 0, deactivated = 0;
  // un-merge first so no virtual table points at another one
  await pool.request().query(
    `UPDATE dbo.RestaurantTables SET merged_into_table_id = NULL
      WHERE table_number LIKE N'%-V[0-9]%' OR table_number LIKE N'V-[0-9]%'`
  );
  for (const row of found.recordset) {
    try {
      await pool.request().input("id", row.table_id).query("DELETE FROM dbo.RestaurantTables WHERE table_id = @id");
      deleted += 1;
    } catch {
      await pool.request().input("id", row.table_id).query("UPDATE dbo.RestaurantTables SET table_status = N'Inactive' WHERE table_id = @id");
      deactivated += 1;
      console.log(`Kept (still referenced) and deactivated: ${row.table_number}`);
    }
  }
  console.log(`Found ${found.recordset.length} virtual table(s): deleted ${deleted}, deactivated ${deactivated}.`);
  process.exit(0);
} catch (err) {
  console.error("Cleanup failed:", err.message);
  process.exit(1);
}
