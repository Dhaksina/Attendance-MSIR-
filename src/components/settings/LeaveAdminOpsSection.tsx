import React, { useCallback, useEffect, useState } from 'react';
import { BookOpen, Edit3, RefreshCw, RotateCcw, Search, Users } from 'lucide-react';
import { LeaveLedgerEntry } from '../../types';
import { useAuth } from '../../context/AuthContext';
import {
  AdminLeaveBalanceRow,
  applyManualLeaveAdjustmentApi,
  fetchAdminLeaveBalancesApi,
  fetchAdminLeaveLedgerApi,
  reverseManualLeaveAdjustmentApi,
} from '../../services/authApi';
import { DataTableShell, ModalShell, StateBanner, StatusBadge } from '../ui';

type OpsView = 'balances' | 'ledger';

function makeIdempotencyKey(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `${prefix}_${Date.now().toString(36).toUpperCase()}_${rand}`;
}

export const LeaveAdminOpsSection: React.FC = () => {
  const { role, user } = useAuth();
  const [view, setView] = useState<OpsView>('balances');

  // Balances state
  const [balances, setBalances] = useState<AdminLeaveBalanceRow[]>([]);
  const [balLoading, setBalLoading] = useState(false);
  const [balHasMore, setBalHasMore] = useState(false);
  const [balCursor, setBalCursor] = useState<string | null>(null);
  const [balSearch, setBalSearch] = useState('');
  const [balStatusFilter, setBalStatusFilter] = useState('All');

  // Ledger state
  const [entries, setEntries] = useState<LeaveLedgerEntry[]>([]);
  const [ledLoading, setLedLoading] = useState(false);
  const [ledHasMore, setLedHasMore] = useState(false);
  const [ledCursor, setLedCursor] = useState<string | null>(null);
  const [ledEmpFilter, setLedEmpFilter] = useState('');
  const [ledCatFilter, setLedCatFilter] = useState('');
  const [ledTypeFilter, setLedTypeFilter] = useState('');
  const [ledFromDate, setLedFromDate] = useState('');
  const [ledToDate, setLedToDate] = useState('');

  const [banner, setBanner] = useState<{
    variant: 'info' | 'success' | 'warning' | 'error';
    title: string;
    message: string;
  } | null>(null);

  // Manual adjustment modal state
  const [adjustTarget, setAdjustTarget] = useState<AdminLeaveBalanceRow | null>(null);
  const [adjCategory, setAdjCategory] = useState('CL');
  const [adjType, setAdjType] = useState<'MANUAL_ADJUSTMENT_ADD' | 'MANUAL_ADJUSTMENT_DEDUCT'>(
    'MANUAL_ADJUSTMENT_ADD'
  );
  const [adjDays, setAdjDays] = useState('1');
  const [adjReason, setAdjReason] = useState('');
  const [adjKey, setAdjKey] = useState('');
  const [adjBusy, setAdjBusy] = useState(false);
  const [adjError, setAdjError] = useState<string | null>(null);

  // Reverse manual adjustment modal state
  const [reverseTarget, setReverseTarget] = useState<LeaveLedgerEntry | null>(null);
  const [revReason, setRevReason] = useState('');
  const [revKey, setRevKey] = useState('');
  const [revBusy, setRevBusy] = useState(false);
  const [revError, setRevError] = useState<string | null>(null);

  const loadBalances = useCallback(
    async (cursor?: string | null) => {
      if (role !== 'admin') return;
      setBalLoading(true);
      try {
        const res = await fetchAdminLeaveBalancesApi({
          limit: 25,
          cursor: cursor || undefined,
          search: balSearch.trim() || undefined,
          status: balStatusFilter !== 'All' ? balStatusFilter : undefined,
        });
        const incoming = Array.isArray(res.items) ? res.items : [];
        setBalances((prev) => {
          if (!cursor) return incoming;
          const seen = new Set(prev.map((x) => x.employeeId));
          return [...prev, ...incoming.filter((x) => !seen.has(x.employeeId))];
        });
        setBalHasMore(Boolean(res.hasMore));
        setBalCursor(res.nextCursor || null);
      } catch (err: any) {
        setBanner({
          variant: 'error',
          title: 'Failed to Load Leave Balances',
          message: err?.message || 'Unable to load company leave balances.',
        });
      } finally {
        setBalLoading(false);
      }
    },
    [role, balSearch, balStatusFilter]
  );

  const loadLedger = useCallback(
    async (cursor?: string | null) => {
      if (role !== 'admin') return;
      setLedLoading(true);
      try {
        const res = await fetchAdminLeaveLedgerApi({
          limit: 25,
          cursor: cursor || undefined,
          employeeId: ledEmpFilter.trim() || undefined,
          categoryCode: ledCatFilter.trim().toUpperCase() || undefined,
          txType: ledTypeFilter || undefined,
          fromDate: ledFromDate || undefined,
          toDate: ledToDate || undefined,
        });
        const incoming = Array.isArray(res.entries) ? res.entries : [];
        setEntries((prev) => {
          if (!cursor) return incoming;
          const seen = new Set(prev.map((x) => x.id));
          return [...prev, ...incoming.filter((x) => !seen.has(x.id))];
        });
        setLedHasMore(Boolean(res.hasMore));
        setLedCursor(res.nextCursor || null);
      } catch (err: any) {
        setBanner({
          variant: 'error',
          title: 'Failed to Load Leave Ledger',
          message: err?.message || 'Unable to load append-only leave ledger.',
        });
      } finally {
        setLedLoading(false);
      }
    },
    [role, ledEmpFilter, ledCatFilter, ledTypeFilter, ledFromDate, ledToDate]
  );

  useEffect(() => {
    if (role !== 'admin') return;
    if (view === 'balances') {
      void loadBalances(null);
    } else {
      void loadLedger(null);
    }
  }, [role, view, loadBalances, loadLedger]);

  if (role !== 'admin') {
    return null;
  }

  const openAdjustModal = (row: AdminLeaveBalanceRow) => {
    const catKeys = Object.keys(row.balances?.categories || {});
    setAdjCategory(catKeys[0] || 'CL');
    setAdjType('MANUAL_ADJUSTMENT_ADD');
    setAdjDays('1');
    setAdjReason('');
    setAdjKey(makeIdempotencyKey('MADJ'));
    setAdjError(null);
    setAdjustTarget(row);
  };

  const handleSubmitAdjustment = async () => {
    if (!adjustTarget || adjBusy) return;
    const daysNum = Number(adjDays);
    if (!Number.isFinite(daysNum) || daysNum <= 0 || Math.abs(daysNum * 2 - Math.round(daysNum * 2)) > 1e-6) {
      setAdjError('Days must be a positive number in 0.5-day increments.');
      return;
    }
    if (adjReason.trim().length < 5) {
      setAdjError('Mandatory adjustment reason must be at least 5 characters.');
      return;
    }
    setAdjBusy(true);
    setAdjError(null);
    try {
      const res = await applyManualLeaveAdjustmentApi({
        employeeId: adjustTarget.employeeId,
        categoryCode: adjCategory.trim().toUpperCase(),
        adjustmentType: adjType,
        days: daysNum,
        reason: adjReason.trim(),
        idempotencyKey: adjKey,
      });
      setBanner({
        variant: 'success',
        title: res.idempotentReplay ? 'Adjustment Already Applied' : 'Manual Adjustment Recorded',
        message: `${adjType === 'MANUAL_ADJUSTMENT_ADD' ? 'Credited' : 'Deducted'} ${daysNum}d (${adjCategory}) for ${adjustTarget.fullName} (${adjustTarget.employeeId}).`,
      });
      setAdjustTarget(null);
      await loadBalances(null);
    } catch (err: any) {
      setAdjError(err?.message || 'Unable to apply manual adjustment.');
    } finally {
      setAdjBusy(false);
    }
  };

  const handleSubmitReverse = async () => {
    if (!reverseTarget || revBusy) return;
    if (revReason.trim().length < 5) {
      setRevError('Mandatory reversal reason must be at least 5 characters.');
      return;
    }
    setRevBusy(true);
    setRevError(null);
    try {
      await reverseManualLeaveAdjustmentApi({
        originalTxId: reverseTarget.id,
        reason: revReason.trim(),
        idempotencyKey: revKey,
      });
      setBanner({
        variant: 'success',
        title: 'Manual Adjustment Reversed',
        message: `Reversed ledger entry ${reverseTarget.id} for ${reverseTarget.employeeId}.`,
      });
      setReverseTarget(null);
      await loadLedger(null);
    } catch (err: any) {
      setRevError(err?.message || 'Unable to reverse manual adjustment.');
    } finally {
      setRevBusy(false);
    }
  };

  return (
    <div className="pt-6 border-t border-[#E2E8F0] space-y-4">
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div>
          <h4 className="text-sm font-extrabold text-[#0F172A]">
            Company Leave Operations &amp; Ledger Console
          </h4>
          <p className="text-xs text-[#64748B]">
            Server-paginated employee leave balances, audited manual adjustments, and append-only ledger history.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setView('balances')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border ${
              view === 'balances'
                ? 'bg-[#0F2D52] text-white border-[#0F2D52]'
                : 'bg-white text-[#334155] border-[#CBD5E1] hover:bg-[#F8FAFC]'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            <span>Balances</span>
          </button>
          <button
            type="button"
            onClick={() => setView('ledger')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border ${
              view === 'ledger'
                ? 'bg-[#0F2D52] text-white border-[#0F2D52]'
                : 'bg-white text-[#334155] border-[#CBD5E1] hover:bg-[#F8FAFC]'
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span>Leave Ledger</span>
          </button>
        </div>
      </div>

      {banner && <StateBanner variant={banner.variant} title={banner.title} message={banner.message} />}

      {view === 'balances' ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[200px] max-w-sm">
              <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={balSearch}
                onChange={(e) => setBalSearch(e.target.value)}
                placeholder="Search employee name, ID, or department..."
                aria-label="Search employee leave balances"
                className="w-full pl-8 pr-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs text-[#0F172A]"
              />
            </div>
            <select
              value={balStatusFilter}
              onChange={(e) => setBalStatusFilter(e.target.value)}
              aria-label="Filter employee status"
              className="px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A]"
            >
              <option value="All">All Statuses</option>
              <option value="Active">Active</option>
              <option value="On Probation">On Probation</option>
              <option value="Inactive">Inactive</option>
            </select>
            <button
              type="button"
              disabled={balLoading}
              onClick={() => void loadBalances(null)}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Refresh</span>
            </button>
          </div>

          <DataTableShell
            isLoading={balLoading && balances.length === 0}
            isEmpty={balances.length === 0}
            emptyTitle="No employee leave balances found"
            emptyDescription="Adjust filters or refresh to load employee balances."
          >
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-bold uppercase text-[#64748B]">
                  <th className="py-2.5 px-3">Employee</th>
                  <th className="py-2.5 px-3">Category Balances (Avail / Used / Res)</th>
                  <th className="py-2.5 px-3">Unpaid / Perm</th>
                  <th className="py-2.5 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0] text-xs">
                {balances.map((row) => {
                  const cats = Object.entries(row.balances?.categories || {});
                  const isSelf = Boolean(
                    user?.employeeId && row.employeeId.toUpperCase() === user.employeeId.toUpperCase()
                  );
                  return (
                    <tr key={row.employeeId} className="hover:bg-[#F8FAFC]">
                      <td className="py-2.5 px-3">
                        <div className="font-bold text-[#0F172A]">
                          {row.fullName} <span className="font-mono text-[#64748B]">({row.employeeId})</span>
                        </div>
                        <div className="text-[11px] text-[#64748B]">
                          {row.department} • {row.status}
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        {cats.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {cats.map(([code, b]: [string, any]) => (
                              <span
                                key={code}
                                className="px-2 py-0.5 rounded-lg bg-[#F1F5F9] border border-[#E2E8F0] text-[11px] font-mono text-[#0F172A]"
                              >
                                <strong>{code}:</strong> {b?.available ?? 0}d / {b?.used ?? 0}d /{' '}
                                {(b?.reserved ?? 0) + (b?.allocationReserved ?? 0)}r
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="text-[11px] text-[#64748B]">
                            CL {row.balances?.casualLeave?.available ?? 0} • SL{' '}
                            {row.balances?.sickLeave?.available ?? 0} • EL{' '}
                            {row.balances?.earnedLeave?.available ?? 0}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-[11px] text-[#475569]">
                        LOP: {row.balances?.unpaidLeaveUsed ?? 0}d • Perm:{' '}
                        {row.balances?.permissionsRemaining ?? 0}/{row.balances?.permissionsTotal ?? 0}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <button
                          type="button"
                          disabled={isSelf}
                          title={isSelf ? 'Self-adjustment prohibited' : 'Apply manual leave balance adjustment'}
                          onClick={() => openAdjustModal(row)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#CBD5E1] bg-white text-[11px] font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-40"
                        >
                          <Edit3 className="w-3 h-3" />
                          <span>Adjust</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </DataTableShell>

          {balHasMore && (
            <div className="flex justify-center pt-1">
              <button
                type="button"
                disabled={balLoading}
                onClick={() => void loadBalances(balCursor)}
                className="px-4 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
              >
                {balLoading ? 'Loading...' : 'Load More Balances'}
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={ledEmpFilter}
              onChange={(e) => setLedEmpFilter(e.target.value)}
              placeholder="Employee ID..."
              aria-label="Filter ledger by employee ID"
              className="px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs text-[#0F172A] w-36"
            />
            <input
              type="text"
              value={ledCatFilter}
              onChange={(e) => setLedCatFilter(e.target.value)}
              placeholder="Category (e.g. CL)"
              aria-label="Filter ledger by category code"
              className="px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs text-[#0F172A] w-32"
            />
            <select
              value={ledTypeFilter}
              onChange={(e) => setLedTypeFilter(e.target.value)}
              aria-label="Filter ledger by transaction type"
              className="px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A]"
            >
              <option value="">All Tx Types</option>
              <option value="OPENING_BALANCE">OPENING_BALANCE</option>
              <option value="CYCLE_CREDIT">CYCLE_CREDIT</option>
              <option value="LEAVE_RESERVATION">LEAVE_RESERVATION</option>
              <option value="LEAVE_USAGE">LEAVE_USAGE</option>
              <option value="LEAVE_REVERSAL">LEAVE_REVERSAL</option>
              <option value="MANUAL_ADJUSTMENT_ADD">MANUAL_ADJUSTMENT_ADD</option>
              <option value="MANUAL_ADJUSTMENT_DEDUCT">MANUAL_ADJUSTMENT_DEDUCT</option>
              <option value="CARRY_FORWARD">CARRY_FORWARD</option>
              <option value="ENCASHMENT_SETTLED">ENCASHMENT_SETTLED</option>
              <option value="EXPIRY">EXPIRY</option>
            </select>
            <input
              type="date"
              value={ledFromDate}
              onChange={(e) => setLedFromDate(e.target.value)}
              aria-label="Ledger from date"
              className="px-2.5 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs text-[#0F172A]"
            />
            <input
              type="date"
              value={ledToDate}
              onChange={(e) => setLedToDate(e.target.value)}
              aria-label="Ledger to date"
              className="px-2.5 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs text-[#0F172A]"
            />
            <button
              type="button"
              disabled={ledLoading}
              onClick={() => void loadLedger(null)}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Refresh</span>
            </button>
          </div>

          <DataTableShell
            isLoading={ledLoading && entries.length === 0}
            isEmpty={entries.length === 0}
            emptyTitle="No leave ledger entries match"
            emptyDescription="Try clearing filters or refresh to view append-only ledger history."
          >
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-bold uppercase text-[#64748B]">
                  <th className="py-2.5 px-3">Date &amp; ID</th>
                  <th className="py-2.5 px-3">Employee &amp; Category</th>
                  <th className="py-2.5 px-3">Tx Type &amp; Delta</th>
                  <th className="py-2.5 px-3">Reason</th>
                  <th className="py-2.5 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0] text-xs">
                {entries.map((entry) => {
                  const isManual =
                    entry.txType === 'MANUAL_ADJUSTMENT_ADD' ||
                    entry.txType === 'MANUAL_ADJUSTMENT_DEDUCT';
                  return (
                    <tr key={entry.id} className="hover:bg-[#F8FAFC]">
                      <td className="py-2.5 px-3">
                        <div className="font-mono text-[11px] font-bold text-[#0F172A]">
                          {String(entry.createdAt || '').slice(0, 10)}
                        </div>
                        <div className="font-mono text-[10px] text-[#64748B] truncate max-w-[160px]" title={entry.id}>
                          {entry.id}
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        <span className="font-bold text-[#0F172A]">{entry.employeeId}</span> •{' '}
                        <span className="font-mono text-[#0F2D52]">{entry.categoryCode}</span>
                      </td>
                      <td className="py-2.5 px-3">
                        <StatusBadge
                          tone={entry.daysDelta >= 0 ? 'success' : 'warning'}
                          label={`${entry.txType} (${entry.daysDelta >= 0 ? '+' : ''}${entry.daysDelta}d)`}
                        />
                      </td>
                      <td className="py-2.5 px-3 text-[#475569] max-w-xs truncate" title={entry.reason}>
                        {entry.reason || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        {isManual ? (
                          <button
                            type="button"
                            onClick={() => {
                              setRevReason('');
                              setRevKey(makeIdempotencyKey('MREV'));
                              setRevError(null);
                              setReverseTarget(entry);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-rose-200 bg-rose-50 text-[11px] font-bold text-rose-700 hover:bg-rose-100"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Reverse</span>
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

          {ledHasMore && (
            <div className="flex justify-center pt-1">
              <button
                type="button"
                disabled={ledLoading}
                onClick={() => void loadLedger(ledCursor)}
                className="px-4 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
              >
                {ledLoading ? 'Loading...' : 'Load More Ledger Entries'}
              </button>
            </div>
          )}
        </div>
      )}

      {adjustTarget && (
        <ModalShell
          open={Boolean(adjustTarget)}
          onClose={() => !adjBusy && setAdjustTarget(null)}
          title={`Manual Leave Adjustment: ${adjustTarget.fullName}`}
          subtitle={`Employee ID: ${adjustTarget.employeeId} • Appends a deterministic audit-logged ledger entry.`}
          footer={
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={adjBusy}
                onClick={() => setAdjustTarget(null)}
                className="px-4 py-2 rounded-xl border border-[#CBD5E1] text-xs font-bold text-[#475569] hover:bg-[#F8FAFC] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={adjBusy}
                onClick={() => void handleSubmitAdjustment()}
                className="px-4 py-2 rounded-xl bg-[#0F2D52] hover:bg-[#163F73] text-white text-xs font-extrabold disabled:opacity-50"
              >
                {adjBusy ? 'Applying...' : 'Apply Adjustment'}
              </button>
            </div>
          }
        >
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <div>
                <label className="block font-bold text-[#0F172A] mb-1">Category Code</label>
                <input
                  type="text"
                  value={adjCategory}
                  onChange={(e) => setAdjCategory(e.target.value.toUpperCase())}
                  className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] text-xs font-mono"
                />
              </div>
              <div>
                <label className="block font-bold text-[#0F172A] mb-1">Adjustment Type</label>
                <select
                  value={adjType}
                  onChange={(e) => setAdjType(e.target.value as any)}
                  className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] text-xs"
                >
                  <option value="MANUAL_ADJUSTMENT_ADD">Add (+)</option>
                  <option value="MANUAL_ADJUSTMENT_DEDUCT">Deduct (-)</option>
                </select>
              </div>
              <div>
                <label className="block font-bold text-[#0F172A] mb-1">Days (0.5 step)</label>
                <input
                  type="number"
                  step="0.5"
                  min="0.5"
                  value={adjDays}
                  onChange={(e) => setAdjDays(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] text-xs font-mono"
                />
              </div>
            </div>
            <div>
              <label className="block font-bold text-[#0F172A] mb-1">
                Mandatory Reason (min 5 characters)
              </label>
              <textarea
                rows={2}
                value={adjReason}
                onChange={(e) => setAdjReason(e.target.value)}
                placeholder="Enter justification for manual balance adjustment..."
                className="w-full px-3 py-2 rounded-xl border border-[#CBD5E1] text-xs"
              />
            </div>
            {adjError && (
              <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 font-semibold">
                {adjError}
              </div>
            )}
          </div>
        </ModalShell>
      )}

      {reverseTarget && (
        <ModalShell
          open={Boolean(reverseTarget)}
          onClose={() => !revBusy && setReverseTarget(null)}
          title="Reverse Manual Leave Adjustment"
          subtitle={`Original Tx: ${reverseTarget.id} (${reverseTarget.daysDelta >= 0 ? '+' : ''}${reverseTarget.daysDelta}d ${reverseTarget.categoryCode})`}
          footer={
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={revBusy}
                onClick={() => setReverseTarget(null)}
                className="px-4 py-2 rounded-xl border border-[#CBD5E1] text-xs font-bold text-[#475569]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={revBusy}
                onClick={() => void handleSubmitReverse()}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold disabled:opacity-50"
              >
                {revBusy ? 'Reversing...' : 'Confirm Reversal'}
              </button>
            </div>
          }
        >
          <div className="space-y-3 text-xs">
            <div>
              <label className="block font-bold text-[#0F172A] mb-1">
                Mandatory Reversal Reason (min 5 characters)
              </label>
              <textarea
                rows={2}
                value={revReason}
                onChange={(e) => setRevReason(e.target.value)}
                placeholder="Enter justification for reversing this manual adjustment..."
                className="w-full px-3 py-2 rounded-xl border border-[#CBD5E1] text-xs"
              />
            </div>
            {revError && (
              <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 font-semibold">
                {revError}
              </div>
            )}
          </div>
        </ModalShell>
      )}
    </div>
  );
};
