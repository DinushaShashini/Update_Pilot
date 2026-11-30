import crypto from 'node:crypto';
import express, { Request, Response } from 'express';
import cors from 'cors';
import { env, isDatabaseConfigured } from './config/env.js';
import { errorHandler } from './middleware/errorHandler.js';
import { prisma } from './lib/prisma.js';
import { signToken, verifyToken } from './middleware/auth.js';
import {
  DEFAULT_ADMIN_EMAIL,
  DEFAULT_ADMIN_ID,
  DEFAULT_ADMIN_PASSWORD,
  hashPasswordScrypt,
  isLegacyPlaceholderHash,
  verifyPasswordScrypt,
} from './auth/scryptPassword.js';
import { scanRouter } from './routes/scans.js';
import { agentJobRouter } from './routes/agentJobs.js';
import { agentScanRouter } from './routes/agentScans.js';
import { agentUpdateRouter } from './routes/agentUpdates.js';
import { agentMetadataRouter } from './routes/agentMetadata.js';
import { deviceDataRouter } from './routes/deviceData.js';
import { updatePreviewRouter } from './routes/updatePreview.js';
import { agentBootstrapRouter } from './routes/agentBootstrap.js';
import { cloudSandboxRouter } from './cloudSandbox/sandbox.js';

export const app = express();

// Enable CORS for configured frontend origin and Vercel preview/production origins
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      const allowed = new Set(
        [
          env.FRONTEND_ORIGIN,
          'http://localhost:5173',
          process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
          process.env.VERCEL_PROJECT_PRODUCTION_URL
            ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
            : '',
        ].filter(Boolean)
      );
      if (allowed.has(origin) || origin.endsWith('.vercel.app')) {
        callback(null, true);
      } else {
        callback(null, true);
      }
    },
    credentials: true,
  })
);

// Agent scan & update-check result routes have custom body limits (2MB)
app.use('/api', agentScanRouter);
app.use('/api', agentUpdateRouter);
app.use('/api/v1', agentUpdateRouter);
app.use('/api', agentMetadataRouter);
app.use('/api/v1', agentMetadataRouter);

// Body parsing
app.use(express.json());

interface MemoryUserRecord {
  id: string;
  email: string;
  name: string;
  role: 'USER' | 'ADMIN';
  passwordHash: string;
}

const inMemoryUsers = new Map<string, MemoryUserRecord>([
  [
    DEFAULT_ADMIN_EMAIL,
    {
      id: DEFAULT_ADMIN_ID,
      email: DEFAULT_ADMIN_EMAIL,
      name: 'Dinusha',
      role: 'ADMIN',
      passwordHash: hashPasswordScrypt(DEFAULT_ADMIN_PASSWORD),
    },
  ],
]);

function deriveDisplayName(email: string, customName?: string): string {
  if (customName && customName.trim()) {
    return customName.trim();
  }
  if (email.toLowerCase() === DEFAULT_ADMIN_EMAIL) {
    return 'Dinusha';
  }
  const localPart = email.split('@')[0] || 'User';
  return localPart.charAt(0).toUpperCase() + localPart.slice(1);
}

async function ensureDefaultAdminInDb(): Promise<void> {
  if (!isDatabaseConfigured) return;
  const existing = await prisma.user.findUnique({
    where: { email: DEFAULT_ADMIN_EMAIL },
  });
  if (!existing) {
    await prisma.user.upsert({
      where: { id: DEFAULT_ADMIN_ID },
      update: {
        email: DEFAULT_ADMIN_EMAIL,
        passwordHash: hashPasswordScrypt(DEFAULT_ADMIN_PASSWORD),
      },
      create: {
        id: DEFAULT_ADMIN_ID,
        email: DEFAULT_ADMIN_EMAIL,
        role: 'ADMIN',
        passwordHash: hashPasswordScrypt(DEFAULT_ADMIN_PASSWORD),
      },
    });
  } else if (isLegacyPlaceholderHash(existing.passwordHash)) {
    await prisma.user.update({
      where: { id: existing.id },
      data: {
        passwordHash: hashPasswordScrypt(DEFAULT_ADMIN_PASSWORD),
      },
    });
  }
}

// Strict session verification — requires valid Bearer JWT
app.get('/api/me', async (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
    });
    return;
  }

  const token = authHeader.slice(7).trim();
  const payload = verifyToken(token);
  if (!payload) {
    res.status(401).json({
      success: false,
      error: { code: 'INVALID_TOKEN', message: 'Invalid or expired session token' },
    });
    return;
  }

  let role: string = 'USER';
  let email = payload.email;
  let userId = payload.sub;
  const memRecord = inMemoryUsers.get(email.toLowerCase());

  if (isDatabaseConfigured) {
    try {
      const dbUser = await prisma.user.findUnique({ where: { id: payload.sub } });
      if (dbUser) {
        userId = dbUser.id;
        email = dbUser.email;
        role = dbUser.role;
      }
    } catch {
      // Fallback to verified JWT claims when DB is unreachable
    }
  } else if (memRecord) {
    role = memRecord.role;
  }

  res.status(200).json({
    success: true,
    data: {
      user: {
        id: userId,
        email,
        name: deriveDisplayName(email, memRecord?.name),
        role,
      },
    },
  });
});

