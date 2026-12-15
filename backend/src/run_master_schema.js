import { readFile } from 'node:fs/promises';
import sql from './sql-driver.js';
import { databaseConnectionConfig, getRawPool } from './db.js';

const name = process.env.DB_DATABASE;
const seedFull = process.argv.includes('--seed-full');

async function initialize() {
  if (!process.argv.includes('--local-only') || process.env.VERCEL === '1'
    || !['localhost','127.0.0.1','::1'].includes(process.env.DB_SERVER)
    || !/^[a-zA-Z][a-zA-Z0-9_]{0,127}$/.test(name || '')
    || /^(master|tempdb|model|msdb)$/i.test(name)) {
    throw new Error('Initialization requires a named local restaurant database.');
  }

  const master = await new sql.ConnectionPool(databaseConnectionConfig('master')).connect();
  try {
    await master.request().query(`IF DB_ID(N'${name}') IS NULL CREATE DATABASE [${name}];`);
  } finally {
    await master.close();
  }

  const pool = await getRawPool();
  try {
    const transaction = pool.transaction();
    await transaction.begin();
    try {
      await transaction.request().query(`
        DECLARE @lock int;
        EXEC @lock=sp_getapplock @Resource=N'FUKU_MASTER_SCHEMA', @LockMode='Exclusive', @LockOwner='Transaction';
        IF @lock < 0 THROW 50001, 'Could not lock the database for initialization.', 1;
        IF EXISTS (SELECT 1 FROM sys.tables WHERE is_ms_shipped=0)
          THROW 50001, 'Database is not empty. Use incremental migrations.', 1;`);

      const schema = await readFile(new URL('../../database/System_Restaurant.sql', import.meta.url), 'utf8');
      let content = schema.slice(schema.indexOf('-- MODULE 1:'));
      if (seedFull) content = content.split('-- seed-demo.sql')[0];
      for (const batch of content.split(/^\s*GO\s*$/im)) {
        if (batch.trim()) await transaction.request().batch(batch);
      }
      if (seedFull) {
        const {generateAndSeed} = await import('../scripts/seed-local.js');
        await generateAndSeed({request:()=>transaction.request(),query:statement=>transaction.request().query(statement)});
      }
      const qrMigration = await readFile(new URL('../../database/RotateLegacyTableQr.sql', import.meta.url), 'utf8');
      await transaction.request().batch(qrMigration);
      await transaction.commit();
    } catch (error) {
      await transaction.rollback().catch(() => {});
      throw error;
    }

    console.log('Local restaurant database initialized.');
  } finally {
    await pool.close();
  }
}

initialize().catch(error => {
  console.error('Initialization failed:', error.message);
  process.exitCode = 1;
});
