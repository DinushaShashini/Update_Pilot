import { execSync } from 'node:child_process';

function run(cmd) {
  console.log(`\n▶ ${cmd}`);
  execSync(cmd, { stdio: 'inherit', env: process.env });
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

// 1. Install backend & frontend dependencies
run('npm --prefix backend install --include=dev');
run('npm --prefix frontend install --include=dev');

// 2. Generate Prisma Client in root & backend (with Linux rhel-openssl-3.0.x binary target)
run('npx prisma generate --schema=backend/prisma/schema.prisma');
run('npm --prefix backend run prisma:generate');

// 3. Push Prisma schema to cloud PostgreSQL automatically if a real cloud DB URL is configured
if (resolvedDbUrl && !resolvedDbUrl.includes('localhost') && !resolvedDbUrl.includes('127.0.0.1')) {
  try {
    run('npx prisma db push --schema=backend/prisma/schema.prisma --accept-data-loss --skip-generate');
  } catch (err) {
    console.warn('⚠ Warning: prisma db push skipped or failed during build:', err?.message || err);
  }
} else {
  console.log('ℹ No cloud DATABASE_URL detected at build time — skipping prisma db push.');
}

// 4. Compile backend TypeScript -> backend/dist and build frontend -> frontend/dist
run('npm --prefix backend run build');
run('npm --prefix frontend run build');
