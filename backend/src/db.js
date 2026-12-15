import { ensureOmakaseSchema } from "./services/omakaseSchema.js";
import { memoizeString } from "./utils/memoizeString.js";
import { readFile } from 'node:fs/promises';
import sql from './sql-driver.js';
import { bindParams, isConnectionLost } from './utils/sqlParams.js';
import { localHostedDatabase } from "./config.js";

export const databaseConnectionConfig = (database = process.env.DB_DATABASE || "System_Restaurant") => ({
  ...(process.env.DB_TRUSTED_CONNECTION === 'true' ? { connectionString: 'Driver={ODBC Driver 18 for SQL Server};Server='+ (process.env.DB_SERVER || 'localhost') +';Database='+ database +';Trusted_Connection=Yes;Encrypt=No;TrustServerCertificate=Yes;' } : {}),
  server: process.env.DB_SERVER || "localhost",
  port: Number(process.env.DB_PORT) || 1433,
  database,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  options: {
    // SQL uses GETDATE()/SYSDATETIME() (server local time, UTC+7). Read/write
    // DATETIME values as local time so displayed times are not shifted +7h.
    useUTC: false,
    encrypt: process.env.VERCEL === "1" || process.env.DB_ENCRYPT === "true",
    trustServerCertificate: process.env.DB_TRUST_SERVER_CERTIFICATE !== "false",
  },
});

// The hosted SQL Server clock is not UTC+7 (SmarterASP runs on US time).
// Rewrite SQL time functions so every query and column default uses
// Vietnam time derived from UTC, regardless of the server time zone.
const VN_NOW = "DATEADD(HOUR, 7, SYSUTCDATETIME())";
function rewriteClock(text) {
  return text
    .replace(/\bSYSDATETIME\s*\(\s*\)/gi, VN_NOW)
    .replace(/\b(?:GETDATE|CURRENT_TIMESTAMP)\s*\(\s*\)/gi, `CAST(${VN_NOW} AS datetime)`)
    .replace(/\bGETUTCDATE\s*\(\s*\)/gi, "CAST(SYSUTCDATETIME() AS datetime)");
}
export const toVietnamClock = memoizeString((text) => (typeof text === "string" ? rewriteClock(text) : text));
if (!sql.Request.prototype.__vnClockPatched) {
  for (const method of ["query", "batch"]) {
    const original = sql.Request.prototype[method];
    sql.Request.prototype[method] = function (command, ...rest) {
      return original.call(this, toVietnamClock(command), ...rest);
    };
  }
  sql.Request.prototype.__vnClockPatched = true;
}

let poolPromise;

