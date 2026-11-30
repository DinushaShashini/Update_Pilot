import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { requireAgent } from '../middleware/auth.js';
import { resolveActivePairingCode, markPairingCodeRedeemed } from './deviceData.js';

export const agentJobRouter = Router();

// POST /api/agent/pair & POST /api/v1/agent/pair - Agent device registration
agentJobRouter.post(
  ['/agent/pair', '/v1/agent/pair'],
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { code, pairing_token, hostname, computer_name, os_version, agent_version } = req.body || {};
      const pairingCode = (code || pairing_token || '').trim();

      if (!pairingCode) {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_CODE', message: 'Pairing code is required.' },
        });
        return;
      }

      const activeRecord = await resolveActivePairingCode(pairingCode);
      if (!activeRecord) {
        res.status(401).json({
          success: false,
          error: { code: 'INVALID_PAIRING_CODE', message: 'Invalid pairing code provided.' },
        });
        return;
      }

      if (Date.now() > activeRecord.expiresAt) {
        res.status(403).json({
          success: false,
          error: { code: 'TOKEN_EXPIRED', message: 'The pairing code has expired.' },
        });
        return;
      }

      if (activeRecord.redeemed) {
        res.status(403).json({
          success: false,
          error: { code: 'TOKEN_ALREADY_USED', message: 'This pairing code has already been redeemed.' },
        });
        return;
      }

      await markPairingCodeRedeemed(pairingCode, activeRecord.auditEventId);

      // Create new device and permanent token
      const deviceHostname = hostname || computer_name || 'DESKTOP-AGENT';
      const deviceOs = os_version || 'Windows';
      const deviceAgentVer = agent_version || '1.0.0';

      const agentRawToken = `agt_${crypto.randomBytes(24).toString('hex')}`;
      const tokenHash = crypto.createHash('sha256').update(agentRawToken).digest('hex');

      // Ensure the owning user exists in database without email collision across operators
      const existingOwner = await prisma.user.findUnique({ where: { id: activeRecord.userId } });
      if (!existingOwner) {
        await prisma.user.create({
          data: {
            id: activeRecord.userId,
            email: activeRecord.userEmail || `operator-${activeRecord.userId.slice(0, 8)}@updatepilot.local`,
            role: 'USER',
            passwordHash: 'cloud_session',
          },
        });
      }

      // Reuse existing device for the same user + hostname if re-pairing, or create a new device
      const existingDevice = await prisma.device.findFirst({
        where: {
          userId: activeRecord.userId,
          hostname: deviceHostname,
        },
        orderBy: { createdAt: 'desc' },
      });

      const device = existingDevice
        ? await prisma.device.update({
            where: { id: existingDevice.id },
            data: {
              name: deviceHostname,
              osVersion: deviceOs,
              agentVersion: deviceAgentVer,
              status: 'ONLINE',
              lastSeenAt: new Date(),
            },
          })
        : await prisma.device.create({
            data: {
              userId: activeRecord.userId,
              name: deviceHostname,
              hostname: deviceHostname,
              osVersion: deviceOs,
              agentVersion: deviceAgentVer,
              status: 'ONLINE',
              lastSeenAt: new Date(),
            },
          });

      await prisma.agentCredential.upsert({
        where: { deviceId: device.id },
        update: {
          tokenHash,
          revokedAt: null,
        },
        create: {
          deviceId: device.id,
          tokenHash,
        },
      });

      // Automatically queue an initial inventory scan for this user's newly paired device
      try {
        const activeScan = await prisma.scanJob.findFirst({
          where: {
            deviceId: device.id,
            type: 'scan_inventory',
            status: { in: ['queued', 'running'] },
          },
        });
        if (!activeScan) {
          await prisma.scanJob.create({
            data: {
              deviceId: device.id,
              requestedByUserId: activeRecord.userId,
              type: 'scan_inventory',
              status: 'queued',
              progressPercent: 0,
              progressStep: 'queued',
              progressMessage: 'Initial inventory scan after device pairing',
            },
          });
        }
      } catch {
        // Non-fatal in mock test environments
      }

      res.status(200).json({
        success: true,
        data: {
          device_id: device.id,
          token: agentRawToken,
        },
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: (error as Error).message },
      });
    }
  }
);

