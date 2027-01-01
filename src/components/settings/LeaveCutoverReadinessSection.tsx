import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Eye, Play, RefreshCw, RotateCcw, ShieldAlert, XCircle } from 'lucide-react';
import { LeaveMigrationRunManifest } from '../../types';
import { useAuth } from '../../context/AuthContext';
import {
  executeLeaveMigrationCutoverApi,
  fetchLeaveMigrationStatusApi,
  LeaveMigrationDryRunReport,
  LeaveMigrationReadinessReport,
  rollbackLeaveMigrationCutoverApi,
  runLeaveMigrationDryRunApi,
} from '../../services/authApi';
import { DataTableShell, ModalShell, StateBanner, StatusBadge, StatusTone } from '../ui';

function getMigrationStatusTone(status: string): StatusTone {
  switch (status) {
    case 'Completed':
    case 'RolledBack':
      return 'success';
    case 'DryRun':
    case 'Running':
      return 'info';
    case 'Paused':
    case 'RollingBack':
    case 'Partial':
      return 'warning';
    case 'Blocked_NeedsReconciliation':
      return 'danger';
    default:
      return 'neutral';
  }
}

type ConfirmModalState =
  | {
      mode: 'execute' | 'resume_execute';
      expectedEffectiveFrom: string;
      batchId?: string;
      cursorEmpId?: string | null;
    }
  | {
      mode: 'rollback' | 'resume_rollback';
      batchId: string;
      cursorEmpId?: string | null;
    };

