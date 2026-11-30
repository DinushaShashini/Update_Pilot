import crypto from 'node:crypto';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { isDatabaseConfigured } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { requireAuth } from '../middleware/auth.js';
import { getMatchReasonMetadata } from '../matching/reasons.js';

export const cloudSandboxRouter = Router();

// Activate on Vercel whenever no external DB is configured OR the cloud DB has 0 paired devices yet
cloudSandboxRouter.use(async (req: Request, _res: Response, next: NextFunction) => {
  if (!process.env.VERCEL) {
    next('router');
    return;
  }

  if (isDatabaseConfigured) {
    // Always let real DB-backed pairing token creation run when cloud DB is attached
    if (req.path.includes('/pairing-token')) {
      next('router');
      return;
    }
    try {
      const pairedDevices = await prisma.device.count();
      if (pairedDevices > 0) {
        next('router');
        return;
      }
    } catch {
      // If cloud DB tables aren't initialized yet, serve interactive cloud workspace gracefully
    }
  }

  next();
});

const SANDBOX_DEVICE_ID = '00000000-0000-4000-8000-000000000099';

interface SandboxApp {
  id: string;
  name: string;
  packageId: string | null;
  installedVersion: string;
  availableVersion: string | null;
  updateStatus: 'update_available' | 'up_to_date' | 'not_checked' | 'approved' | 'rejected';
  publisher: string;
  source: 'winget' | 'both' | 'registry' | 'msstore';
  isManaged: boolean;
  matchStatus: 'matched' | 'ambiguous' | 'unsupported';
  matchReason: string;
  homepageUrl?: string | null;
  releaseNotesUrl?: string | null;
  releaseNotesSummary?: string | null;
  candidates?: Array<{ packageId: string; name: string; publisher: string }>;
}

let deviceState = {
  id: SANDBOX_DEVICE_ID,
  name: 'DESKTOP-RTPVKI9 (Cloud Demo Host)',
  hostname: 'DESKTOP-RTPVKI9',
  osVersion: 'Windows 11 Pro (10.0.26100)',
  agentVersion: '1.2.0-hybrid',
  status: 'ONLINE' as 'ONLINE' | 'REVOKED',
  lastSeenAt: new Date().toISOString(),
  pairedAt: new Date(Date.now() - 86400 * 1000 * 3).toISOString(),
};

