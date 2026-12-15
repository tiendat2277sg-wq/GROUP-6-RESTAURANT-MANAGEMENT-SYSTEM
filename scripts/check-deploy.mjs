import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readDeployEnv,validateDeployEnv} from './deploy-env.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const arg = process.argv.find(value=>value.startsWith('--env='));
const filename = path.resolve(root,arg ? arg.slice(6) : '.env.vercel.local');
const env = readDeployEnv(filename);
const issues = validateDeployEnv(env);
const linked = fs.existsSync('.vercel/project.json');
const excluded = new Set(['node_modules','dist','dist-check','.git','.vercel','runtime','local-data','uploads']);
function bytesIn(directory) {
  let total=0;
  for(const item of fs.readdirSync(directory,{withFileTypes:true})) {
    if(item.isSymbolicLink() || excluded.has(item.name) || item.name.startsWith('.env')) continue;
    const file=path.join(directory,item.name);
    total+=item.isDirectory()?bytesIn(file):fs.statSync(file).size;
  }
  return total;
}
const sourceBytes = ['frontend','backend','scripts'].reduce((sum,dir)=>sum+bytesIn(dir),0);
const report = {checkedAt:new Date().toISOString(),environmentFileExists:fs.existsSync(filename),linked,
  environmentIssues:issues,sourceBytesEstimate:sourceBytes,hobbyCliWithin100MB:sourceBytes<=100*1024*1024,probes:[],readyToTryPreview:false,
  manualChecks:['Remote database schema/data and UTC+7 SQL server clock verified','Preview and Production resources separated',
    'Fluid Compute enabled','Hobby external minute scheduler or Pro cron configured','payOS webhook and Google origins updated',
    'Current code/source package reviewed; local demo accounts and secret keys reviewed before public use']};
// Optional read-only connectivity probes. Never run migrations or seed data here.
if (process.argv.includes('--probe') && !issues.length) {
  const sql = (await import('mssql')).default;
  let pool;
  try {
    pool = await new sql.ConnectionPool({server:env.DB_SERVER,port:Number(env.DB_PORT)||1433,database:env.DB_DATABASE,
      user:env.DB_USER,password:env.DB_PASSWORD,connectionTimeout:10000,requestTimeout:10000,
      options:{encrypt:true,trustServerCertificate:false}}).connect();
    const result = (await pool.request().query(`SELECT
      DATEDIFF(MINUTE,SYSUTCDATETIME(),SYSDATETIME()) AS offset_minutes,
      CASE WHEN OBJECT_ID('dbo.UserAccounts','U') IS NOT NULL THEN 1 ELSE 0 END AS has_users,
      CASE WHEN COL_LENGTH('dbo.UserAccounts','session_version') IS NOT NULL THEN 1 ELSE 0 END AS has_session_version,
      CASE WHEN COL_LENGTH('dbo.UserAccounts','force_password_reset') IS NOT NULL THEN 1 ELSE 0 END AS has_force_reset`)).recordset[0];
    report.probes.push({service:'SQL',connected:true,schema:result});
    if (result.offset_minutes!==420) issues.push('SQL time: current app assumes SQL server local time UTC+7; audit before release');
    if (!result.has_users || !result.has_session_version || !result.has_force_reset) issues.push('SQL schema: restore current database and required migrations first');
  } catch { report.probes.push({service:'SQL',connected:false}); issues.push('SQL connection failed; check host, TLS, firewall and app credentials'); }
  finally { if(pool) await pool.close(); }
  const {createClient} = await import('redis');
  const redis = createClient({url:env.REDIS_URL,socket:{connectTimeout:8000,reconnectStrategy:false}});
  redis.on('error',()=>{});
  try { await redis.connect(); report.probes.push({service:'Redis',connected:(await redis.ping())==='PONG'}); }
  catch { report.probes.push({service:'Redis',connected:false}); issues.push('Redis connection failed; check TCP/TLS URL and network access'); }
  finally { if(redis.isOpen) redis.destroy(); }
}
report.readyToTryPreview = !issues.length && linked;
fs.mkdirSync('local-data/environment',{recursive:true});
fs.writeFileSync('local-data/environment/deploy-readiness.json',JSON.stringify(report,null,2)+'\n');
console.log('Deployment readiness (no secret values):');
console.log(`Vercel link: ${linked?'present':'missing — run vercel login and vercel link'}`);
console.log(`Source estimate: ${Math.ceil(sourceBytes/1024/1024)} MiB. ${report.hobbyCliWithin100MB?'Within Hobby CLI size limit.':'Exceeds Hobby CLI size limit: use Git import for Hobby; CLI requires a suitable plan or a smaller source.'}`);
for (const issue of issues) console.log(`- ${issue}`);
console.log('Manual release checks remain in DEPLOY-CHECKLIST-VI.md. This check does not certify a production release.');
process.exitCode = report.readyToTryPreview ? 0 : 1;