function getPool() {
  if (!poolPromise) {
    poolPromise = sql.connect(databaseConnectionConfig()).then(async (pool) => {
      // Automatic pool reset on connection loss or socket hang up
      pool.on("error", (err) => {
        console.error("[DB] Connection pool error:", err.message);
        if (
          err.code === "ECONNRESET" ||
          err.message.includes("Connection lost") ||
          err.message.includes("socket hang up")
        ) {
          console.log("[DB] Resetting poolPromise to allow reconnection on next query.");
          poolPromise = null;
        }
      });

      const isInitScript = process.argv.some(arg =>
        arg.includes("run_master_schema") ||
        arg.includes("seed") ||
        arg.includes("migrate")
      );
      if (isInitScript || localHostedDatabase || process.env.VERCEL === '1') {
        return pool;
      }

      // The connection already targets the configured database. Never run CREATE DATABASE or USE from the master file.
      const {recordset:[schemaState]} = await pool.request().query(`
        SELECT OBJECT_ID(N'dbo.UserAccounts', N'U') AS accounts,
          (SELECT COUNT(*) FROM sys.tables WHERE is_ms_shipped=0) AS table_count;`);
      if (!schemaState.accounts) {
        if (schemaState.table_count || process.env.LOCAL_ONLY !== 'true')
          throw new Error('Database is not initialized. Initialize a fresh local database or restore the deployment backup.');
        const schema = await readFile(new URL("../../database/System_Restaurant.sql", import.meta.url), "utf8");
        const transaction = pool.transaction();
        await transaction.begin();
        try {
          await transaction.request().query(`
            DECLARE @lock int;
            EXEC @lock=sp_getapplock @Resource=N'FUKU_MASTER_SCHEMA', @LockMode='Exclusive', @LockOwner='Transaction';
            IF @lock < 0 THROW 50001, 'Could not lock the database for initialization.', 1;
            IF EXISTS (SELECT 1 FROM sys.tables WHERE is_ms_shipped=0)
              THROW 50001, 'Database is not empty. Use incremental migrations.', 1;`);
          for (const batch of schema.slice(schema.indexOf('-- MODULE 1:')).split(/^\s*GO\s*$/im)) {
            if (batch.trim()) await transaction.request().batch(batch);
          }
          await transaction.commit();
        } catch (error) {
          await transaction.rollback().catch(() => {});
          throw error;
        }
      }

      // ── Fast startup: run all schema migrations in 2 parallel batches ─────
      // Batch 1: structural schema changes (idempotent)
      const schemaBatch = pool.request().query(`
IF COL_LENGTH('dbo.OtpTokens','failed_attempts') IS NULL
  ALTER TABLE dbo.OtpTokens ADD failed_attempts INT NOT NULL DEFAULT 0;
IF COL_LENGTH('dbo.UserAccounts','session_version') IS NULL
  ALTER TABLE dbo.UserAccounts ADD session_version INT NOT NULL DEFAULT 0;
        IF OBJECT_ID(N'dbo.StaffWorkPeriods', N'U') IS NULL
        BEGIN
          CREATE TABLE dbo.StaffWorkPeriods (
            period_id INT IDENTITY PRIMARY KEY,
            user_id INT NOT NULL REFERENCES dbo.UserAccounts(user_id),
            started_at DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
            ended_at DATETIME2 NULL
          );
          CREATE UNIQUE INDEX UX_StaffWorkPeriods_open ON dbo.StaffWorkPeriods(user_id) WHERE ended_at IS NULL;
        END;
        -- 0. Manager -> Admin report review loop. Older local databases were
        --    created before this table existed, which made every
        --    /admin/reports/submissions and /staff/reports/upload call fail (500).
        IF OBJECT_ID(N'dbo.ReportSubmissions', N'U') IS NULL
        BEGIN
          CREATE TABLE dbo.ReportSubmissions (
            submission_id     INT IDENTITY(1,1) NOT NULL,
            manager_id        INT NOT NULL,
            report_type       NVARCHAR(50) NOT NULL,
            date_range_from   DATETIME2(0) NULL,
            date_range_to     DATETIME2(0) NULL,
            file_reference    NVARCHAR(255) NOT NULL,
            intent_json       NVARCHAR(MAX) NULL,
            status            NVARCHAR(20) NOT NULL CONSTRAINT DF_ReportSubmissions_status DEFAULT N'Submitted',
            submitted_at      DATETIME2(0) NOT NULL CONSTRAINT DF_ReportSubmissions_submitted_at DEFAULT SYSDATETIME(),
            reviewed_by       INT NULL,
            reviewed_at       DATETIME2(0) NULL,
            CONSTRAINT PK_ReportSubmissions PRIMARY KEY (submission_id),
            CONSTRAINT FK_ReportSubmissions_Manager FOREIGN KEY (manager_id) REFERENCES dbo.UserAccounts(user_id),
            CONSTRAINT FK_ReportSubmissions_ReviewedBy FOREIGN KEY (reviewed_by) REFERENCES dbo.UserAccounts(user_id)
          );
        END;

        -- 1. RestaurantTables status constraint
        IF OBJECT_ID('dbo.CK_RestaurantTables_status', 'C') IS NOT NULL
          ALTER TABLE dbo.RestaurantTables DROP CONSTRAINT CK_RestaurantTables_status;
        ALTER TABLE dbo.RestaurantTables ADD CONSTRAINT CK_RestaurantTables_status CHECK (
          table_status IN (N'Available', N'Reserved', N'Occupied', N'Cleaning', N'Inactive')
        );

        -- 2. Reservations status constraint
        IF OBJECT_ID('dbo.CK_Reservations_status', 'C') IS NOT NULL
          ALTER TABLE dbo.Reservations DROP CONSTRAINT CK_Reservations_status;
        
        -- Sanitize old values to prevent check constraint conflicts
        UPDATE dbo.Reservations SET reservation_status = N'Await Check-in' WHERE reservation_status IN (N'Confirmed', N'Confirm');
        UPDATE dbo.Reservations SET reservation_status = N'Dining' WHERE reservation_status IN (N'Checked-in', N'Check-in');
        UPDATE dbo.Reservations SET reservation_status = N'Cancelled' WHERE reservation_status IN (N'Reject Check-in', N'Check-in Rejected', N'Rejected');
        
        -- Fallback safety update for any unknown/outdated values
        UPDATE dbo.Reservations
        SET reservation_status = N'Cancelled'
        WHERE reservation_status NOT IN (
          N'Pending Request', N'Awaiting Deposit', N'Await Check-in',
          N'Dining', N'Pending Payment', N'Completed', N'Cancelled', N'No Show'
        );

        ALTER TABLE dbo.Reservations ADD CONSTRAINT CK_Reservations_status CHECK (
          reservation_status IN (
            N'Pending Request', N'Awaiting Deposit', N'Await Check-in',
            N'Dining', N'Pending Payment', N'Completed', N'Cancelled', N'No Show'
          )
        );

        -- 3. Promotions.applicable_to
        IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE Name=N'applicable_to' AND Object_ID=OBJECT_ID(N'dbo.Promotions'))
          ALTER TABLE dbo.Promotions ADD applicable_to NVARCHAR(50) NOT NULL DEFAULT 'Both';

        -- 4. UserAccounts.force_password_reset
        IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE Name=N'force_password_reset' AND Object_ID=OBJECT_ID(N'dbo.UserAccounts'))
          ALTER TABLE dbo.UserAccounts ADD force_password_reset BIT NOT NULL CONSTRAINT DF_UserAccounts_force_pw_reset DEFAULT 0;

        -- 5. KitchenDevices table
        IF NOT EXISTS (SELECT 1 FROM sys.objects WHERE object_id=OBJECT_ID(N'dbo.KitchenDevices') AND type='U')
        BEGIN
          CREATE TABLE dbo.KitchenDevices (
            device_id            INT IDENTITY(1,1) NOT NULL,
            device_name          NVARCHAR(100) NOT NULL,
            device_pin_hash      VARCHAR(255) NOT NULL,
            station_category_ids NVARCHAR(500) NULL,
            is_active            BIT NOT NULL DEFAULT 1,
            pin_fail_count       TINYINT NOT NULL DEFAULT 0,
            pin_locked_until     DATETIME2(0) NULL,
            created_by           INT NOT NULL,
            created_at           DATETIME2(0) NOT NULL DEFAULT SYSDATETIME(),
            last_active_at       DATETIME2(0) NULL,
            CONSTRAINT PK_KitchenDevices PRIMARY KEY (device_id),
            CONSTRAINT FK_KitchenDevices_CreatedBy FOREIGN KEY (created_by) REFERENCES dbo.UserAccounts(user_id),
            CONSTRAINT CK_KitchenDevices_fail_count CHECK (pin_fail_count >= 0)
          );
        END;

        -- 6. KitchenTickets extra columns
        IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE Name=N'device_id' AND Object_ID=OBJECT_ID(N'dbo.KitchenTickets'))
          ALTER TABLE dbo.KitchenTickets ADD device_id INT NULL;
        IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE Name=N'updated_at' AND Object_ID=OBJECT_ID(N'dbo.KitchenTickets'))
          ALTER TABLE dbo.KitchenTickets ADD updated_at DATETIME2(0) NOT NULL CONSTRAINT DF_KitchenTickets_updated_at DEFAULT SYSDATETIME();

        -- 7. RestaurantTables position columns
        IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE Name=N'position_x' AND Object_ID=OBJECT_ID(N'dbo.RestaurantTables'))
          ALTER TABLE dbo.RestaurantTables ADD position_x SMALLINT NOT NULL CONSTRAINT DF_RestaurantTables_px DEFAULT 0;
        IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE Name=N'position_y' AND Object_ID=OBJECT_ID(N'dbo.RestaurantTables'))
          ALTER TABLE dbo.RestaurantTables ADD position_y SMALLINT NOT NULL CONSTRAINT DF_RestaurantTables_py DEFAULT 0;

        -- 8. Drop Roles name check constraint to support custom roles
        IF OBJECT_ID('dbo.CK_Roles_role_name', 'C') IS NOT NULL
          ALTER TABLE dbo.Roles DROP CONSTRAINT CK_Roles_role_name;

        -- 9. TableOccupancySessions
        IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'TableOccupancySessions' AND schema_id = SCHEMA_ID('dbo'))
        BEGIN
            CREATE TABLE dbo.TableOccupancySessions (
                session_id            INT IDENTITY(1,1) NOT NULL,
                table_id              SMALLINT NOT NULL,
                reservation_id        INT NULL,
                order_id              INT NULL,
                guest_count           TINYINT NOT NULL CONSTRAINT DF_TOS_guest_count DEFAULT 1,
                check_in_at           DATETIME2(0) NOT NULL CONSTRAINT DF_TOS_check_in_at DEFAULT SYSDATETIME(),
                estimated_duration_min INT NOT NULL,
                buffer_min            INT NOT NULL CONSTRAINT DF_TOS_buffer_min DEFAULT 15,
                estimated_release_at  DATETIME2(0) NOT NULL,
                released_at           DATETIME2(0) NULL,
                release_trigger       NVARCHAR(30) NULL,
                released_by_staff_id  INT NULL,
                overrun_alerted       BIT NOT NULL CONSTRAINT DF_TOS_overrun_alerted DEFAULT 0,
                created_at            DATETIME2(0) NOT NULL CONSTRAINT DF_TOS_created_at DEFAULT SYSDATETIME(),
                updated_at            DATETIME2(0) NOT NULL CONSTRAINT DF_TOS_updated_at DEFAULT SYSDATETIME(),
                CONSTRAINT PK_TableOccupancySessions PRIMARY KEY (session_id),
                CONSTRAINT FK_TOS_RestaurantTables FOREIGN KEY (table_id)
                    REFERENCES dbo.RestaurantTables(table_id) ON DELETE CASCADE,
                CONSTRAINT FK_TOS_Reservations FOREIGN KEY (reservation_id)
                    REFERENCES dbo.Reservations(reservation_id) ON DELETE SET NULL,
                CONSTRAINT FK_TOS_Orders FOREIGN KEY (order_id)
                    REFERENCES dbo.Orders(order_id),
                CONSTRAINT FK_TOS_Staff FOREIGN KEY (released_by_staff_id)
                    REFERENCES dbo.UserAccounts(user_id),
                CONSTRAINT CK_TOS_release_trigger CHECK (
                    release_trigger IN (N'OnlinePayment', N'StaffCashConfirm', N'ManualRelease') OR release_trigger IS NULL
                ),
                CONSTRAINT CK_TOS_duration CHECK (estimated_duration_min > 0),
                CONSTRAINT CK_TOS_buffer CHECK (buffer_min >= 0)
            );

            CREATE INDEX IX_TOS_table_open ON dbo.TableOccupancySessions(table_id, released_at)
                WHERE released_at IS NULL;

            CREATE INDEX IX_TOS_overrun_check ON dbo.TableOccupancySessions(estimated_release_at, released_at, overrun_alerted)
                WHERE released_at IS NULL;
        END;

        -- 10. Update CK_Notifications_type
        IF EXISTS (
            SELECT 1 FROM sys.check_constraints
            WHERE name = 'CK_Notifications_type'
            AND parent_object_id = OBJECT_ID('dbo.Notifications')
        )
        BEGIN
            ALTER TABLE dbo.Notifications DROP CONSTRAINT CK_Notifications_type;
        END;

        ALTER TABLE dbo.Notifications ADD CONSTRAINT CK_Notifications_type CHECK (
            notification_type IN (
                N'Booking Confirmed', N'Booking Rejected', N'Booking Cancelled', N'Booking Reminder',
                N'Booking Changed', N'Order Ready', N'Payment Receipt', N'Promotion',
                N'System', N'Overrun Warning'
            )
        );

        -- 11. RestaurantSettings cleaning_buffer_min & Opening Hours defaults
        IF NOT EXISTS (SELECT 1 FROM dbo.RestaurantSettings WHERE setting_key = N'cleaning_buffer_min')
        BEGIN
            INSERT INTO dbo.RestaurantSettings (setting_key, setting_value, description, updated_by)
            VALUES (N'cleaning_buffer_min', N'15', N'Buffer minutes added to EstimatedDuration to calculate EstimatedReleaseTime', 1);
        END;

        IF NOT EXISTS (SELECT 1 FROM dbo.RestaurantSettings WHERE setting_key = N'hours_mon_thu')
            INSERT INTO dbo.RestaurantSettings (setting_key, setting_value, description, updated_by) VALUES (N'hours_mon_thu', N'7:00 AM — 12:00 AM', N'Opening hours: Monday to Thursday', 1);
        IF NOT EXISTS (SELECT 1 FROM dbo.RestaurantSettings WHERE setting_key = N'hours_fri_sat')
            INSERT INTO dbo.RestaurantSettings (setting_key, setting_value, description, updated_by) VALUES (N'hours_fri_sat', N'7:00 AM — 12:00 AM', N'Opening hours: Friday to Saturday', 1);
        IF NOT EXISTS (SELECT 1 FROM dbo.RestaurantSettings WHERE setting_key = N'hours_sunday')
            INSERT INTO dbo.RestaurantSettings (setting_key, setting_value, description, updated_by) VALUES (N'hours_sunday', N'7:00 PM — 10:00 PM', N'Opening hours: Sunday', 1);
        IF NOT EXISTS (SELECT 1 FROM dbo.RestaurantSettings WHERE setting_key = N'hours_happy')
            INSERT INTO dbo.RestaurantSettings (setting_key, setting_value, description, updated_by) VALUES (N'hours_happy', N'4:00 PM — 7:00 PM Daily', N'Happy Hour timing', 1);
        IF NOT EXISTS (SELECT 1 FROM dbo.RestaurantSettings WHERE setting_key = N'closed_days')
            INSERT INTO dbo.RestaurantSettings (setting_key, setting_value, description, updated_by) VALUES (N'closed_days', N'', N'Closed days or dates (e.g. Sunday or 2026-07-27)', 1);

        -- 12. Customer-owned loyalty promotions
        IF OBJECT_ID(N'dbo.CustomerPromotions', N'U') IS NULL
        BEGIN
          CREATE TABLE dbo.CustomerPromotions (
            customer_promotion_id INT IDENTITY(1,1) NOT NULL,
            customer_id INT NOT NULL,
            promotion_id INT NOT NULL,
            points_spent INT NOT NULL,
            promo_code NVARCHAR(50) NOT NULL,
            status NVARCHAR(20) NOT NULL CONSTRAINT DF_CustomerPromotions_status DEFAULT N'active',
            redeemed_at DATETIME2(0) NOT NULL CONSTRAINT DF_CustomerPromotions_redeemed DEFAULT SYSDATETIME(),
            expires_at DATETIME2(0) NOT NULL,
            used_at DATETIME2(0) NULL,
            used_in_order_id INT NULL,
            used_in_reservation_id INT NULL,
            CONSTRAINT PK_CustomerPromotions PRIMARY KEY (customer_promotion_id),
            CONSTRAINT UQ_CustomerPromotions_code UNIQUE (promo_code),
            CONSTRAINT FK_CustomerPromotions_Customer FOREIGN KEY (customer_id) REFERENCES dbo.UserAccounts(user_id) ON DELETE CASCADE,
            CONSTRAINT FK_CustomerPromotions_Promotions FOREIGN KEY (promotion_id) REFERENCES dbo.Promotions(promotion_id) ON DELETE CASCADE,
            CONSTRAINT FK_CustomerPromotions_Orders FOREIGN KEY (used_in_order_id) REFERENCES dbo.Orders(order_id) ON DELETE SET NULL,
            CONSTRAINT FK_CustomerPromotions_Reservations FOREIGN KEY (used_in_reservation_id) REFERENCES dbo.Reservations(reservation_id) ON DELETE SET NULL,
            CONSTRAINT CK_CustomerPromotions_status CHECK (status IN (N'active', N'used', N'expired'))
          );
        END;
        IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_CustomerPromotions_StatusExpiry' AND object_id = OBJECT_ID(N'dbo.CustomerPromotions'))
          CREATE INDEX IX_CustomerPromotions_StatusExpiry ON dbo.CustomerPromotions (status, expires_at);

      `).then(() => console.log("[DB] Schema synchronized."))
        .catch((err) => console.error("[DB] Schema sync error:", err.message));

      // Default demo accounts (phuadmin / phumanager @phurai.vn) are no longer auto-created.
      // Accounts are managed in the database / Admin page only.
      const adminBatch = pool.request().query(`SELECT 1 AS ok;`)
        .then(() => console.log("[DB] Admin accounts synchronized."))
        .catch((err) => console.error("[DB] Admin upsert error:", err.message));


      // Run startup migrations serially.  Running DDL and account upserts in
      // parallel can race on a fresh database and produce transient constraint
      // errors even though both batches are individually idempotent.
      await adminBatch;
      await schemaBatch;
      const sessionMigration = new URL("../../database/migrations/003_realtime_session_versions.sql", import.meta.url);
      await pool.request().batch(await readFile(sessionMigration, "utf8"));
      const intentMigration = new URL("../../database/2026-11-08-payment-intents.sql", import.meta.url);
      await pool.request().batch(await readFile(intentMigration, "utf8"));

      try {
        await ensureOmakaseSchema(pool);
      } catch (err) {
        console.error("[DB] Omakase area seed error:", err.message);
      }

      return pool;
    }).catch(error=>{poolPromise=undefined;throw error;});
  }

  return poolPromise;
}