const sandboxApps: SandboxApp[] = [
  {
    id: 'sbx-app-01',
    name: 'VLC media player',
    packageId: 'VideoLAN.VLC',
    installedVersion: '3.0.18',
    availableVersion: '3.0.24',
    updateStatus: 'update_available',
    publisher: 'VideoLAN',
    source: 'both',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
    homepageUrl: 'https://www.videolan.org/vlc/',
    releaseNotesUrl: 'https://www.videolan.org/vlc/releases/3.0.24.html',
    releaseNotesSummary:
      '• Fixed hardware decoding stability on Windows 11 24H2\n• Security patches for MKV, MP4, and WebM demuxers\n• Updated DAV1D AV1 decoder and FFmpeg codecs',
  },
  {
    id: 'sbx-app-02',
    name: 'Git for Windows',
    packageId: 'Git.Git',
    installedVersion: '2.45.2',
    availableVersion: '2.47.1',
    updateStatus: 'update_available',
    publisher: 'The Git Development Community',
    source: 'both',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
    homepageUrl: 'https://git-scm.com/',
    releaseNotesUrl: 'https://github.com/git-for-windows/git/releases/tag/v2.47.1.windows.1',
    releaseNotesSummary:
      '• Upgraded OpenSSL to 3.3.2 and cURL to 8.10.1\n• Improvedcredential-manager token caching on Windows\n• Faster incremental index status checks on large monorepos',
  },
  {
    id: 'sbx-app-03',
    name: 'Python Launcher',
    packageId: 'Python.Launcher',
    installedVersion: '3.12.10',
    availableVersion: '3.15.2',
    updateStatus: 'update_available',
    publisher: 'Python Software Foundation',
    source: 'both',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
    homepageUrl: 'https://www.python.org/',
    releaseNotesUrl: 'https://docs.python.org/3/using/windows.html',
    releaseNotesSummary:
      '• Added discovery support for Python 3.14 & 3.15 side-by-side environments\n• Improved virtual environment shebang detection in PowerShell',
  },
  {
    id: 'sbx-app-04',
    name: 'WinRAR (64-bit)',
    packageId: 'RARLab.WinRAR',
    installedVersion: '5.40.0',
    availableVersion: '7.23.0',
    updateStatus: 'update_available',
    publisher: 'win.rar GmbH',
    source: 'both',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
    homepageUrl: 'https://www.win-rar.com/',
    releaseNotesUrl: 'https://www.rarlab.com/rarnew.htm',
    releaseNotesSummary:
      '• Critical path-traversal security fix when extracting crafted archives\n• Large dictionary compression improvements and Windows 11 context menu support',
  },
  {
    id: 'sbx-app-05',
    name: 'Microsoft Visual C++ 2015-2022 Redistributable (x64)',
    packageId: 'Microsoft.VCRedist.2015+.x64',
    installedVersion: '14.44.35211.0',
    availableVersion: '14.52.37029.0',
    updateStatus: 'update_available',
    publisher: 'Microsoft Corporation',
    source: 'both',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
    homepageUrl: 'https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist',
    releaseNotesUrl: null,
    releaseNotesSummary: null,
  },
  {
    id: 'sbx-app-06',
    name: 'Microsoft Visual Studio Code',
    packageId: 'Microsoft.VisualStudioCode',
    installedVersion: '1.96.2',
    availableVersion: null,
    updateStatus: 'up_to_date',
    publisher: 'Microsoft Corporation',
    source: 'both',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
  },
  {
    id: 'sbx-app-07',
    name: 'Node.js LTS',
    packageId: 'OpenJS.NodeJS.LTS',
    installedVersion: '22.14.0',
    availableVersion: null,
    updateStatus: 'up_to_date',
    publisher: 'OpenJS Foundation',
    source: 'both',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
  },
  {
    id: 'sbx-app-08',
    name: '7-Zip 24.09 (x64)',
    packageId: '7zip.7zip',
    installedVersion: '24.09',
    availableVersion: null,
    updateStatus: 'up_to_date',
    publisher: 'Igor Pavlov',
    source: 'both',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
  },
  {
    id: 'sbx-app-09',
    name: 'Docker Desktop',
    packageId: 'Docker.DockerDesktop',
    installedVersion: '4.38.0',
    availableVersion: null,
    updateStatus: 'up_to_date',
    publisher: 'Docker Inc.',
    source: 'both',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
  },
  {
    id: 'sbx-app-10',
    name: 'Postman x64',
    packageId: 'Postman.Postman',
    installedVersion: '11.32.4',
    availableVersion: null,
    updateStatus: 'up_to_date',
    publisher: 'Postman',
    source: 'winget',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
  },
  {
    id: 'sbx-app-11',
    name: 'Mozilla Firefox (x64 en-US)',
    packageId: 'Mozilla.Firefox',
    installedVersion: '135.0.1',
    availableVersion: null,
    updateStatus: 'up_to_date',
    publisher: 'Mozilla',
    source: 'both',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
  },
  {
    id: 'sbx-app-12',
    name: 'Notepad++ (64-bit x64)',
    packageId: 'Notepad++.Notepad++',
    installedVersion: '8.7.7',
    availableVersion: null,
    updateStatus: 'up_to_date',
    publisher: 'Notepad++ Team',
    source: 'both',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
  },
  {
    id: 'sbx-app-13',
    name: 'GitHub Desktop',
    packageId: 'GitHub.GitHubDesktop',
    installedVersion: '3.4.16',
    availableVersion: null,
    updateStatus: 'up_to_date',
    publisher: 'GitHub, Inc.',
    source: 'winget',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
  },
  {
    id: 'sbx-app-14',
    name: 'PostgreSQL 16',
    packageId: 'PostgreSQL.PostgreSQL.16',
    installedVersion: '16.16.2',
    availableVersion: null,
    updateStatus: 'up_to_date',
    publisher: 'PostgreSQL Global Development Group',
    source: 'both',
    isManaged: true,
    matchStatus: 'matched',
    matchReason: 'WINGET_ID_PRESENT',
  },
  {
    id: 'sbx-app-15',
    name: 'Java SE Development Kit',
    packageId: null,
    installedVersion: '21.0.4',
    availableVersion: null,
    updateStatus: 'not_checked',
    publisher: 'Oracle Corporation',
    source: 'registry',
    isManaged: false,
    matchStatus: 'ambiguous',
    matchReason: 'MULTIPLE_CANDIDATES',
    candidates: [
      { packageId: 'Oracle.JDK.21', name: 'Java(TM) SE Development Kit 21', publisher: 'Oracle Corporation' },
      { packageId: 'Oracle.JDK.23', name: 'Java(TM) SE Development Kit 23', publisher: 'Oracle Corporation' },
    ],
  },
  {
    id: 'sbx-app-16',
    name: 'pgAdmin 4 version 8.14',
    packageId: null,
    installedVersion: '8.14.0',
    availableVersion: null,
    updateStatus: 'not_checked',
    publisher: 'The pgAdmin Development Team',
    source: 'registry',
    isManaged: false,
    matchStatus: 'unsupported',
    matchReason: 'REGISTRY_ONLY',
  },
  {
    id: 'sbx-app-17',
    name: 'Realtek High Definition Audio Driver',
    packageId: null,
    installedVersion: '6.0.9556.1',
    availableVersion: null,
    updateStatus: 'not_checked',
    publisher: 'Realtek Semiconductor Corp.',
    source: 'registry',
    isManaged: false,
    matchStatus: 'unsupported',
    matchReason: 'REGISTRY_ONLY',
  },
  {
    id: 'sbx-app-18',
    name: 'Windows Subsystem for Linux Update',
    packageId: null,
    installedVersion: '2.4.11.0',
    availableVersion: null,
    updateStatus: 'not_checked',
    publisher: 'Microsoft Corporation',
    source: 'msstore',
    isManaged: false,
    matchStatus: 'unsupported',
    matchReason: 'MSSTORE_OR_SYSTEM_APP',
  },
];

