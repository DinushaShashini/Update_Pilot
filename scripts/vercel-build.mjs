import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, '..', 'frontend');

execSync('npm install --include=dev', { stdio: 'inherit', cwd: frontendDir, env: process.env });
execSync('npm run vercel-build', { stdio: 'inherit', cwd: frontendDir, env: process.env });