// POST /api/agent/heartbeat & POST /api/v1/agent/heartbeat - Heartbeat ping
agentJobRouter.post(
  ['/agent/heartbeat', '/v1/agent/heartbeat'],
  requireAgent,
  async (req: Request, res: Response): Promise<void> => {
    try {
      const device = req.agentDevice!;
      await prisma.device.update({
        where: { id: device.id },
        data: {
          status: 'ONLINE',
          lastSeenAt: new Date(),
        },
      });

      res.status(200).json({
        success: true,
        data: { status: 'ONLINE', received_at: new Date().toISOString() },
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: (error as Error).message },
      });
    }
  }
);

const progressSchema = z.object({
  percent: z.number().int().min(0).max(100),
  step: z.string().max(100).optional(),
  message: z.string().max(256).optional(),
  skipped: z.boolean().optional(),
});

// GET /api/agent/jobs - Poll oldest queued job for authenticated agent device
agentJobRouter.get('/agent/jobs', requireAgent, async (req: Request, res: Response): Promise<void> => {
  const device = req.agentDevice!;

  try {
    const oldestQueuedJob = await prisma.scanJob.findFirst({
      where: {
        deviceId: device.id,
        status: 'queued',
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        type: true,
        skippedSteps: true,
      },
    });

    let formattedJob: Record<string, unknown> | null = null;
    if (oldestQueuedJob) {
      const rawSteps = oldestQueuedJob.skippedSteps;
      const extra =
        Array.isArray(rawSteps)
          ? { package_ids: rawSteps }
          : rawSteps && typeof rawSteps === 'object'
          ? {
              package_id: (rawSteps as { packageId?: string }).packageId,
              application_id: (rawSteps as { applicationId?: string }).applicationId,
              target_version: (rawSteps as { targetVersion?: string }).targetVersion,
            }
          : {};
      formattedJob = {
        id: oldestQueuedJob.id,
        type: oldestQueuedJob.type,
        ...extra,
      };
    }

    res.status(200).json({
      success: true,
      data: {
        jobs: formattedJob ? [formattedJob] : [],
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: (error as Error).message },
    });
  }
});

// POST /api/agent/jobs/:id/claim - Atomically claim a queued job
agentJobRouter.post('/agent/jobs/:id/claim', requireAgent, async (req: Request, res: Response): Promise<void> => {
  const jobId = String(req.params.id);
  const device = req.agentDevice!;

  try {
    // 1. Verify job exists for this device
    const existingJob = await prisma.scanJob.findFirst({
      where: {
        id: jobId,
        deviceId: device.id,
      },
    });

    if (!existingJob) {
      res.status(404).json({
        success: false,
        error: { code: 'JOB_NOT_FOUND', message: 'Job not found for this device' },
      });
      return;
    }

    // 2. Conditional atomic update: only transitions from 'queued' to 'running'
    const now = new Date();
    const updateResult = await prisma.scanJob.updateMany({
      where: {
        id: jobId,
        deviceId: device.id,
        status: 'queued',
      },
      data: {
        status: 'running',
        startedAt: now,
      },
    });

    if (updateResult.count === 0) {
      // Job was already claimed or moved to terminal state
      res.status(409).json({
        success: false,
        error: {
          code: 'JOB_ALREADY_CLAIMED',
          message: 'Job has already been claimed or is no longer in queued status',
          currentStatus: existingJob.status,
        },
      });
      return;
    }

    res.status(200).json({
      success: true,
      data: {
        job: {
          id: jobId,
          status: 'running',
          startedAt: now.toISOString(),
        },
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: (error as Error).message },
    });
  }
});

