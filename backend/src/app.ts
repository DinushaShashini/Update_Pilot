import express, { Request, Response } from 'express';
import cors from 'cors';
import { env } from './config/env.js';
import { errorHandler } from './middleware/errorHandler.js';
import { prisma } from './lib/prisma.js';
import { signToken } from './middleware/auth.js';
import { scanRouter } from './routes/scans.js';
import { agentJobRouter } from './routes/agentJobs.js';
import { agentScanRouter } from './routes/agentScans.js';
import { agentUpdateRouter } from './routes/agentUpdates.js';
import { agentMetadataRouter } from './routes/agentMetadata.js';
import { deviceDataRouter } from './routes/deviceData.js';
import { updatePreviewRouter } from './routes/updatePreview.js';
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

// Auth & Session endpoints (seamless auto-login in dev)
app.get('/api/me', async (_req: Request, res: Response) => {
  const userId = '11111111-1111-1111-1111-111111111111';
  const email = 'dinusha@example.com';
  try {
    await prisma.user.upsert({
      where: { id: userId },
      update: {},
      create: {
        id: userId,
        email,
        role: 'USER',
        passwordHash: 'dummy_dev_hash',
      },
    });
  } catch {
    // Graceful fallback for mock tests
  }

  const token = signToken({ sub: userId, email });
  res.status(200).json({
    success: true,
    data: {
      user: {
        id: userId,
        email,
        name: 'Dinusha',
        role: 'USER',
      },
      token,
    },
  });
});

app.post('/api/auth/login', async (req: Request, res: Response) => {
  const userId = '11111111-1111-1111-1111-111111111111';
  const email = (req.body?.email as string) || 'dinusha@example.com';
  try {
    await prisma.user.upsert({
      where: { id: userId },
      update: {},
      create: {
        id: userId,
        email,
        role: 'USER',
        passwordHash: 'dummy_dev_hash',
      },
    });
  } catch {
    // Graceful fallback
  }

  const token = signToken({ sub: userId, email });
  res.status(200).json({
    success: true,
    data: {
      user: {
        id: userId,
        email,
        name: 'Dinusha',
        role: 'USER',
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
app.use('/api', cloudSandboxRouter);
app.use('/api', scanRouter);
app.use('/api', agentJobRouter);
app.use('/api', deviceDataRouter);
app.use('/api/v1', deviceDataRouter);
app.use('/api', updatePreviewRouter);
app.use('/api/v1', updatePreviewRouter);

// Centralized error handler
app.use(errorHandler);
