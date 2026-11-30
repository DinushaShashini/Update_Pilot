import React, { useState, useEffect, useRef, useCallback } from 'react';
import type { Device, PairingCodeResponse } from '../api/devices';
import { generatePairingCode, fetchDevicesList, revokeDevice, connectLocalDevice } from '../api/devices';
import { triggerScanJob } from '../api/scans';
import './Settings.css';

export function getDeviceStatus(device: Device): 'Online' | 'Offline' | 'Never connected' | 'Revoked' {
  const rawStatus = (device.connectionStatus || device.status || '').toUpperCase();
  if (rawStatus === 'REVOKED') return 'Revoked';
  if (!device.lastSeenAt || rawStatus === 'NEVER CONNECTED' || rawStatus === 'NEVER_CONNECTED') {
    return 'Never connected';
  }
  if (rawStatus === 'ONLINE') return 'Online';
  if (rawStatus === 'OFFLINE') return 'Offline';

  if (
    device.connectionStatus === 'Online' ||
    device.connectionStatus === 'Offline' ||
    device.connectionStatus === 'Never connected' ||
    device.connectionStatus === 'Revoked'
  ) {
    return device.connectionStatus;
  }
  return 'Offline';
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error) return err.message;
  if (
    typeof err === 'object' &&
    err !== null &&
    'message' in err &&
    typeof (err as { message: unknown }).message === 'string'
  ) {
    return (err as { message: string }).message;
  }
  return fallback;
}

export function formatLastSeen(lastSeenAt: string | null | undefined): string {
  if (!lastSeenAt) return 'Never';
  try {
    const date = new Date(lastSeenAt);
    if (isNaN(date.getTime())) return lastSeenAt;
    return date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return lastSeenAt;
  }
}

