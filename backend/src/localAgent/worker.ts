import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { isValidWinGetPackageId } from '../matching/exact.js';
import { matchDeviceApplications } from '../matching/service.js';
import { determinePackagesNeedingFetch, upsertPackageMetadata } from '../metadata/cache.js';
import { compareVersions } from '../versions/compare.js';
import { DEFAULT_ADMIN_PASSWORD, hashPasswordScrypt } from '../auth/scryptPassword.js';

const execFileAsync = promisify(execFile);

export const LOCAL_USER_ID = '11111111-1111-1111-1111-111111111111';
export const LOCAL_USER_EMAIL = 'dinusha@example.com';
export const LOCAL_DEVICE_ID = '00000000-0000-4000-8000-000000000001';
export const LOCAL_AGENT_VERSION = '1.2.0-native';

let cachedOsCaption: string | null = null;
let isProcessingJobs = false;
let workerTimer: ReturnType<typeof setInterval> | null = null;

function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
}

async function detectWindowsCaption(): Promise<string> {
  if (cachedOsCaption) return cachedOsCaption;
  if (process.platform !== 'win32') {
    cachedOsCaption = `${os.type()} ${os.release()}`;
    return cachedOsCaption;
  }
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $os = Get-CimInstance Win32_OperatingSystem; "$($os.Caption) ($($os.Version))"',
      ],
      { windowsHide: true, timeout: 8000 }
    );
    const cleaned = stdout.trim();
    cachedOsCaption = cleaned || `Windows (${os.release()})`;
  } catch {
    cachedOsCaption = `Windows (${os.release()})`;
  }
  return cachedOsCaption;
}

export interface WingetRow {
  name: string;
  id: string;
  version: string;
  available?: string;
  source?: string;
}

/**
 * Parses tabular output from `winget list` or `winget upgrade`.
 */
export function parseWingetTable(rawOutput: string): WingetRow[] {
  const cleaned = stripAnsi(rawOutput);
  // Split lines while handling CR progress spinner overwrites on the same line
  const rawLines = cleaned.split(/\n/).map((line) => {
    const parts = line.replace(/\r$/, '').split('\r');
    return parts[parts.length - 1] || '';
  });

  let sepIdx = -1;
  for (let i = 1; i < rawLines.length; i++) {
    if (/^-{10,}\s*$/.test(rawLines[i].trim())) {
      sepIdx = i;
    }
  }

  if (sepIdx < 1) return [];

  const headerLine = rawLines[sepIdx - 1];
  const idStart = headerLine.indexOf('Id');
  const versionStart = headerLine.indexOf('Version');
  const availableStart = headerLine.indexOf('Available');
  const sourceStart = headerLine.indexOf('Source');

  if (idStart < 0 || versionStart < 0) return [];

  const rows: WingetRow[] = [];

  for (let i = sepIdx + 1; i < rawLines.length; i++) {
    const line = rawLines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^\d+\s+upgrades?\s+available/i.test(trimmed)) break;
    if (/^No\s+(installed\s+package|applicable\s+upgrade)/i.test(trimmed)) break;
    if (/^The following packages/i.test(trimmed)) break;
    if (/^-{5,}/.test(trimmed)) break;

    let name = line.slice(0, idStart).trim();
    let rest = line.slice(idStart).trim();

    // If multi-byte chars in Name shifted column alignment, fall back to tokenizing tail
    if (!rest || (idStart > 0 && line[idStart - 1] && line[idStart - 1] !== ' ')) {
      const tokens = trimmed.split(/\s{2,}/);
      if (tokens.length >= 3) {
        name = tokens[0].trim();
        rest = tokens.slice(1).join('  ');
      }
    }

    let id = '';
    let version = '';
    let available = '';
    let source = '';

    if (availableStart > versionStart) {
      // winget upgrade format: Id | Version | Available | Source?
      const relVer = versionStart - idStart;
      const relAvail = availableStart - idStart;
      const relSource = sourceStart > availableStart ? sourceStart - idStart : -1;

      const fullSlice = line.slice(idStart);
      const alignedCleanly =
        fullSlice.length >= relAvail &&
        (relVer <= 0 || fullSlice[relVer - 1] === ' ') &&
        fullSlice[relAvail - 1] === ' ';

      if (alignedCleanly) {
        id = fullSlice.slice(0, relVer).trim();
        version = fullSlice.slice(relVer, relAvail).trim();
        if (relSource > 0 && fullSlice.length >= relSource) {
          available = fullSlice.slice(relAvail, relSource).trim();
          source = fullSlice.slice(relSource).trim();
        } else {
          const tailParts = fullSlice.slice(relAvail).trim().split(/\s+/);
          available = tailParts[0] || '';
          source = tailParts.slice(1).join(' ');
        }
      } else {
        const parts = rest.split(/\s+/);
        id = parts[0] || '';
        version = parts[1] || '';
        available = parts[2] || '';
        source = parts[3] || '';
      }
    } else {
      // winget list format: Id | Version | Available? | Source?
      const relVer = versionStart - idStart;
      const relSource = sourceStart > versionStart ? sourceStart - idStart : -1;
      const fullSlice = line.slice(idStart);
      const alignedCleanly =
        fullSlice.length >= relVer && (relVer <= 0 || fullSlice[relVer - 1] === ' ');

      if (alignedCleanly) {
        id = fullSlice.slice(0, relVer).trim();
        if (relSource > 0 && fullSlice.length >= relSource) {
          const mid = fullSlice.slice(relVer, relSource).trim().split(/\s+/);
          version = mid[0] || '';
          available = mid[1] || '';
          source = fullSlice.slice(relSource).trim();
        } else {
          const mid = fullSlice.slice(relVer).trim().split(/\s+/);
          version = mid[0] || '';
          source = mid.length > 1 ? mid[mid.length - 1] : '';
        }
      } else {
        const parts = rest.split(/\s+/);
        id = parts[0] || '';
        version = parts[1] || '';
        if (parts.length >= 3) {
          const last = parts[parts.length - 1].toLowerCase();
          if (last === 'winget' || last === 'msstore') {
            source = last;
          }
        }
      }
    }

    // Clean leading comparison markers like "< 1.0.0"
    if (version === '<' || version === '>') {
      const m = rest.match(/^[<>]\s*(\S+)/);
      if (m) version = m[1];
    } else {
      version = version.replace(/^[<>]\s*/, '');
    }

    if (!name && !id) continue;
    rows.push({
      name: (name || id).slice(0, 255),
      id: id.slice(0, 255),
      version: (version || 'unknown').slice(0, 127),
      available: available ? available.slice(0, 127) : undefined,
      source: source ? source.toLowerCase().slice(0, 49) : undefined,
    });
  }

  return rows;
}

