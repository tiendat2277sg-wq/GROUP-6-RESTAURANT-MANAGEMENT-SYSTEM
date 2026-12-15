import { ensureOmakaseSeats } from "../utils/omakaseAreaSeeder.js";

export async function ensureOmakaseSchema(pool) {
  await ensureOmakaseSeats(pool);
  await pool.request().query(`
    UPDATE dbo.Dishes
    SET allow_preorder = 1, is_preorderable = 1, updated_at = SYSDATETIME()
    WHERE dish_name LIKE N'%omakase%'
      AND (allow_preorder <> 1 OR is_preorderable <> 1);
  `);
  console.log("[DB] Omakase area synchronized.");

  // Database guards keep direct SQL and alternate API paths aligned with the
  // reservation and ordering policies enforced by the application.
  const dishKind = `
    CROSS APPLY (SELECT
        CASE WHEN d.dish_name LIKE N'%omakase%' OR c.category_name LIKE N'%omakase%' THEN 1 ELSE 0 END AS is_omk_dish,
        CASE WHEN d.dish_name LIKE N'%surcharge%' OR c.category_name LIKE N'%bev%' OR c.category_name LIKE N'%drink%'
               OR c.category_name LIKE N'%wine%' OR c.category_name LIKE N'%cocktail%' OR c.category_name LIKE N'%sake%'
               OR c.category_name LIKE N'%alcohol%' OR c.category_name LIKE N'%dessert%'
               OR c.category_name LIKE N'%tráng miệng%' OR c.category_name LIKE N'%đồ uống%' OR c.category_name LIKE N'%rượu%'
             THEN 1 ELSE 0 END AS is_bd) k`;
  await pool.request().batch(`
    CREATE OR ALTER TRIGGER dbo.TR_OrderItems_OmakasePolicy ON dbo.OrderItems AFTER INSERT, UPDATE AS
    BEGIN
      SET NOCOUNT ON;
      IF EXISTS (
        SELECT 1 FROM inserted i
        JOIN dbo.Orders o ON o.order_id = i.order_id
        JOIN dbo.Dishes d ON d.dish_id = i.dish_id
        LEFT JOIN dbo.MenuCategories c ON c.category_id = d.category_id
        OUTER APPLY (
          SELECT CASE
            WHEN o.table_id IS NOT NULL THEN (
              SELECT CASE WHEN a.area_name LIKE N'%omakase%' THEN 1 ELSE 0 END
              FROM dbo.RestaurantTables t JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
              WHERE t.table_id = o.table_id
            )
            ELSE COALESCE(
              (SELECT MIN(CASE WHEN a.area_name LIKE N'%omakase%' THEN 1 ELSE 0 END)
               FROM dbo.ReservationTables rt
               JOIN dbo.RestaurantTables t ON t.table_id = rt.table_id
               JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
               WHERE rt.reservation_id = o.reservation_id),
              (SELECT CASE WHEN a.area_name LIKE N'%omakase%' THEN 1 ELSE 0 END
               FROM dbo.Reservations r JOIN dbo.RestaurantAreas a ON a.area_id = r.preferred_area_id
               WHERE r.reservation_id = o.reservation_id)
            )
          END AS all_omk
        ) z
        ${dishKind}
        WHERE (ISNULL(z.all_omk, 0) = 1 AND k.is_bd = 0
                 AND k.is_omk_dish = 0)
           OR (ISNULL(z.all_omk, 0) = 0 AND k.is_omk_dish = 1)
      )
        THROW 51001, N'Omakase seating policy: this item is not allowed for this table.', 1;
    END`);
  await pool.request().batch(`
    CREATE OR ALTER TRIGGER dbo.TR_PreorderItems_OmakasePolicy ON dbo.PreorderItems AFTER INSERT, UPDATE AS
    BEGIN
      SET NOCOUNT ON;
      IF EXISTS (
        SELECT 1 FROM inserted i
        JOIN dbo.Reservations r ON r.reservation_id = i.reservation_id
        JOIN dbo.Dishes d ON d.dish_id = i.dish_id
        LEFT JOIN dbo.MenuCategories c ON c.category_id = d.category_id
        OUTER APPLY (
          SELECT MIN(CASE WHEN a.area_name LIKE N'%omakase%' THEN 1 ELSE 0 END) AS all_omk
          FROM dbo.ReservationTables rt
          JOIN dbo.RestaurantTables t ON t.table_id = rt.table_id
          JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
          WHERE rt.reservation_id = r.reservation_id
        ) z
        OUTER APPLY (
          SELECT CASE WHEN a2.area_name LIKE N'%omakase%' THEN 1 ELSE 0 END AS pref_omk
          FROM dbo.RestaurantAreas a2 WHERE a2.area_id = r.preferred_area_id
        ) pz
        ${dishKind}
        CROSS APPLY (SELECT COALESCE(z.all_omk, pz.pref_omk, 0) AS omk_table) w
        WHERE (w.omk_table = 1 AND k.is_omk_dish = 0 AND k.is_bd = 0)
           OR (w.omk_table = 0 AND k.is_omk_dish = 1)
      )
        THROW 51002, N'Omakase seating policy: this pre-order item is not allowed for this table.', 1;
    END`);
  await pool.request().batch(`
    CREATE OR ALTER TRIGGER dbo.TR_ReservationTables_OmakaseNoMix ON dbo.ReservationTables AFTER INSERT, UPDATE AS
    BEGIN
      SET NOCOUNT ON;
      IF EXISTS (
        SELECT 1 FROM (SELECT DISTINCT reservation_id FROM inserted) x
        CROSS APPLY (
          SELECT MIN(CASE WHEN a.area_name LIKE N'%omakase%' THEN 1 ELSE 0 END) AS mn,
                 MAX(CASE WHEN a.area_name LIKE N'%omakase%' THEN 1 ELSE 0 END) AS mx
          FROM dbo.ReservationTables rt
          JOIN dbo.RestaurantTables t ON t.table_id = rt.table_id
          JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
          WHERE rt.reservation_id = x.reservation_id
        ) y
        WHERE y.mn <> y.mx
      )
        THROW 51003, N'Omakase Area tables cannot be combined with tables from other areas.', 1;

      IF EXISTS (
        SELECT 1 FROM (SELECT DISTINCT reservation_id FROM inserted) x
        JOIN dbo.PreorderItems pi ON pi.reservation_id = x.reservation_id
        JOIN dbo.Dishes d ON d.dish_id = pi.dish_id
        LEFT JOIN dbo.MenuCategories c ON c.category_id = d.category_id
        OUTER APPLY (
          SELECT MIN(CASE WHEN a.area_name LIKE N'%omakase%' THEN 1 ELSE 0 END) AS all_omk
          FROM dbo.ReservationTables rt
          JOIN dbo.RestaurantTables t ON t.table_id = rt.table_id
          JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
          WHERE rt.reservation_id = x.reservation_id
        ) z
        ${dishKind}
        WHERE (ISNULL(z.all_omk, 0) = 1 AND k.is_omk_dish = 0 AND k.is_bd = 0)
           OR (ISNULL(z.all_omk, 0) = 0 AND k.is_omk_dish = 1)
      )
        THROW 51004, N'Omakase seating policy: the reservation preorder is not allowed for these tables.', 1;
    END`);
  await pool.request().batch(`
    CREATE OR ALTER TRIGGER dbo.TR_Orders_OmakasePolicy ON dbo.Orders AFTER UPDATE AS
    BEGIN
      SET NOCOUNT ON;
      IF NOT (UPDATE(table_id) OR UPDATE(reservation_id)) RETURN;
      IF EXISTS (
        SELECT 1 FROM inserted o
        JOIN dbo.OrderItems i ON i.order_id = o.order_id
        JOIN dbo.Dishes d ON d.dish_id = i.dish_id
        LEFT JOIN dbo.MenuCategories c ON c.category_id = d.category_id
        OUTER APPLY (
          SELECT CASE
            WHEN o.table_id IS NOT NULL THEN (
              SELECT CASE WHEN a.area_name LIKE N'%omakase%' THEN 1 ELSE 0 END
              FROM dbo.RestaurantTables t JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
              WHERE t.table_id = o.table_id
            )
            ELSE COALESCE(
              (SELECT MIN(CASE WHEN a.area_name LIKE N'%omakase%' THEN 1 ELSE 0 END)
               FROM dbo.ReservationTables rt
               JOIN dbo.RestaurantTables t ON t.table_id = rt.table_id
               JOIN dbo.RestaurantAreas a ON a.area_id = t.area_id
               WHERE rt.reservation_id = o.reservation_id),
              (SELECT CASE WHEN a.area_name LIKE N'%omakase%' THEN 1 ELSE 0 END
               FROM dbo.Reservations r JOIN dbo.RestaurantAreas a ON a.area_id = r.preferred_area_id
               WHERE r.reservation_id = o.reservation_id)
            )
          END AS is_omk_table
        ) seating
        ${dishKind}
        WHERE (ISNULL(seating.is_omk_table, 0) = 1 AND k.is_bd = 0
                 AND k.is_omk_dish = 0)
           OR (ISNULL(seating.is_omk_table, 0) = 0 AND k.is_omk_dish = 1)
      )
        THROW 51005, N'Omakase seating policy: this order cannot be assigned to the selected table.', 1;
    END`);
  console.log("[DB] Omakase policy triggers installed.");
}
