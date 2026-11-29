import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { triggerScan } from '../api/applications';
import { fetchScanJob } from '../api/scans';
import './ScanNowController.css';

export interface ScanNowControllerProps {
  deviceId?: string;
  isOnline: boolean;
  onScanSuccess?: () => void | Promise<void>;
  buttonAriaLabel?: string;
  buttonClassName?: string;
  className?: string;
}

export type ScanStatus = 'idle' | 'queued' | 'running' | 'succeeded' | 'failed';

export const SCAN_PROGRESS_STEPS = [
  { key: 'checking_winget', label: 'Checking WinGet' },
  { key: 'listing_winget', label: 'Listing WinGet packages' },
  { key: 'reading_registry', label: 'Reading Windows Registry' },
  { key: 'enriching_publishers', label: 'Enriching publishers' },
  { key: 'normalising_and_merging', label: 'Normalising & merging' },
  { key: 'submitting_results', label: 'Submitting results' },
  { key: 'matching_packages', label: 'Matching packages' },
] as const;

export type StepVisualState = 'done' | 'active' | 'pending' | 'skipped';

const STEP_LABEL_MAP: Record<string, string> = Object.fromEntries(
  SCAN_PROGRESS_STEPS.map((s) => [s.key, s.label])
);

function formatProgressHeadline(step: string, message: string | null): string {
  const friendlyStep = STEP_LABEL_MAP[step] || step;
  if (message) {
    // If step was an internal snake_case key, lead with the clean message (or friendly label if message is short)
    if (STEP_LABEL_MAP[step]) {
      return `${friendlyStep} · ${message}`;
    }
    return `${friendlyStep} — ${message}`;
  }
  return friendlyStep;
}