interface SandboxHistoryRecord {
  id: string;
  jobType: string;
  eventType: string;
  title: string;
  target: string;
  status: string;
  durationSeconds: number;
  appCount: number;
  exitCode: number;
  errorMessage: string | null;
  timestamp: string;
  operator: string;
}

const sandboxHistory: SandboxHistoryRecord[] = [
  {
    id: 'sbx-job-init-check',
    jobType: 'check_updates',
    eventType: 'SCAN',
    title: 'Update Check (succeeded)',
    target: 'DESKTOP-RTPVKI9',
    status: 'succeeded',
    durationSeconds: 4,
    appCount: 5,
    exitCode: 0,
    errorMessage: null,
    timestamp: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
    operator: 'dinusha@example.com',
  },
  {
    id: 'sbx-job-init-scan',
    jobType: 'scan_inventory',
    eventType: 'SCAN',
    title: 'Scan (succeeded)',
    target: 'DESKTOP-RTPVKI9',
    status: 'succeeded',
    durationSeconds: 6,
    appCount: sandboxApps.length,
    exitCode: 0,
    errorMessage: null,
    timestamp: new Date(Date.now() - 14 * 60 * 1000).toISOString(),
    operator: 'dinusha@example.com',
  },
];

function computeCounts() {
  const totalApps = sandboxApps.length;
  const matchedApps = sandboxApps.filter((a) => a.matchStatus === 'matched').length;
  const ambiguousApps = sandboxApps.filter((a) => a.matchStatus === 'ambiguous').length;
  const unsupportedApps = sandboxApps.filter((a) => a.matchStatus === 'unsupported').length;
  const pendingUpdatesCount = sandboxApps.filter((a) => a.updateStatus === 'update_available').length;
  const upToDateCount = sandboxApps.filter((a) => a.updateStatus === 'up_to_date').length;
  return { totalApps, matchedApps, ambiguousApps, unsupportedApps, pendingUpdatesCount, upToDateCount };
}

