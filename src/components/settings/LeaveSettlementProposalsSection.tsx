import React, { useCallback, useEffect, useState } from 'react';
import { CalendarCheck2, Check, Clock, Play, RefreshCw, RotateCw, X } from 'lucide-react';
import { LeaveCreditRunRecord, LeaveSettlementProposal } from '../../types';
import { useAuth } from '../../context/AuthContext';
import { isSelfApprovalRequest } from '../../utils/selfApproval';
import {
  approveLeaveAllocationProposalApi,
  fetchLeaveSettlementProposalsApi,
  initiateLeaveAllocationCycleApi,
  processCarryForwardExpiryApi,
  recalculateLeaveAllocationProposalApi,
  rejectLeaveAllocationProposalApi,
} from '../../services/authApi';
import { DataTableShell, ModalShell, StateBanner, StatusBadge, StatusTone } from '../ui';

function getProposalStatusTone(status: string): StatusTone {
  switch (status) {
    case 'Approved':
      return 'success';
    case 'Pending_Admin':
      return 'warning';
    case 'Postponed_PendingLeave':
      return 'info';
    case 'Rejected':
    case 'Reversed':
      return 'danger';
    default:
      return 'neutral';
  }
}

type SettlementModalState =
  | { mode: 'initiate'; targetDate: string }
  | { mode: 'expiry'; targetDate: string }
  | { mode: 'approve'; proposal: LeaveSettlementProposal }
  | { mode: 'reject'; proposal: LeaveSettlementProposal }
  | { mode: 'recalculate'; proposal: LeaveSettlementProposal };

