import './config.js';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Readable} from 'node:stream';
import {randomUUID} from 'node:crypto';
import multer from 'multer';

const dir = path.dirname(fileURLToPath(import.meta.url));
export const cloudStorage = process.env.VERCEL === '1';
export function uploadDirectory(kind) {
  return kind === 'reports' ? path.resolve(dir,'../uploads/reports') : path.join(dir,'uploads',kind);
}
export function uploadStorage(kind, filename) {
  if (cloudStorage) return multer.memoryStorage();
  const destination=uploadDirectory(kind);
  fs.mkdirSync(destination,{recursive:true});
  return multer.diskStorage({destination,filename});
}
export async function persistUpload(file, kind, fixedName) {
  if (!cloudStorage) return `/uploads/${kind}/${file.filename}`;
  const ext = path.extname(file.originalname).toLowerCase();
  const filename = fixedName || `${randomUUID()}${ext}`;
  const pathname=`uploads/${kind}/${filename}`;
  const {put}=await import('@vercel/blob');
  await put(pathname,file.buffer,{access:'private',addRandomSuffix:false,allowOverwrite:!!fixedName,contentType:file.mimetype});
  return '/'+pathname;
}
export async function serveUpload(reference,res,{download=false}={}) {
  const match=/^\/uploads\/(avatars|dishes|reports)\/([a-zA-Z0-9_.-]+)$/.exec(reference);
  if (!match) return res.status(400).json({message:'Invalid file reference'});
  const [,kind,name]=match;
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Content-Disposition',`${download?'attachment':'inline'}; filename="${name}"`);
  if (!cloudStorage) {
    const file=path.join(uploadDirectory(kind),name);
    if (!fs.existsSync(file)) return res.status(404).end();
    return res.sendFile(file);
  }
  const {get}=await import('@vercel/blob');
  const result=await get(reference.slice(1),{access:'private'});
  if (result?.statusCode !== 200) return res.status(404).end();
  res.type(result.blob.contentType || 'application/octet-stream');
  const stream = Readable.fromWeb(result.stream);
  stream.on('error', error => res.destroy(error));
  res.on('close', () => stream.destroy());
  return stream.pipe(res);
}