function buildAppReleaseInfo(app: SandboxApp) {
  if (!app.availableVersion) {
    return {
      version: null,
      officialSourceLink: null,
      releaseNotesLink: null,
      releaseNotesSummary: null,
      publisher: app.publisher,
      fetchedAt: null,
      status: 'missing' as const,
      metadataStatus: 'missing' as const,
      missingMessages: {},
    };
  }
  const hasNotes = Boolean(app.releaseNotesSummary);
  const status = hasNotes && app.homepageUrl ? ('available' as const) : ('partial' as const);
  return {
    version: app.availableVersion,
    officialSourceLink: app.homepageUrl || null,
    releaseNotesLink: app.releaseNotesUrl || null,
    releaseNotesSummary: app.releaseNotesSummary || null,
    publisher: app.publisher,
    fetchedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    status,
    metadataStatus: status,
    missingMessages: {
      ...(app.homepageUrl ? {} : { officialSourceLink: 'Official source link not provided by the publisher' }),
      ...(hasNotes ? {} : { releaseNotes: 'Release notes not provided by the publisher' }),
    },
  };
}

// GET /overview & /devices/:id/overview
cloudSandboxRouter.get(
  ['/overview', '/devices/:id/overview', '/dashboard/summary'],
  requireAuth,
  (_req: Request, res: Response) => {
    const c = computeCounts();
    const quickPendingUpdates = sandboxApps
      .filter((a) => a.updateStatus === 'update_available' && a.matchStatus === 'matched')
      .map((a) => ({
        id: a.id,
        deviceId: deviceState.id,
        deviceName: deviceState.name,
        name: a.name,
        packageId: a.packageId || '',
        currentVersion: a.installedVersion,
        targetVersion: a.availableVersion || '',
        source: a.source,
        status: 'PENDING_APPROVAL',
        matchStatus: a.matchStatus,
      }));

    res.status(200).json({
      success: true,
      data: {
        totalApps: c.totalApps,
        managedApps: c.matchedApps,
        unsupportedApps: c.unsupportedApps,
        matchedApps: c.matchedApps,
        ambiguousApps: c.ambiguousApps,
        matchedCount: c.matchedApps,
        ambiguousCount: c.ambiguousApps,
        unsupportedCount: c.unsupportedApps,
        updatesAvailableCount: c.pendingUpdatesCount,
        upToDateCount: c.upToDateCount,
        unknownUpdateCount: 0,
        updatesAvailable: c.pendingUpdatesCount,
        upToDate: c.upToDateCount,
        unknownUpdates: 0,
        pendingUpdatesCount: c.pendingUpdatesCount,
        lastScanStatus: 'succeeded',
        lastScanAt: sandboxHistory[0]?.timestamp || new Date().toISOString(),
        agentStatus: deviceState.status,
        agentHostname: deviceState.hostname,
        device: {
          id: deviceState.id,
          name: deviceState.name,
          computer_name: deviceState.hostname,
          status: deviceState.status,
          last_heartbeat_at: new Date().toISOString(),
        },
        metrics: {
          total_apps_count: c.totalApps,
          managed_apps_count: c.matchedApps,
          unsupported_apps_count: c.unsupportedApps,
          matched_apps_count: c.matchedApps,
          ambiguous_apps_count: c.ambiguousApps,
          matched_count: c.matchedApps,
          ambiguous_count: c.ambiguousApps,
          unsupported_count: c.unsupportedApps,
          updates_available_count: c.pendingUpdatesCount,
          up_to_date_count: c.upToDateCount,
          unknown_update_count: 0,
          pending_updates_count: c.pendingUpdatesCount,
          last_scan_status: 'succeeded',
          last_scan_at: sandboxHistory[0]?.timestamp || new Date().toISOString(),
        },
        recentActivity: [],
        quickPendingUpdates,
      },
    });
  }
);