// POST /api/agent/jobs/:id/progress - Report job execution progress
agentJobRouter.post('/agent/jobs/:id/progress', requireAgent, async (req: Request, res: Response): Promise<void> => {
  const jobId = String(req.params.id);
  const device = req.agentDevice!;

  const parseResult = progressSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid progress parameters',
        details: parseResult.error.format(),
      },
    });
    return;
  }

  const { percent, step, message, skipped } = parseResult.data;

  try {
    // 1. Check job belongs to this device
    const job = await prisma.scanJob.findFirst({
      where: {
        id: jobId,
        deviceId: device.id,
      },
    });

    if (!job) {
      res.status(404).json({
        success: false,
        error: { code: 'JOB_NOT_FOUND', message: 'Job not found for this device' },
      });
      return;
    }

    // 2. Only allow progress updates while job is 'running'
    if (job.status !== 'running') {
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_JOB_STATE',
          message: `Cannot update progress for job in '${job.status}' status. Job must be 'running'.`,
        },
      });
      return;
    }

    // 3. Monotonically increasing progress
    const updatedPercent = Math.max(job.progressPercent, percent);
    const updatedStep = step || job.progressStep;
    const updatedMessage = message !== undefined ? message : job.progressMessage;

    const currentSkipped = Array.isArray(job.skippedSteps) ? (job.skippedSteps as string[]) : [];
    const nextSkipped =
      skipped && step && !currentSkipped.includes(step) ? [...currentSkipped, step] : currentSkipped;

    const updatedJob = await prisma.scanJob.update({
      where: { id: jobId },
      data: {
        progressPercent: updatedPercent,
        progressStep: updatedStep,
        progressMessage: updatedMessage,
        skippedSteps: nextSkipped as unknown as Prisma.InputJsonValue,
      },
    });

    res.status(200).json({
      success: true,
      data: {
        job: {
          id: updatedJob.id,
          status: updatedJob.status,
          progressPercent: updatedJob.progressPercent,
          progressStep: updatedJob.progressStep,
          progressMessage: updatedJob.progressMessage,
          skippedSteps: updatedJob.skippedSteps,
        },
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: (error as Error).message },
    });
  }
});

// POST /api/agent/jobs/:id/results - Receive remote agent update execution results
agentJobRouter.post('/agent/jobs/:id/results', requireAgent, async (req: Request, res: Response): Promise<void> => {
  const jobId = String(req.params.id);
  const device = req.agentDevice!;
  const body = req.body || {};

  try {
    const job = await prisma.scanJob.findFirst({
      where: { id: jobId, deviceId: device.id },
    });

    if (!job) {
      res.status(404).json({
        success: false,
        error: { code: 'JOB_NOT_FOUND', message: 'Job not found for this device' },
      });
      return;
    }

    const success = Boolean(body.success);
    const exitCode = typeof body.exit_code === 'number' ? body.exit_code : success ? 0 : 1;
    const installedVersion = typeof body.installed_version === 'string' ? body.installed_version : null;
    const rawMeta =
      job.skippedSteps && typeof job.skippedSteps === 'object' && !Array.isArray(job.skippedSteps)
        ? (job.skippedSteps as { applicationId?: string; packageId?: string; targetVersion?: string; appName?: string })
        : {};

    const now = new Date();
    if (success) {
      if (rawMeta.applicationId) {
        await prisma.application.updateMany({
          where: { id: rawMeta.applicationId, deviceId: device.id },
          data: {
            installedVersion: installedVersion || rawMeta.targetVersion || undefined,
            availableVersion: null,
            updateStatus: 'up_to_date',
            updateCheckedAt: now,
          },
        });
      }
      await prisma.scanJob.update({
        where: { id: job.id },
        data: {
          status: 'succeeded',
          finishedAt: now,
          progressPercent: 100,
          progressStep: 'completed',
          progressMessage: `Updated ${rawMeta.appName || rawMeta.packageId || 'package'} to ${installedVersion || rawMeta.targetVersion || 'latest'}`,
          errorCode: 0,
        },
      });
    } else {
      if (rawMeta.applicationId) {
        await prisma.application.updateMany({
          where: { id: rawMeta.applicationId, deviceId: device.id },
          data: { updateStatus: 'update_available' },
        });
      }
      const errMsg = String(body.stderr || body.error_message || `Exit code ${exitCode}`).slice(0, 500);
      await prisma.scanJob.update({
        where: { id: job.id },
        data: {
          status: 'failed',
          finishedAt: now,
          errorCode: exitCode,
          errorMessage: errMsg,
        },
      });
    }

    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: (error as Error).message },
    });
  }
});
