import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const config = JSON.parse(fs.readFileSync('vercel.json','utf8'));
// Hobby uses an external minute scheduler; Pro can use Vercel Cron.
delete config.crons;
fs.writeFileSync('vercel.json', JSON.stringify(config,null,2)+'\n');
fs.writeFileSync('vercel.pro.json', JSON.stringify({...config,crons:[{path:'/api/cron/maintenance',schedule:'* * * * *'}]},null,2)+'\n');
const target = '.env.vercel.local';
if (!fs.existsSync(target)) {
  let template = fs.readFileSync('.env.vercel.example','utf8');
  for (const key of ['JWT_SECRET','CRON_SECRET']) template = template.replace(new RegExp(`^${key}=$`,'m'),`${key}=${randomBytes(32).toString('hex')}`);
  fs.writeFileSync(target, template, {flag:'wx',mode:0o600});
  console.log('Created .env.vercel.local with new private JWT/cron secrets. No existing application env was copied.');
} else console.log('Kept existing .env.vercel.local unchanged.');
console.log('Prepared Hobby/default and Pro configs. No login, resource creation, migration or deployment performed.');
console.log('Next: fill .env.vercel.local privately, then npm run check:deploy. See DEPLOY-CHECKLIST-VI.md.');