// GET /applications & /devices/:id/applications
cloudSandboxRouter.get(
  ['/applications', '/v1/applications', '/devices/:id/applications', '/v1/devices/:id/applications'],
  requireAuth,
  (req: Request, res: Response) => {
    const nowIso = new Date().toISOString();
    const formatted = sandboxApps.map((app) => {
      const reasonMeta = getMatchReasonMetadata(app.matchReason);
      const releaseInfo = buildAppReleaseInfo(app);
      return {
        id: app.id,
        name: app.name,
        packageId: app.packageId,
        package_id: app.packageId,
        version: app.installedVersion,
        installedVersion: app.installedVersion,
        installed_version: app.installedVersion,
        availableVersion: app.availableVersion,
        available_version: app.availableVersion,
        updateStatus: app.updateStatus === 'approved' ? 'up_to_date' : app.updateStatus,
        updateCheckedAt: nowIso,
        publisher: app.publisher,
        source: app.source,
        isManaged: app.isManaged,
        isInstalled: true,
        matchStatus: app.matchStatus,
        matchReason: app.matchReason,
        matchMessage: reasonMeta.message,
        matchNextStep: reasonMeta.nextStep,
        matchedPackageId: app.packageId,
        matchConfidence: app.matchStatus === 'matched' ? 1.0 : null,
        candidates: app.candidates || [],
        lastSeenAt: nowIso,
        releaseInfo,
      };
    });

    const q = req.query.search ? String(req.query.search).toLowerCase() : '';
    const filtered = q
      ? formatted.filter(
          (a) => a.name.toLowerCase().includes(q) || (a.packageId && a.packageId.toLowerCase().includes(q))
        )
      : formatted;

    res.status(200).json({
      success: true,
      data: {
        total: filtered.length,
        applications: filtered,
        items: filtered,
      },
    });
  }
);