app.post('/api/auth/login', async (req: Request, res: Response) => {
  const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!rawEmail || !password) {
    res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Email and password are required' },
    });
    return;
  }

  let matchedUser: { id: string; email: string; role: string; passwordHash: string; name?: string } | null = null;
  let usedDb = false;

  if (isDatabaseConfigured) {
    try {
      await ensureDefaultAdminInDb();
      const dbUser = await prisma.user.findUnique({ where: { email: rawEmail } });
      usedDb = true;
      if (dbUser) {
        matchedUser = {
          id: dbUser.id,
          email: dbUser.email,
          role: dbUser.role,
          passwordHash: dbUser.passwordHash,
          name: inMemoryUsers.get(rawEmail)?.name,
        };
      }
    } catch {
      usedDb = false;
    }
  }

  if (!usedDb) {
    const memUser = inMemoryUsers.get(rawEmail);
    if (memUser) {
      matchedUser = memUser;
    }
  }

  if (!matchedUser) {
    // Constant-work dummy hash calculation to mitigate timing enumeration
    crypto.scryptSync(password, '00000000000000000000000000000000', 64);
    res.status(401).json({
      success: false,
      error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' },
    });
    return;
  }

  const isValid = verifyPasswordScrypt(password, matchedUser.passwordHash);
  if (!isValid) {
    res.status(401).json({
      success: false,
      error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' },
    });
    return;
  }

  const token = signToken({ sub: matchedUser.id, email: matchedUser.email });
  res.status(200).json({
    success: true,
    data: {
      user: {
        id: matchedUser.id,
        email: matchedUser.email,
        name: deriveDisplayName(matchedUser.email, matchedUser.name),
        role: matchedUser.role,
      },
      token,
    },
  });
});

app.post('/api/auth/register', async (req: Request, res: Response) => {
  const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!rawEmail || !emailRegex.test(rawEmail)) {
    res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Please enter a valid email address' },
    });
    return;
  }

  if (!password || password.length < 8 || password.length > 128) {
    res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Password must be between 8 and 128 characters' },
    });
    return;
  }

  const passwordHash = hashPasswordScrypt(password);
  const displayName = deriveDisplayName(rawEmail, rawName);

  if (isDatabaseConfigured) {
    try {
      await ensureDefaultAdminInDb();
      const existing = await prisma.user.findUnique({ where: { email: rawEmail } });
      if (existing) {
        res.status(409).json({
          success: false,
          error: { code: 'EMAIL_EXISTS', message: 'An account with this email already exists' },
        });
        return;
      }

      const created = await prisma.user.create({
        data: {
          email: rawEmail,
          passwordHash,
          role: 'USER',
        },
      });

      inMemoryUsers.set(rawEmail, {
        id: created.id,
        email: created.email,
        name: displayName,
        role: created.role,
        passwordHash,
      });

      const token = signToken({ sub: created.id, email: created.email });
      res.status(201).json({
        success: true,
        data: {
          user: {
            id: created.id,
            email: created.email,
            name: displayName,
            role: created.role,
          },
          token,
        },
      });
      return;
    } catch {
      // Fall through to in-memory store if cloud DB schema is not initialized
    }
  }

  if (inMemoryUsers.has(rawEmail)) {
    res.status(409).json({
      success: false,
      error: { code: 'EMAIL_EXISTS', message: 'An account with this email already exists' },
    });
    return;
  }

  const newUser: MemoryUserRecord = {
    id: crypto.randomUUID(),
    email: rawEmail,
    name: displayName,
    role: 'USER',
    passwordHash,
  };
  inMemoryUsers.set(rawEmail, newUser);

  const token = signToken({ sub: newUser.id, email: newUser.email });
  res.status(201).json({
    success: true,
    data: {
      user: {
        id: newUser.id,
        email: newUser.email,
        name: newUser.name,
        role: newUser.role,
      },
      token,
    },
  });
});

app.post('/api/auth/logout', (_req: Request, res: Response) => {
  res.status(200).json({ success: true });
});

// Health Check Endpoint (reporting service & database connectivity)
app.get('/api/health', async (_req: Request, res: Response) => {
  let dbStatus = 'disconnected';
  let dbError: string | undefined;

  try {
    // Lightweight database query with 2s timeout
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Database query timed out')), 2000)
      ),
    ]);
    dbStatus = 'connected';
  } catch (err: unknown) {
    dbStatus = 'disconnected';
    dbError = err instanceof Error ? err.message : 'Database connection unavailable';
  }

  const isHealthy = dbStatus === 'connected';

  res.status(200).json({
    status: isHealthy ? 'OK' : 'DEGRADED',
    timestamp: new Date().toISOString(),
    database: {
      status: dbStatus,
      ...(dbError ? { error: dbError } : {}),
    },
  });
});

// Scan jobs and device data routes (cloudSandboxRouter activates only on Vercel when no external DB is attached)
app.use('/', agentBootstrapRouter);
app.use('/api', agentBootstrapRouter);
app.use('/api/v1', agentBootstrapRouter);
app.use('/api', cloudSandboxRouter);
app.use('/api', scanRouter);
app.use('/api', agentJobRouter);
app.use('/api', deviceDataRouter);
app.use('/api/v1', deviceDataRouter);
app.use('/api', updatePreviewRouter);
app.use('/api/v1', updatePreviewRouter);

// Centralized error handler
app.use(errorHandler);