export const Settings: React.FC = () => {
  // Pairing State (strictly stored in component state only, never in localStorage/sessionStorage/cookies)
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [secondsRemaining, setSecondsRemaining] = useState<number>(0);
  const [isGeneratingCode, setIsGeneratingCode] = useState<boolean>(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const [copiedStep, setCopiedStep] = useState<1 | 2 | 3 | null>(null);

  // Devices State
  const [devices, setDevices] = useState<Device[]>([]);
  const [isLoadingDevices, setIsLoadingDevices] = useState<boolean>(true);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [isScanningAgent, setIsScanningAgent] = useState<boolean>(false);

  // Revoke Modal State
  const [deviceToRevoke, setDeviceToRevoke] = useState<Device | null>(null);
  const [isRevoking, setIsRevoking] = useState<boolean>(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  const [isConnectingLocal, setIsConnectingLocal] = useState<boolean>(false);

  const serverOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://localhost:3000';
  const serverHost =
    typeof window !== 'undefined' && window.location?.host
      ? window.location.host
      : 'localhost:3000';
  const isLocalHostOrigin =
    typeof window !== 'undefined' &&
    (window.location?.hostname === 'localhost' || window.location?.hostname === '127.0.0.1');

  const step1Command = [
    `$env:UPDATEPILOT_API_URL = "${serverOrigin}"`,
    `$env:UPDATEPILOT_AGENT_URL = "${serverOrigin}/api/agent/UpdatePilot-Agent-win-x64.zip"`,
    `irm "${serverOrigin}/install.ps1" | iex`,
  ].join('\n');

  const step2Command = [
    `$env:UPDATEPILOT_API_URL = "${serverOrigin}"`,
    `$env:UPDATEPILOT_ALLOWED_HOST = "${serverHost}"`,
    `& "$env:LOCALAPPDATA\\UpdatePilot\\UpdatePilot.Agent.exe" --pair`,
  ].join('\n');

  const step3Command = [
    `$env:UPDATEPILOT_API_URL = "${serverOrigin}"`,
    `$env:UPDATEPILOT_ALLOWED_HOST = "${serverHost}"`,
    `& "$env:LOCALAPPDATA\\UpdatePilot\\UpdatePilot.Agent.exe" --listen`,
  ].join('\n');

  const copyCommandBlock = async (stepNum: 1 | 2 | 3, text: string) => {
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
    } catch {
      // Clipboard fallback
    }
    setCopiedStep(stepNum);
    setTimeout(() => {
      setCopiedStep((prev) => (prev === stepNum ? null : prev));
    }, 2000);
  };

  // Devices Fetching & 15s Polling (pauses when tab is hidden)
  const loadDevices = useCallback(async (isInitial = false) => {
    if (isInitial) setIsLoadingDevices(true);
    setDevicesError(null);
    try {
      const list = await fetchDevicesList();
      setDevices(list || []);
    } catch (err: unknown) {
      if (isInitial) {
        setDevicesError(getErrorMessage(err, 'Failed to load paired devices.'));
      }
    } finally {
      if (isInitial) setIsLoadingDevices(false);
    }
  }, []);

  const handleConnectLocal = async () => {
    setIsConnectingLocal(true);
    setActionMessage(null);
    try {
      const localDev = await connectLocalDevice();
      await loadDevices(false);
      setActionMessage({
        type: 'success',
        text: `Connected local host "${localDev.hostname || localDev.name || 'This PC'}" with built-in WinGet agent.`,
      });
    } catch (err: unknown) {
      setActionMessage({
        type: 'error',
        text: getErrorMessage(err, 'Failed to connect local Windows host.'),
      });
    } finally {
      setIsConnectingLocal(false);
    }
  };

  const activeDevice = devices.find((d) => getDeviceStatus(d) !== 'Revoked') || null;

  const handleScanNowTop = async () => {
    if (!activeDevice) {
      setActionMessage({
        type: 'error',
        text: 'Pair this Windows PC first using Step 1 below before running a scan.',
      });
      return;
    }
    setIsScanningAgent(true);
    setActionMessage(null);
    try {
      await triggerScanJob(activeDevice.id);
      setActionMessage({
        type: 'success',
        text: `Queued live inventory & update scan for "${activeDevice.hostname || activeDevice.name}". Ensure Step 3 (--listen) is open in PowerShell.`,
      });
    } catch (err: unknown) {
      setActionMessage({
        type: 'error',
        text: getErrorMessage(err, 'Failed to queue scan job.'),
      });
    } finally {
      setIsScanningAgent(false);
    }
  };

  // 1. Pairing Code Generation
  const handleGenerateCode = async () => {
    setIsGeneratingCode(true);
    setPairingError(null);
    setCopied(false);
    try {
      const res: PairingCodeResponse = await generatePairingCode();
      const code = res.code || res.pairing_token || res.token || '';
      const expSeconds = res.expires_in_seconds || 300;
      const expTime = res.expires_at ? new Date(res.expires_at).getTime() : Date.now() + expSeconds * 1000;

      setPairingCode(code);
      setExpiresAt(expTime);
      setSecondsRemaining(Math.max(0, Math.floor((expTime - Date.now()) / 1000)));
    } catch (err: unknown) {
      setPairingError(getErrorMessage(err, 'Failed to generate pairing code. Please try again.'));
    } finally {
      setIsGeneratingCode(false);
    }
  };

  // 2. Countdown Timer
  useEffect(() => {
    if (!expiresAt) return;

    const interval = setInterval(() => {
      const remaining = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
      setSecondsRemaining(remaining);
      if (remaining <= 0) {
        clearInterval(interval);
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [expiresAt]);

  const formatCountdown = (seconds: number): string => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  };

  const handleCopyCode = async () => {
    if (!pairingCode) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(pairingCode);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  useEffect(() => {
    let timerId: ReturnType<typeof setInterval> | null = null;

    const startPolling = () => {
      if (timerId) clearInterval(timerId);
      timerId = setInterval(() => {
        if (!document.hidden) {
          loadDevices(false);
        }
      }, 15000);
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (timerId) {
          clearInterval(timerId);
          timerId = null;
        }
      } else {
        loadDevices(false);
        startPolling();
      }
    };

    loadDevices(true);
    startPolling();

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      if (timerId) clearInterval(timerId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [loadDevices]);

  // 4. Revocation Flow
  const openRevokeModal = (device: Device) => {
    setDeviceToRevoke(device);
    setRevokeError(null);
  };

  const closeRevokeModal = () => {
    if (isRevoking) return;
    setDeviceToRevoke(null);
    setRevokeError(null);
  };

  const handleConfirmRevoke = async () => {
    if (!deviceToRevoke) return;
    setIsRevoking(true);
    setRevokeError(null);
    try {
      await revokeDevice(deviceToRevoke.id);
      setDevices((prev) =>
        prev.map((d) =>
          d.id === deviceToRevoke.id ? { ...d, status: 'REVOKED', connectionStatus: 'Revoked' } : d
        )
      );
      setActionMessage({
        type: 'success',
        text: `Device "${deviceToRevoke.name || deviceToRevoke.hostname}" pairing was successfully revoked.`,
      });
      setDeviceToRevoke(null);
    } catch (err: unknown) {
      setRevokeError(getErrorMessage(err, 'Failed to revoke device pairing. Please try again.'));
    } finally {
      setIsRevoking(false);
    }
  };

  // Keyboard navigation for accessible modal
  useEffect(() => {
    if (!deviceToRevoke) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeRevokeModal();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    cancelBtnRef.current?.focus();
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [deviceToRevoke]);

  const isExpired = expiresAt !== null && secondsRemaining <= 0;

  return (
    <div className="settings-page" data-testid="settings-page">
      <header className="settings-header">
        <h1>Agent Configuration & Device Settings</h1>
        <p>Pair your Windows computer, run scans, and manage per-device WinGet update credentials</p>
      </header>

      {actionMessage && (
        <div
          role="status"
          className={`settings-alert ${actionMessage.type}`}
          aria-live="polite"
        >
          <span>{actionMessage.text}</span>
          <button
            type="button"
            className="modal-close-btn"
            onClick={() => setActionMessage(null)}
            aria-label="Dismiss message"
          >
            ×
          </button>
        </div>
      )}

      {/* SECTION 1: Windows Agent Setup & Pairing */}
      <section className="settings-section-card" aria-labelledby="pair-device-heading">
        <div className="section-card-header">
          <div className="section-title-group">
            <h2 id="pair-device-heading">Windows Agent — Pair a new device</h2>
            <p className="agent-pair-state-line">
              {activeDevice
                ? `${getDeviceStatus(activeDevice)} — ${activeDevice.hostname || activeDevice.name}`
                : 'Not paired'}
            </p>
          </div>
          <div className="agent-header-actions">
            {isLocalHostOrigin && (
              <button
                type="button"
                className="btn-secondary"
                onClick={handleConnectLocal}
                disabled={isConnectingLocal}
                aria-label="Connect this Windows PC"
              >
                {isConnectingLocal ? 'Connecting...' : 'Connect This PC'}
              </button>
            )}
            <button
              type="button"
              className="btn-primary"
              onClick={handleScanNowTop}
              disabled={isScanningAgent || !activeDevice}
              aria-label="Scan paired Windows agent now"
            >
              {isScanningAgent ? 'Scanning...' : 'Scan Now'}
            </button>
            {!pairingCode && (
              <button
                type="button"
                className="btn-secondary"
                onClick={handleGenerateCode}
                disabled={isGeneratingCode}
                aria-label="Generate pairing code"
              >
                {isGeneratingCode ? (
                  <>
                    <span className="spinner-sm" aria-hidden="true" />
                    Generating...
                  </>
                ) : (
                  'Generate Pairing Code'
                )}
              </button>
            )}
            <button
              type="button"
              className="btn-revoke agent-top-revoke-btn"
              onClick={() => activeDevice && openRevokeModal(activeDevice)}
              disabled={!activeDevice}
              aria-label="Revoke active agent"
            >
              Revoke Agent
            </button>
          </div>
        </div>

        {pairingError && (
          <div role="alert" className="settings-alert error">
            {pairingError}
          </div>
        )}

        {pairingCode && (
          <div className="pairing-container">
            <div className="pairing-active-box">
              <div className="pairing-meta-bar">
                <span className="pairing-label">Active Pairing Code:</span>
                <span
                  className={`countdown-badge ${isExpired ? 'expired' : ''}`}
                  data-testid="countdown-badge"
                  aria-live="polite"
                >
                  {isExpired ? 'Code expired' : `Expires in ${formatCountdown(secondsRemaining)}`}
                </span>
              </div>

              <div className="pairing-code-row">
                <div
                  className="pairing-code-display"
                  data-testid="pairing-code"
                  aria-label={`Pairing code: ${pairingCode}`}
                >
                  {pairingCode}
                </div>
                <button
                  type="button"
                  className={`copy-code-btn ${copied ? 'copied' : ''}`}
                  onClick={handleCopyCode}
                  aria-label="Copy pairing code"
                >
                  {copied ? 'Copied!' : 'Copy code'}
                </button>
                {!isExpired && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={handleGenerateCode}
                    disabled={isGeneratingCode}
                    aria-label="Issue fresh code"
                  >
                    New code
                  </button>
                )}
              </div>
            </div>

            {isExpired && (
              <div className="expired-action-box" data-testid="expired-box" role="alert">
                <p>This pairing code has expired and can no longer be used.</p>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={handleGenerateCode}
                  disabled={isGeneratingCode}
                  aria-label="Regenerate pairing code"
                >
                  {isGeneratingCode ? 'Regenerating...' : 'Regenerate code'}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Guided 3-Step Windows Agent Setup (works on ANY Windows PC) */}
        <div className="agent-setup-guide">
          <h3 className="agent-setup-heading">Set up this Windows computer</h3>
          <ol className="agent-setup-steps">
            <li>
              Click <strong>Generate Pairing Code</strong> above. Keep the code visible; it expires in 5 minutes.
            </li>
            <li>
              On the Windows computer, open PowerShell and run <strong>Step 1</strong>. It downloads the agent, installs it, and then asks for the pairing code.
            </li>
            <li>
              Paste the pairing code into PowerShell and press Enter.
            </li>
            <li>
              After pairing succeeds, run <strong>Step 3</strong> and leave that PowerShell window open.
            </li>
          </ol>

          <div className="agent-zip-row">
            <a
              href={`${serverOrigin}/api/agent/UpdatePilot-Agent-win-x64.zip`}
              download="UpdatePilot-Agent-win-x64.zip"
              className="btn-secondary agent-zip-btn"
            >
              Download agent ZIP
            </a>
          </div>

          {/* Step 1 */}
          <div className="agent-cmd-card">
            <div className="agent-cmd-header">
              <span className="agent-cmd-title">Step 1 — Download, install, and pair</span>
              <button
                type="button"
                className={`agent-cmd-copy-btn ${copiedStep === 1 ? 'copied' : ''}`}
                onClick={() => copyCommandBlock(1, step1Command)}
                aria-label="Copy Step 1 PowerShell command"
              >
                {copiedStep === 1 ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="agent-cmd-pre">
              <code>{step1Command}</code>
            </pre>
          </div>

          <div className="agent-warning-banner" role="note">
            Copy commands exactly. Use <strong>https://</strong> (or <strong>http://</strong> on localhost), never <code>https\://</code>. The installer address ends in <code>/install.ps1</code>; do not use the website home-page address.
          </div>

          {/* Step 2 */}
          <div className="agent-cmd-card">
            <div className="agent-cmd-header">
              <span className="agent-cmd-title">Step 2 — Pair an agent that is already installed</span>
              <button
                type="button"
                className={`agent-cmd-copy-btn ${copiedStep === 2 ? 'copied' : ''}`}
                onClick={() => copyCommandBlock(2, step2Command)}
                aria-label="Copy Step 2 PowerShell command"
              >
                {copiedStep === 2 ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="agent-cmd-pre">
              <code>{step2Command}</code>
            </pre>
          </div>

          {/* Step 3 */}
          <div className="agent-cmd-card">
            <div className="agent-cmd-header">
              <span className="agent-cmd-title">Step 3 — Start the agent listener after pairing</span>
              <button
                type="button"
                className={`agent-cmd-copy-btn ${copiedStep === 3 ? 'copied' : ''}`}
                onClick={() => copyCommandBlock(3, step3Command)}
                aria-label="Copy Step 3 PowerShell command"
              >
                {copiedStep === 3 ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="agent-cmd-pre">
              <code>{step3Command}</code>
            </pre>
          </div>

          <p className="agent-security-footnote">
            Machine-scope installers require an elevated agent process. Credentials stay encrypted on this Windows user account; PostgreSQL and user session secrets are never given to the agent.
          </p>
        </div>
      </section>

      {/* SECTION 2: Devices list */}
      <section className="settings-section-card" aria-labelledby="devices-heading">
        <div className="section-card-header">
          <div className="section-title-group">
            <h2 id="devices-heading">Devices</h2>
            <p>Monitored Windows PCs and workstations paired to your account</p>
          </div>
        </div>

        {/* Loading State */}
        {isLoadingDevices && (
          <div className="state-box" data-testid="devices-loading" role="status" aria-live="polite">
            <span className="spinner-sm" aria-hidden="true" />
            <p>Loading devices...</p>
          </div>
        )}

        {/* Error State */}
        {!isLoadingDevices && devicesError && (
          <div className="state-box error-state" data-testid="devices-error" role="alert">
            <h3>Unable to load devices</h3>
            <p>{devicesError}</p>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => loadDevices(true)}
            >
              Retry
            </button>
          </div>
        )}

        {/* Empty State */}
        {!isLoadingDevices && !devicesError && devices.length === 0 && (
          <div className="state-box" data-testid="devices-empty">
            <h3>No devices paired yet</h3>
            <p>Generate a pairing code above and run Step 1 in PowerShell on your Windows machine to get started.</p>
          </div>
        )}

        {/* Devices Table */}
        {!isLoadingDevices && !devicesError && devices.length > 0 && (
          <div className="devices-table-wrapper">
            <table className="devices-table" aria-label="Paired devices list">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Hostname</th>
                  <th scope="col">OS Version</th>
                  <th scope="col">Agent Version</th>
                  <th scope="col">Status</th>
                  <th scope="col">Last Seen</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {devices.map((device) => {
                  const statusLabel = getDeviceStatus(device);
                  const statusClass = statusLabel.toLowerCase().replace(/\s+/g, '-');
                  const isRevoked = statusLabel === 'Revoked';

                  return (
                    <tr key={device.id} data-testid={`device-row-${device.id}`}>
                      <td className="device-name-cell">{device.name || device.hostname}</td>
                      <td className="device-hostname-cell">{device.hostname || device.name}</td>
                      <td>{device.os || 'Windows'}</td>
                      <td>{device.agentVersion || '1.0.0'}</td>
                      <td>
                        <span
                          className={`status-badge ${statusClass}`}
                          data-testid={`status-badge-${device.id}`}
                        >
                          {statusLabel}
                        </span>
                      </td>
                      <td>{formatLastSeen(device.lastSeenAt)}</td>
                      <td>
                        <button
                          type="button"
                          className="btn-revoke"
                          disabled={isRevoked}
                          onClick={() => openRevokeModal(device)}
                          aria-label={`Revoke device ${device.name || device.hostname}`}
                        >
                          {isRevoked ? 'Revoked' : 'Revoke'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Accessible Revoke Confirmation Dialog */}
      {deviceToRevoke && (
        <div
          className="modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeRevokeModal();
          }}
        >
          <div
            className="modal-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="revoke-dialog-title"
            aria-describedby="revoke-dialog-desc"
          >
            <div className="modal-header">
              <div className="modal-title-group">
                <h3 id="revoke-dialog-title">Revoke Device Pairing</h3>
                <p id="revoke-dialog-desc">Permanent disconnection of Windows host</p>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                onClick={closeRevokeModal}
                disabled={isRevoking}
                aria-label="Close dialog"
              >
                ×
              </button>
            </div>

            <div className="modal-body">
              <p style={{ fontSize: '13.5px', color: 'var(--text-main)' }}>
                Are you sure you want to revoke pairing for{' '}
                <strong>{deviceToRevoke.name || deviceToRevoke.hostname}</strong>? All active
                authentication tokens on this machine will be permanently invalidated, and future
                agent heartbeats or job requests will be rejected.
              </p>

              <div className="warning-checklist-box">
                <h4>Complete Uninstallation on Target Machine:</h4>
                <ol className="warning-checklist">
                  <li>Stop the running PowerShell agent listener window (Ctrl+C).</li>
                  <li>
                    Delete <code>%LOCALAPPDATA%\UpdatePilot\credential.dpapi</code> to clear local
                    encrypted credentials.
                  </li>
                  <li>Generate a fresh pairing code if you ever wish to re-enroll this host.</li>
                </ol>
              </div>

              {revokeError && (
                <div role="alert" className="settings-alert error">
                  {revokeError}
                </div>
              )}
            </div>

            <div className="modal-footer">
              <button
                ref={cancelBtnRef}
                type="button"
                className="btn-secondary"
                onClick={closeRevokeModal}
                disabled={isRevoking}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-danger"
                onClick={handleConfirmRevoke}
                disabled={isRevoking}
                aria-label="Confirm revoke device pairing"
              >
                {isRevoking ? 'Revoking...' : 'Revoke Pairing'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Settings;