function renderStepIndicator(state: StepVisualState): React.ReactNode {
  if (state === 'done') {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="scan-step-svg done">
        <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.4" fill="var(--success-bg)" />
        <path d="M5.2 8.2L7.1 10.1L10.8 6.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (state === 'active') {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="scan-step-svg active">
        <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.5" strokeOpacity="0.35" />
        <circle cx="8" cy="8" r="3.2" fill="currentColor" />
      </svg>
    );
  }
  if (state === 'skipped') {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="scan-step-svg skipped">
        <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.3" strokeDasharray="2 2" />
        <line x1="5.5" y1="8" x2="10.5" y2="8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="scan-step-svg pending">
      <circle cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

const POLL_INTERVAL_MS = 2000;
const MAX_POLL_TIME_MS = 600000; // 10 minutes max polling time

export const ScanNowController: React.FC<ScanNowControllerProps> = ({
  deviceId,
  isOnline,
  onScanSuccess,
  buttonAriaLabel = 'Scan now for updates',
  buttonClassName = 'btn-primary',
  className = '',
}) => {
  const [status, setStatus] = useState<ScanStatus>('idle');
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [progressPercent, setProgressPercent] = useState<number>(0);
  const [progressStep, setProgressStep] = useState<string>('');
  const [progressMessage, setProgressMessage] = useState<string | null>(null);
  const [skippedSteps, setSkippedSteps] = useState<string[]>([]);
  const [appCount, setAppCount] = useState<number>(0);
  const [matchCounts, setMatchCounts] = useState<{
    matched: number;
    ambiguous: number;
    unsupported: number;
  } | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollStartTimeRef = useRef<number>(0);
  const activeJobIdRef = useRef<string | null>(null);
  activeJobIdRef.current = activeJobId;

  const isScanning = status === 'queued' || status === 'running';

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const pollJobStatus = useCallback(async (jobId: string) => {
    // If tab is hidden, skip this poll cycle
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      return;
    }

    // Check maximum poll timeout
    const now = Date.now();
    if (now - pollStartTimeRef.current > MAX_POLL_TIME_MS) {
      stopPolling();
      setStatus('failed');
      setErrorMessage('Scan timed out waiting for response.');
      return;
    }

    try {
      const targetDeviceId = deviceId || '';
      const job = await fetchScanJob(targetDeviceId, jobId);

      if (!job) return;

      if (job.status === 'queued') {
        setStatus('queued');
        setProgressPercent(0);
        setProgressStep('Waiting for the agent...');
        setProgressMessage(job.progressMessage || null);
      } else if (job.status === 'running') {
        setStatus('running');
        // Honest, strictly non-decreasing percentage
        setProgressPercent((prev) => Math.max(prev, Math.min(99, job.progressPercent ?? 0)));
        setProgressStep(job.progressStep || 'checking_winget');
        setProgressMessage(job.progressMessage || null);
        if (Array.isArray(job.skippedSteps)) {
          setSkippedSteps(job.skippedSteps);
        }
      } else if (job.status === 'succeeded') {
        stopPolling();
        setStatus('succeeded');
        setProgressPercent(100);
        setProgressStep('matching_packages');
        setProgressMessage(job.progressMessage || null);
        setAppCount(job.appCount || 0);
        if (
          typeof job.matchedCount === 'number' &&
          typeof job.ambiguousCount === 'number' &&
          typeof job.unsupportedCount === 'number'
        ) {
          setMatchCounts({
            matched: job.matchedCount,
            ambiguous: job.ambiguousCount,
            unsupported: job.unsupportedCount,
          });
        } else {
          setMatchCounts(null);
        }
        if (Array.isArray(job.skippedSteps)) {
          setSkippedSteps(job.skippedSteps);
        }
        if (onScanSuccess) {
          try {
            await onScanSuccess();
          } catch {
            // non-fatal callback failure
          }
        }
      } else if (job.status === 'failed' || job.status === 'cancelled' || job.status === 'timed_out') {
        stopPolling();
        setStatus('failed');
        setErrorMessage(job.errorMessage || `Scan job ended with status: ${job.status}`);
      }
    } catch (err: unknown) {
      // Don't halt on single transient polling network error, continue polling
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('404')) {
        stopPolling();
        setStatus('failed');
        setErrorMessage('Scan job not found or device unlinked.');
      }
    }
  }, [deviceId, onScanSuccess, stopPolling]);

  const startPolling = useCallback((jobId: string) => {
    stopPolling();
    setActiveJobId(jobId);
    pollStartTimeRef.current = Date.now();

    // Initial immediate check
    pollJobStatus(jobId);

    // Continuous 2s interval
    pollTimerRef.current = setInterval(() => {
      if (activeJobIdRef.current) {
        pollJobStatus(activeJobIdRef.current);
      }
    }, POLL_INTERVAL_MS);
  }, [pollJobStatus, stopPolling]);

  // Clean up timer on unmount
  useEffect(() => {
    return () => {
      stopPolling();
    };
  }, [stopPolling]);

  // Handle visibility changes: resume immediately when tab is restored
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && isScanning && activeJobIdRef.current) {
        pollJobStatus(activeJobIdRef.current);
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isScanning, pollJobStatus]);

  const handleStartScan = async () => {
    if (!isOnline || isScanning) return;

    setStatus('queued');
    setProgressPercent(0);
    setProgressStep('Waiting for the agent...');
    setProgressMessage(null);
    setSkippedSteps([]);
    setMatchCounts(null);
    setErrorMessage(null);

    try {
      const result = await triggerScan(deviceId);
      if (result.scanId) {
        startPolling(result.scanId);
      }
    } catch (err: unknown) {
      stopPolling();
      setStatus('failed');
      const safeMsg =
        typeof err === 'object' && err !== null && 'message' in err
          ? String((err as { message: unknown }).message)
          : 'Unable to start scan. Please verify agent is online.';
      setErrorMessage(safeMsg);
    }
  };

  const getDisabledReason = (): string | null => {
    if (!isOnline) {
      return 'Agent is offline. The Windows PC running the agent must be online to perform scans.';
    }
    if (isScanning) {
      return 'A scan is currently active. Please wait for it to complete.';
    }
    return null;
  };

  const disabledReason = getDisabledReason();
  const isButtonDisabled = !isOnline || isScanning;

  return (
    <div className={`scan-controller ${className}`} data-testid="scan-controller">
      <div className="scan-action-row">
        <button
          type="button"
          className={`scan-now-btn ${buttonClassName} ${isScanning ? 'is-scanning' : ''}`}
          onClick={handleStartScan}
          disabled={isButtonDisabled}
          aria-label={buttonAriaLabel}
          title={disabledReason || 'Trigger application inventory scan'}
          data-testid="scan-now-btn"
        >
          {isScanning ? (
            <>
              <span className="spinner-sm" aria-hidden="true" />
              <span>Scanning...</span>
            </>
          ) : (
            <span>Scan now</span>
          )}
        </button>

        {!isOnline && (
          <span
            className="scan-offline-indicator"
            data-testid="agent-offline-badge"
            title="Agent is offline. Paired Windows host must be online to run scans."
          >
            ● Agent offline
          </span>
        )}

        {disabledReason && (
          <span className="sr-only" data-testid="scan-disabled-reason">
            {disabledReason}
          </span>
        )}
      </div>

      {/* Queued State */}
      {status === 'queued' && (
        <div
          role="status"
          className="scan-status-banner queued"
          aria-live="polite"
          data-testid="scan-queued-state"
        >
          <div className="scan-queued-row">
            <span className="spinner-sm" aria-hidden="true" />
            <div className="scan-queued-text">
              <strong>Scan initiated successfully</strong>
              <span>Waiting for the agent to claim the scan job...</span>
            </div>
          </div>
        </div>
      )}

      {/* Running State */}
      {status === 'running' && (
        <div
          role="status"
          className="scan-status-banner running"
          aria-live="polite"
          data-testid="scan-running-state"
        >
          <div className="scan-progress-container">
            <div className="scan-progress-meta">
              <span className="scan-progress-headline" data-testid="scan-progress-step">
                {formatProgressHeadline(progressStep, progressMessage)}
              </span>
              <span className="scan-progress-pct">{progressPercent}%</span>
            </div>
            <div
              className="scan-progress-bar-track"
              role="progressbar"
              aria-valuenow={progressPercent}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Scan progress"
            >
              <div
                className="scan-progress-bar-fill"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <ul className="scan-steps-list" data-testid="scan-steps-list">
              {SCAN_PROGRESS_STEPS.map((step, idx) => {
                const activeIdx = SCAN_PROGRESS_STEPS.findIndex((s) => s.key === progressStep);
                let stepState: StepVisualState = 'pending';
                if (skippedSteps.includes(step.key)) {
                  stepState = 'skipped';
                } else if (activeIdx !== -1 && idx < activeIdx) {
                  stepState = 'done';
                } else if (activeIdx === idx) {
                  stepState = 'active';
                }

                return (
                  <li
                    key={step.key}
                    className={`scan-step-item ${stepState}`}
                    data-testid={`scan-step-${step.key}`}
                    data-step-status={stepState}
                  >
                    {renderStepIndicator(stepState)}
                    <span className="scan-step-label">{step.label}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}

      {/* Succeeded State */}
      {status === 'succeeded' && (
        <div
          role="status"
          className="scan-status-banner succeeded"
          aria-live="polite"
          data-testid="scan-succeeded-state"
        >
          <div className="scan-toast-top">
            <div className="scan-toast-icon-badge success" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                <path d="M3.5 8.5L6.5 11.5L12.5 4.8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </div>
            <div className="scan-toast-Main">
              <div className="scan-toast-header-row">
                <span className="scan-success-title">Found {appCount} applications</span>
                <button
                  type="button"
                  className="scan-toast-close"
                  onClick={() => setStatus('idle')}
                  aria-label="Dismiss scan notification"
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                  </svg>
                </button>
              </div>

              {matchCounts ? (
                <>
                  <span className="sr-only" data-testid="scan-match-summary">
                    {appCount} apps: {matchCounts.matched} matched, {matchCounts.ambiguous} ambiguous, {matchCounts.unsupported} unsupported
                  </span>
                  <div className="scan-toast-pills" aria-hidden="true">
                    <span className="scan-stat-pill matched">{matchCounts.matched} Supported</span>
                    {matchCounts.ambiguous > 0 && (
                      <span className="scan-stat-pill ambiguous">{matchCounts.ambiguous} Review</span>
                    )}
                    <span className="scan-stat-pill unsupported">{matchCounts.unsupported} Unsupported</span>
                  </div>
                </>
              ) : progressMessage ? (
                <span className="scan-match-summary" data-testid="scan-match-summary">
                  {progressMessage}
                </span>
              ) : null}

              <div className="scan-toast-actions">
                <Link to="/applications" className="scan-applications-link">
                  <span>View in Applications</span>
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M3.5 8H12.5M8.5 4L12.5 8L8.5 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </Link>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Failed State */}
      {status === 'failed' && (
        <div
          role="alert"
          className="scan-status-banner failed"
          aria-live="assertive"
          data-testid="scan-failed-state"
        >
          <div className="scan-status-header">
            <div className="scan-failure-row">
              <span aria-hidden="true">⚠</span>
              <span>{errorMessage || 'Scan failed'}</span>
            </div>
            <button
              type="button"
              className="scan-retry-btn"
              onClick={handleStartScan}
              data-testid="scan-retry-btn"
              aria-label="Try scan again"
            >
              Try again
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
