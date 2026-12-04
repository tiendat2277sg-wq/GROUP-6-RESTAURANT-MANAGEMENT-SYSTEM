// Runs database/migrations/002_sync_menu_with_menu_page.sql against the database in backend/.env.
// Usage (from phurai-ui):  node backend/src/scripts/runMenuMigration.js
// Safe to re-run: existing dishes are refreshed, missing ones inserted, nothing is deleted.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getRawPool } from "../db.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.resolve(here, "../../../database/migrations/002_sync_menu_with_menu_page.sql");

try {
  const text = await readFile(file, "utf8");
  const pool = await getRawPool();
  await pool.request().query(text);
  const total = await pool.request().query("SELECT COUNT(*) AS total FROM dbo.Dishes");
  const cats = await pool.request().query(
    `SELECT c.category_name, COUNT(*) AS dishes
       FROM dbo.Dishes d JOIN dbo.MenuCategories c ON c.category_id = d.category_id
      GROUP BY c.category_name ORDER BY c.category_name`
  );
  console.log(`OK. Total dishes in database: ${total.recordset[0].total}`);
  console.table(cats.recordset);
  process.exit(0);
} catch (err) {
  console.error("Migration failed (nothing was committed):", err.message);
  process.exit(1);
}
