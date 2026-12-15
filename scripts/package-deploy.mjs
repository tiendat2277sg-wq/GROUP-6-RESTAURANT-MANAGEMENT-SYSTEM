import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
process.chdir(root);
const stamp=new Date().toISOString().replace(/[:.]/g,'-');
const out=path.join(root,'local-data/packages');
const stage=path.join(out,`fuku-vercel-${stamp}`);
fs.mkdirSync(stage,{recursive:true});
const skipDirs=new Set(['node_modules','.git','.vercel','dist','dist-check','runtime','uploads','local-data','__pycache__']);
const files=[];
function copy(relative) {
  const source=path.join(root,relative), name=path.basename(relative), stat=fs.lstatSync(source);
  if(stat.isSymbolicLink())return;
  if(stat.isDirectory()) {
    if(skipDirs.has(name))return;
    for(const child of fs.readdirSync(source))copy(path.join(relative,child));
    return;
  }
  if ((name.startsWith('.env') && name!=='.env.vercel.example') || /\.(local|log|zip|bak|sql|db|sqlite|pem|key|pfx|p12|orig|rej)$/i.test(name))return;
  const target=path.join(stage,relative);
  fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.copyFileSync(source,target);
  files.push({path:relative.replaceAll('\\','/'),sha256:createHash('sha256').update(fs.readFileSync(source)).digest('hex')});
}
for(const entry of ['frontend','backend','scripts','package.json','package-lock.json','vercel.json','vercel.pro.json',
  '.vercelignore','.gitignore','.env.vercel.example','VERCEL-DEPLOY.md','DEPLOY-CHECKLIST-VI.md'])copy(entry);
fs.writeFileSync(path.join(stage,'SOURCE-MANIFEST.json'),JSON.stringify({createdAt:new Date().toISOString(),
  note:'Source snapshot only; no database, uploaded files, environment secrets or dependencies. Install using npm ci.',files},null,2)+'\n');
const archive=stage+'.zip';
const result=spawnSync('tar.exe',['-a','-c','-f',archive,'-C',stage,'.'],{encoding:'utf8',windowsHide:true});
if(result.status!==0)throw Error('Source archive failed; staging snapshot is retained.');
const listed=spawnSync('tar.exe',['-t','-f',archive],{encoding:'utf8',windowsHide:true});
if(listed.status!==0)throw Error('Cannot verify source archive.');
const entries=listed.stdout.split(/\r?\n/).filter(Boolean);
if(entries.some(value=>value.split('/').some(part=>skipDirs.has(part)) || (/\/\.env/.test(value) && !value.endsWith('/.env.vercel.example'))))throw Error('Archive contains an excluded path. Do not distribute.');
console.log(`Created and verified: ${path.relative(root,archive)}`);
console.log(`Source files: ${files.length}; archive bytes: ${fs.statSync(archive).size}. Private env and database excluded.`);