// GET /updates/pending & /devices/:id/updates/pending
cloudSandboxRouter.get(
  ['/updates/pending', '/devices/:id/updates/pending', '/v1/devices/:id/updates/pending', '/devices/:id/updates'],
  requireAuth,
  (_req: Request, res: Response) => {
    const pending = sandboxApps
      .filter((a) => a.updateStatus === 'update_available')
      .map((app) => {
        const releaseInfo = buildAppReleaseInfo(app);
        return {
          id: app.id,
          deviceId: deviceState.id,
          deviceName: deviceState.name,
          name: app.name,
          packageId: app.packageId || '',
          currentVersion: app.installedVersion,
          targetVersion: app.availableVersion || '',
          source: app.source,
          status: 'PENDING_APPROVAL',
          matchStatus: app.matchStatus,
          matchReason: app.matchReason,
          detectedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
          publisher: app.publisher,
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

    res.status(200).json({ success: true, data: pending });
  }
);

// POST /scans & /devices/:id/scans - Interactive deterministic scan job
cloudSandboxRouter.post(
  ['/scans', '/v1/scans', '/devices/:id/scans', '/v1/devices/:id/scans'],
  requireAuth,
  (_req: Request, res: Response) => {
    const jobId = `sbx-scan-${Date.now()}`;
    const c = computeCounts();
    sandboxHistory.unshift({
      id: jobId,
      jobType: 'scan_inventory',
      eventType: 'SCAN',
      title: 'Scan (succeeded)',
      target: deviceState.hostname,
      status: 'succeeded',
      durationSeconds: 4,
      appCount: c.totalApps,
      exitCode: 0,
      errorMessage: null,
      timestamp: new Date().toISOString(),
      operator: 'dinusha@example.com',
    });
    res.status(201).json({
      success: true,
      data: {
        job: {
          id: jobId,
          deviceId: deviceState.id,
          type: 'scan_inventory',
          status: 'queued',
          progressPercent: 0,
          progressStep: 'queued',
          appCount: 0,
          createdAt: new Date().toISOString(),
        },
      },
    });
  }
);

// GET /devices/:id/scans/:jobId - Time-based deterministic scan & install progress across stateless lambdas
cloudSandboxRouter.get('/devices/:id/scans/:jobId', requireAuth, (req: Request, res: Response) => {
  const jobId = String(req.params.jobId);
  const tsPart = Number(jobId.split('-').pop());
  const elapsed = Number.isFinite(tsPart) ? Date.now() - tsPart : 5000;
  const c = computeCounts();

  if (jobId.startsWith('sbx-upg-')) {
    if (elapsed < 1800) {
      res.status(200).json({
        success: true,
        data: {
          job: {
            id: jobId,
            deviceId: deviceState.id,
            type: 'apply_update',
            status: 'running',
            progressPercent: 55,
            progressStep: 'installing_update',
            progressMessage: 'Installing package via WinGet...',
            appCount: 1,
            createdAt: new Date(tsPart).toISOString(),
          },
        },
      });
      return;
    }
    res.status(200).json({
      success: true,
      data: {
        job: {
          id: jobId,
          deviceId: deviceState.id,
          type: 'apply_update',
          status: 'succeeded',
          progressPercent: 100,
          progressStep: 'completed',
          progressMessage: 'Package updated and verified via WinGet.',
          appCount: 1,
          createdAt: new Date(tsPart).toISOString(),
          finishedAt: new Date().toISOString(),
        },
      },
    });
    return;
  }

  if (elapsed < 1600) {
    res.status(200).json({
      success: true,
      data: {
        job: {
          id: jobId,
          deviceId: deviceState.id,
          type: 'scan_inventory',
          status: 'running',
          progressPercent: 38,
          progressStep: 'listing_winget',
          progressMessage: 'Enumerating packages via WinGet',
          skippedSteps: [],
          appCount: 0,
          createdAt: new Date(tsPart || Date.now()).toISOString(),
        },
      },
    });
    return;
  }

  if (elapsed < 3400) {
    res.status(200).json({
      success: true,
      data: {
        job: {
          id: jobId,
          deviceId: deviceState.id,
          type: 'scan_inventory',
          status: 'running',
          progressPercent: 76,
          progressStep: 'reading_registry',
          progressMessage: 'Reading Windows Uninstall Registry hives',
          skippedSteps: [],
          appCount: 0,
          createdAt: new Date(tsPart || Date.now()).toISOString(),
        },
      },
    });
    return;
  }

  res.status(200).json({
    success: true,
    data: {
      job: {
        id: jobId,
        deviceId: deviceState.id,
        type: 'scan_inventory',
        status: 'succeeded',
        progressPercent: 100,
        progressStep: 'matching_packages',
        progressMessage: `${c.totalApps} apps: ${c.matchedApps} matched, ${c.ambiguousApps} ambiguous, ${c.unsupportedApps} unsupported`,
        skippedSteps: [],
        appCount: c.totalApps,
        matchedCount: c.matchedApps,
        ambiguousCount: c.ambiguousApps,
        unsupportedCount: c.unsupportedApps,
        createdAt: new Date(tsPart || Date.now()).toISOString(),
        finishedAt: new Date().toISOString(),
      },
    },
  });
});

// POST /update-checks & /devices/:id/update-checks
cloudSandboxRouter.post(
  ['/update-checks', '/v1/update-checks', '/devices/:id/update-checks', '/v1/devices/:id/update-checks'],
  requireAuth,
  (_req: Request, res: Response) => {
    const jobId = `sbx-chk-${Date.now()}`;
    const c = computeCounts();
    sandboxHistory.unshift({
      id: jobId,
      jobType: 'check_updates',
      eventType: 'SCAN',
      title: 'Update Check (succeeded)',
      target: deviceState.hostname,
      status: 'succeeded',
      durationSeconds: 3,
      appCount: c.pendingUpdatesCount,
      exitCode: 0,
      errorMessage: null,
      timestamp: new Date().toISOString(),
      operator: 'dinusha@example.com',
    });
    res.status(201).json({
      success: true,
      data: {
        job: {
          id: jobId,
          deviceId: deviceState.id,
          type: 'check_updates',
          status: 'queued',
          progressPercent: 0,
          progressStep: 'queued',
          appCount: 0,
          createdAt: new Date().toISOString(),
        },
      },
    });
  }
);

// GET /devices/:id/update-checks/:jobId
cloudSandboxRouter.get('/devices/:id/update-checks/:jobId', requireAuth, (req: Request, res: Response) => {
  const jobId = String(req.params.jobId);
  const tsPart = Number(jobId.split('-').pop());
  const elapsed = Number.isFinite(tsPart) ? Date.now() - tsPart : 4000;
  const c = computeCounts();

  if (elapsed < 1800) {
    res.status(200).json({
      success: true,
      data: {
        job: {
          id: jobId,
          deviceId: deviceState.id,
          type: 'check_updates',
          status: 'running',
          progressPercent: 52,
          progressStep: 'Querying WinGet for available updates...',
          progressMessage: `Comparing version deltas across ${c.matchedApps} supported packages`,
          appCount: 0,
          createdAt: new Date(tsPart || Date.now()).toISOString(),
        },
      },
    });
    return;
  }

  res.status(200).json({
    success: true,
    data: {
      job: {
        id: jobId,
        deviceId: deviceState.id,
        type: 'check_updates',
        status: 'succeeded',
        progressPercent: 100,
        progressStep: 'Completed',
        progressMessage: `Check complete: ${c.pendingUpdatesCount} updates available across ${c.matchedApps} supported apps.`,
        appCount: c.pendingUpdatesCount,
        createdAt: new Date(tsPart || Date.now()).toISOString(),
        finishedAt: new Date().toISOString(),
      },
    },
  });
});

// POST /updates/:id/approve
cloudSandboxRouter.post(
  ['/updates/:id/approve', '/v1/updates/:id/approve'],
  requireAuth,
  (req: Request, res: Response) => {
    const id = String(req.params.id);
    const app = sandboxApps.find((a) => a.id === id);
    if (!app) {
      res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Application not found' } });
      return;
    }
    const prevVer = app.installedVersion;
    const targetVer = app.availableVersion || app.installedVersion;
    app.installedVersion = targetVer;
    app.availableVersion = null;
    app.updateStatus = 'up_to_date';

    const jobId = `sbx-upg-${Date.now()}`;
    sandboxHistory.unshift({
      id: jobId,
      jobType: 'apply_update',
      eventType: 'UPDATE',
      title: `Updated ${app.name} (${prevVer} → ${targetVer})`,
      target: app.packageId || deviceState.hostname,
      status: 'succeeded',
      durationSeconds: 3,
      appCount: 1,
      exitCode: 0,
      errorMessage: null,
      timestamp: new Date().toISOString(),
      operator: 'dinusha@example.com',
    });

    res.status(200).json({
      success: true,
      data: {
        id: app.id,
        jobId,
        deviceId: deviceState.id,
        deviceName: deviceState.name,
        packageId: app.packageId || '',
        name: app.name,
        currentVersion: prevVer,
        targetVersion: targetVer,
        source: app.source,
        status: 'APPROVED',
        approvedAt: new Date().toISOString(),
      },
    });
  }
);

// POST /updates/:id/reject
cloudSandboxRouter.post(
  ['/updates/:id/reject', '/v1/updates/:id/reject'],
  requireAuth,
  (req: Request, res: Response) => {
    const id = String(req.params.id);
    const app = sandboxApps.find((a) => a.id === id);
    if (!app) {
      res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Application not found' } });
      return;
    }
    const targetVer = app.availableVersion || '';
    app.availableVersion = null;
    app.updateStatus = 'rejected';

    sandboxHistory.unshift({
      id: `sbx-rej-${Date.now()}`,
      jobType: 'reject_update',
      eventType: 'REJECTION',
      title: `Rejected update: ${app.name} (${app.installedVersion} → ${targetVer})`,
      target: app.packageId || deviceState.hostname,
      status: 'rejected',
      durationSeconds: 0,
      appCount: 1,
      exitCode: 0,
      errorMessage: null,
      timestamp: new Date().toISOString(),
      operator: 'dinusha@example.com',
    });

    res.status(200).json({
      success: true,
      data: {
        id: app.id,
        deviceId: deviceState.id,
        packageId: app.packageId || '',
        name: app.name,
        currentVersion: app.installedVersion,
        targetVersion: targetVer,
        status: 'REJECTED',
        rejectedAt: new Date().toISOString(),
      },
    });
  }
);

// POST /devices/:id/metadata-refresh
cloudSandboxRouter.post(
  ['/devices/:id/metadata-refresh', '/v1/devices/:id/metadata-refresh'],
  requireAuth,
  (_req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      data: {
        queued: true,
        message: 'Release metadata refreshed from WinGet manifests.',
        packageIds: sandboxApps.filter((a) => a.packageId).map((a) => a.packageId!),
      },
    });
  }
);

// GET /history & /devices/:id/history
cloudSandboxRouter.get(
  ['/history', '/v1/history', '/devices/:id/history', '/v1/devices/:id/history'],
  requireAuth,
  (_req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      data: sandboxHistory,
    });
  }
);

