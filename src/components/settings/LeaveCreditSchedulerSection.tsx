import React, { useCallback, useEffect, useState } from 'react';
import { Play, RefreshCw, RotateCw } from 'lucide-react';
import { LeaveCreditRunRecord } from '../../types';
import { useAuth } from '../../context/AuthContext';
import {
  fetchLeaveCreditRunsApi,
  LeaveCreditExecutionResult,
  LeaveCreditRunHistoryItem,
  triggerLeaveCreditRunApi,
} from '../../services/authApi';
import { DataTableShell, ModalShell, StateBanner, StatusBadge, StatusTone } from '../ui';

function getRunStatusTone(status: string): StatusTone {
  switch (status) {
    case 'completed':
      return 'success';
    case 'paused_for_continuation':
      return 'warning';
    case 'partial_failure':
    case 'locked':
      return 'danger';
    case 'running':
      return 'info';
    default:
      return 'neutral';
  }
}

function formatIsoTimestamp(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

interface PendingConfirmAction {
  mode: 'new' | 'resume' | 'retry_failed';
  targetDate: string;
  runType: LeaveCreditRunRecord['runType'];
  runId?: string;
  cursorEmpId?: string | null;
  cycleCursorDate?: string | null;
  failedEmployeeIds?: string[];
}

export const LeaveCreditSchedulerSection: React.FC = () => {
  const { role } = useAuth();
  const [runs, setRuns] = useState<LeaveCreditRunHistoryItem[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(true);
  const [running, setRunning] = useState(false);
  const [targetDate, setTargetDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [runType, setRunType] = useState<LeaveCreditRunRecord['runType']>('SCHEDULED_CREDIT');
  const [confirmAction, setConfirmAction] = useState<PendingConfirmAction | null>(null);
  const [banner, setBanner] = useState<{
    variant: 'info' | 'success' | 'warning' | 'error';
    title: string;
    message: string;
  } | null>(null);

  const loadRuns = useCallback(async () => {
    if (role !== 'admin') return;
    setLoadingRuns(true);
    try {
      const res = await fetchLeaveCreditRunsApi();
      setRuns(Array.isArray(res.runs) ? res.runs : []);
    } catch (err: any) {
      setBanner({
        variant: 'error',
        title: 'Unable to Load Run History',
        message: err?.message || 'Failed to fetch leave-credit run history.',
      });
    } finally {
      setLoadingRuns(false);
    }
  }, [role]);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  if (role !== 'admin') {
    return null;
  }

  const formatOutcomeBanner = (result: LeaveCreditExecutionResult) => {
    if (result.status === 'locked') {
      return {
        variant: 'warning' as const,
        title: 'Run Locked (Already Active)',
        message:
          'Another leave-credit run is currently in progress for this company. Wait for it to finish before retrying.',
      };
    }
    if (result.status === 'skipped_no_policy' || result.status === 'skipped_not_effective') {
      return {
        variant: 'info' as const,
        title: 'No Active Policy for Target Date',
        message: `No versioned leave policy is effective on ${result.targetDate}. Save a policy effective on or before ${result.targetDate} first.`,
      };
    }
    if (result.status === 'paused_for_continuation') {
      return {
        variant: 'warning' as const,
        title: 'Run Paused for Continuation',
        message: `Processed ${result.processedCount} employee(s) (${result.creditedCount} credited). Remaining work is saved—use Resume on run "${result.runId}" to continue.`,
      };
    }
    if (result.status === 'partial_failure') {
      return {
        variant: 'error' as const,
        title: 'Run Completed with Partial Failures',
        message: `Processed ${result.processedCount} employee(s), ${result.creditedCount} credited, ${result.failedEmployeeIds.length} failed (${result.failedEmployeeIds.join(', ')}).`,
      };
    }
    return {
      variant: 'success' as const,
      title: 'Due Leave Credits Processed',
      message: `Run "${result.runId}" completed: ${result.processedCount} employee(s) checked, ${result.creditedCount} credit(s) posted, ${result.duplicateSkippedCount} already credited.`,
    };
  };

  const executeConfirmedRun = async () => {
    if (!confirmAction || running) return;
    setRunning(true);
    setBanner(null);
    const action = confirmAction;
    setConfirmAction(null);

    try {
      const res = await triggerLeaveCreditRunApi({
        targetDate: action.targetDate,
        runType: action.runType,
        ...(action.runId ? { runId: action.runId } : {}),
        ...(action.cursorEmpId !== undefined ? { cursorEmpId: action.cursorEmpId } : {}),
        ...(action.cycleCursorDate !== undefined ? { cycleCursorDate: action.cycleCursorDate } : {}),
        ...(action.mode === 'retry_failed' ? { retryFailedOnly: true } : {}),
      });
      setBanner(formatOutcomeBanner(res.result));
      await loadRuns();
    } catch (err: any) {
      const msg = String(err?.message || 'Leave credit run failed.');
      const isLocked = msg.toLowerCase().includes('already in progress');
      setBanner({
        variant: isLocked ? 'warning' : 'error',
        title: isLocked ? 'Run Locked (Already Active)' : 'Leave Credit Run Failed',
        message: msg,
      });
      await loadRuns();
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="pt-6 border-t border-[#E2E8F0] space-y-4">
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div>
          <h4 className="text-sm font-extrabold text-[#0F172A]">Leave Credit Scheduler &amp; Run History</h4>
          <p className="text-xs text-[#64748B]">
            Manually trigger due quarterly/catch-up leave credits for this company or resume paused runs safely.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="date"
            value={targetDate}
            onChange={(e) => setTargetDate(e.target.value)}
            disabled={running}
            aria-label="Credit run target date"
            className="px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A] disabled:bg-[#F1F5F9]"
          />
          <select
            value={runType}
            onChange={(e) => setRunType(e.target.value as LeaveCreditRunRecord['runType'])}
            disabled={running}
            aria-label="Credit run type"
            className="px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A] disabled:bg-[#F1F5F9]"
          >
            <option value="SCHEDULED_CREDIT">Scheduled Credit</option>
            <option value="PROBATION_CATCHUP">Probation Catch-Up</option>
          </select>
          <button
            type="button"
            disabled={running || !targetDate}
            onClick={() =>
              setConfirmAction({
                mode: 'new',
                targetDate,
                runType,
              })
            }
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#0F2D52] hover:bg-[#163F73] text-white text-xs font-extrabold transition-colors disabled:opacity-50"
          >
            <Play className="w-3.5 h-3.5 text-[#F5C542]" />
            <span>{running ? 'Running Due Credits...' : 'Run Due Credits'}</span>
          </button>
          <button
            type="button"
            disabled={loadingRuns || running}
            onClick={() => void loadRuns()}
            className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-[#CBD5E1] text-xs font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {banner && <StateBanner variant={banner.variant} title={banner.title} message={banner.message} />}

      <DataTableShell
        isLoading={loadingRuns}
        isEmpty={runs.length === 0}
        emptyTitle="No leave-credit runs recorded yet"
        emptyDescription="Scheduled or manual due-credit executions for your company will appear here."
      >
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-bold uppercase text-[#64748B]">
              <th className="py-2.5 px-3">Run ID &amp; Type</th>
              <th className="py-2.5 px-3">Target Date</th>
              <th className="py-2.5 px-3">Status</th>
              <th className="py-2.5 px-3">Started / Completed</th>
              <th className="py-2.5 px-3">Processed / Credited</th>
              <th className="py-2.5 px-3">Failures &amp; Continuation</th>
              <th className="py-2.5 px-3 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E2E8F0] text-xs">
            {runs.map((r) => {
              const isPaused = r.status === 'paused_for_continuation';
              const failCount = Array.isArray(r.failedEmployeeIds) ? r.failedEmployeeIds.length : 0;
              return (
                <tr key={r.id} className="hover:bg-[#F8FAFC]">
                  <td className="py-2.5 px-3">
                    <div className="font-bold text-[#0F172A] break-all">{r.id}</div>
                    <div className="text-[11px] text-[#64748B]">{r.runType}</div>
                  </td>
                  <td className="py-2.5 px-3 font-semibold text-[#334155]">
                    <div>{r.targetDate || '—'}</div>
                    <div className="text-[11px] text-[#64748B]">{r.cycleKey}</div>
                  </td>
                  <td className="py-2.5 px-3">
                    <StatusBadge tone={getRunStatusTone(r.status)} label={r.status} />
                  </td>
                  <td className="py-2.5 px-3 text-[#475569]">
                    <div>Start: {formatIsoTimestamp(r.startedAt)}</div>
                    <div className="text-[11px] text-[#64748B]">
                      Done: {r.completedAt ? formatIsoTimestamp(r.completedAt) : 'In progress / paused'}
                    </div>
                  </td>
                  <td className="py-2.5 px-3 font-semibold text-[#0F172A]">
                    <div>
                      {r.processedCount ?? 0} emp / {r.creditedCount ?? 0} posted
                    </div>
                    <div className="text-[11px] text-[#64748B]">
                      {r.duplicateSkippedCount ?? 0} deduped
                    </div>
                  </td>
                  <td className="py-2.5 px-3 text-[#475569]">
                    <div>
                      {failCount > 0
                        ? `${failCount} failed (${(r.failedEmployeeIds || []).slice(0, 3).join(', ')}${failCount > 3 ? '…' : ''})`
                        : '0 failures'}
                    </div>
                    {isPaused && (
                      <div className="text-[11px] text-[#B45309] font-semibold">
                        Cursor: {r.cursorEmpId || 'start'}
                        {r.cycleCursorDate ? ` • Cycle: ${r.cycleCursorDate}` : ''}
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 px-3 text-right">
                    {isPaused ? (
                      <button
                        type="button"
                        disabled={running}
                        onClick={() =>
                          setConfirmAction({
                            mode: 'resume',
                            targetDate: r.targetDate || targetDate,
                            runType: r.runType,
                            runId: r.id,
                            cursorEmpId: r.cursorEmpId ?? null,
                            cycleCursorDate: r.cycleCursorDate ?? null,
                          })
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#FFFBEB] border border-[#F59E0B] text-[11px] font-bold text-[#92400E] hover:bg-[#FEF3C7] disabled:opacity-50"
                      >
                        <RotateCw className="w-3 h-3" />
                        <span>Resume</span>
                      </button>
                    ) : r.status === 'partial_failure' && failCount > 0 ? (
                      <button
                        type="button"
                        disabled={running}
                        onClick={() =>
                          setConfirmAction({
                            mode: 'retry_failed',
                            targetDate: r.targetDate || targetDate,
                            runType: r.runType,
                            runId: r.id,
                            failedEmployeeIds: r.failedEmployeeIds || [],
                          })
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#FEF2F2] border border-[#FCA5A5] text-[11px] font-bold text-[#991B1B] hover:bg-[#FEE2E2] disabled:opacity-50"
                      >
                        <RotateCw className="w-3 h-3" />
                        <span>Retry Failed</span>
                      </button>
                    ) : (
                      <span className="text-[11px] text-[#94A3B8]">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </DataTableShell>

      {confirmAction && (
        <ModalShell
          open={Boolean(confirmAction)}
          onClose={() => !running && setConfirmAction(null)}
          title={
            confirmAction.mode === 'resume'
              ? 'Resume Paused Leave Credit Run'
              : confirmAction.mode === 'retry_failed'
                ? 'Retry Failed Employees Only'
                : 'Run Due Leave Credits'
          }
          subtitle="Idempotent ledger protection prevents duplicate credits for any already-credited employee/cycle."
          footer={
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={running}
                onClick={() => setConfirmAction(null)}
                className="px-4 py-2 rounded-xl border border-[#CBD5E1] text-xs font-bold text-[#475569] hover:bg-[#F8FAFC] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={running}
                onClick={() => void executeConfirmedRun()}
                className="px-4 py-2 rounded-xl bg-[#0F2D52] hover:bg-[#163F73] text-white text-xs font-extrabold disabled:opacity-50"
              >
                {confirmAction.mode === 'resume'
                  ? 'Confirm & Resume'
                  : confirmAction.mode === 'retry_failed'
                    ? 'Confirm & Retry Failed'
                    : 'Confirm & Run'}
              </button>
            </div>
          }
        >
          <div className="space-y-2 text-xs text-[#334155]">
            <p>
              <strong>Action:</strong>{' '}
              {confirmAction.mode === 'resume'
                ? `Resume run "${confirmAction.runId}"`
                : confirmAction.mode === 'retry_failed'
                  ? `Retry only failed employees in "${confirmAction.runId}"`
                  : `Process due ${confirmAction.runType} credits`}
            </p>
            <p>
              <strong>Target Date:</strong> {confirmAction.targetDate}
            </p>
            {confirmAction.mode === 'retry_failed' && (
              <p>
                <strong>Failed Employees:</strong>{' '}
                <code>{(confirmAction.failedEmployeeIds || []).join(', ') || 'none'}</code>
              </p>
            )}
            {confirmAction.mode === 'resume' && (
              <p>
                <strong>Persisted Checkpoint:</strong> Employee cursor{' '}
                <code>{confirmAction.cursorEmpId || 'start'}</code>
                {confirmAction.cycleCursorDate ? ` / Cycle cursor ${confirmAction.cycleCursorDate}` : ''}
              </p>
            )}
          </div>
        </ModalShell>
      )}
    </div>
  );
};
