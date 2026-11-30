import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { PackageMetadata, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { requireAuth } from '../middleware/auth.js';
import { getMatchReasonMetadata } from '../matching/reasons.js';
import { matchDeviceApplications } from '../matching/service.js';
import { buildReleaseInfo } from '../metadata/releaseInfo.js';
import { connectLocalHostDevice, LOCAL_DEVICE_ID, triggerLocalWorkerTick } from '../localAgent/worker.js';
import { isDatabaseConfigured } from '../config/env.js';

export const deviceDataRouter = Router();

// GET /api/devices/:id/applications & GET /api/applications - List installed applications with optional includeRemoved
deviceDataRouter.get(
  ['/devices/:id/applications', '/v1/devices/:id/applications', '/applications', '/v1/applications'],
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    let targetDeviceId = req.params.id ? String(req.params.id) : (req.query.deviceId ? String(req.query.deviceId) : null);
    const user = req.user!;
    const includeRemoved = req.query.includeRemoved === 'true' || req.query.includeRemoved === '1';
    const matchStatusFilter = req.query.matchStatus ? String(req.query.matchStatus).toLowerCase() : undefined;
    const updateStatusFilter = req.query.updateStatus ? String(req.query.updateStatus).toLowerCase() : undefined;

    if (process.env.VERCEL && !isDatabaseConfigured) {
      res.status(200).json({
        success: true,
        data: { total: 0, applications: [], items: [] },
      });
      return;
    }

    try {
      if (!targetDeviceId) {
        const firstDevice = await prisma.device.findFirst({
          where: { userId: user.id },
          orderBy: { createdAt: 'desc' },
        });
        if (firstDevice) {
          targetDeviceId = firstDevice.id;
        } else {
          res.status(200).json({
            success: true,
            data: {
              total: 0,
              applications: [],
              items: [],
            },
          });
          return;
        }
      }

      const device = await prisma.device.findUnique({
        where: { id: targetDeviceId },
      });

      if (!device || device.userId !== user.id) {
        res.status(404).json({
          success: false,
          error: { code: 'DEVICE_NOT_FOUND', message: 'Device not found' },
        });
        return;
      }

      const whereClause: {
        deviceId: string;
        isInstalled?: boolean;
        matchStatus?: string;
        updateStatus?: string;
      } = {
        deviceId: device.id,
      };

      if (!includeRemoved) {
        whereClause.isInstalled = true;
      }

      if (matchStatusFilter) {
        whereClause.matchStatus = matchStatusFilter;
      }

      if (updateStatusFilter) {
        whereClause.updateStatus = updateStatusFilter;
      }

      const applications = await prisma.application.findMany({
        where: whereClause,
        orderBy: { name: 'asc' },
      });

      const pkgIds = applications
        .map((a) => a.matchedPackageId || a.packageId)
        .filter((id): id is string => Boolean(id));

      let metadataList: PackageMetadata[] = [];
      try {
        if (pkgIds.length > 0 && prisma.packageMetadata) {
          metadataList = await prisma.packageMetadata.findMany({
            where: { packageId: { in: pkgIds } },
          });
        }
      } catch {
        metadataList = [];
      }

      const metaMap = new Map<string, PackageMetadata>();
      for (const m of metadataList) {
        metaMap.set(`${m.packageId.toLowerCase()}:${m.version.toLowerCase()}`, m);
        if (!metaMap.has(m.packageId.toLowerCase())) {
          metaMap.set(m.packageId.toLowerCase(), m);
        }
      }

      const formatted = applications.map((app) => {
        const lastSeen = app.lastScannedAt ? new Date(app.lastScannedAt).toISOString() : new Date().toISOString();
        const firstSeen = app.createdAt ? new Date(app.createdAt).toISOString() : new Date().toISOString();
        const updated = app.updatedAt ? new Date(app.updatedAt).toISOString() : new Date().toISOString();
        const reasonMeta = getMatchReasonMetadata(app.matchReason);

        const pkgId = app.matchedPackageId || app.packageId;
        const targetVer = app.availableVersion;
        const meta = (pkgId && targetVer)
          ? metaMap.get(`${pkgId.toLowerCase()}:${targetVer.toLowerCase()}`) || metaMap.get(pkgId.toLowerCase())
          : (pkgId ? metaMap.get(pkgId.toLowerCase()) : null);

        const releaseInfo = buildReleaseInfo(app.availableVersion, meta);

        return {
          id: app.id,
          name: app.name,
          version: app.installedVersion,
          publisher: meta?.publisher || app.publisher,
          packageId: app.packageId,
          source: app.source,
          lastSeenAt: lastSeen,
          firstSeenAt: firstSeen,
          isInstalled: app.isInstalled,
          isManaged: app.isManaged,
          installedVersion: app.installedVersion,
          availableVersion: app.availableVersion,
          updateStatus: app.updateStatus || 'not_checked',
          updateCheckedAt: app.updateCheckedAt ? new Date(app.updateCheckedAt).toISOString() : null,
          matchStatus: app.matchStatus || 'pending',
          matchReason: app.matchReason || null,
          matchMessage: reasonMeta.message,
          matchNextStep: reasonMeta.nextStep,
          matchedPackageId: app.matchedPackageId || null,
          matchConfidence: app.matchConfidence !== undefined && app.matchConfidence !== null ? app.matchConfidence : null,
          matchMethod: app.matchMethod || 'none',
          candidates: (app.candidates as unknown as unknown[]) || [],
          lastScannedAt: lastSeen,
          createdAt: firstSeen,
          updatedAt: updated,
          // Release info & source links
          releaseInfo,
          officialSourceLink: releaseInfo.officialSourceLink,
          releaseNotesLink: releaseInfo.releaseNotesLink,
          releaseNotesSummary: releaseInfo.releaseNotesSummary,
          metadataStatus: releaseInfo.status,
          missingMessages: releaseInfo.missingMessages,
        };
      });

      res.status(200).json({
        success: true,
        data: {
          total: formatted.length,
          applications: formatted,
          items: formatted,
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

// POST /api/devices/:id/rematch - Rerun package matching without a new scan (owner only)
deviceDataRouter.post(
  '/devices/:id/rematch',
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const deviceId = String(req.params.id);
    const user = req.user!;

    try {
      const device = await prisma.device.findUnique({
        where: { id: deviceId },
      });

      if (!device || device.userId !== user.id) {
        res.status(404).json({
          success: false,
          error: { code: 'DEVICE_NOT_FOUND', message: 'Device not found' },
        });
        return;
      }

      const summary = await matchDeviceApplications(device.id);

      // Audit the rematch event
      await prisma.auditEvent.create({
        data: {
          userId: user.id,
          deviceId: device.id,
          eventType: 'APPLICATIONS_REMATCHED',
          entityType: 'devices',
          entityId: device.id,
          metadata: {
            totalProcessed: summary.totalProcessed,
            updatedRowsCount: summary.updatedRowsCount,
            matchedCount: summary.matchedCount,
            ambiguousCount: summary.ambiguousCount,
            unsupportedCount: summary.unsupportedCount,
          },
        },
      });

      res.status(200).json({
        success: true,
        data: summary,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: (error as Error).message },
      });
    }
  }
);

// GET /api/devices/:id/applications/:appId - Detailed application view with release info
deviceDataRouter.get(
  ['/devices/:id/applications/:appId', '/v1/devices/:id/applications/:appId'],
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const deviceId = String(req.params.id);
    const appId = String(req.params.appId);
    const user = req.user!;

    try {
      const device = await prisma.device.findUnique({ where: { id: deviceId } });
      if (!device || device.userId !== user.id) {
        res.status(404).json({
          success: false,
          error: { code: 'DEVICE_NOT_FOUND', message: 'Device not found' },
        });
        return;
      }

      const app = await prisma.application.findFirst({
        where: {
          deviceId: device.id,
          OR: [{ id: appId }, { packageId: appId }, { matchedPackageId: appId }],
        },
      });

      if (!app) {
        res.status(404).json({
          success: false,
          error: { code: 'APPLICATION_NOT_FOUND', message: 'Application not found' },
        });
        return;
      }

      const pkgId = app.matchedPackageId || app.packageId;
      let meta: PackageMetadata | null = null;
      if (pkgId) {
        if (app.availableVersion) {
          meta = await prisma.packageMetadata.findUnique({
            where: { packageId_version: { packageId: pkgId, version: app.availableVersion } },
          });
        }
        if (!meta) {
          meta = await prisma.packageMetadata.findFirst({
            where: { packageId: pkgId },
            orderBy: { fetchedAt: 'desc' },
          });
        }
      }

      const releaseInfo = buildReleaseInfo(app.availableVersion, meta);
      const reasonMeta = getMatchReasonMetadata(app.matchReason);

      res.status(200).json({
        success: true,
        data: {
          id: app.id,
          deviceId: app.deviceId,
          name: app.name,
          packageId: app.packageId || app.matchedPackageId,
          installedVersion: app.installedVersion,
          availableVersion: app.availableVersion,
          updateStatus: app.updateStatus || 'not_checked',
          updateCheckedAt: app.updateCheckedAt ? app.updateCheckedAt.toISOString() : null,
          isInstalled: app.isInstalled,
          isManaged: app.isManaged,
          source: app.source,
          publisher: meta?.publisher || app.publisher,
          matchStatus: app.matchStatus || 'pending',
          matchReason: app.matchReason || null,
          matchMessage: reasonMeta.message,
          matchNextStep: reasonMeta.nextStep,
          matchedPackageId: app.matchedPackageId || null,
          matchConfidence: app.matchConfidence,
          matchMethod: app.matchMethod || 'none',
          candidates: app.candidates || [],
          releaseInfo,
          // Release info top-level fields
          version: releaseInfo.version,
          officialSourceLink: releaseInfo.officialSourceLink,
          releaseNotesLink: releaseInfo.releaseNotesLink,
          releaseNotesSummary: releaseInfo.releaseNotesSummary,
          fetchedAt: releaseInfo.fetchedAt,
          metadataStatus: releaseInfo.status,
          status: releaseInfo.status,
          missingMessages: releaseInfo.missingMessages,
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

// GET /api/devices/:id/updates/:updateId - Update details API with release info
deviceDataRouter.get(
  ['/devices/:id/updates/:updateId', '/v1/devices/:id/updates/:updateId'],
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const deviceId = String(req.params.id);
    const updateId = String(req.params.updateId);
    const user = req.user!;

    try {
      const device = await prisma.device.findUnique({ where: { id: deviceId } });
      if (!device || device.userId !== user.id) {
        res.status(404).json({
          success: false,
          error: { code: 'DEVICE_NOT_FOUND', message: 'Device not found' },
        });
        return;
      }

      const app = await prisma.application.findFirst({
        where: {
          deviceId: device.id,
          OR: [{ id: updateId }, { packageId: updateId }, { matchedPackageId: updateId }],
        },
      });

      if (!app) {
        res.status(404).json({
          success: false,
          error: { code: 'UPDATE_NOT_FOUND', message: 'Update record not found' },
        });
        return;
      }

      const pkgId = app.matchedPackageId || app.packageId;
      let meta: PackageMetadata | null = null;
      if (pkgId) {
        if (app.availableVersion) {
          meta = await prisma.packageMetadata.findUnique({
            where: { packageId_version: { packageId: pkgId, version: app.availableVersion } },
          });
        }
        if (!meta) {
          meta = await prisma.packageMetadata.findFirst({
            where: { packageId: pkgId },
            orderBy: { fetchedAt: 'desc' },
          });
        }
      }

      const releaseInfo = buildReleaseInfo(app.availableVersion, meta);

      res.status(200).json({
        success: true,
        data: {
          id: app.id,
          deviceId: app.deviceId,
          name: app.name,
          packageId: app.packageId || app.matchedPackageId,
          currentVersion: app.installedVersion,
          installedVersion: app.installedVersion,
          targetVersion: app.availableVersion,
          availableVersion: app.availableVersion,
          updateStatus: app.updateStatus || 'not_checked',
          updateCheckedAt: app.updateCheckedAt ? app.updateCheckedAt.toISOString() : null,
          publisher: meta?.publisher || app.publisher,
          source: app.source || 'winget',
          matchStatus: app.matchStatus || 'matched',
          // Release info fields directly on response data
          version: releaseInfo.version,
          officialSourceLink: releaseInfo.officialSourceLink,
          releaseNotesLink: releaseInfo.releaseNotesLink,
          releaseNotesSummary: releaseInfo.releaseNotesSummary,
          fetchedAt: releaseInfo.fetchedAt,
          metadataStatus: releaseInfo.status,
          status: releaseInfo.status,
          missingMessages: releaseInfo.missingMessages,
          releaseInfo,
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

// GET /api/devices/:id/updates/pending & GET /api/devices/:id/updates - List pending updates with release info
deviceDataRouter.get(
  [
    '/devices/:id/updates/pending',
    '/v1/devices/:id/updates/pending',
    '/devices/:id/updates',
    '/v1/devices/:id/updates',
    '/updates/pending',
  ],
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    let targetDeviceId = req.params.id ? String(req.params.id) : (req.query.deviceId ? String(req.query.deviceId) : null);
    const user = req.user!;

    if (process.env.VERCEL && !isDatabaseConfigured) {
      res.status(200).json({ success: true, data: [] });
      return;
    }

    try {
      if (!targetDeviceId) {
        const firstDevice = await prisma.device.findFirst({
          where: { userId: user.id },
          orderBy: { createdAt: 'desc' },
        });
        if (!firstDevice) {
          res.status(200).json({ success: true, data: [] });
          return;
        }
        targetDeviceId = firstDevice.id;
      }

      const device = await prisma.device.findUnique({ where: { id: targetDeviceId } });
      if (!device || device.userId !== user.id) {
        res.status(404).json({
          success: false,
          error: { code: 'DEVICE_NOT_FOUND', message: 'Device not found' },
        });
        return;
      }

      const appsWithUpdates = await prisma.application.findMany({
        where: {
          deviceId: device.id,
          isInstalled: true,
          updateStatus: 'update_available',
        },
        orderBy: { name: 'asc' },
      });

      const pkgIds = appsWithUpdates
        .map((a) => a.matchedPackageId || a.packageId)
        .filter((id): id is string => Boolean(id));

      let metadataList: PackageMetadata[] = [];
      try {
        if (pkgIds.length > 0 && prisma.packageMetadata) {
          metadataList = await prisma.packageMetadata.findMany({
            where: { packageId: { in: pkgIds } },
          });
        }
      } catch {
        metadataList = [];
      }

      const metaMap = new Map<string, PackageMetadata>();
      for (const m of metadataList) {
        metaMap.set(`${m.packageId.toLowerCase()}:${m.version.toLowerCase()}`, m);
        if (!metaMap.has(m.packageId.toLowerCase())) {
          metaMap.set(m.packageId.toLowerCase(), m);
        }
      }

      const updates = appsWithUpdates.map((app) => {
        const pkgId = app.matchedPackageId || app.packageId;
        const targetVer = app.availableVersion;
        const meta = (pkgId && targetVer)
          ? metaMap.get(`${pkgId.toLowerCase()}:${targetVer.toLowerCase()}`) || metaMap.get(pkgId.toLowerCase())
          : (pkgId ? metaMap.get(pkgId.toLowerCase()) : null);

        const releaseInfo = buildReleaseInfo(app.availableVersion, meta);

        return {
          id: app.id,
          deviceId: device.id,
          deviceName: device.name,
          name: app.name,
          packageId: app.matchedPackageId || app.packageId || '',
          currentVersion: app.installedVersion,
          targetVersion: app.availableVersion || '',
          source: app.source || 'winget',
          status: 'PENDING_APPROVAL',
          matchStatus: app.matchStatus || 'matched',
          matchReason: app.matchReason || null,
          detectedAt: app.updateCheckedAt ? app.updateCheckedAt.toISOString() : app.updatedAt.toISOString(),
          publisher: meta?.publisher || app.publisher,
          version: releaseInfo.version,
          officialSourceLink: releaseInfo.officialSourceLink,
          releaseNotesLink: releaseInfo.releaseNotesLink,
          releaseNotesSummary: releaseInfo.releaseNotesSummary,
          fetchedAt: releaseInfo.fetchedAt,
          metadataStatus: releaseInfo.status,
          statusText: releaseInfo.status,
          missingMessages: releaseInfo.missingMessages,
          releaseInfo,
        };
      });

      res.status(200).json({ success: true, data: updates });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: (error as Error).message },
      });
    }
  }
);

// GET /api/devices/:id/overview - Dashboard summary using real scan data
deviceDataRouter.get(
  ['/devices/:id/overview', '/dashboard/summary', '/overview'],
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    let targetDeviceId = req.params.id ? String(req.params.id) : (req.query.deviceId ? String(req.query.deviceId) : null);
    const user = req.user!;

    if (process.env.VERCEL && !isDatabaseConfigured) {
      res.status(200).json({
        success: true,
        data: {
          totalApps: 0,
          managedApps: 0,
          unsupportedApps: 0,
          updatesAvailableCount: 0,
          upToDateCount: 0,
          unknownUpdateCount: 0,
          updatesAvailable: 0,
          upToDate: 0,
          unknownUpdates: 0,
          pendingUpdatesCount: 0,
          lastScanStatus: 'NEVER',
          lastScanAt: null,
          agentStatus: 'OFFLINE',
          agentHostname: '—',
          device: null,
          metrics: {
            total_apps_count: 0,
            managed_apps_count: 0,
            unsupported_apps_count: 0,
            updates_available_count: 0,
            up_to_date_count: 0,
            unknown_update_count: 0,
            pending_updates_count: 0,
            last_scan_status: 'NEVER',
            last_scan_at: null,
          },
          recentActivity: [],
          quickPendingUpdates: [],
        },
      });
      return;
    }

    try {
      if (!targetDeviceId && req.path === '/overview') {
        const firstDevice = await prisma.device.findFirst({
          where: { userId: user.id },
          orderBy: { createdAt: 'desc' },
        });
        if (firstDevice) {
          targetDeviceId = firstDevice.id;
        } else {
          res.status(200).json({
            success: true,
            data: {
              totalApps: 0,
              managedApps: 0,
              unsupportedApps: 0,
              updatesAvailableCount: 0,
              upToDateCount: 0,
              unknownUpdateCount: 0,
              updatesAvailable: 0,
              upToDate: 0,
              unknownUpdates: 0,
              pendingUpdatesCount: 0,
              lastScanStatus: 'NEVER',
              lastScanAt: null,
              agentStatus: 'OFFLINE',
              agentHostname: '—',
              device: null,
              metrics: {
                total_apps_count: 0,
                managed_apps_count: 0,
                unsupported_apps_count: 0,
                updates_available_count: 0,
                up_to_date_count: 0,
                unknown_update_count: 0,
                pending_updates_count: 0,
                last_scan_status: 'NEVER',
                last_scan_at: null,
              },
              recentActivity: [],
              quickPendingUpdates: [],
            },
          });
          return;
        }
      }

      if (!targetDeviceId) {
        res.status(400).json({
          success: false,
          error: { code: 'DEVICE_ID_REQUIRED', message: 'Target device ID is required' },
        });
        return;
      }

      const device = await prisma.device.findUnique({
        where: { id: targetDeviceId },
      });

      if (!device || device.userId !== user.id) {
        res.status(404).json({
          success: false,
          error: { code: 'DEVICE_NOT_FOUND', message: 'Device not found' },
        });
        return;
      }

      // Real scan counts from applications table
      const totalApps = await prisma.application.count({
        where: { deviceId: device.id, isInstalled: true },
      });

      const managedApps = await prisma.application.count({
        where: { deviceId: device.id, isInstalled: true, isManaged: true },
      });

      const unsupportedApps = totalApps - managedApps;

      // Pending updates count (apps with an available update version)
      const pendingUpdatesCount = await prisma.application.count({
        where: {
          deviceId: device.id,
          isInstalled: true,
          availableVersion: { not: null },
        },
      });

      // Latest scan job
      const latestScan = await prisma.scanJob.findFirst({
        where: { deviceId: device.id },
        orderBy: { createdAt: 'desc' },
      });

      const lastScanStatus = latestScan ? latestScan.status : 'NEVER';
      const lastScanAt = latestScan?.finishedAt
        ? latestScan.finishedAt.toISOString()
        : latestScan?.createdAt
        ? latestScan.createdAt.toISOString()
        : null;

      // Match status counts
      const matchedApps = await prisma.application.count({
        where: { deviceId: device.id, isInstalled: true, matchStatus: 'matched' },
      });

      const ambiguousApps = await prisma.application.count({
        where: { deviceId: device.id, isInstalled: true, matchStatus: 'ambiguous' },
      });

      const unsupportedAppsCount = await prisma.application.count({
        where: { deviceId: device.id, isInstalled: true, matchStatus: 'unsupported' },
      });

      // Update status counts
      const updatesAvailableCount = await prisma.application.count({
        where: { deviceId: device.id, isInstalled: true, updateStatus: 'update_available' },
      });

      const upToDateCount = await prisma.application.count({
        where: { deviceId: device.id, isInstalled: true, updateStatus: 'up_to_date' },
      });

      const unknownUpdateCount = await prisma.application.count({
        where: { deviceId: device.id, isInstalled: true, updateStatus: 'unknown' },
      });

      let quickPendingUpdates: Array<Record<string, unknown>> = [];
      try {
        if (typeof prisma.application?.findMany === 'function') {
          const pendingApps = await prisma.application.findMany({
            where: {
              deviceId: device.id,
              isInstalled: true,
              matchStatus: 'matched',
              updateStatus: 'update_available',
            },
            orderBy: { name: 'asc' },
            take: 5,
          });
          if (Array.isArray(pendingApps)) {
            quickPendingUpdates = pendingApps.map((app) => ({
              id: app.id,
              deviceId: device.id,
              deviceName: device.name,
              name: app.name,
              packageId: app.matchedPackageId || app.packageId || '',
              currentVersion: app.installedVersion,
              targetVersion: app.availableVersion || '',
              source: app.source || 'winget',
              status: 'PENDING_APPROVAL',
              matchStatus: app.matchStatus || 'matched',
            }));
          }
        }
      } catch {
        quickPendingUpdates = [];
      }

      let recentActivity: Array<{
        id: string;
        eventType: string;
        title: string;
        description: string;
        timestamp: string;
        status?: string;
      }> = [];
      try {
        if (typeof prisma.scanJob?.findMany === 'function') {
          const recentJobs = await prisma.scanJob.findMany({
            where: { deviceId: device.id },
            orderBy: { createdAt: 'desc' },
            take: 6,
          });
          if (Array.isArray(recentJobs)) {
            recentActivity = recentJobs.map((job) => {
              const isUpdate = job.type === 'apply_update';
              const isReject = job.type === 'reject_update';
              const isCheck = job.type === 'check_updates';
              const isMeta = job.type === 'get_package_metadata';

              const eventType = isUpdate || isCheck ? 'UPDATE' : isMeta ? 'METADATA' : isReject ? 'REJECTION' : 'SCAN';
              const statusSuffix =
                job.status === 'succeeded'
                  ? ''
                  : job.status === 'running'
                  ? ' — In progress'
                  : job.status === 'queued'
                  ? ' — Queued'
                  : ` — ${job.status}`;
              const title = isUpdate
                ? `Software Update${statusSuffix}`
                : isReject
                ? 'Update Rejected'
                : isCheck
                ? `Update Check${statusSuffix}`
                : isMeta
                ? `Release Metadata Sync${statusSuffix}`
                : `Inventory Scan${statusSuffix}`;

              const description =
                job.progressMessage ||
                job.errorMessage ||
                (isCheck
                  ? `${job.appCount} update(s) detected`
                  : `${job.appCount} package(s) processed`);

              const ts = job.finishedAt || job.createdAt;
              return {
                id: job.id,
                eventType,
                title,
                description,
                timestamp: new Date(ts).toLocaleString(undefined, {
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                }),
                status: job.status,
              };
            });
          }
        }
      } catch {
        recentActivity = [];
      }

      const data = {
        totalApps,
        managedApps,
        unsupportedApps,
        matchedApps,
        ambiguousApps,
        matchedCount: matchedApps,
        ambiguousCount: ambiguousApps,
        unsupportedCount: unsupportedAppsCount,
        updatesAvailableCount,
        upToDateCount,
        unknownUpdateCount,
        updatesAvailable: updatesAvailableCount,
        upToDate: upToDateCount,
        unknownUpdates: unknownUpdateCount,
        pendingUpdatesCount,
        lastScanStatus,
        lastScanAt,
        agentStatus: device.status,
        agentHostname: device.hostname,
        device: {
          id: device.id,
          name: device.name,
          computer_name: device.hostname,
          status: device.status,
          last_heartbeat_at: device.lastSeenAt ? device.lastSeenAt.toISOString() : null,
        },
        metrics: {
          total_apps_count: totalApps,
          managed_apps_count: managedApps,
          unsupported_apps_count: unsupportedAppsCount > 0 ? unsupportedAppsCount : unsupportedApps,
          matched_apps_count: matchedApps,
          ambiguous_apps_count: ambiguousApps,
          matched_count: matchedApps,
          ambiguous_count: ambiguousApps,
          unsupported_count: unsupportedAppsCount > 0 ? unsupportedAppsCount : unsupportedApps,
          updates_available_count: updatesAvailableCount,
          up_to_date_count: upToDateCount,
          unknown_update_count: unknownUpdateCount,
          pending_updates_count: pendingUpdatesCount,
          last_scan_status: lastScanStatus,
          last_scan_at: lastScanAt,
        },
        recentActivity,
        quickPendingUpdates,
      };

      res.status(200).json({
        success: true,
        data,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: (error as Error).message },
      });
    }
  }
);

// GET /api/devices/:id/history & GET /api/history - Scan jobs history with status, duration, app count and error message
deviceDataRouter.get(
  ['/devices/:id/history', '/v1/devices/:id/history', '/history', '/v1/history'],
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    let targetDeviceId = req.params.id ? String(req.params.id) : (req.query.deviceId ? String(req.query.deviceId) : null);
    const user = req.user!;

    if (process.env.VERCEL && !isDatabaseConfigured) {
      res.status(200).json({ success: true, data: [] });
      return;
    }

    try {
      if (!targetDeviceId) {
        const firstDevice = await prisma.device.findFirst({
          where: { userId: user.id },
          orderBy: { createdAt: 'desc' },
        });
        if (firstDevice) {
          targetDeviceId = firstDevice.id;
        } else {
          res.status(200).json({
            success: true,
            data: [],
          });
          return;
        }
      }

      const device = await prisma.device.findUnique({
        where: { id: targetDeviceId },
      });

      if (!device || device.userId !== user.id) {
        res.status(404).json({
          success: false,
          error: { code: 'DEVICE_NOT_FOUND', message: 'Device not found' },
        });
        return;
      }

      const jobs = await prisma.scanJob.findMany({
        where: { deviceId: device.id },
        orderBy: { createdAt: 'desc' },
      });

      const history = jobs.map((job) => {
        let durationSeconds: number | null = null;
        if (job.startedAt && job.finishedAt) {
          durationSeconds = Math.max(
            0,
            Math.round((job.finishedAt.getTime() - job.startedAt.getTime()) / 1000)
          );
        }

        const isUpdate = job.type === 'apply_update';
        const isReject = job.type === 'reject_update';
        const isCheck = job.type === 'check_updates';
        const isMeta = job.type === 'get_package_metadata';

        const eventType = isUpdate
          ? 'UPDATE'
          : isReject
          ? 'REJECTION'
          : 'SCAN';

        const title =
          job.progressMessage && (isUpdate || isReject)
            ? job.progressMessage
            : isUpdate
            ? `Software Update (${job.status})`
            : isReject
            ? `Rejected Software Update`
            : isCheck
            ? `Update Check (${job.status})`
            : isMeta
            ? `Metadata Sync (${job.status})`
            : `Scan (${job.status})`;

        const rawMeta =
          job.skippedSteps && typeof job.skippedSteps === 'object' && !Array.isArray(job.skippedSteps)
            ? (job.skippedSteps as { packageId?: string })
            : null;

        return {
          id: job.id,
          jobType: job.type,
          eventType,
          title,
          target: rawMeta?.packageId || device.hostname,
          status: job.status,
          duration: durationSeconds,
          durationSeconds,
          duration_seconds: durationSeconds,
          appCount: job.appCount,
          app_count: job.appCount,
          errorCode: job.errorCode,
          exitCode: job.errorCode,
          errorMessage: job.errorMessage,
          error_message: job.errorMessage,
          timestamp: job.createdAt.toISOString(),
          startedAt: job.startedAt ? job.startedAt.toISOString() : null,
          finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
          operator: user.email,
        };
      });

      res.status(200).json({
        success: true,
        data: history,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: (error as Error).message },
      });
    }
  }
);

// GET /api/devices & GET /api/v1/devices - List devices for the user
deviceDataRouter.get(
  ['/devices', '/v1/devices'],
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const user = req.user!;
    if (process.env.VERCEL && !isDatabaseConfigured) {
      res.status(200).json({ success: true, data: [] });
      return;
    }
    try {
      const devices = await prisma.device.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
      });

      const formatted = devices.map((d) => ({
        id: d.id,
        name: d.name,
        hostname: d.hostname,
        os: d.osVersion,
        osVersion: d.osVersion,
        agentVersion: d.agentVersion,
        status: d.status,
        connectionStatus: d.status === 'ONLINE' ? 'Online' : (d.status === 'REVOKED' ? 'Revoked' : 'Offline'),
        lastSeenAt: d.lastSeenAt ? d.lastSeenAt.toISOString() : null,
        pairedAt: d.createdAt.toISOString(),
      }));

      res.status(200).json({
        success: true,
        data: formatted,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: (error as Error).message },
      });
    }
  }
);

interface ActivePairingCode {
  code: string;
  userId: string;
  userEmail?: string;
  expiresAt: number;
  redeemed: boolean;
}

const activePairingCodes = new Map<string, ActivePairingCode>();

function hashPairingCode(code: string): string {
  return crypto.createHash('sha256').update(code.trim()).digest('hex');
}

export async function resolveActivePairingCode(code: string): Promise<(ActivePairingCode & { auditEventId?: string }) | undefined> {
  const mem = activePairingCodes.get(code);
  if (mem) return mem;

  // Stateless fallback for serverless environments (e.g. Vercel Functions)
  try {
    const codeHash = hashPairingCode(code);
    const recentEvents = await prisma.auditEvent.findMany({
      where: { eventType: 'PAIRING_CODE_ISSUED' },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
    for (const evt of recentEvents) {
      const meta = evt.metadata && typeof evt.metadata === 'object' && !Array.isArray(evt.metadata)
        ? (evt.metadata as { codeHash?: string; expiresAt?: number; redeemed?: boolean; userEmail?: string })
        : null;
      if (meta && meta.codeHash === codeHash && evt.userId) {
        return {
          code,
          userId: evt.userId,
          userEmail: meta.userEmail,
          expiresAt: Number(meta.expiresAt || 0),
          redeemed: Boolean(meta.redeemed),
          auditEventId: evt.id,
        };
      }
    }
  } catch {
    // Ignore DB lookup errors when running with partial test mocks
  }
  return undefined;
}

export function getActivePairingCode(code: string): ActivePairingCode | undefined {
  return activePairingCodes.get(code);
}

export async function markPairingCodeRedeemed(code: string, auditEventId?: string): Promise<boolean> {
  const item = activePairingCodes.get(code);
  if (item) {
    item.redeemed = true;
  }
  if (auditEventId) {
    try {
      const existing = await prisma.auditEvent.findUnique({ where: { id: auditEventId } });
      if (existing && existing.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)) {
        await prisma.auditEvent.update({
          where: { id: auditEventId },
          data: {
            metadata: {
              ...(existing.metadata as Record<string, unknown>),
              redeemed: true,
              redeemedAt: new Date().toISOString(),
            } as unknown as Prisma.InputJsonValue,
          },
        });
      }
    } catch {
      // Non-fatal in mock environments
    }
  }
  return Boolean(item || auditEventId);
}

export function redeemPairingCode(code: string): boolean {
  const item = activePairingCodes.get(code);
  if (!item) return false;
  item.redeemed = true;
  return true;
}

// POST /api/devices/pairing-token & POST /api/v1/devices/pairing-token - Generate a pairing code
deviceDataRouter.post(
  ['/devices/pairing-token', '/v1/devices/pairing-token'],
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    try {
      const user = req.user!;
      // Generate a 6-character random alphanumeric code or token
      const codeChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let code = '';
      for (let i = 0; i < 6; i++) {
        code += codeChars.charAt(Math.floor(Math.random() * codeChars.length));
      }
      const expiresInSeconds = 300;
      const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);

      activePairingCodes.set(code, {
        code,
        userId: user.id,
        userEmail: user.email,
        expiresAt: expiresAt.getTime(),
        redeemed: false,
      });

      // Persist hashed code in PostgreSQL so stateless Vercel Serverless instances share pairing codes
      try {
        const existingUser = await prisma.user.findUnique({ where: { id: user.id } });
        if (!existingUser) {
          await prisma.user.create({
            data: {
              id: user.id,
              email: user.email || `operator-${user.id.slice(0, 8)}@updatepilot.local`,
              role: 'USER',
              passwordHash: 'cloud_session',
            },
          });
        }
        await prisma.auditEvent.create({
          data: {
            userId: user.id,
            eventType: 'PAIRING_CODE_ISSUED',
            entityType: 'devices',
            metadata: {
              codeHash: hashPairingCode(code),
              userEmail: user.email,
              expiresAt: expiresAt.getTime(),
              redeemed: false,
            } as unknown as Prisma.InputJsonValue,
          },
        });
      } catch {
        // Fallback cleanly if DB is mocked
      }

      const forwardedProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
      const forwardedHost = String(req.headers['x-forwarded-host'] || req.get('host') || 'localhost:3000').split(',')[0].trim();
      const serverOrigin = `${forwardedProto}://${forwardedHost}`;

      res.status(201).json({
        success: true,
        data: {
          code,
          pairing_token: code,
          token: code,
          expires_at: expiresAt.toISOString(),
          expires_in_seconds: expiresInSeconds,
          pairing_command: `python agent.py pair --server ${serverOrigin} --code ${code}`,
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

// POST /api/devices/:id/revoke & POST /api/v1/devices/:id/revoke - Revoke a device
deviceDataRouter.post(
  ['/devices/:id/revoke', '/v1/devices/:id/revoke'],
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const deviceId = String(req.params.id);
    const user = req.user!;
    try {
      const device = await prisma.device.findUnique({
        where: { id: deviceId },
      });

      if (!device || device.userId !== user.id) {
        res.status(404).json({
          success: false,
          error: { code: 'DEVICE_NOT_FOUND', message: 'Device not found' },
        });
        return;
      }

      await prisma.device.update({
        where: { id: device.id },
        data: { status: 'REVOKED' },
      });

      await prisma.agentCredential.updateMany({
        where: { deviceId: device.id },
        data: { revokedAt: new Date() },
      });

      res.status(200).json({
        success: true,
        data: { id: device.id, status: 'REVOKED' },
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: (error as Error).message },
      });
    }
  }
);

// POST /api/devices/connect-local - Connect or reconnect the built-in local Windows host agent
deviceDataRouter.post(
  ['/devices/connect-local', '/v1/devices/connect-local'],
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    if (process.env.VERCEL || process.platform !== 'win32') {
      res.status(400).json({
        success: false,
        error: {
          code: 'CLOUD_REQUIRES_PAIRING',
          message:
            'Connect This PC is for local Windows servers. On cloud deployments, click "Generate code" and run the pairing command on your Windows PC.',
        },
      });
      return;
    }

    try {
      const user = req.user!;
      const d = await connectLocalHostDevice(user.id);
      triggerLocalWorkerTick();
      res.status(200).json({
        success: true,
        data: {
          id: d.id,
          name: d.name,
          hostname: d.hostname,
          os: d.osVersion,
          osVersion: d.osVersion,
          agentVersion: d.agentVersion,
          status: d.status,
          connectionStatus: 'Online',
          lastSeenAt: d.lastSeenAt ? d.lastSeenAt.toISOString() : new Date().toISOString(),
          pairedAt: d.createdAt.toISOString(),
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

// POST /api/updates/:id/approve - Explicitly approve a pending software update and queue execution
deviceDataRouter.post(
  ['/updates/:id/approve', '/v1/updates/:id/approve'],
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const applicationId = String(req.params.id);
    const user = req.user!;

    try {
      const app = await prisma.application.findUnique({
        where: { id: applicationId },
      });

      if (!app) {
        res.status(404).json({
          success: false,
          error: { code: 'APPLICATION_NOT_FOUND', message: 'Application update item not found' },
        });
        return;
      }

      const device = await prisma.device.findUnique({
        where: { id: app.deviceId },
      });

      if (!device || device.userId !== user.id) {
        res.status(404).json({
          success: false,
          error: { code: 'DEVICE_NOT_FOUND', message: 'Device not found' },
        });
        return;
      }

      if (device.status === 'REVOKED') {
        res.status(400).json({
          success: false,
          error: { code: 'DEVICE_REVOKED', message: 'Device pairing has been revoked' },
        });
        return;
      }

      if (app.matchStatus !== 'matched') {
        res.status(400).json({
          success: false,
          error: { code: 'APP_NOT_MATCHED', message: 'Only matched WinGet packages can be approved for installation' },
        });
        return;
      }

      if (!app.availableVersion) {
        res.status(400).json({
          success: false,
          error: { code: 'NO_UPDATE_AVAILABLE', message: 'No pending update available for this package' },
        });
        return;
      }

      const pkgId = app.matchedPackageId || app.packageId || '';
      const targetVersion = app.availableVersion;

      const [, createdJob] = await prisma.$transaction([
        prisma.application.update({
          where: { id: app.id },
          data: { updateStatus: 'approved' },
        }),
        prisma.scanJob.create({
          data: {
            deviceId: device.id,
            requestedByUserId: user.id,
            type: 'apply_update',
            status: 'queued',
            progressPercent: 0,
            progressStep: 'queued',
            progressMessage: `Approved update: ${app.name} (${app.installedVersion} → ${targetVersion})`,
            appCount: 1,
            skippedSteps: {
              applicationId: app.id,
              packageId: pkgId,
              targetVersion,
              appName: app.name,
            } as unknown as Prisma.InputJsonValue,
          },
        }),
        prisma.auditEvent.create({
          data: {
            userId: user.id,
            deviceId: device.id,
            eventType: 'UPDATE_APPROVED',
            entityType: 'applications',
            entityId: app.id,
            metadata: {
              packageId: pkgId,
              appName: app.name,
              installedVersion: app.installedVersion,
              targetVersion,
            },
          },
        }),
      ]);

      if (device.id === LOCAL_DEVICE_ID) {
        triggerLocalWorkerTick();
      }

      res.status(200).json({
        success: true,
        data: {
          id: app.id,
          jobId: createdJob.id,
          deviceId: device.id,
          deviceName: device.name,
          packageId: pkgId,
          name: app.name,
          currentVersion: app.installedVersion,
          targetVersion,
          source: app.source || 'winget',
          status: 'APPROVED',
          approvedAt: new Date().toISOString(),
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

// POST /api/updates/:id/reject - Reject a pending software update
deviceDataRouter.post(
  ['/updates/:id/reject', '/v1/updates/:id/reject'],
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const applicationId = String(req.params.id);
    const user = req.user!;
    const reason = req.body?.reason ? String(req.body.reason).slice(0, 300) : 'Rejected by operator';

    try {
      const app = await prisma.application.findUnique({
        where: { id: applicationId },
      });

      if (!app) {
        res.status(404).json({
          success: false,
          error: { code: 'APPLICATION_NOT_FOUND', message: 'Application update item not found' },
        });
        return;
      }

      const device = await prisma.device.findUnique({
        where: { id: app.deviceId },
      });

      if (!device || device.userId !== user.id) {
        res.status(404).json({
          success: false,
          error: { code: 'DEVICE_NOT_FOUND', message: 'Device not found' },
        });
        return;
      }

      const pkgId = app.matchedPackageId || app.packageId || '';
      const rejectedTarget = app.availableVersion || '';
      const now = new Date();

      await prisma.$transaction([
        prisma.application.update({
          where: { id: app.id },
          data: {
            updateStatus: 'rejected',
            availableVersion: null,
          },
        }),
        prisma.scanJob.create({
          data: {
            deviceId: device.id,
            requestedByUserId: user.id,
            type: 'reject_update',
            status: 'rejected',
            startedAt: now,
            finishedAt: now,
            progressPercent: 100,
            progressStep: 'rejected',
            progressMessage: `Rejected update: ${app.name} (${app.installedVersion} → ${rejectedTarget})`,
            appCount: 1,
            errorCode: 0,
            skippedSteps: {
              applicationId: app.id,
              packageId: pkgId,
              targetVersion: rejectedTarget,
              reason,
            } as unknown as Prisma.InputJsonValue,
          },
        }),
        prisma.auditEvent.create({
          data: {
            userId: user.id,
            deviceId: device.id,
            eventType: 'UPDATE_REJECTED',
            entityType: 'applications',
            entityId: app.id,
            metadata: {
              packageId: pkgId,
              appName: app.name,
              rejectedVersion: rejectedTarget,
              reason,
            },
          },
        }),
      ]);

      res.status(200).json({
        success: true,
        data: {
          id: app.id,
          deviceId: device.id,
          deviceName: device.name,
          packageId: pkgId,
          name: app.name,
          currentVersion: app.installedVersion,
          targetVersion: rejectedTarget,
          source: app.source || 'winget',
          status: 'REJECTED',
          rejectedAt: now.toISOString(),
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