// GET /devices & /v1/devices
cloudSandboxRouter.get(['/devices', '/v1/devices'], requireAuth, (_req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    data: [
      {
        id: deviceState.id,
        name: deviceState.name,
        hostname: deviceState.hostname,
        os: deviceState.osVersion,
        osVersion: deviceState.osVersion,
        agentVersion: deviceState.agentVersion,
        status: deviceState.status,
        connectionStatus: deviceState.status === 'ONLINE' ? 'Online' : 'Revoked',
        lastSeenAt: new Date().toISOString(),
        pairedAt: deviceState.pairedAt,
      },
    ],
  });
});

// POST /devices/connect-local
cloudSandboxRouter.post(
  ['/devices/connect-local', '/v1/devices/connect-local'],
  requireAuth,
  (_req: Request, res: Response) => {
    deviceState = {
      ...deviceState,
      status: 'ONLINE',
      lastSeenAt: new Date().toISOString(),
    };
    res.status(200).json({
      success: true,
      data: {
        id: deviceState.id,
        name: deviceState.name,
        hostname: deviceState.hostname,
        os: deviceState.osVersion,
        osVersion: deviceState.osVersion,
        agentVersion: deviceState.agentVersion,
        status: 'ONLINE',
        connectionStatus: 'Online',
        lastSeenAt: deviceState.lastSeenAt,
        pairedAt: deviceState.pairedAt,
      },
    });
  }
);

// POST /devices/:id/revoke
cloudSandboxRouter.post(
  ['/devices/:id/revoke', '/v1/devices/:id/revoke'],
  requireAuth,
  (_req: Request, res: Response) => {
    deviceState = { ...deviceState, status: 'REVOKED' };
    res.status(200).json({
      success: true,
      data: { id: deviceState.id, status: 'REVOKED' },
    });
  }
);

// POST /devices/pairing-token
cloudSandboxRouter.post(
  ['/devices/pairing-token', '/v1/devices/pairing-token'],
  requireAuth,
  (req: Request, res: Response) => {
    const code = crypto.randomBytes(3).toString('hex').toUpperCase();
    const expiresAt = new Date(Date.now() + 900 * 1000);
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.get('host') || 'localhost:3000').split(',')[0].trim();
    res.status(201).json({
      success: true,
      data: {
        code,
        pairing_token: code,
        token: code,
        expires_at: expiresAt.toISOString(),
        expires_in_seconds: 900,
        pairing_command: `python agent.py pair --server ${proto}://${host} --code ${code}`,
      },
    });
  }
);
