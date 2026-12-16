import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const root = fileURLToPath(new URL('../', import.meta.url));
const localNode = process.argv.includes('--local-node');
if (localNode) {
  // Reuse the Node launch configuration, including its selected DB and local JWT key.
  process.argv[1] = path.join(root, 'backend', 'src', 'index.js');
  process.argv.push('--local-only');
  await import('../backend/src/config.js');
} else {
  for (const name of ['.env.vercel.local', '.env.local', '.env']) {
    const file = path.join(root, name);
    if (existsSync(file)) dotenv.config({ path: file, quiet: true });
  }
}

const env = {
  ...process.env,
  ReverseProxy__Clusters__node__Destinations__d1__Address:
    process.env.ReverseProxy__Clusters__node__Destinations__d1__Address
    || (localNode ? 'http://127.0.0.1:5001/' : 'https://fuku-mu.vercel.app/'),
  DOTNET_ROLL_FORWARD: process.env.DOTNET_ROLL_FORWARD || 'LatestMajor',
};

const result = spawnSync('dotnet', ['run', '--urls', 'http://localhost:5080'], {
  cwd: new URL('./Fuku.Api/', import.meta.url),
  env,
  stdio: 'inherit',
});
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
