SET XACT_ABORT ON;
BEGIN TRANSACTION;
DECLARE @lock int;
EXEC @lock=sp_getapplock @Resource=N'FUKU_REALTIME_SCHEMA', @LockMode='Exclusive', @LockOwner='Transaction';
IF @lock < 0 THROW 50001, 'Could not lock the realtime schema.', 1;
IF COL_LENGTH('dbo.UserAccounts','session_version') IS NULL
  ALTER TABLE dbo.UserAccounts ADD session_version INT NOT NULL CONSTRAINT DF_UserAccounts_session_version DEFAULT 0;
IF COL_LENGTH('dbo.UserAccounts','session_revoked_at') IS NULL
  ALTER TABLE dbo.UserAccounts ADD session_revoked_at datetime2(0) NULL;
IF COL_LENGTH('dbo.KitchenDevices','session_version') IS NULL
  ALTER TABLE dbo.KitchenDevices ADD session_version INT NOT NULL CONSTRAINT DF_KitchenDevices_session_version DEFAULT 0;
COMMIT;
