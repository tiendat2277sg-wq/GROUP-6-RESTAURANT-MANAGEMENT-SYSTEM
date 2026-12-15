import fs from 'node:fs';
import nodemailer from 'nodemailer';
const user = process.env.FUKU_SENDER, pass = process.env.FUKU_APP_PASS;
if (!/^[\w.%+-]+@[\w.-]+\.[a-z]{2,}$/i.test(user || '') || !/^[a-z0-9]{16}$/i.test(pass || '')) process.exit(2);
const smtp = nodemailer.createTransport({service:'gmail',auth:{user,pass}, connectionTimeout:10000, socketTimeout:15000});
try {
  await smtp.verify();
  const file = fs.existsSync('backend/.env.local') ? 'backend/.env.local' : '.env.local';
  const previous = fs.existsSync(file) ? fs.readFileSync(file,'utf8') : '';
  const kept = previous.split(/\r?\n/).filter(line => !/^\s*(?:export\s+)?SMTP_(USER|PASS|HOST|FROM|PORT)\s*=/.test(line));
  const tmp = file + '.' + process.pid + '.local';
  fs.writeFileSync(tmp, [...kept,'SMTP_HOST=smtp.gmail.com','SMTP_PORT=465','SMTP_USER='+user,'SMTP_FROM='+user,'SMTP_PASS='+pass,''].join('\r\n'), {flag:'wx',mode:0o600});
  fs.renameSync(tmp,file);
} catch(e) { console.error('Gmail setup:', e.code || 'failed'); process.exitCode=1; } finally {smtp.close();}
