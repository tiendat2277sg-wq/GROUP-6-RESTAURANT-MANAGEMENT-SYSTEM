export function missingCloudSettings(env=process.env) {
  const required=['DB_SERVER','DB_DATABASE','DB_USER','DB_PASSWORD','APP_URL','JWT_SECRET','CRON_SECRET','REDIS_URL'];
  const missing=required.filter(key=>!env[key]);
  if (!env.BLOB_READ_WRITE_TOKEN && !env.BLOB_STORE_ID) missing.push('BLOB_STORE_ID or BLOB_READ_WRITE_TOKEN');
  return missing;
}