interface RegistryEntry {
  name: string;
  version: string;
  publisher: string | null;
}

async function readWindowsRegistryApps(): Promise<RegistryEntry[]> {
  if (process.platform !== 'win32') return [];
  const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$paths = @(
  'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\Software\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
$items = Get-ItemProperty -Path $paths -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -and ($_.SystemComponent -ne 1) -and (-not $_.ParentKeyName) } |
  Select-Object @{N='name';E={[string]$_.DisplayName}}, @{N='version';E={[string]$_.DisplayVersion}}, @{N='publisher';E={[string]$_.Publisher}}
$items | ConvertTo-Json -Compress
`;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { windowsHide: true, timeout: 25000, maxBuffer: 15 * 1024 * 1024 }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed) as unknown;
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    const results: RegistryEntry[] = [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const name = String(rec.name || '').trim();
      if (!name) continue;
      results.push({
        name: name.slice(0, 255),
        version: String(rec.version || 'unknown').trim().slice(0, 127) || 'unknown',
        publisher: rec.publisher ? String(rec.publisher).trim().slice(0, 255) || null : null,
      });
    }
    return results;
  } catch {
    return [];
  }
}

function normalizeAppKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(x64|x86|64-bit|32-bit|arm64)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function derivePublisherFromPkgId(pkgId: string | null | undefined): string | null {
  if (!pkgId || !isValidWinGetPackageId(pkgId)) return null;
  const first = pkgId.split('.')[0];
  return first ? first.slice(0, 255) : null;
}

export async function connectLocalHostDevice(userId: string = LOCAL_USER_ID) {
  await prisma.user.upsert({
    where: { id: userId },
    update: {},
    create: {
      id: userId,
      email: LOCAL_USER_EMAIL,
      role: 'ADMIN',
      passwordHash: hashPasswordScrypt(DEFAULT_ADMIN_PASSWORD),
    },
  });

  const hostname = os.hostname() || 'LOCAL-PC';
  const osVersion = await detectWindowsCaption();
  const now = new Date();

  const device = await prisma.device.upsert({
    where: { id: LOCAL_DEVICE_ID },
    update: {
      userId,
      name: `${hostname} (This PC)`,
      hostname,
      osVersion,
      agentVersion: LOCAL_AGENT_VERSION,
      status: 'ONLINE',
      lastSeenAt: now,
    },
    create: {
      id: LOCAL_DEVICE_ID,
      userId,
      name: `${hostname} (This PC)`,
      hostname,
      osVersion,
      agentVersion: LOCAL_AGENT_VERSION,
      status: 'ONLINE',
      lastSeenAt: now,
    },
  });

  await prisma.agentCredential.updateMany({
    where: { deviceId: device.id },
    data: { revokedAt: null },
  });

  return device;
}

export async function ensureLocalHostHeartbeat(): Promise<{ deviceId: string; isNewlyProvisioned: boolean } | null> {
  try {
    await prisma.user.upsert({
      where: { id: LOCAL_USER_ID },
      update: {},
      create: {
        id: LOCAL_USER_ID,
        email: LOCAL_USER_EMAIL,
        role: 'ADMIN',
        passwordHash: hashPasswordScrypt(DEFAULT_ADMIN_PASSWORD),
      },
    });

    const existingLocal = await prisma.device.findUnique({
      where: { id: LOCAL_DEVICE_ID },
    });

    if (existingLocal) {
      if (existingLocal.status === 'REVOKED') {
        return null;
      }
      const hostname = os.hostname() || existingLocal.hostname;
      const osVersion = await detectWindowsCaption();
      await prisma.device.update({
        where: { id: LOCAL_DEVICE_ID },
        data: {
          hostname,
          osVersion,
          agentVersion: LOCAL_AGENT_VERSION,
          status: 'ONLINE',
          lastSeenAt: new Date(),
        },
      });
      return { deviceId: existingLocal.id, isNewlyProvisioned: false };
    }

    const totalDevices = await prisma.device.count({
      where: { userId: LOCAL_USER_ID },
    });

    if (totalDevices === 0) {
      const created = await connectLocalHostDevice(LOCAL_USER_ID);
      return { deviceId: created.id, isNewlyProvisioned: true };
    }

    return null;
  } catch {
    return null;
  }
}

async function runWingetCommand(args: string[], timeoutMs = 60000): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync('winget', args, {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
    });
    return { stdout: stdout || '', stderr: stderr || '', code: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string };
    return {
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : (err as Error).message,
      code: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

async function executeScanInventoryJob(jobId: string, deviceId: string): Promise<void> {
  const startedAt = new Date();
  await prisma.scanJob.update({
    where: { id: jobId },
    data: {
      status: 'running',
      startedAt,
      progressPercent: 12,
      progressStep: 'checking_winget',
      progressMessage: 'Verifying Windows Package Manager availability',
    },
  });

  const verRes = await runWingetCommand(['--version'], 10000);
  const wingetAvailable = verRes.code === 0 && Boolean(verRes.stdout.trim());

  let wingetRows: WingetRow[] = [];
  const skippedSteps: string[] = [];

  if (wingetAvailable) {
    await prisma.scanJob.update({
      where: { id: jobId },
      data: {
        progressPercent: 35,
        progressStep: 'listing_winget',
        progressMessage: 'Enumerating packages via WinGet',
      },
    });
    const listRes = await runWingetCommand(['list', '--accept-source-agreements'], 90000);
    wingetRows = parseWingetTable(listRes.stdout);
  } else {
    skippedSteps.push('listing_winget', 'enriching_publishers');
  }

  await prisma.scanJob.update({
    where: { id: jobId },
    data: {
      progressPercent: 62,
      progressStep: 'reading_registry',
      progressMessage: 'Reading Windows Uninstall Registry hives',
      skippedSteps,
    },
  });

  const registryRows = await readWindowsRegistryApps();

  await prisma.scanJob.update({
    where: { id: jobId },
    data: {
      progressPercent: 78,
      progressStep: 'normalising_and_merging',
      progressMessage: 'Merging and deduplicating discovered software',
    },
  });

  const regByNormName = new Map<string, RegistryEntry>();
  for (const reg of registryRows) {
    const key = normalizeAppKey(reg.name);
    if (key && !regByNormName.has(key)) {
      regByNormName.set(key, reg);
    }
  }

  interface MergedApp {
    name: string;
    packageId: string | null;
    installedVersion: string;
    publisher: string | null;
    source: string;
    isManaged: boolean;
  }

  const merged: MergedApp[] = [];
  const consumedRegKeys = new Set<string>();
  const seenPkgIds = new Set<string>();

  for (const w of wingetRows) {
    const normKey = normalizeAppKey(w.name);
    const matchingReg = normKey ? regByNormName.get(normKey) : undefined;
    if (matchingReg && normKey) {
      consumedRegKeys.add(normKey);
    }

    const rawId = w.id || null;
    if (rawId) {
      const lowerId = rawId.toLowerCase();
      if (seenPkgIds.has(lowerId)) continue;
      seenPkgIds.add(lowerId);
    }

    let source = w.source || '';
    if (!source) {
      if (rawId && isValidWinGetPackageId(rawId)) {
        source = matchingReg ? 'both' : 'winget';
      } else {
        source = matchingReg ? 'registry' : 'unknown';
      }
    } else if (source === 'winget' && matchingReg) {
      source = 'both';
    }

    const publisher = matchingReg?.publisher || derivePublisherFromPkgId(rawId);
    const isManaged =
      (source === 'winget' || source === 'both') && Boolean(rawId && isValidWinGetPackageId(rawId));

    merged.push({
      name: w.name,
      packageId: rawId,
      installedVersion: w.version || matchingReg?.version || 'unknown',
      publisher,
      source,
      isManaged,
    });
  }

  for (const reg of registryRows) {
    const normKey = normalizeAppKey(reg.name);
    if (normKey && consumedRegKeys.has(normKey)) continue;
    if (normKey) consumedRegKeys.add(normKey);

    merged.push({
      name: reg.name,
      packageId: null,
      installedVersion: reg.version || 'unknown',
      publisher: reg.publisher,
      source: 'registry',
      isManaged: false,
    });
  }

  await prisma.scanJob.update({
    where: { id: jobId },
    data: {
      progressPercent: 90,
      progressStep: 'matching_packages',
      progressMessage: `Matching ${merged.length} discovered applications against catalog`,
    },
  });

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const existingApps = await tx.application.findMany({
      where: { deviceId },
    });

    const existingByPkgId = new Map<string, (typeof existingApps)[number]>();
    const existingByName = new Map<string, (typeof existingApps)[number]>();
    for (const app of existingApps) {
      if (app.packageId) existingByPkgId.set(app.packageId.toLowerCase(), app);
      existingByName.set(app.name.toLowerCase(), app);
    }

    const seenExistingIds = new Set<string>();

    for (const pkg of merged) {
      let existing = pkg.packageId
        ? existingByPkgId.get(pkg.packageId.toLowerCase())
        : undefined;
      if (!existing) {
        existing = existingByName.get(pkg.name.toLowerCase());
      }

      if (existing) {
        seenExistingIds.add(existing.id);
        await tx.application.update({
          where: { id: existing.id },
          data: {
            name: pkg.name,
            packageId: pkg.packageId,
            installedVersion: pkg.installedVersion,
            publisher: pkg.publisher ?? existing.publisher,
            source: pkg.source,
            isManaged: pkg.isManaged,
            isInstalled: true,
            lastScannedAt: now,
          },
        });
      } else {
        const created = await tx.application.create({
          data: {
            deviceId,
            name: pkg.name,
            packageId: pkg.packageId,
            installedVersion: pkg.installedVersion,
            publisher: pkg.publisher,
            source: pkg.source,
            isManaged: pkg.isManaged,
            isInstalled: true,
            lastScannedAt: now,
          },
        });
        seenExistingIds.add(created.id);
      }
    }

    const removedIds = existingApps
      .filter((a) => a.isInstalled && !seenExistingIds.has(a.id))
      .map((a) => a.id);

    if (removedIds.length > 0) {
      await tx.application.updateMany({
        where: { id: { in: removedIds } },
        data: { isInstalled: false },
      });
    }

    const matchSummary = await matchDeviceApplications(deviceId, tx);
    const summaryMessage = `${merged.length} apps: ${matchSummary.matchedCount} matched, ${matchSummary.ambiguousCount} ambiguous, ${matchSummary.unsupportedCount} unsupported`;

    await tx.scanJob.update({
      where: { id: jobId },
      data: {
        status: 'succeeded',
        finishedAt: now,
        appCount: merged.length,
        matchedCount: matchSummary.matchedCount,
        ambiguousCount: matchSummary.ambiguousCount,
        unsupportedCount: matchSummary.unsupportedCount,
        progressPercent: 100,
        progressStep: 'matching_packages',
        progressMessage: summaryMessage,
        errorCode: 0,
      },
    });

    await tx.auditEvent.create({
      data: {
        userId: LOCAL_USER_ID,
        deviceId,
        eventType: 'SCAN_COMPLETED',
        entityType: 'scan_jobs',
        entityId: jobId,
        metadata: {
          appCount: merged.length,
          matchedCount: matchSummary.matchedCount,
          unsupportedCount: matchSummary.unsupportedCount,
        },
      },
    });
  });

  // Automatically queue an update check right after scan so available updates appear seamlessly
  const activeCheck = await prisma.scanJob.findFirst({
    where: {
      deviceId,
      type: 'check_updates',
      status: { in: ['queued', 'running'] },
    },
  });
  if (!activeCheck && wingetAvailable) {
    await prisma.scanJob.create({
      data: {
        deviceId,
        requestedByUserId: LOCAL_USER_ID,
        type: 'check_updates',
        status: 'queued',
        progressPercent: 0,
        progressStep: 'queued',
        progressMessage: 'Queued automatic update check following inventory scan',
      },
    });
  }
}

async function executeCheckUpdatesJob(jobId: string, deviceId: string): Promise<void> {
  const startedAt = new Date();
  await prisma.scanJob.update({
    where: { id: jobId },
    data: {
      status: 'running',
      startedAt,
      progressPercent: 25,
      progressStep: 'Querying WinGet for available updates...',
      progressMessage: 'Running winget upgrade check',
    },
  });

  const upgRes = await runWingetCommand(['upgrade', '--accept-source-agreements'], 90000);
  const upgradeRows = parseWingetTable(upgRes.stdout);

  await prisma.scanJob.update({
    where: { id: jobId },
    data: {
      progressPercent: 75,
      progressStep: 'Evaluating version deltas...',
      progressMessage: `Comparing ${upgradeRows.length} candidate update(s) against matched inventory`,
    },
  });

  const now = new Date();
  let updatesAvailableCount = 0;

  await prisma.$transaction(async (tx) => {
    const matchedApps = await tx.application.findMany({
      where: {
        deviceId,
        isInstalled: true,
        matchStatus: 'matched',
      },
    });

    const byPkgId = new Map<string, (typeof matchedApps)[number]>();
    for (const app of matchedApps) {
      const pkgId = app.matchedPackageId || app.packageId;
      if (pkgId) byPkgId.set(pkgId.toLowerCase(), app);
    }

    const seenIds = new Set<string>();

    for (const row of upgradeRows) {
      if (!row.id || !row.available) continue;
      const app = byPkgId.get(row.id.toLowerCase());
      if (!app) continue;

      seenIds.add(app.id);
      const installedVer =
        row.version && row.version.toLowerCase() !== 'unknown'
          ? row.version
          : app.installedVersion;

      const cmp = compareVersions(installedVer, row.available);
      let nextStatus = 'update_available';
      let nextAvail: string | null = row.available;

      if (cmp === 'same' || cmp === 'newer') {
        nextStatus = 'up_to_date';
        nextAvail = null;
      } else {
        updatesAvailableCount++;
      }

      await tx.application.update({
        where: { id: app.id },
        data: {
          installedVersion: installedVer,
          availableVersion: nextAvail,
          updateStatus: nextStatus,
          updateCheckedAt: now,
        },
      });
    }

    const upToDateIds = matchedApps.filter((a) => !seenIds.has(a.id)).map((a) => a.id);
    if (upToDateIds.length > 0) {
      await tx.application.updateMany({
        where: { id: { in: upToDateIds } },
        data: {
          availableVersion: null,
          updateStatus: 'up_to_date',
          updateCheckedAt: now,
        },
      });
    }

    const summary = `Check complete: ${updatesAvailableCount} update${updatesAvailableCount === 1 ? '' : 's'} available across ${matchedApps.length} supported app${matchedApps.length === 1 ? '' : 's'}.`;

    await tx.scanJob.update({
      where: { id: jobId },
      data: {
        status: 'succeeded',
        finishedAt: now,
        appCount: updatesAvailableCount,
        matchedCount: matchedApps.length,
        progressPercent: 100,
        progressStep: 'Completed',
        progressMessage: summary,
        errorCode: 0,
      },
    });

    await tx.auditEvent.create({
      data: {
        userId: LOCAL_USER_ID,
        deviceId,
        eventType: 'UPDATE_CHECK_COMPLETED',
        entityType: 'scan_jobs',
        entityId: jobId,
        metadata: {
          updatesAvailableCount,
          checkedApps: matchedApps.length,
        },
      },
    });
  });

  // Queue release metadata fetch for any newly discovered updates missing metadata
  if (updatesAvailableCount > 0) {
    const { packagesToFetch } = await determinePackagesNeedingFetch(deviceId);
    if (packagesToFetch.length > 0) {
      const activeMeta = await prisma.scanJob.findFirst({
        where: {
          deviceId,
          type: 'get_package_metadata',
          status: { in: ['queued', 'running'] },
        },
      });
      if (!activeMeta) {
        const pkgIds = packagesToFetch.slice(0, 20).map((p) => p.packageId);
        await prisma.scanJob.create({
          data: {
            deviceId,
            requestedByUserId: LOCAL_USER_ID,
            type: 'get_package_metadata',
            status: 'queued',
            progressPercent: 0,
            progressStep: 'queued',
            progressMessage: `Fetching release notes & publisher links for ${pkgIds.length} package(s)`,
            appCount: pkgIds.length,
            skippedSteps: pkgIds as unknown as Prisma.InputJsonValue,
          },
        });
      }
    }
  }
}

function parseWingetShowOutput(raw: string): {
  version: string | null;
  publisher: string | null;
  homepageUrl: string | null;
  releaseNotesUrl: string | null;
  releaseNotesText: string | null;
} {
  const cleaned = stripAnsi(raw).replace(/\r\n/g, '\n');
  const lines = cleaned.split('\n');

  let version: string | null = null;
  let publisher: string | null = null;
  let publisherUrl: string | null = null;
  let homepageUrl: string | null = null;
  let releaseNotesUrl: string | null = null;
  const releaseNotesLines: string[] = [];
  let inReleaseNotes = false;

  for (const line of lines) {
    if (inReleaseNotes) {
      if (/^\s{2,}\S/.test(line) || line.trim() === '') {
        releaseNotesLines.push(line.replace(/^\s{2,4}/, ''));
        continue;
      } else {
        inReleaseNotes = false;
      }
    }

    const kv = line.match(/^\s*([A-Za-z][A-Za-z0-9 /_-]*?):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].trim().toLowerCase();
    const val = kv[2].trim();

    if (key === 'version' && val && !version) {
      version = val;
    } else if (key === 'publisher' && val && !publisher) {
      publisher = val;
    } else if (key === 'publisher url' && val) {
      publisherUrl = val;
    } else if (key === 'homepage' && val) {
      homepageUrl = val;
    } else if (key === 'release notes url' && val) {
      releaseNotesUrl = val;
    } else if (key === 'release notes') {
      if (val) releaseNotesLines.push(val);
      inReleaseNotes = true;
    }
  }

  const notes = releaseNotesLines.join('\n').trim() || null;
  return {
    version,
    publisher,
    homepageUrl: homepageUrl || publisherUrl,
    releaseNotesUrl,
    releaseNotesText: notes,
  };
}

async function executeGetMetadataJob(jobId: string, deviceId: string, rawSteps: unknown): Promise<void> {
  const startedAt = new Date();
  let packageIds: string[] = [];
  if (Array.isArray(rawSteps)) {
    packageIds = rawSteps.map((s) => String(s)).filter((id) => isValidWinGetPackageId(id));
  }

  if (packageIds.length === 0) {
    const apps = await prisma.application.findMany({
      where: { deviceId, isInstalled: true, updateStatus: 'update_available' },
    });
    packageIds = apps
      .map((a) => a.matchedPackageId || a.packageId)
      .filter((id): id is string => Boolean(id && isValidWinGetPackageId(id)))
      .slice(0, 20);
  }

  await prisma.scanJob.update({
    where: { id: jobId },
    data: {
      status: 'running',
      startedAt,
      progressPercent: 20,
      progressStep: 'fetching_metadata',
      progressMessage: `Inspecting ${packageIds.length} package manifest(s) via WinGet`,
    },
  });

  const appsByPkg = new Map<string, string>();
  const devApps = await prisma.application.findMany({
    where: { deviceId, isInstalled: true },
  });
  for (const a of devApps) {
    const pid = a.matchedPackageId || a.packageId;
    if (pid && a.availableVersion) {
      appsByPkg.set(pid.toLowerCase(), a.availableVersion);
    }
  }

  let completed = 0;
  for (const pkgId of packageIds) {
    const showRes = await runWingetCommand(
      ['show', '--id', pkgId, '--exact', '--accept-source-agreements'],
      30000
    );
    const parsed = parseWingetShowOutput(showRes.stdout);
    const targetVer = appsByPkg.get(pkgId.toLowerCase()) || parsed.version || 'latest';

    await upsertPackageMetadata({
      packageId: pkgId,
      version: targetVer,
      publisher: parsed.publisher,
      homepageUrl: parsed.homepageUrl,
      releaseNotesUrl: parsed.releaseNotesUrl,
      releaseNotesSummary: parsed.releaseNotesText,
      fetchStatus: showRes.code === 0 ? 'success' : 'error',
    });

    completed++;
    const pct = Math.min(95, Math.round(20 + (completed / Math.max(1, packageIds.length)) * 75));
    await prisma.scanJob.update({
      where: { id: jobId },
      data: {
        progressPercent: pct,
        progressMessage: `Fetched metadata (${completed}/${packageIds.length}): ${pkgId}`,
      },
    });
  }

  await prisma.scanJob.update({
    where: { id: jobId },
    data: {
      status: 'succeeded',
      finishedAt: new Date(),
      appCount: completed,
      progressPercent: 100,
      progressStep: 'completed',
      progressMessage: `Collected release metadata for ${completed} package(s)`,
      errorCode: 0,
    },
  });
}

async function executeApplyUpdateJob(jobId: string, deviceId: string, rawPayload: unknown): Promise<void> {
  const startedAt = new Date();
  const meta =
    rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
      ? (rawPayload as { applicationId?: string; packageId?: string; targetVersion?: string; appName?: string })
      : {};

  const packageId = meta.packageId || '';
  const applicationId = meta.applicationId || '';
  const targetVersion = meta.targetVersion || '';
  const appName = meta.appName || packageId;

  if (!isValidWinGetPackageId(packageId)) {
    await prisma.scanJob.update({
      where: { id: jobId },
      data: {
        status: 'failed',
        startedAt,
        finishedAt: new Date(),
        errorCode: 1,
        errorMessage: `Invalid or unsafe package identifier: ${packageId}`,
      },
    });
    return;
  }

  await prisma.scanJob.update({
    where: { id: jobId },
    data: {
      status: 'running',
      startedAt,
      progressPercent: 30,
      progressStep: 'installing_update',
      progressMessage: `Installing ${appName} (${targetVersion}) via WinGet`,
    },
  });

  const upgRes = await runWingetCommand(
    [
      'upgrade',
      '--id',
      packageId,
      '--exact',
      '--disable-interactivity',
      '--accept-package-agreements',
      '--accept-source-agreements',
    ],
    300000
  );

  // 0 = upgraded, -1978335189 / 2316632107 (0x8A15002B) = already at latest version
  const alreadyLatestCodes = new Set([0, -1978335189, 2316632107]);
  const now = new Date();
  if (alreadyLatestCodes.has(upgRes.code)) {
    let verifiedVersion = targetVersion;
    const verifyRes = await runWingetCommand(
      ['list', '--id', packageId, '--exact', '--accept-source-agreements'],
      20000
    );
    const rows = parseWingetTable(verifyRes.stdout);
    if (rows.length > 0 && rows[0].version && rows[0].version !== 'unknown') {
      verifiedVersion = rows[0].version;
    }

    if (applicationId) {
      await prisma.application.update({
        where: { id: applicationId },
        data: {
          installedVersion: verifiedVersion || targetVersion,
          availableVersion: null,
          updateStatus: 'up_to_date',
          updateCheckedAt: now,
        },
      });
    }

    await prisma.scanJob.update({
      where: { id: jobId },
      data: {
        status: 'succeeded',
        finishedAt: now,
        appCount: 1,
        progressPercent: 100,
        progressStep: 'completed',
        progressMessage: `Updated ${appName} to ${verifiedVersion || targetVersion}`,
        errorCode: 0,
      },
    });

    await prisma.auditEvent.create({
      data: {
        userId: LOCAL_USER_ID,
        deviceId,
        eventType: 'UPDATE_SUCCEEDED',
        entityType: 'applications',
        entityId: applicationId || undefined,
        metadata: {
          packageId,
          targetVersion: verifiedVersion || targetVersion,
        },
      },
    });
  } else {
    if (applicationId) {
      await prisma.application.updateMany({
        where: { id: applicationId },
        data: {
          updateStatus: 'update_available',
        },
      });
    }

    const errSummary =
      (upgRes.stderr || upgRes.stdout || `WinGet exited with code ${upgRes.code}`)
        .trim()
        .split('\n')
        .slice(-3)
        .join(' ')
        .slice(0, 500);

    await prisma.scanJob.update({
      where: { id: jobId },
      data: {
        status: 'failed',
        finishedAt: now,
        errorCode: upgRes.code,
        errorMessage: errSummary,
        progressMessage: `Update failed for ${appName}: ${errSummary}`,
      },
    });

    await prisma.auditEvent.create({
      data: {
        userId: LOCAL_USER_ID,
        deviceId,
        eventType: 'UPDATE_FAILED',
        entityType: 'applications',
        entityId: applicationId || undefined,
        metadata: {
          packageId,
          exitCode: upgRes.code,
          error: errSummary,
        },
      },
    });
  }
}

export async function processPendingLocalJobs(): Promise<void> {
  if (isProcessingJobs) return;
  isProcessingJobs = true;
  try {
    const hb = await ensureLocalHostHeartbeat();
    if (!hb) return;

    while (true) {
      const nextJob = await prisma.scanJob.findFirst({
        where: {
          deviceId: hb.deviceId,
          status: 'queued',
        },
        orderBy: { createdAt: 'asc' },
      });

      if (!nextJob) break;

      try {
        if (nextJob.type === 'scan_inventory') {
          await executeScanInventoryJob(nextJob.id, hb.deviceId);
        } else if (nextJob.type === 'check_updates') {
          await executeCheckUpdatesJob(nextJob.id, hb.deviceId);
        } else if (nextJob.type === 'get_package_metadata') {
          await executeGetMetadataJob(nextJob.id, hb.deviceId, nextJob.skippedSteps);
        } else if (nextJob.type === 'apply_update') {
          await executeApplyUpdateJob(nextJob.id, hb.deviceId, nextJob.skippedSteps);
        } else {
          await prisma.scanJob.update({
            where: { id: nextJob.id },
            data: {
              status: 'failed',
              finishedAt: new Date(),
              errorCode: 1,
              errorMessage: `Unsupported job type: ${nextJob.type}`,
            },
          });
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        await prisma.scanJob.update({
          where: { id: nextJob.id },
          data: {
            status: 'failed',
            finishedAt: new Date(),
            errorCode: 1,
            errorMessage: message.slice(0, 800),
          },
        });
      }
    }
  } finally {
    isProcessingJobs = false;
  }
}

export function triggerLocalWorkerTick(): void {
  setTimeout(() => {
    void processPendingLocalJobs();
  }, 50);
}

export async function startLocalHostWorker(): Promise<void> {
  const hb = await ensureLocalHostHeartbeat();
  if (hb) {
    // Recover any interrupted 'running' jobs from a previous server restart
    await prisma.scanJob.updateMany({
      where: {
        deviceId: hb.deviceId,
        status: 'running',
      },
      data: {
        status: 'queued',
      },
    });

    // Trigger an initial inventory scan automatically if this local PC has 0 scanned apps yet
    const appCount = await prisma.application.count({
      where: { deviceId: hb.deviceId },
    });
    const activeScan = await prisma.scanJob.findFirst({
      where: {
        deviceId: hb.deviceId,
        status: { in: ['queued', 'running'] },
      },
    });
    if (appCount === 0 && !activeScan) {
      await prisma.scanJob.create({
        data: {
          deviceId: hb.deviceId,
          requestedByUserId: LOCAL_USER_ID,
          type: 'scan_inventory',
          status: 'queued',
          progressPercent: 0,
          progressStep: 'queued',
          progressMessage: 'Initial automatic host inventory scan',
        },
      });
    }
  }

  void processPendingLocalJobs();

  if (workerTimer) clearInterval(workerTimer);
  workerTimer = setInterval(() => {
    void processPendingLocalJobs();
  }, 3000);
}

export function stopLocalHostWorker(): void {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}
