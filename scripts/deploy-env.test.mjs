import test from 'node:test';
import assert from 'node:assert/strict';
import {validateDeployEnv} from './deploy-env.mjs';
const valid = () => ({NODE_ENV:'production',APP_URL:'https://fuku-test.vercel.app',DB_SERVER:'sql.test.internal',
  DB_DATABASE:'Fuku',DB_USER:'application',DB_PASSWORD:'test-only-placeholder-password',DB_ENCRYPT:'true',DB_TRUST_SERVER_CERTIFICATE:'false',
  JWT_SECRET:'a'.repeat(64),CRON_SECRET:'b'.repeat(64),REDIS_URL:'rediss://user:password@redis.test.internal:6379',
  BLOB_STORE_ID:'store_test',SMTP_HOST:'smtp.test.internal',SMTP_PORT:'587',SMTP_USER:'test',SMTP_PASS:'test',SMTP_FROM:'test@test.invalid',
  PAYOS_CLIENT_ID:'test-client',PAYOS_API_KEY:'test-api',PAYOS_CHECKSUM_KEY:'test-checksum',PAYOS_FRONTEND_URL:'https://fuku-test.vercel.app'});
test('accepts a complete cloud environment',()=>assert.deepEqual(validateDeployEnv(valid()),[]));
test('rejects local database, insecure SQL and REST Redis',()=>{
  const errors=validateDeployEnv({...valid(),DB_SERVER:'localhost',DB_ENCRYPT:'false',REDIS_URL:'https://redis.test.internal'});
  for(const key of ['DB_SERVER','SQL TLS','REDIS_URL']) assert.ok(errors.some(e=>e.startsWith(key)));
});
test('rejects wrong payment return domain and inconsistent Google IDs',()=>{
  const errors=validateDeployEnv({...valid(),PAYOS_FRONTEND_URL:'https://other.test',GOOGLE_CLIENT_ID:'a.apps.googleusercontent.com'});
  assert.ok(errors.some(e=>e.startsWith('PAYOS_FRONTEND_URL')));
  assert.ok(errors.some(e=>e.startsWith('Google')));
});
test('rejects placeholders and weak/shared secrets without returning their values',()=>{
  const env={...valid(),JWT_SECRET:'private-short-secret',CRON_SECRET:'private-short-secret',DB_SERVER:'your-sql-server.example.com'};
  const errors=validateDeployEnv(env);
  assert.ok(errors.length>=4);
  assert.ok(!JSON.stringify(errors).includes(env.JWT_SECRET));
});
test('accepts Blob token alternative and trailing-slash origin',()=>{
  const env={...valid(),BLOB_STORE_ID:'',BLOB_READ_WRITE_TOKEN:'test-token',PAYOS_FRONTEND_URL:'https://fuku-test.vercel.app/'};
  assert.deepEqual(validateDeployEnv(env),[]);
});