export const LeaveSettlementProposalsSection: React.FC = () => {
  const { role, user } = useAuth();
  const [proposals, setProposals] = useState<LeaveSettlementProposal[]>([]);
  const [propHasMore, setPropHasMore] = useState(false);
  const [propCursor, setPropCursor] = useState<string | null>(null);
  const [runs, setRuns] = useState<LeaveCreditRunRecord[]>([]);
  const [runsHasMore, setRunsHasMore] = useState(false);
  const [runsCursor, setRunsCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [targetDate, setTargetDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [remarks, setRemarks] = useState('');
  const [modal, setModal] = useState<SettlementModalState | null>(null);
  const [banner, setBanner] = useState<{
    variant: 'info' | 'success' | 'warning' | 'error';
    title: string;
    message: string;
  } | null>(null);

  const loadProposals = useCallback(
    async (opts?: { cursor?: string | null; runsCursor?: string | null }) => {
      if (role !== 'admin') return;
      setLoading(true);
      try {
        const res = await fetchLeaveSettlementProposalsApi({
          limit: 25,
          runsLimit: 10,
          ...(opts?.cursor ? { cursor: opts.cursor } : {}),
          ...(opts?.runsCursor ? { runsCursor: opts.runsCursor } : {}),
        });
        const incomingProps = Array.isArray(res.proposals) ? res.proposals : [];
        if (!opts?.runsCursor) {
          setProposals((prev) => {
            if (!opts?.cursor) return incomingProps;
            const seen = new Set(prev.map((x) => x.id));
            return [...prev, ...incomingProps.filter((x) => !seen.has(x.id))];
          });
          setPropHasMore(Boolean(res.hasMore));
          setPropCursor(res.nextCursor || null);
        }
        if (Array.isArray(res.runs) && !opts?.cursor) {
          setRuns((prev) => {
            if (!opts?.runsCursor) return res.runs!;
            const seen = new Set(prev.map((x) => x.id));
            return [...prev, ...res.runs!.filter((x) => !seen.has(x.id))];
          });
          setRunsHasMore(Boolean(res.runsHasMore));
          setRunsCursor(res.runsNextCursor || null);
        }
      } catch (err: any) {
        setBanner({
          variant: 'error',
          title: 'Unable to Load Allocation & Settlement Proposals',
          message: err?.message || 'Failed to load leave settlement proposals.',
        });
      } finally {
        setLoading(false);
      }
    },
    [role]
  );

  const handleResumeRun = async (run: LeaveCreditRunRecord) => {
    if (busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await initiateLeaveAllocationCycleApi({
        targetDate: run.targetDate,
        runId: run.id,
        cursorEmpId: run.cursorEmpId ?? null,
      });
      const r = res.result;
      setBanner({
        variant: r.status === 'completed' ? 'success' : r.status === 'paused_for_continuation' ? 'info' : 'warning',
        title: `Settlement Run Resumed: ${r.status}`,
        message: `Processed ${r.processedCount} employee(s): ${r.draftCreatedCount} draft(s), ${r.postponedCount} postponed, ${r.skippedCount} skipped.`,
      });
      await loadProposals();
    } catch (err: any) {
      setBanner({
        variant: 'error',
        title: 'Resume Settlement Run Failed',
        message: err?.message || 'Unable to resume paused settlement run.',
      });
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void loadProposals();
  }, [loadProposals]);

  if (role !== 'admin') {
    return null;
  }

  const executeModalAction = async () => {
    if (!modal || busy) return;
    if (modal.mode === 'reject' && !remarks.trim()) return;

    setBusy(true);
    setBanner(null);
    const active = modal;
    const remarkText = remarks.trim();
    setModal(null);
    setRemarks('');

    try {
      if (active.mode === 'initiate') {
        const res = await initiateLeaveAllocationCycleApi({ targetDate: active.targetDate });
        const r = res.result;
        setBanner({
          variant: r.status === 'completed' ? 'success' : r.status === 'locked' ? 'warning' : 'info',
          title: `Cycle-Close Drafts: ${r.status}`,
          message: `Processed ${r.processedCount} employee(s): ${r.draftCreatedCount} draft(s) created (awaiting Admin approval), ${r.postponedCount} postponed (pending leave), ${r.skippedCount} skipped.`,
        });
      } else if (active.mode === 'expiry') {
        const res = await processCarryForwardExpiryApi({ targetDate: active.targetDate });
        setBanner({
          variant: res.status === 'completed' ? 'success' : 'warning',
          title: 'Carry-Forward Expiry Processed',
          message: `Expired ${res.expiredCount} carry-forward entry(ies) totaling ${res.expiredDaysTotal} day(s) as of ${res.targetDate}.`,
        });
      } else if (active.mode === 'approve') {
        const res = await approveLeaveAllocationProposalApi({
          proposalId: active.proposal.id,
          ...(remarkText ? { reviewRemarks: remarkText } : {}),
        });
        setBanner({
          variant: 'success',
          title: 'Allocation Proposal Approved',
          message: `Approved ${active.proposal.employeeName} (${active.proposal.categoryCode}, ${active.proposal.periodKey}). Posted ${(res.approvedLedgerTxIds || []).length} final ledger transaction(s).`,
        });
      } else if (active.mode === 'reject') {
        await rejectLeaveAllocationProposalApi({
          proposalId: active.proposal.id,
          reviewRemarks: remarkText,
        });
        setBanner({
          variant: 'info',
          title: 'Allocation Proposal Rejected',
          message: `Rejected ${active.proposal.employeeName} (${active.proposal.categoryCode}) and released reserved days back to available balance.`,
        });
      } else if (active.mode === 'recalculate') {
        const res = await recalculateLeaveAllocationProposalApi({
          proposalId: active.proposal.id,
        });
        setBanner({
          variant: 'success',
          title: 'Proposal Recalculated',
          message: `Recalculated ${active.proposal.employeeName} (${active.proposal.categoryCode}) from live ledger -> status: ${res.status}.`,
        });
      }
      await loadProposals();
    } catch (err: any) {
      setBanner({
        variant: 'error',
        title: 'Allocation / Settlement Action Failed',
        message: err?.message || 'Unable to complete operation.',
      });
      await loadProposals();
    } finally {
      setBusy(false);
    }
  };

  const filtered =
    statusFilter === 'ALL' ? proposals : proposals.filter((p) => p.status === statusFilter);

  return (
    <div className="pt-6 border-t border-[#E2E8F0] space-y-4">
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div>
          <h4 className="text-sm font-extrabold text-[#0F172A]">
            Quarter-End Allocation &amp; Encashment Proposals
          </h4>
          <p className="text-xs text-[#64748B]">
            Company-authorised carry-forward, encashment (days only), and expiry drafts. No final ledger allocation posts until an authorised Company Admin approves.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="date"
            value={targetDate}
            onChange={(e) => setTargetDate(e.target.value)}
            disabled={busy}
            aria-label="Allocation cycle target date"
            className="px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A] disabled:bg-[#F1F5F9]"
          />
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filter proposals by status"
            className="px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A]"
          >
            <option value="ALL">All Statuses</option>
            <option value="Pending_Admin">Pending Admin</option>
            <option value="Postponed_PendingLeave">Postponed (Pending Leave)</option>
            <option value="Approved">Approved</option>
            <option value="Rejected">Rejected</option>
          </select>
          <button
            type="button"
            disabled={busy || !targetDate}
            onClick={() => setModal({ mode: 'initiate', targetDate })}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#0F2D52] hover:bg-[#163F73] text-white text-xs font-extrabold disabled:opacity-50"
          >
            <Play className="w-3.5 h-3.5 text-[#F5C542]" />
            <span>Initiate Cycle Close</span>
          </button>
          <button
            type="button"
            disabled={busy || !targetDate}
            onClick={() => setModal({ mode: 'expiry', targetDate })}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#0F2D52] bg-white hover:bg-[#F8FAFC] text-[#0F2D52] text-xs font-bold disabled:opacity-50"
          >
            <Clock className="w-3.5 h-3.5" />
            <span>Process CF Expiry</span>
          </button>
          <button
            type="button"
            disabled={loading || busy}
            onClick={() => void loadProposals()}
            className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-[#CBD5E1] text-xs font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {banner && <StateBanner variant={banner.variant} title={banner.title} message={banner.message} />}

      <DataTableShell
        isLoading={loading}
        isEmpty={filtered.length === 0}
        emptyTitle="No allocation or encashment proposals found"
        emptyDescription="Initiate cycle close at quarter/year end to generate draft carry-forward, encashment, and expiry proposals for Admin review."
      >
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-bold uppercase text-[#64748B]">
              <th className="py-2.5 px-3">Employee &amp; Category</th>
              <th className="py-2.5 px-3">Period</th>
              <th className="py-2.5 px-3">Unused</th>
              <th className="py-2.5 px-3">Draft Split (CF / Encash / Exp)</th>
              <th className="py-2.5 px-3">Status</th>
              <th className="py-2.5 px-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E2E8F0] text-xs">
            {filtered.map((p) => {
              const isSelf = isSelfApprovalRequest(p.employeeId, user?.employeeId);
              const isPending = p.status === 'Pending_Admin';
              const canRecalc =
                p.status === 'Pending_Admin' ||
                p.status === 'Rejected' ||
                p.status === 'Postponed_PendingLeave';

              return (
                <tr key={p.id} className="hover:bg-[#F8FAFC]">
                  <td className="py-2.5 px-3">
                    <div className="font-bold text-[#0F172A]">
                      {p.employeeName} <span className="text-[#64748B] font-normal">({p.employeeId})</span>
                    </div>
                    <div className="text-[11px] text-[#64748B]">
                      {p.categoryName} ({p.categoryCode}) • rev {p.revision ?? 1}
                    </div>
                  </td>
                  <td className="py-2.5 px-3 font-semibold text-[#334155]">
                    <div>{p.periodKey}</div>
                    <div className="text-[11px] text-[#64748B]">
                      {p.periodStart} → {p.periodEnd}
                    </div>
                  </td>
                  <td className="py-2.5 px-3 font-bold text-[#0F172A]">{p.unusedDays}d</td>
                  <td className="py-2.5 px-3 text-[#334155]">
                    <span className="font-semibold">CF:</span> {p.carryForwardDays ?? 0}d •{' '}
                    <span className="font-semibold text-[#0F2D52]">Encash:</span> {p.payableDays ?? 0}d •{' '}
                    <span className="font-semibold">Exp:</span> {p.expiredDays ?? 0}d
                  </td>
                  <td className="py-2.5 px-3">
                    <StatusBadge tone={getProposalStatusTone(p.status)} label={p.status} />
                    {p.reviewRemarks && (
                      <div className="text-[11px] text-[#64748B] mt-0.5 max-w-[180px] truncate" title={p.reviewRemarks}>
                        {p.reviewRemarks}
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 px-3 text-right">
                    <div className="inline-flex flex-wrap justify-end gap-1.5">
                      {isPending && isSelf && (
                        <span className="px-2.5 py-1 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-[11px] font-semibold">
                          Self-approval restricted
                        </span>
                      )}
                      {isPending && !isSelf && (
                        <>
                          <button
                            type="button"
                            disabled={busy || isSelf}
                            title={isSelf ? 'Self-approval restricted' : 'Approve allocation draft'}
                            onClick={() => {
                              setRemarks('');
                              setModal({ mode: 'approve', proposal: p });
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 border border-emerald-300 text-[11px] font-bold text-emerald-800 hover:bg-emerald-100 disabled:opacity-40"
                          >
                            <Check className="w-3 h-3" />
                            <span>Approve</span>
                          </button>
                          <button
                            type="button"
                            disabled={busy || isSelf}
                            title={isSelf ? 'Self-decision restricted' : 'Reject allocation draft'}
                            onClick={() => {
                              setRemarks('');
                              setModal({ mode: 'reject', proposal: p });
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-50 border border-rose-300 text-[11px] font-bold text-rose-800 hover:bg-rose-100 disabled:opacity-40"
                          >
                            <X className="w-3 h-3" />
                            <span>Reject</span>
                          </button>
                        </>
                      )}
                      {canRecalc && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setModal({ mode: 'recalculate', proposal: p })}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#CBD5E1] bg-white text-[11px] font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
                        >
                          <RotateCw className="w-3 h-3" />
                          <span>Recalculate</span>
                        </button>
                      )}
                      {!isPending && !canRecalc && <span className="text-[11px] text-[#94A3B8]">—</span>}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </DataTableShell>

      {propHasMore && (
        <div className="flex justify-center">
          <button
            type="button"
            disabled={loading || busy}
            onClick={() => void loadProposals({ cursor: propCursor })}
            className="px-4 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
          >
            {loading ? 'Loading...' : 'Load More Proposals'}
          </button>
        </div>
      )}

      {runs.length > 0 && (
        <div className="space-y-2 pt-2">
          <div className="flex items-center justify-between">
            <h5 className="text-xs font-extrabold uppercase tracking-wider text-[#475569]">
              Settlement Cycle Run History ({runs.length})
            </h5>
          </div>
          <div className="space-y-2">
            {runs.map((r) => (
              <div
                key={r.id}
                className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E2E8F0] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
              >
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold text-[#0F172A]">{r.id}</span>
                    <StatusBadge
                      tone={
                        r.status === 'completed'
                          ? 'success'
                          : r.status === 'paused_for_continuation'
                            ? 'warning'
                            : 'info'
                      }
                      label={r.status}
                    />
                  </div>
                  <div className="text-[11px] text-[#64748B] mt-0.5">
                    Target: {r.targetDate} • Processed: {r.processedCount} • Cursor: {r.cursorEmpId || '—'}
                  </div>
                </div>
                {r.status === 'paused_for_continuation' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleResumeRun(r)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-[#0F2D52] hover:bg-[#163F73] text-white text-xs font-bold disabled:opacity-50 shrink-0"
                  >
                    <Play className="w-3 h-3 text-[#F5C542]" />
                    <span>Resume Run</span>
                  </button>
                )}
              </div>
            ))}
          </div>
          {runsHasMore && (
            <div className="flex justify-center pt-1">
              <button
                type="button"
                disabled={loading || busy}
                onClick={() => void loadProposals({ runsCursor })}
                className="px-4 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
              >
                {loading ? 'Loading...' : 'Load More Settlement Runs'}
              </button>
            </div>
          )}
        </div>
      )}

      {modal && (
        <ModalShell
          open={Boolean(modal)}
          onClose={() => !busy && setModal(null)}
          title={
            modal.mode === 'initiate'
              ? 'Initiate Quarter-End Draft Allocation'
              : modal.mode === 'expiry'
                ? 'Process Carry-Forward Expiry'
                : modal.mode === 'approve'
                  ? 'Approve Allocation & Encashment Draft'
                  : modal.mode === 'reject'
                    ? 'Reject Allocation Draft'
                    : 'Recalculate Draft from Live Ledger'
          }
          subtitle="Company-authorised automation: no final ledger allocation posts without explicit Admin approval."
          footer={
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setModal(null)}
                className="px-4 py-2 rounded-xl border border-[#CBD5E1] text-xs font-bold text-[#475569] hover:bg-[#F8FAFC] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy || (modal.mode === 'reject' && !remarks.trim())}
                onClick={() => void executeModalAction()}
                className="px-4 py-2 rounded-xl bg-[#0F2D52] hover:bg-[#163F73] text-white text-xs font-extrabold disabled:opacity-50"
              >
                <CalendarCheck2 className="w-3.5 h-3.5 inline mr-1" />
                {busy ? 'Processing...' : 'Confirm'}
              </button>
            </div>
          }
        >
          <div className="space-y-3 text-xs text-[#334155]">
            {modal.mode === 'initiate' && (
              <p>
                Calculates unused leave as of <strong>{modal.targetDate}</strong> and creates{' '}
                <code>Pending_Admin</code> drafts with reversible reservations. No final carry-forward, expiry, or encashment is posted until approved.
              </p>
            )}
            {modal.mode === 'expiry' && (
              <p>
                Expires any carried-forward days whose expiry date is prior to{' '}
                <strong>{modal.targetDate}</strong> using deterministic ledger IDs.
              </p>
            )}
            {(modal.mode === 'approve' || modal.mode === 'reject' || modal.mode === 'recalculate') && (
              <div className="rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] p-3 space-y-1">
                <p>
                  <strong>Employee:</strong> {modal.proposal.employeeName} ({modal.proposal.employeeId})
                </p>
                <p>
                  <strong>Category &amp; Period:</strong> {modal.proposal.categoryName} • {modal.proposal.periodKey}
                </p>
                <p>
                  <strong>Draft Split:</strong> CF {modal.proposal.carryForwardDays ?? 0}d • Encash{' '}
                  {modal.proposal.payableDays ?? 0}d • Exp {modal.proposal.expiredDays ?? 0}d
                </p>
              </div>
            )}
            {(modal.mode === 'approve' || modal.mode === 'reject') && (
              <div>
                <label className="block font-bold text-[#0F172A] mb-1">
                  Review Remarks {modal.mode === 'reject' ? '(Required)' : '(Optional)'}
                </label>
                <input
                  type="text"
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  placeholder={
                    modal.mode === 'reject' ? 'Enter reason for rejection...' : 'Optional approval note...'
                  }
                  className="w-full px-3 py-2 rounded-xl border border-[#CBD5E1] text-xs text-[#0F172A]"
                />
              </div>
            )}
          </div>
        </ModalShell>
      )}
    </div>
  );
};