const rewriteSqlForSqlServer = memoizeString(rewriteSqlRaw);
function rewriteSqlRaw(statement) {
  let rewritten = statement
    .replace(/`([^`]+)`/g, "[$1]")
    .replace(/TABLE_SCHEMA\s*=\s*DATABASE\(\)/gi, "TABLE_CATALOG = DB_NAME()");

  rewritten = rewritten.replace(
    /^\s*SELECT\s+\*\s+FROM\s+(\[[^\]]+\])([\s\S]*?)\s+LIMIT\s+1\s*$/i,
    "SELECT TOP 1 * FROM $1$2"
  );

  return rewritten;
}

async function runQuery(executor, statement, params = []) {
  const request = executor.request();
  const sqlText = bindParams(request, rewriteSqlForSqlServer(statement), params);
  const result = await request.query(sqlText);
  return [result.recordset || [], result];
}

const pool = {
  async query(statement, params = []) {
    try {
      const connection = await getPool();
      return await runQuery(connection, statement, params);
    } catch (err) {
      if (isConnectionLost(err)) {
        console.log("[DB] Connection loss detected on query. Resetting poolPromise.");
        poolPromise = null;
      }
      throw err;
    }
  },

  async getConnection() {
    try {
      const connection = await getPool();
      const transaction = new sql.Transaction(connection);
      // Track state so commit/rollback are safe to call from catch/finally blocks:
      // a rollback after a failed begin(), or a second rollback, must not throw and
      // mask the original error.
      let state = "idle"; // idle -> active -> done

      return {
        async beginTransaction() {
          await transaction.begin();
          state = "active";
        },
        async query(statement, params = []) {
          return runQuery(transaction, statement, params);
        },
        request() {
          return transaction.request();
        },
        async commit() {
          if (state !== "active") return;
          state = "done";
          await transaction.commit();
        },
        async rollback() {
          if (state !== "active") return;
          state = "done";
          try {
            await transaction.rollback();
          } catch (err) {
            // The server may already have aborted the transaction (e.g. XACT_ABORT).
            if (err?.code !== "EABORT" && err?.code !== "ENOTBEGUN") throw err;
          }
        },
        release() {
          // Safety net: a handler that returned/threw without commit or rollback
          // would otherwise leave the transaction (and its locks) open.
          if (state === "active") {
            state = "done";
            transaction.rollback().catch(() => {});
          }
        },
      };
    } catch (err) {
      if (isConnectionLost(err)) {
        console.log("[DB] Connection loss detected on getConnection. Resetting poolPromise.");
        poolPromise = null;
      }
      throw err;
    }
  },
};

export async function createDbRequest() {
  try {
    const connection = await getPool();
    return connection.request();
  } catch (err) {
    if (isConnectionLost(err)) {
      poolPromise = null;
    }
    throw err;
  }
}

export async function getRawPool() {
  try {
    return await getPool();
  } catch (err) {
    if (isConnectionLost(err)) {
      poolPromise = null;
    }
    throw err;
  }
}

export default pool;
