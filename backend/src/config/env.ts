import dotenv from 'dotenv';
import { z } from 'zod';

// Load environment variables from .env
dotenv.config();

// Support Vercel / Neon / Supabase Postgres env var names automatically
const resolvedDatabaseUrl =
  process.env.DATABASE_URL ||
  process.env.POSTGRES_PRISMA_URL ||
  process.env.POSTGRES_URL ||
  process.env.NEON_DATABASE_URL ||
  (process.env.VERCEL ? 'postgresql://unconfigured:unconfigured@localhost:5432/updatepilot?schema=public' : undefined);

if (resolvedDatabaseUrl && !process.env.DATABASE_URL) {
  process.env.DATABASE_URL = resolvedDatabaseUrl;
}

export const isDatabaseConfigured = Boolean(
  process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('unconfigured:unconfigured@localhost')
);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  FRONTEND_ORIGIN: z.string().default('http://localhost:5173'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  console.error(
    '❌ Invalid environment variables:',
    JSON.stringify(parsedEnv.error.format(), null, 2)
  );
  if (!process.env.VERCEL) {
    process.exit(1);
  }
}

export const env = parsedEnv.success
  ? parsedEnv.data
  : {
      NODE_ENV: 'production' as const,
      PORT: 3000,
      FRONTEND_ORIGIN: '*',
      DATABASE_URL: resolvedDatabaseUrl || '',
    };
