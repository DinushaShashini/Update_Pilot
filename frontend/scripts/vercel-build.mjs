import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(frontendDir, '..');
const backendDir = path.join(repoRoot, 'backend');

function run(cmd, cwd = frontendDir) {
  console.log(`\n▶ ${cmd}`);
  execSync(cmd, { stdio: 'inherit', cwd, env: process.env });
}

// Map Vercel/Neon Postgres env vars into DATABASE_URL if needed
const resolvedDbUrl =
  process.env.DATABASE_URL ||
  process.env.POSTGRES_PRISMA_URL ||
  process.env.POSTGRES_URL ||
  process.env.NEON_DATABASE_URL ||
  '';

if (resolvedDbUrl && !process.env.DATABASE_URL) {
  process.env.DATABASE_URL = resolvedDbUrl;
}

// 1. Install backend dependencies (locked in backend/package-lock.json to Prisma 6.4.1)
run('npm install --include=dev --no-audit --no-fund', backendDir);

// 2. Generate Prisma Client inside backend (with native + rhel-openssl-3.0.x binary targets)
try {
  run('npm run prisma:generate', backendDir);
} catch (err) {
  if (!fs.existsSync(path.join(backendDir, 'node_modules', '.prisma', 'client', 'index.js'))) {
    throw err;
  }
  console.warn('ℹ Reusing existing generated Prisma client (Windows DLL file lock).');
}

// 3. Copy generated .prisma and @prisma packages into frontend/node_modules so @vercel/node bundles them cleanly
for (const dirName of ['.prisma', '@prisma']) {
  const src = path.join(backendDir, 'node_modules', dirName);
  const dest = path.join(frontendDir, 'node_modules', dirName);
  if (fs.existsSync(src)) {
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(src, dest, { recursive: true });
  }
}
console.log('✔ Synced generated Prisma Client into frontend/node_modules');

// 4. Push schema to cloud Postgres automatically when configured
if (resolvedDbUrl && !resolvedDbUrl.includes('localhost') && !resolvedDbUrl.includes('127.0.0.1')) {
  try {
    run('npx prisma db push --accept-data-loss --skip-generate', backendDir);
  } catch (err) {
    console.warn('⚠ Warning: prisma db push skipped or failed during build:', err?.message || err);
  }
} else {
  console.log('ℹ No cloud DATABASE_URL detected at build time — skipping prisma db push.');
}

// 5. Bundle backend/src/app.ts into frontend/api/_server.js using esbuild (only @prisma/client external)
const backendRequire = createRequire(path.join(backendDir, 'package.json'));
const esbuild = backendRequire('esbuild');

await esbuild.build({
  entryPoints: [path.join(backendDir, 'src', 'app.ts')],
  outfile: path.join(frontendDir, 'api', '_server.js'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  external: ['@prisma/client'],
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});
console.log('✔ Bundled Express API into frontend/api/_server.js');

// 6. Build frontend SPA into frontend/dist
run('npm run build', frontendDir);
