import React, { useCallback, useEffect, useState } from 'react';
import { Download, FileSpreadsheet, RefreshCw } from 'lucide-react';
import { PayrollExportBatchRecord, PayrollExportType } from '../../types';
import { useAuth } from '../../context/AuthContext';
import {
  createPayrollExportBatchApi,
  fetchPayrollExportBatchDetailApi,
  fetchPayrollExportBatchesApi,
} from '../../services/authApi';
import { DataTableShell, StateBanner, StatusBadge } from '../ui';

function triggerCsvDownload(filename: string, csvContent: string) {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function makeBatchKey(exportType: PayrollExportType): string {
  const tag =
    exportType === 'leave_encashment'
      ? 'ENC'
      : exportType === 'overtime_payout'
        ? 'OT'
        : 'COF';
  return `${tag}_${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

export const PayrollExportSection: React.FC = () => {
  const { role } = useAuth();
  const [exportType, setExportType] = useState<PayrollExportType>('leave_encashment');
  const [payrollPeriod, setPayrollPeriod] = useState(() => new Date().toISOString().slice(0, 7));
  const [periodKey, setPeriodKey] = useState('');
  const [monthKey, setMonthKey] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState(() => makeBatchKey('leave_encashment'));
  const [creating, setCreating] = useState(false);

  const [batches, setBatches] = useState<Array<Omit<PayrollExportBatchRecord, 'rows'>>>([]);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [historyFilter, setHistoryFilter] = useState<'' | PayrollExportType>('');
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const [banner, setBanner] = useState<{
    variant: 'info' | 'success' | 'warning' | 'error';
    title: string;
    message: string;
  } | null>(null);

  const loadBatches = useCallback(
    async (nextCursor?: string | null) => {
      if (role !== 'admin') return;
      setLoading(true);
      try {
        const res = await fetchPayrollExportBatchesApi({
          limit: 25,
          cursor: nextCursor || undefined,
          exportType: historyFilter || undefined,
        });
        const incoming = Array.isArray(res.batches) ? res.batches : [];
        setBatches((prev) => {
          if (!nextCursor) return incoming;
          const seen = new Set(prev.map((x) => x.batchId));
          return [...prev, ...incoming.filter((x) => !seen.has(x.batchId))];
        });
        setHasMore(Boolean(res.hasMore));
        setCursor(res.nextCursor || null);
      } catch (err: any) {
        setBanner({
          variant: 'error',
          title: 'Failed to Load Payroll Export History',
          message: err?.message || 'Unable to load payroll export batches.',
        });
      } finally {
        setLoading(false);
      }
    },
    [role, historyFilter]
  );

  useEffect(() => {
    void loadBatches(null);
  }, [loadBatches]);

  if (role !== 'admin') {
    return null;
  }

  const handleCreateExport = async () => {
    if (creating) return;
    const trimmedPeriod = payrollPeriod.trim();
    if (!trimmedPeriod || trimmedPeriod.length > 40) {
      setBanner({
        variant: 'error',
        title: 'Invalid Payroll Period',
        message: 'Please enter a valid payroll period label (1–40 characters).',
      });
      return;
    }

    setCreating(true);
    setBanner(null);
    try {
      const res = await createPayrollExportBatchApi({
        exportType,
        payrollPeriod: trimmedPeriod,
            ...(exportType === 'leave_encashment' && periodKey.trim() ? { periodKey: periodKey.trim() } : {}),
            ...((exportType === 'comp_off_payout' || exportType === 'overtime_payout') && monthKey.trim()
              ? { monthKey: monthKey.trim() }
              : {}),
        idempotencyKey,
      });
      if (res.csv) {
        triggerCsvDownload(`${res.batch.batchId}.csv`, res.csv);
      }
      setBanner({
        variant: 'success',
        title: res.idempotentReplay ? 'Existing Export Batch Downloaded' : 'Payroll Export Batch Created',
        message: `Batch ${res.batch.batchId} (${res.batch.recordCount} record(s), data-only export — no payment executed).`,
      });
      setIdempotencyKey(makeBatchKey(exportType));
      await loadBatches(null);
    } catch (err: any) {
      setBanner({
        variant: 'error',
        title: 'Payroll Export Failed',
        message: err?.message || 'Unable to create payroll export batch.',
      });
    } finally {
      setCreating(false);
    }
  };

  const handleRedownload = async (batchId: string) => {
    if (downloadingId) return;
    setDownloadingId(batchId);
    try {
      const res = await fetchPayrollExportBatchDetailApi(batchId);
      if (res.csv) {
        triggerCsvDownload(`${batchId}.csv`, res.csv);
      }
    } catch (err: any) {
      setBanner({
        variant: 'error',
        title: 'Re-download Failed',
        message: err?.message || 'Unable to download export batch CSV.',
      });
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <div className="pt-6 border-t border-[#E2E8F0] space-y-4">
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div>
          <h4 className="text-sm font-extrabold text-[#0F172A]">
            Payroll Export Batches (Data-Only)
          </h4>
          <p className="text-xs text-[#64748B]">
            Export approved leave encashment proposals (days only) and Comp Off payouts to CSV. Prevents duplicate exports and performs zero payment execution.
          </p>
        </div>
      </div>

      {banner && <StateBanner variant={banner.variant} title={banner.title} message={banner.message} />}

      <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E2E8F0] grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
        <div>
          <label className="block text-[11px] font-bold text-[#0F172A] mb-1">Export Type</label>
          <select
            value={exportType}
            disabled={creating}
            onChange={(e) => {
              const next = e.target.value as PayrollExportType;
              setExportType(next);
              setIdempotencyKey(makeBatchKey(next));
            }}
            aria-label="Payroll export type"
            className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A]"
          >
            <option value="leave_encashment">Approved Leave Encashment</option>
            <option value="comp_off_payout">Approved Comp Off Payout</option>
            <option value="overtime_payout">Approved Overtime (Hours/Mins)</option>
          </select>
        </div>

        <div>
          <label className="block text-[11px] font-bold text-[#0F172A] mb-1">Payroll Period Label</label>
          <input
            type="text"
            maxLength={40}
            value={payrollPeriod}
            disabled={creating}
            onChange={(e) => setPayrollPeriod(e.target.value)}
            placeholder="e.g. 2027-01"
            aria-label="Payroll period label"
            className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs text-[#0F172A]"
          />
        </div>

        <div>
          <label className="block text-[11px] font-bold text-[#0F172A] mb-1">
            {exportType === 'leave_encashment' ? 'Cycle Period Key (Optional)' : 'Month Key (Optional)'}
          </label>
          {exportType === 'leave_encashment' ? (
            <input
              type="text"
              value={periodKey}
              disabled={creating}
              onChange={(e) => setPeriodKey(e.target.value)}
              placeholder="e.g. 2027-Q1"
              aria-label="Cycle period key filter"
              className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs text-[#0F172A]"
            />
          ) : (
            <input
              type="text"
              value={monthKey}
              disabled={creating}
              onChange={(e) => setMonthKey(e.target.value)}
              placeholder="e.g. 2026-12"
              aria-label="Comp Off month key filter"
              className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs text-[#0F172A]"
            />
          )}
        </div>

        <div>
          <label className="block text-[11px] font-bold text-[#0F172A] mb-1">Idempotency Key</label>
          <input
            type="text"
            value={idempotencyKey}
            disabled={creating}
            onChange={(e) => setIdempotencyKey(e.target.value)}
            aria-label="Export idempotency key"
            className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-mono text-[#475569]"
          />
        </div>

        <button
          type="button"
          disabled={creating}
          onClick={() => void handleCreateExport()}
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-[#0F2D52] hover:bg-[#163F73] text-white text-xs font-extrabold disabled:opacity-50"
        >
          <FileSpreadsheet className="w-3.5 h-3.5 text-[#F5C542]" />
          <span>{creating ? 'Exporting...' : 'Generate Export Batch'}</span>
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <select
            value={historyFilter}
            onChange={(e) => setHistoryFilter(e.target.value as any)}
            aria-label="Filter export batch history"
            className="px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A]"
          >
            <option value="">All Export Types</option>
            <option value="leave_encashment">Leave Encashment</option>
            <option value="comp_off_payout">Comp Off Payout</option>
            <option value="overtime_payout">Approved Overtime</option>
          </select>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadBatches(null)}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      <DataTableShell
        isLoading={loading && batches.length === 0}
        isEmpty={batches.length === 0}
        emptyTitle="No payroll export batches yet"
        emptyDescription="Generate a batch above to export approved encashment or Comp Off records."
      >
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-bold uppercase text-[#64748B]">
              <th className="py-2.5 px-3">Batch ID</th>
              <th className="py-2.5 px-3">Type &amp; Period</th>
              <th className="py-2.5 px-3">Records &amp; Totals</th>
              <th className="py-2.5 px-3">Exported By</th>
              <th className="py-2.5 px-3 text-right">CSV</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E2E8F0] text-xs">
            {batches.map((b) => (
              <tr key={b.batchId} className="hover:bg-[#F8FAFC]">
                <td className="py-2.5 px-3 font-mono font-bold text-[#0F172A]">{b.batchId}</td>
                <td className="py-2.5 px-3">
                  <StatusBadge
                    tone={
                      b.exportType === 'leave_encashment'
                        ? 'info'
                        : b.exportType === 'overtime_payout'
                          ? 'warning'
                          : 'success'
                    }
                    label={
                      b.exportType === 'leave_encashment'
                        ? 'Leave Encashment'
                        : b.exportType === 'overtime_payout'
                          ? 'Approved Overtime'
                          : 'Comp Off Payout'
                    }
                  />
                  <div className="text-[11px] text-[#64748B] mt-0.5">Period: {b.payrollPeriod}</div>
                </td>
                <td className="py-2.5 px-3 font-semibold text-[#334155]">
                  {b.recordCount} record(s)
                  {b.exportType === 'leave_encashment'
                    ? ` • ${b.totalPayableDays ?? 0}d`
                    : b.exportType === 'overtime_payout'
                      ? ` • ${b.totalApprovedOvertimeHours ?? '0.00'}h (${b.totalApprovedOvertimeMinutes ?? 0}m)`
                      : ` • INR ${((b.totalPayoutPaise ?? 0) / 100).toFixed(2)}`}
                </td>
                <td className="py-2.5 px-3 text-[11px] text-[#64748B]">
                  <div>{b.exportedBy}</div>
                  <div>{String(b.exportedAt || '').slice(0, 16).replace('T', ' ')}</div>
                </td>
                <td className="py-2.5 px-3 text-right">
                  <button
                    type="button"
                    disabled={downloadingId === b.batchId}
                    onClick={() => void handleRedownload(b.batchId)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#CBD5E1] bg-white text-[11px] font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
                  >
                    <Download className="w-3 h-3" />
                    <span>{downloadingId === b.batchId ? 'Downloading...' : 'Download CSV'}</span>
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataTableShell>

      {hasMore && (
        <div className="flex justify-center pt-1">
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadBatches(cursor)}
            className="px-4 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-bold text-[#0F2D52] hover:bg-[#F8FAFC] disabled:opacity-50"
          >
            {loading ? 'Loading...' : 'Load More Batches'}
          </button>
        </div>
      )}
    </div>
  );
};
