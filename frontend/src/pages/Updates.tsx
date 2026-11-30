import React, { useState, useEffect, useRef } from 'react';
import type { UpdateItem } from '../api/updates';
import { fetchPendingUpdates, approveUpdate, rejectUpdate } from '../api/updates';
import type { Device } from '../api/devices';
import { fetchDevicesList } from '../api/devices';
import { fetchScanJob } from '../api/scans';
import { CheckUpdatesController } from '../components/CheckUpdatesController';
import { ReleaseInfoSection } from '../components/ReleaseInfoSection';
import './Updates.css';

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return fallback;
}

function formatSourceLabel(src?: string | null): string {
  const lower = (src || '').toLowerCase();
  if (!lower || lower === 'winget' || lower === 'both') return 'WinGet';
  if (lower === 'msstore') return 'MS Store';
  if (lower === 'registry' || lower === 'local') return 'Registry';
  return src || 'WinGet';
}

export const Updates: React.FC = () => {
  const [updates, setUpdates] = useState<UpdateItem[]>([]);
  const [activeDevice, setActiveDevice] = useState<Device | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Approval Modal State
  const [selectedForApproval, setSelectedForApproval] = useState<UpdateItem | null>(null);
  const [isSubmittingApproval, setIsSubmittingApproval] = useState<boolean>(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  const loadAgentState = async () => {
    try {
      const list = await fetchDevicesList();
      const onlineDev = (list || []).find((d) => (d.status || '').toUpperCase() === 'ONLINE') || null;
      setActiveDevice(onlineDev);
    } catch {
      setActiveDevice(null);
    }
  };

  const loadUpdates = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const data = await fetchPendingUpdates();
      setUpdates(data || []);
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to load pending updates.'));
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadUpdates();
    loadAgentState();
  }, []);

  // Keyboard navigation: Escape closes approval dialog
  useEffect(() => {
    if (!selectedForApproval) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedForApproval(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    cancelBtnRef.current?.focus();
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedForApproval]);

  const handleConfirmApproval = async () => {
    if (!selectedForApproval) return;
    const targetItem = selectedForApproval;
    setIsSubmittingApproval(true);
    setApprovalError(null);
    try {
      const approved = await approveUpdate(targetItem.id);
      setUpdates(prev =>
        prev.map(u => (u.id === targetItem.id ? { ...u, status: 'APPROVED' } : u))
      );
      setFeedbackMessage({
        type: 'success',
        text: `Update for "${targetItem.name}" successfully approved and queued for agent installation.`,
      });
      setSelectedForApproval(null);

      // If backend returned an active installation jobId, poll until WinGet finishes and verifies
      if (approved?.jobId) {
        const jobId = approved.jobId;
        const devId = targetItem.deviceId || 'default';
        const pollTimer = setInterval(async () => {
          try {
            const job = await fetchScanJob(devId, jobId);
            if (!job) return;
            if (job.status === 'running') {
              setUpdates(prev =>
                prev.map(u => (u.id === targetItem.id ? { ...u, status: 'IN_PROGRESS' } : u))
              );
            } else if (job.status === 'succeeded') {
              clearInterval(pollTimer);
              setUpdates(prev =>
                prev.map(u => (u.id === targetItem.id ? { ...u, status: 'SUCCEEDED' } : u))
              );
              setFeedbackMessage({
                type: 'success',
                text: job.progressMessage || `Successfully updated "${targetItem.name}" to ${targetItem.targetVersion}.`,
              });
            } else if (job.status === 'failed' || job.status === 'cancelled' || job.status === 'timed_out') {
              clearInterval(pollTimer);
              setUpdates(prev =>
                prev.map(u => (u.id === targetItem.id ? { ...u, status: 'PENDING_APPROVAL' } : u))
              );
              setFeedbackMessage({
                type: 'error',
                text: job.errorMessage || `WinGet installation failed for "${targetItem.name}".`,
              });
            }
          } catch {
            clearInterval(pollTimer);
          }
        }, 1500);
      }
    } catch (err: unknown) {
      setApprovalError(getErrorMessage(err, 'Failed to approve update. Please try again.'));
    } finally {
      setIsSubmittingApproval(false);
    }
  };

  const handleReject = async (update: UpdateItem) => {
    try {
      await rejectUpdate(update.id);
      setUpdates(prev =>
        prev.map(u => (u.id === update.id ? { ...u, status: 'REJECTED' } : u))
      );
      setFeedbackMessage({
        type: 'success',
        text: `Update for "${update.name}" rejected. It will not be installed.`,
      });
    } catch (err: unknown) {
      setFeedbackMessage({
        type: 'error',
        text: getErrorMessage(err, 'Failed to reject update.'),
      });
    }
  };

  // Only offer updates for matched applications (preserve backward compatibility when matchStatus is omitted)
  const eligibleUpdates = updates.filter(u => !u.matchStatus || u.matchStatus === 'matched');
  const excludedUpdates = updates.filter(u => u.matchStatus && u.matchStatus !== 'matched');
  const pendingCount = eligibleUpdates.filter(u => u.status === 'PENDING_APPROVAL').length;

  return (
    <div className="updates-page" data-testid="updates-page">
      <header className="updates-header">
        <div className="updates-title-group">
          <h1>Software Updates</h1>
          <p>
            {pendingCount} update{pendingCount === 1 ? '' : 's'} awaiting explicit user approval
          </p>
        </div>
        <CheckUpdatesController
          deviceId={activeDevice?.id}
          isOnline={Boolean(activeDevice)}
          onCheckSuccess={loadUpdates}
          buttonAriaLabel="Check for updates"
        />
      </header>

      {/* Explicit Approval Gate Banner */}
      <section className="approval-gate-banner" aria-label="Approval Policy">
        <span className="approval-gate-icon" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
          </svg>
        </span>
        <div className="approval-gate-text">
          <h2>Explicit User Approval Gate (Rule #1)</h2>
          <p>
            No software updates are applied automatically. You must explicitly inspect and approve each package before
            the Windows agent executes installation. Only conservatively matched applications are offered here.
          </p>
        </div>
      </section>

      {!isLoading && !error && excludedUpdates.length > 0 && (
        <div
          role="note"
          className="state-box"
          data-testid="updates-excluded-note"
          style={{ marginBottom: '16px', padding: '12px 16px', textAlign: 'left' }}
        >
          <strong>
            {excludedUpdates.length} application{excludedUpdates.length === 1 ? '' : 's'} excluded from automated updates:
          </strong>{' '}
          Ambiguous or unsupported applications cannot be safely updated automatically and are not listed for approval.
          Review their status in the Applications page.
        </div>
      )}

      {feedbackMessage && (
        <div role="status" className={`settings-alert ${feedbackMessage.type}`} aria-live="polite">
          <span>{feedbackMessage.text}</span>
          <button
            type="button"
            className="modal-close-btn"
            onClick={() => setFeedbackMessage(null)}
            aria-label="Dismiss feedback"
          >
            ×
          </button>
        </div>
      )}

      {/* Main Content Area */}
      {isLoading && (
        <div className="state-box" data-testid="updates-loading" role="status" aria-live="polite">
          <span className="spinner-sm" aria-hidden="true" />
          <p>Querying detected update packages...</p>
        </div>
      )}

      {!isLoading && error && (
        <div className="state-box error-state" data-testid="updates-error" role="alert">
          <h3>Unable to Load Updates</h3>
          <p>{error}</p>
          <button type="button" className="btn-secondary" onClick={loadUpdates}>
            Retry
          </button>
        </div>
      )}

      {!isLoading && !error && eligibleUpdates.length === 0 && (
        <div className="state-box" data-testid="updates-empty">
          <h3>Everything is up to date</h3>
          <p>All applications are up to date. The Windows agent found no pending software upgrades for matched packages on your registered devices.</p>
        </div>
      )}

      {!isLoading && !error && eligibleUpdates.length > 0 && (
        <div className="updates-cards-list" role="list" aria-label="Pending software updates list">
          {eligibleUpdates.map(update => {
            const isPending = update.status === 'PENDING_APPROVAL';
            const isApproved = update.status === 'APPROVED';
            const isInstalling = update.status === 'IN_PROGRESS';
            const isSucceeded = update.status === 'SUCCEEDED';
            const isRejected = update.status === 'REJECTED';

            return (
              <article
                key={update.id}
                className="update-item-card"
                role="listitem"
                data-testid={`update-row-${update.packageId || update.id}`}
              >
                <div className="update-card-top">
                  <div className="update-card-identity">
                    <h3 className="update-app-title">{update.name}</h3>
                    <div className="update-app-submeta">
                      <span className="update-pkg-chip">{update.packageId}</span>
                      <span className="update-meta-dot" aria-hidden="true">•</span>
                      <span className="update-source-label">Source: {formatSourceLabel(update.source)}</span>
                    </div>
                  </div>

                  <div className="update-card-controls">
                    <div className="version-diff-container" aria-label={`Version upgrade from ${update.currentVersion} to ${update.targetVersion}`}>
                      <span className="version-meta-block">
                        <span className="version-tag-label">Installed</span>
                        <span className="version-old">{update.currentVersion}</span>
                      </span>
                      <span className="version-arrow" aria-hidden="true">→</span>
                      <span className="version-meta-block">
                        <span className="version-tag-label">New</span>
                        <span className="version-new">{update.targetVersion}</span>
                      </span>
                    </div>

                    <div className="update-status-slot">
                      {isPending && (
                        <span className="badge-update-avail" data-testid="status-pending">
                          Pending Approval
                        </span>
                      )}
                      {isApproved && (
                        <span className="badge-managed" data-testid="status-approved">
                          Approved
                        </span>
                      )}
                      {isInstalling && (
                        <span className="badge-update-avail" data-testid="status-installing">
                          Installing...
                        </span>
                      )}
                      {isSucceeded && (
                        <span className="badge-managed" data-testid="status-succeeded">
                          Updated ✓
                        </span>
                      )}
                      {isRejected && (
                        <span className="badge-unsupported" data-testid="status-rejected">
                          Rejected
                        </span>
                      )}
                    </div>

                    <div className="update-actions-cell">
                      <button
                        type="button"
                        className="btn-approve"
                        onClick={() => {
                          setSelectedForApproval(update);
                          setApprovalError(null);
                        }}
                        disabled={!isPending}
                        aria-label={`Approve update for ${update.name}`}
                      >
                        {isInstalling
                          ? 'Installing...'
                          : isSucceeded
                          ? 'Installed ✓'
                          : isApproved
                          ? 'Approved ✓'
                          : 'Approve'}
                      </button>
                      <button
                        type="button"
                        className="btn-reject"
                        onClick={() => handleReject(update)}
                        disabled={!isPending}
                        aria-label={`Reject update for ${update.name}`}
                      >
                        {isRejected ? 'Rejected ✕' : 'Reject'}
                      </button>
                    </div>
                  </div>
                </div>

                <div
                  className="update-card-release"
                  data-testid={`update-release-row-${update.packageId || update.id}`}
                >
                  <ReleaseInfoSection
                    className="release-info-embedded"
                    targetVersion={update.targetVersion}
                    publisher={update.publisher}
                    officialSourceLink={update.officialSourceLink}
                    releaseNotesLink={update.releaseNotesLink}
                    releaseNotesSummary={update.releaseNotesSummary}
                    fetchedAt={update.fetchedAt}
                    metadataStatus={update.metadataStatus}
                    missingMessages={update.missingMessages}
                    deviceId={update.deviceId}
                    packageId={update.packageId}
                    onRefresh={loadUpdates}
                  />
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Accessible Approval Confirmation Modal Dialog */}
      {selectedForApproval && (
        <div
          className="modal-overlay"
          onClick={() => setSelectedForApproval(null)}
          data-testid="approval-dialog-overlay"
        >
          <div
            className="modal-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="approval-dialog-title"
            aria-describedby="approval-dialog-description"
            onClick={e => e.stopPropagation()}
          >
            <div className="modal-header">
              <div className="modal-title-group">
                <h3 id="approval-dialog-title" style={{ color: 'var(--text-main)' }}>
                  Approve Software Update
                </h3>
                <p id="approval-dialog-description">
                  Explicit authorization required before agent installation
                </p>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setSelectedForApproval(null)}
                disabled={isSubmittingApproval}
                aria-label="Close approval dialog"
              >
                ×
              </button>
            </div>

            <div className="modal-body">
              {approvalError && (
                <div role="alert" className="settings-alert error">
                  {approvalError}
                </div>
              )}

              <div className="approval-dialog-package-card">
                <div>
                  <span className="detail-row-label">Target Package</span>
                  <p style={{ fontWeight: 600, color: 'var(--text-main)', fontSize: '15px' }}>
                    {selectedForApproval.name}
                  </p>
                  <p style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', color: 'var(--info)' }}>
                    {selectedForApproval.packageId}
                  </p>
                </div>

                <div className="version-diff-container" style={{ marginTop: '6px', alignSelf: 'flex-start' }}>
                  <span className="version-meta-block">
                    <span className="version-tag-label">Installed</span>
                    <span className="version-old">{selectedForApproval.currentVersion}</span>
                  </span>
                  <span className="version-arrow" aria-hidden="true">→</span>
                  <span className="version-meta-block">
                    <span className="version-tag-label">New</span>
                    <span className="version-new">{selectedForApproval.targetVersion}</span>
                  </span>
                </div>

                <ReleaseInfoSection
                  targetVersion={selectedForApproval.targetVersion}
                  publisher={selectedForApproval.publisher}
                  officialSourceLink={selectedForApproval.officialSourceLink}
                  releaseNotesLink={selectedForApproval.releaseNotesLink}
                  releaseNotesSummary={selectedForApproval.releaseNotesSummary}
                  fetchedAt={selectedForApproval.fetchedAt}
                  metadataStatus={selectedForApproval.metadataStatus}
                  missingMessages={selectedForApproval.missingMessages}
                  deviceId={selectedForApproval.deviceId}
                  packageId={selectedForApproval.packageId}
                  onRefresh={loadUpdates}
                />
              </div>

              <div className="warning-checklist-box">
                <h4>Safety & Execution Invariants:</h4>
                <ol className="warning-checklist">
                  <li>The agent will execute <code>winget upgrade --id {selectedForApproval.packageId} --exact</code>.</li>
                  <li>Installation proceeds only while host device is online and authenticated.</li>
                  <li>Exit code and new package version will be strictly verified post-install.</li>
                </ol>
              </div>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                ref={cancelBtnRef}
                className="btn-secondary"
                onClick={() => setSelectedForApproval(null)}
                disabled={isSubmittingApproval}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={handleConfirmApproval}
                disabled={isSubmittingApproval}
                aria-label="Confirm approval"
              >
                {isSubmittingApproval ? 'Approving...' : 'Confirm Approval'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Updates;