export const LeaveCutoverReadinessSection: React.FC<{ defaultEffectiveFrom?: string }> = ({
  defaultEffectiveFrom = '',
}) => {
  const { role } = useAuth();
  const [expectedEffectiveFrom, setExpectedEffectiveFrom] = useState(defaultEffectiveFrom);
  const [readiness, setReadiness] = useState<LeaveMigrationReadinessReport | null>(null);
  const [runs, setRuns] = useState<LeaveMigrationRunManifest[]>([]);
  const [dryRunResult, setDryRunResult] = useState<{
    manifest: LeaveMigrationRunManifest;
    dryRunReport: LeaveMigrationDryRunReport;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [confirmModal, setConfirmModal] = useState<ConfirmModalState | null>(null);
  const [banner, setBanner] = useState<{
    variant: 'info' | 'success' | 'warning' | 'error';
    title: string;
    message: string;
  } | null>(null);

  const lastFetchedEffectiveFromRef = useRef<string | null>(null);

  useEffect(() => {
    if (!expectedEffectiveFrom && defaultEffectiveFrom) {
      setExpectedEffectiveFrom(defaultEffectiveFrom);
    }
  }, [defaultEffectiveFrom, expectedEffectiveFrom]);

  const loadStatus = useCallback(async () => {
    if (role !== 'admin') return;
    setLoading(true);
    try {
      const res = await fetchLeaveMigrationStatusApi(expectedEffectiveFrom || undefined);
      setReadiness(res.readiness);
      const resolvedDate = res.readiness?.expectedEffectiveFrom || expectedEffectiveFrom || '';
      lastFetchedEffectiveFromRef.current = resolvedDate;
      if (!expectedEffectiveFrom && res.readiness?.expectedEffectiveFrom) {
        setExpectedEffectiveFrom(res.readiness.expectedEffectiveFrom);
      }
      setRuns(Array.isArray(res.runs) ? res.runs : []);
    } catch (err: any) {
      setBanner({
        variant: 'error',
        title: 'Unable to Load Cutover Readiness',
        message: err?.message || 'Failed to fetch Option A cutover readiness and migration history.',
      });
    } finally {
      setLoading(false);
    }
  }, [role, expectedEffectiveFrom]);

  useEffect(() => {
    if (
      lastFetchedEffectiveFromRef.current !== null &&
      expectedEffectiveFrom === lastFetchedEffectiveFromRef.current
    ) {
      return;
    }
    void loadStatus();
  }, [loadStatus, expectedEffectiveFrom]);

  if (role !== 'admin') {
    return null;
  }

  const handleDryRun = async () => {
    if (busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await runLeaveMigrationDryRunApi({ expectedEffectiveFrom });
      setReadiness(res.readiness);
      setDryRunResult({ manifest: res.manifest, dryRunReport: res.dryRunReport });
      setBanner({
        variant: 'info',
        title: 'Dry-Run Preview Generated (Read-Only)',
        message: `Scanned ${res.dryRunReport.totalEmployeesScanned} employee(s): ${res.dryRunReport.items.length} proposed CUTOVER_LAPSE entry(ies), ${res.manifest.blockedEmployeeIds.length} blocked. Zero balances or ledger entries were modified.`,
      });
      await loadStatus();
    } catch (err: any) {
      setBanner({
        variant: 'error',
        title: 'Dry-Run Failed',
        message: err?.message || 'Unable to generate Option A dry-run preview.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmSubmit = async () => {
    if (!confirmModal || !confirmChecked || busy) return;
    setBusy(true);
    setBanner(null);
    const action = confirmModal;
    setConfirmModal(null);
    setConfirmChecked(false);

    try {
      if (action.mode === 'execute' || action.mode === 'resume_execute') {
        const res = await executeLeaveMigrationCutoverApi({
          confirmExecute: true,
          expectedEffectiveFrom: action.expectedEffectiveFrom,
          ...(action.batchId ? { batchId: action.batchId } : {}),
          ...(action.cursorEmpId !== undefined ? { cursorEmpId: action.cursorEmpId } : {}),
        });
        const m = res.manifest;
        setBanner({
          variant:
            res.status === 'Completed'
              ? 'success'
              : res.status === 'Blocked_NeedsReconciliation'
                ? 'error'
                : 'warning',
          title: `Cutover Status: ${res.status}`,
          message: m
            ? `Batch ${m.id}: ${m.processedCount ?? 0} employee(s) processed, ${m.txIds.length} CUTOVER_LAPSE entry(ies), ${m.blockedEmployeeIds.length} blocked.`
            : res.error || 'Cutover updated.',
        });
      } else if (action.mode === 'rollback' || action.mode === 'resume_rollback') {
        const res = await rollbackLeaveMigrationCutoverApi({
          confirmRollback: true,
          batchId: action.batchId,
          ...(action.cursorEmpId !== undefined ? { cursorEmpId: action.cursorEmpId } : {}),
        });
        const m = res.manifest;
        setBanner({
          variant:
            res.status === 'RolledBack'
              ? 'success'
              : res.status === 'Blocked_NeedsReconciliation'
                ? 'error'
                : 'warning',
          title: `Rollback Status: ${res.status}`,
          message: m
            ? `Batch ${m.id}: ${m.rollbackTxIds.length} compensating entry(ies) posted, ${m.blockedEmployeeIds.length} blocked for reconciliation.`
            : res.error || 'Rollback updated.',
        });
      }
      await loadStatus();
    } catch (err: any) {
      setBanner({
        variant: 'error',
        title: 'Migration Operation Failed',
        message: err?.message || 'Unable to execute leave migration action.',
      });
      await loadStatus();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pt-6 border-t border-[#E2E8F0] space-y-4">
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div>
          <h4 className="text-sm font-extrabold text-[#0F172A]">
            Option A Policy Cutover Readiness &amp; Dry-Run
          </h4>
          <p className="text-xs text-[#64748B]">
            Verify policy readiness, preview proposed CUTOVER_LAPSE entries without modifying balances, and manage guarded cutover or compensating rollback.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="date"
            value={expectedEffectiveFrom}
            onChange={(e) => setExpectedEffectiveFrom(e.target.value)}
            disabled={busy}
            aria-label="Expected cutover effective date"
            className="px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A] disabled:bg-[#F1F5F9]"
          />
          <button
            type="button"
            disabled={busy || loading}
            onClick={() => void handleDryRun()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-[#0F2D52] bg-white hover:bg-[#F8FAFC] text-[#0F2D52] text-xs font-extrabold disabled:opacity-50"
          >
            <Eye className="w-3.5 h-3.5" />
            <span>{busy ? 'Working...' : 'Run Dry-Run Preview'}</span>
          </button>
          <button
            type="button"
            disabled={busy || loading || !readiness?.ready}
            onClick={() => {
              setConfirmChecked(false);
              setConfirmModal({
                mode: 'execute',
                expectedEffectiveFrom,
              });
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#0F2D52] hover:bg-[#163F73] text-white text-xs font-extrabold disabled:opacity-50"
          >
            <Play className="w-3.5 h-3.5 text-[#F5C542]" />
            <span>Execute Cutover</span>
          </button>
          <button
            type="button"
            disabled={loading || busy}
            onClick={() => void loadStatus()}
            className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-[#CBD5E1] text-xs font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {banner && <StateBanner variant={banner.variant} title={banner.title} message={banner.message} />}

      {readiness && (
        <div className="rounded-2xl border border-[#E2E8F0] bg-[#F8FAFC] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <StatusBadge
                tone={readiness.ready ? 'success' : 'warning'}
                label={readiness.ready ? 'Policy Ready' : 'Not Ready'}
              />
              <span className="font-bold text-[#0F172A]">
                Version: {readiness.policyVersionId || 'None'}
              </span>
              <span className="text-[#64748B]">•</span>
              <span className="font-semibold text-[#334155]">
                Effective: {readiness.expectedEffectiveFrom}
              </span>
              {readiness.leaveYearKey && (
                <>
                  <span className="text-[#64748B]">•</span>
                  <span className="font-semibold text-[#334155]">
                    Leave Year: {readiness.leaveYearKey}
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {readiness.checks.map((chk) => (
              <div
                key={chk.key}
                className="flex items-start gap-2 rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-xs"
              >
                {chk.passed ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                ) : (
                  <XCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0">
                  <div className="font-bold text-[#0F172A]">{chk.label}</div>
                  <div className="text-[11px] text-[#64748B] break-words">{chk.detail}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {dryRunResult && (
        <div className="rounded-2xl border-2 border-[#0284C7] bg-[#F0F9FF] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-[#0284C7] text-white text-[10px] font-extrabold uppercase tracking-wider">
                DRY-RUN PREVIEW ONLY — ZERO MUTATIONS
              </span>
              <h5 className="text-xs font-extrabold text-[#0F172A] mt-1">
                Batch {dryRunResult.dryRunReport.batchId} • {dryRunResult.dryRunReport.totalEmployeesScanned} employee(s) scanned
              </h5>
            </div>
            <button
              type="button"
              onClick={() => setDryRunResult(null)}
              className="text-xs font-bold text-[#0369A1] hover:underline"
            >
              Dismiss Preview
            </button>
          </div>

          {dryRunResult.manifest.blockedEmployeeIds.length > 0 && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900 space-y-1">
              <div className="font-extrabold flex items-center gap-1.5">
                <ShieldAlert className="w-4 h-4" />
                <span>
                  Blocked Employees ({dryRunResult.manifest.blockedEmployeeIds.length}) — Pending Leave Must Be Resolved
                </span>
              </div>
              {dryRunResult.manifest.blockedEmployeeIds.map((empId) => (
                <div key={empId} className="text-[11px]">
                  <strong>{empId}:</strong>{' '}
                  {(dryRunResult.manifest.blockedReasons?.[empId] || ['Blocked']).join('; ')}
                </div>
              ))}
            </div>
          )}

          <div className="overflow-x-auto rounded-xl border border-[#BAE6FD] bg-white">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-bold uppercase text-[#64748B]">
                  <th className="py-2 px-3">Employee</th>
                  <th className="py-2 px-3">Category</th>
                  <th className="py-2 px-3">Prior Available</th>
                  <th className="py-2 px-3">Proposed Ledger ID</th>
                  <th className="py-2 px-3 text-right">Proposed Delta</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {dryRunResult.dryRunReport.items.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-3 px-3 text-center text-[#64748B]">
                      No non-zero pre-cutover CL/SL/EL balances to lapse.
                    </td>
                  </tr>
                ) : (
                  dryRunResult.dryRunReport.items.map((item) => (
                    <tr key={item.txId}>
                      <td className="py-2 px-3 font-bold text-[#0F172A]">{item.employeeId}</td>
                      <td className="py-2 px-3">{item.categoryName} ({item.categoryCode})</td>
                      <td className="py-2 px-3 font-semibold">{item.priorAvailable}d</td>
                      <td className="py-2 px-3 font-mono text-[11px] text-[#334155]">{item.txId}</td>
                      <td className="py-2 px-3 text-right font-bold text-rose-700">
                        {item.ledgerEntry.daysDelta}d
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <DataTableShell
        isLoading={loading}
        isEmpty={runs.length === 0}
        emptyTitle="No migration or dry-run batches recorded yet"
        emptyDescription="Dry-run previews and Option A cutover executions for your company will appear here."
      >
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-bold uppercase text-[#64748B]">
              <th className="py-2.5 px-3">Batch ID</th>
              <th className="py-2.5 px-3">Effective</th>
              <th className="py-2.5 px-3">Status</th>
              <th className="py-2.5 px-3">Processed &amp; Ledger</th>
              <th className="py-2.5 px-3">Blocked</th>
              <th className="py-2.5 px-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E2E8F0] text-xs">
            {runs.map((m) => {
              const canResumeExec =
                m.status === 'Paused' ||
                m.status === 'Partial' ||
                m.status === 'Blocked_NeedsReconciliation' ||
                m.status === 'Running';
              const canRollback =
                m.status === 'Completed' ||
                m.status === 'Partial' ||
                m.status === 'Blocked_NeedsReconciliation' ||
                m.status === 'RollingBack';
              const blockedCount = Array.isArray(m.blockedEmployeeIds) ? m.blockedEmployeeIds.length : 0;

              return (
                <tr key={m.id} className="hover:bg-[#F8FAFC]">
                  <td className="py-2.5 px-3">
                    <div className="font-bold text-[#0F172A] break-all">{m.id}</div>
                    <div className="text-[11px] text-[#64748B]">{m.strategy}</div>
                  </td>
                  <td className="py-2.5 px-3 font-semibold text-[#334155]">
                    <div>{m.effectiveFrom}</div>
                    <div className="text-[11px] text-[#64748B]">{m.policyVersionId || '—'}</div>
                  </td>
                  <td className="py-2.5 px-3">
                    <StatusBadge tone={getMigrationStatusTone(m.status)} label={m.status} />
                  </td>
                  <td className="py-2.5 px-3 text-[#334155]">
                    <div>
                      {m.processedCount ?? m.affectedEmployees?.length ?? 0} emp • {m.txIds?.length ?? 0} lapsed
                    </div>
                    <div className="text-[11px] text-[#64748B]">
                      {m.rollbackTxIds?.length ?? 0} rolled back
                    </div>
                  </td>
                  <td className="py-2.5 px-3 text-[#475569]">
                    {blockedCount > 0 ? (
                      <span className="text-rose-700 font-semibold">
                        {blockedCount} ({m.blockedEmployeeIds.slice(0, 2).join(', ')}
                        {blockedCount > 2 ? '…' : ''})
                      </span>
                    ) : (
                      '0'
                    )}
                  </td>
                  <td className="py-2.5 px-3 text-right">
                    <div className="inline-flex flex-wrap justify-end gap-1.5">
                      {canResumeExec && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setConfirmChecked(false);
                            setConfirmModal({
                              mode: 'resume_execute',
                              expectedEffectiveFrom: m.effectiveFrom,
                              batchId: m.id,
                              cursorEmpId: m.cursorEmpId ?? null,
                            });
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#FFFBEB] border border-[#F59E0B] text-[11px] font-bold text-[#92400E] hover:bg-[#FEF3C7] disabled:opacity-50"
                        >
                          <Play className="w-3 h-3" />
                          <span>Resume</span>
                        </button>
                      )}
                      {canRollback && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setConfirmChecked(false);
                            setConfirmModal({
                              mode: m.status === 'RollingBack' ? 'resume_rollback' : 'rollback',
                              batchId: m.id,
                              cursorEmpId: m.status === 'RollingBack' ? m.cursorEmpId ?? null : null,
                            });
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#FEF2F2] border border-[#FCA5A5] text-[11px] font-bold text-[#991B1B] hover:bg-[#FEE2E2] disabled:opacity-50"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>{m.status === 'RollingBack' ? 'Resume Rollback' : 'Rollback'}</span>
                        </button>
                      )}
                      {!canResumeExec && !canRollback && (
                        <span className="text-[11px] text-[#94A3B8]">—</span>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </DataTableShell>

      {confirmModal && (
        <ModalShell
          open={Boolean(confirmModal)}
          onClose={() => !busy && setConfirmModal(null)}
          title={
            confirmModal.mode === 'execute'
              ? 'Confirm Option A Policy Cutover Execution'
              : confirmModal.mode === 'resume_execute'
                ? 'Resume Option A Cutover Batch'
                : confirmModal.mode === 'resume_rollback'
                  ? 'Resume Compensating Rollback'
                  : 'Confirm Compensating Rollback'
          }
          subtitle="All operations use the shared company leave lock, transaction-time revalidation, and append-only deterministic ledger IDs."
          footer={
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmModal(null)}
                className="px-4 py-2 rounded-xl border border-[#CBD5E1] text-xs font-bold text-[#475569] hover:bg-[#F8FAFC] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy || !confirmChecked}
                onClick={() => void handleConfirmSubmit()}
                className="px-4 py-2 rounded-xl bg-[#0F2D52] hover:bg-[#163F73] text-white text-xs font-extrabold disabled:opacity-50"
              >
                {busy ? 'Processing...' : 'Confirm & Proceed'}
              </button>
            </div>
          }
        >
          <div className="space-y-3 text-xs text-[#334155]">
            {confirmModal.mode === 'execute' || confirmModal.mode === 'resume_execute' ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-950 space-y-1">
                <p className="font-bold">Live Balance Cutover Warning</p>
                <p>
                  This will lapse live pre-cutover CL, SL, and EL balances for eligible employees effective{' '}
                  <strong>{confirmModal.expectedEffectiveFrom}</strong> via deterministic{' '}
                  <code>CUTOVER_LAPSE</code> ledger entries. Comp Off and historical records are preserved, and employees with pending leave requests are blocked.
                </p>
                {confirmModal.batchId && (
                  <p>
                    <strong>Resuming Batch:</strong> <code>{confirmModal.batchId}</code>
                  </p>
                )}
              </div>
            ) : (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-rose-950 space-y-1">
                <p className="font-bold">Compensating Rollback</p>
                <p>
                  Posts append-only <code>ROLLBACK_CREDIT</code> / <code>ROLLBACK_DEBIT</code> entries for batch{' '}
                  <code>{confirmModal.batchId}</code> while preserving valid post-cutover credits, usage, and reservations. Employees with post-cutover settlements or negative resulting balances are blocked.
                </p>
              </div>
            )}

            <label className="flex items-start gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={confirmChecked}
                onChange={(e) => setConfirmChecked(e.target.checked)}
                className="mt-0.5 rounded border-[#CBD5E1]"
              />
              <span className="font-semibold text-[#0F172A]">
                I understand this modifies live tenant leave ledger/balances (not a dry-run) and wish to proceed.
              </span>
            </label>
          </div>
        </ModalShell>
      )}
    </div>
  );
};
