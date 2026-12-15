import fs from 'node:fs/promises';
import dotenv from 'dotenv';

try {
  const envFile = process.argv[2] || '.env.vercel.local';
  const settings = dotenv.parse(await fs.readFile(envFile, 'utf8'));
  for (const key of ['DB_SERVER', 'DB_DATABASE', 'DB_USER', 'DB_PASSWORD']) {
    if (!settings[key]) throw new Error(`Missing ${key} in the migration environment file.`);
  }
  if (['localhost','127.0.0.1','::1','[::1]'].includes(settings.DB_SERVER.toLowerCase())
    || /^(master|tempdb|model|msdb)$/i.test(settings.DB_DATABASE)) {
    throw new Error('Select the deployed restaurant database.');
  }
  Object.assign(process.env, {
    DB_SERVER:settings.DB_SERVER, DB_PORT:settings.DB_PORT || '1433', DB_DATABASE:settings.DB_DATABASE,
    DB_USER:settings.DB_USER, DB_PASSWORD:settings.DB_PASSWORD,
    VERCEL:'1', DB_TRUST_SERVER_CERTIFICATE:'false',
  });
  const {getRawPool} = await import('./db.js');
  const {applyProductionMigrations} = await import('./services/productionMigrations.js');
  const pool = await getRawPool();
  try {
    await applyProductionMigrations(pool, settings.DB_DATABASE);
    console.log('Restaurant database migrations applied.');
  } finally {
    await pool.close();
  }
} catch (error) {
  console.error('Migration failed:', error.message);
  process.exitCode = 1;
}
