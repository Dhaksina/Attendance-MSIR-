import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CalendarCheck,
  CheckCircle2,
  RefreshCw,
  Search,
  ShieldCheck,
} from 'lucide-react';
import {
  getSaasLeaveGovernanceApi,
  getSaasLeaveSchedulerStatusApi,
  SaasLeaveGovernanceCompanySummary,
  SaasLeaveSchedulerSweepSummary,
} from '../../services/authApi';
import {
  DataTableShell,
  EmptyState,
  PageHeader,
  StatCard,
  StateBanner,
  StatusBadge,
  StatusTone,
} from '../ui';

const PAGE_LIMIT = 25;

function getCompanyStatusTone(status: string): StatusTone {
  switch (status) {
    case 'Active':
      return 'success';
    case 'Pending Payment':
      return 'warning';
    case 'Suspended':
    case 'Expired':
      return 'danger';
    default:
      return 'neutral';
  }
}

function getRunStatusTone(status?: string | null): StatusTone {
  switch (status) {
    case 'completed':
    case 'Completed':
      return 'success';
    case 'partial_failure':
    case 'paused_for_continuation':
    case 'running':
    case 'deferred':
    case 'Paused':
    case 'Running':
    case 'DryRun':
    case 'Partial':
    case 'RollingBack':
      return 'warning';
    case 'failed':
    case 'Failed':
    case 'Blocked_NeedsReconciliation':
      return 'danger';
    case 'RolledBack':
    default:
      return 'neutral';
  }
}

export const LeaveGovernanceTab: React.FC = () => {
  const [companies, setCompanies] = useState<SaasLeaveGovernanceCompanySummary[]>([]);
  const [schedulerSweeps, setSchedulerSweeps] = useState<SaasLeaveSchedulerSweepSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [healthFilter, setHealthFilter] = useState<'All' | 'Healthy' | 'Needs Attention'>('All');
  const requestSeqRef = useRef(0);

  const loadGovernancePage = useCallback(async (cursorArg: string | null, append: boolean) => {
    const reqSeq = ++requestSeqRef.current;
    if (append) {
      setIsLoadingMore(true);
    } else {
      setIsLoading(true);
      setIsLoadingMore(false);
    }
    setError(null);
    try {
      const [govSettled, schedSettled] = await Promise.allSettled([
        getSaasLeaveGovernanceApi({
          limit: PAGE_LIMIT,
          cursor: cursorArg,
        }),
        !append ? getSaasLeaveSchedulerStatusApi() : Promise.resolve(null),
      ]);
      if (reqSeq !== requestSeqRef.current) return;
      if (govSettled.status === 'rejected') {
        throw govSettled.reason;
      }
      const res = govSettled.value;
      const incoming = Array.isArray(res.companies) ? res.companies : [];
      setCompanies((prev) => {
        if (!append) return incoming;
        const seen = new Set(prev.map((c) => c.companyId));
        return [...prev, ...incoming.filter((c) => !seen.has(c.companyId))];
      });
      setHasMore(Boolean(res.hasMore));
      setNextCursor(res.nextCursor || null);
      if (!append && schedSettled.status === 'fulfilled' && schedSettled.value) {
        setSchedulerSweeps(Array.isArray(schedSettled.value.sweeps) ? schedSettled.value.sweeps : []);
      }
    } catch (err: any) {
      if (reqSeq !== requestSeqRef.current) return;
      setError(err?.message || 'Failed to load leave governance summary.');
    } finally {
      if (reqSeq === requestSeqRef.current) {
        setIsLoading(false);
        setIsLoadingMore(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadGovernancePage(null, false);
  }, [loadGovernancePage]);

  const handleRefresh = () => {
    setNextCursor(null);
    setHasMore(false);
    void loadGovernancePage(null, false);
  };

  const handleLoadMore = () => {
    if (!hasMore || !nextCursor || isLoading || isLoadingMore) return;
    void loadGovernancePage(nextCursor, true);
  };

  const currentPageStats = useMemo(() => {
    let activeCompanies = 0;
    let configuredPolicies = 0;
    let policyAlerts = 0;
    let creditFailures = 0;
    let migrationAttention = 0;
    let pendingSettlements = 0;

    for (const c of companies) {
      if (c.companyStatus === 'Active') {
        activeCompanies += 1;
        if (!c.policyConfigured) policyAlerts += 1;
      }
      if (c.policyConfigured) configuredPolicies += 1;
      if (
        c.latestCreditRun &&
        (c.latestCreditRun.status === 'failed' ||
          c.latestCreditRun.status === 'partial_failure' ||
          c.latestCreditRun.failedCount > 0)
      ) {
        creditFailures += 1;
      }
      if (
        c.latestMigrationRun &&
        (c.latestMigrationRun.status === 'Blocked_NeedsReconciliation' ||
          c.latestMigrationRun.status === 'Failed' ||
          c.latestMigrationRun.status === 'Partial' ||
          c.latestMigrationRun.status === 'RollingBack' ||
          c.latestMigrationRun.blockedCount > 0)
      ) {
        migrationAttention += 1;
      }
      pendingSettlements +=
        Number(c.settlementCounts?.pendingAdmin || 0) +
        Number(c.settlementCounts?.postponedPendingLeave || 0);
    }

    return {
      activeCompanies,
      configuredPolicies,
      policyAlerts,
      creditFailures,
      migrationAttention,
      pendingSettlements,
    };
  }, [companies]);

  const filteredCompanies = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return companies.filter((c) => {
      if (healthFilter !== 'All' && c.healthStatus !== healthFilter) return false;
      if (!q) return true;
      return (
        c.companyName.toLowerCase().includes(q) ||
        c.companyId.toLowerCase().includes(q)
      );
    });
  }, [companies, searchQuery, healthFilter]);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Leave Governance"
        subtitle="Read-only cross-tenant policy configuration, scheduler health, cutover status, and aggregate settlement counts."
        actions={
          <button
            type="button"
            onClick={handleRefresh}
            disabled={isLoading}
            className="min-h-[40px] px-4 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A] hover:bg-[#F8FAFC] inline-flex items-center gap-2 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        }
      />

      <StateBanner
        variant="info"
        message={`Read-only governance view. KPI counts reflect the ${companies.length} currently loaded companies on this page/cursor view, not unpaginated platform-wide totals. No employee PII, balances, or mutation controls are exposed.`}
      />

      {error && (
        <StateBanner
          variant="error"
          title="Unable to load leave governance"
          message={error}
          action={
            <button
              type="button"
              onClick={handleRefresh}
              className="px-3 py-1.5 rounded-[8px] bg-white border border-red-300 text-xs font-bold text-red-700 hover:bg-red-50"
            >
              Retry
            </button>
          }
        />
      )}

      {/* Six Current-Page KPIs */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-[#5B6B7F]">
          <span>Current Page Summary ({companies.length} loaded)</span>
          {hasMore && <span>More companies available via Load More</span>}
        </div>
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
          <StatCard
            label="Active Companies"
            value={currentPageStats.activeCompanies}
            meta="Current page"
            icon={<Building2 className="w-4 h-4" />}
            tone="info"
          />
          <StatCard
            label="Configured Policies"
            value={currentPageStats.configuredPolicies}
            meta="Current page"
            icon={<ShieldCheck className="w-4 h-4" />}
            tone="success"
          />
          <StatCard
            label="Policy Alerts"
            value={currentPageStats.policyAlerts}
            meta="Missing policy (page)"
            icon={<AlertTriangle className="w-4 h-4" />}
            tone={currentPageStats.policyAlerts > 0 ? 'warning' : 'neutral'}
          />
          <StatCard
            label="Credit Scheduler Failures"
            value={currentPageStats.creditFailures}
            meta="Failed/partial (page)"
            icon={<RefreshCw className="w-4 h-4" />}
            tone={currentPageStats.creditFailures > 0 ? 'danger' : 'neutral'}
          />
          <StatCard
            label="Migration Attention"
            value={currentPageStats.migrationAttention}
            meta="Blocked/failed (page)"
            icon={<CalendarCheck className="w-4 h-4" />}
            tone={currentPageStats.migrationAttention > 0 ? 'warning' : 'neutral'}
          />
          <StatCard
            label="Pending Settlements"
            value={currentPageStats.pendingSettlements}
            meta="Aggregate count (page)"
            icon={<CheckCircle2 className="w-4 h-4" />}
            tone={currentPageStats.pendingSettlements > 0 ? 'info' : 'neutral'}
          />
        </div>
      </div>

      {/* Filters Toolbar */}
      <div className="bg-white rounded-[12px] border border-[#E2E8F0] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            aria-label="Search loaded companies by name or ID"
            placeholder="Search loaded companies by name or ID..."
            className="w-full pl-9 pr-3 py-2 rounded-[8px] border border-[#CBD5E1] text-xs text-[#0F172A] focus:outline-none focus:border-[#0F2D52]"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(['All', 'Healthy', 'Needs Attention'] as const).map((hf) => (
            <button
              key={hf}
              type="button"
              onClick={() => setHealthFilter(hf)}
              className={`px-3 py-1.5 rounded-[8px] text-xs font-semibold border transition-colors ${
                healthFilter === hf
                  ? 'bg-[#0F2D52] text-white border-[#0F2D52]'
                  : 'bg-white text-[#475569] border-[#CBD5E1] hover:bg-[#F8FAFC]'
              }`}
            >
              {hf}
            </button>
          ))}
        </div>
      </div>

      {isLoading && companies.length === 0 ? (
        <div className="bg-white rounded-[12px] border border-[#E2E8F0] p-10 text-center text-xs font-semibold text-[#5B6B7F]">
          Loading leave governance summaries...
        </div>
      ) : filteredCompanies.length === 0 ? (
        <EmptyState
          title="No matching companies"
          description={
            companies.length === 0
              ? 'No tenant leave governance records were returned.'
              : 'Adjust your company search or health filter.'
          }
        />
      ) : (
        <>
          {/* Desktop Governance Table */}
          <div className="hidden md:block">
            <DataTableShell
              title="Tenant Leave Governance"
              subtitle={`Showing ${filteredCompanies.length} of ${companies.length} loaded companies`}
            >
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#F8FAFC] border-b border-[#E2E8F0] text-[11px] font-bold uppercase tracking-wider text-[#5B6B7F]">
                    <tr>
                      <th className="py-3 px-3 xl:px-4">Company</th>
                      <th className="py-3 px-3 xl:px-4">Policy & Version</th>
                      <th className="py-3 px-3 xl:px-4">Categories</th>
                      <th className="py-3 px-3 xl:px-4">Latest Credit Run</th>
                      <th className="py-3 px-3 xl:px-4">Migration</th>
                      <th className="py-3 px-3 xl:px-4">Settlements</th>
                      <th className="py-3 px-3 xl:px-4">Health</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E8F0]">
                    {filteredCompanies.map((c) => (
                      <tr key={c.companyId} className="hover:bg-[#F8FAFC]">
                        <td className="py-3.5 px-3 xl:px-4 align-top">
                          <div className="font-bold text-[#0F172A]">{c.companyName}</div>
                          <div className="text-[11px] font-mono text-[#64748B]">{c.companyId}</div>
                          <div className="mt-1">
                            <StatusBadge label={c.companyStatus} tone={getCompanyStatusTone(c.companyStatus)} />
                          </div>
                        </td>
                        <td className="py-3.5 px-3 xl:px-4 align-top space-y-1">
                          <div>
                            <StatusBadge
                              label={c.policyConfigured ? 'Configured' : 'Missing'}
                              tone={c.policyConfigured ? 'success' : 'warning'}
                            />
                          </div>
                          {c.activeVersionId && (
                            <div className="text-[11px] font-mono text-[#334155]">
                              Ver: {c.activeVersionId}
                            </div>
                          )}
                          <div className="text-[11px] text-[#5B6B7F]">
                            Eff: {c.effectiveFrom || '—'} • Year: {c.leaveYearType || '—'}
                          </div>
                        </td>
                        <td className="py-3.5 px-3 xl:px-4 align-top">
                          {c.enabledCategories.length === 0 ? (
                            <span className="text-[#64748B]">None</span>
                          ) : (
                            <div className="flex flex-wrap gap-1 max-w-[140px]">
                              {c.enabledCategories.map((cat) => (
                                <span
                                  key={cat.code}
                                  className="px-2 py-0.5 rounded bg-[#EAF2FB] text-[#123B66] font-mono font-bold text-[10px]"
                                  title={cat.name}
                                >
                                  {cat.code}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 px-3 xl:px-4 align-top space-y-1">
                          {c.latestCreditRun ? (
                            <>
                              <StatusBadge
                                label={c.latestCreditRun.status}
                                tone={getRunStatusTone(c.latestCreditRun.status)}
                              />
                              <div className="text-[11px] text-[#475569]">
                                {c.latestCreditRun.periodKey || '—'}
                              </div>
                              <div className="text-[11px] text-[#64748B]">
                                Credited {c.latestCreditRun.creditedCount} • Failed {c.latestCreditRun.failedCount}
                              </div>
                            </>
                          ) : (
                            <span className="text-[#64748B]">No runs</span>
                          )}
                        </td>
                        <td className="py-3.5 px-3 xl:px-4 align-top space-y-1">
                          {c.latestMigrationRun ? (
                            <>
                              <div className="flex flex-wrap items-center gap-1">
                                <StatusBadge
                                  label={c.latestMigrationRun.status}
                                  tone={getRunStatusTone(c.latestMigrationRun.status)}
                                />
                                {c.latestMigrationRun.status === 'DryRun' && (
                                  <span className="text-[10px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded">
                                    Dry-Run Only
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-[#475569]">
                                Eff: {c.latestMigrationRun.effectiveFrom || '—'}
                              </div>
                              <div className="text-[11px] text-[#64748B]">
                                Proc {c.latestMigrationRun.processedCount} • Skip {c.latestMigrationRun.skippedCount} • Blk {c.latestMigrationRun.blockedCount}
                              </div>
                            </>
                          ) : (
                            <span className="text-[#64748B]">Not started</span>
                          )}
                        </td>
                        <td className="py-3.5 px-3 xl:px-4 align-top text-[11px] text-[#334155] space-y-0.5 whitespace-nowrap">
                          <div>Pending: <strong>{c.settlementCounts.pendingAdmin}</strong></div>
                          <div>Postponed: <strong>{c.settlementCounts.postponedPendingLeave}</strong></div>
                          <div>Approved: <strong>{c.settlementCounts.approved}</strong></div>
                        </td>
                        <td className="py-3.5 px-3 xl:px-4 align-top space-y-1 min-w-[140px]">
                          <StatusBadge
                            label={c.healthStatus}
                            tone={c.healthStatus === 'Healthy' ? 'success' : 'warning'}
                          />
                          {c.healthIssues.length > 0 && (
                            <ul className="text-[11px] text-amber-800 space-y-0.5 max-w-[170px]">
                              {c.healthIssues.map((issue, idx) => (
                                <li key={idx}>• {issue}</li>
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </DataTableShell>
          </div>

          {/* Mobile Compact Cards */}
          <div className="md:hidden space-y-3">
            {filteredCompanies.map((c) => (
              <div
                key={c.companyId}
                className="bg-white rounded-[12px] border border-[#E2E8F0] p-4 space-y-3 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-bold text-[#0F172A] text-sm">{c.companyName}</div>
                    <div className="text-[11px] font-mono text-[#64748B]">{c.companyId}</div>
                  </div>
                  <StatusBadge
                    label={c.healthStatus}
                    tone={c.healthStatus === 'Healthy' ? 'success' : 'warning'}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <StatusBadge label={c.companyStatus} tone={getCompanyStatusTone(c.companyStatus)} />
                  <StatusBadge
                    label={c.policyConfigured ? `Policy ${c.activeVersionId || 'Configured'}` : 'Policy Missing'}
                    tone={c.policyConfigured ? 'success' : 'warning'}
                  />
                </div>
                <div className="grid grid-cols-2 gap-2 text-[11px] bg-[#F8FAFC] p-2.5 rounded-[8px] border border-[#E2E8F0]">
                  <div>
                    <span className="text-[#64748B] block">Effective / Year</span>
                    <span className="font-semibold text-[#0F172A]">
                      {c.effectiveFrom || '—'} • {c.leaveYearType || '—'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[#64748B] block">Categories</span>
                    <span className="font-mono font-bold text-[#123B66]">
                      {c.enabledCategories.map((cat) => cat.code).join(', ') || 'None'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[#64748B] block">Credit Run</span>
                    <span className="font-semibold text-[#0F172A]">
                      {c.latestCreditRun ? `${c.latestCreditRun.status} (${c.latestCreditRun.failedCount} fail)` : 'No runs'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[#64748B] block">Migration / Settle</span>
                    <span className="font-semibold text-[#0F172A]">
                      {c.latestMigrationRun?.status || 'Not started'} (Blk {c.latestMigrationRun?.blockedCount ?? 0} / Skip {c.latestMigrationRun?.skippedCount ?? 0}) • P:{c.settlementCounts.pendingAdmin}
                    </span>
                  </div>
                </div>
                {c.healthIssues.length > 0 && (
                  <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-[8px] p-2">
                    {c.healthIssues.join(' • ')}
                  </div>
                )}
              </div>
            ))}
          </div>
        </>
      )}

      {/* Global Leave Credit Scheduler Sweeps (Aggregate & PII-free) */}
      {schedulerSweeps.length > 0 && (
        <DataTableShell
          title="Global Leave Credit Scheduler Sweeps"
          subtitle="Read-only aggregate cron sweep telemetry (zero tenant or employee PII)"
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F8FAFC] border-b border-[#E2E8F0] text-[11px] font-bold uppercase tracking-wider text-[#5B6B7F]">
                <tr>
                  <th className="py-2.5 px-3">Sweep Date</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3">Companies Processed</th>
                  <th className="py-2.5 px-3">Paused / Locked / Failed</th>
                  <th className="py-2.5 px-3">Deferral / Note</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {schedulerSweeps.map((sw) => (
                  <tr key={sw.sweepKey} className="hover:bg-[#F8FAFC]">
                    <td className="py-2.5 px-3 font-mono font-semibold text-[#0F172A]">{sw.sweepKey}</td>
                    <td className="py-2.5 px-3">
                      <StatusBadge label={sw.status} tone={getRunStatusTone(sw.status)} />
                    </td>
                    <td className="py-2.5 px-3 text-[#334155]">{sw.processedCompaniesTotal}</td>
                    <td className="py-2.5 px-3 text-[#475569]">
                      Paused {sw.pausedCount} • Locked {sw.lockedCount} • Failed {sw.failedCount}
                    </td>
                    <td className="py-2.5 px-3 text-[#64748B]">
                      {sw.deferredReason || sw.lastError || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </DataTableShell>
      )}

      {/* Cursor Pagination */}
      {hasMore && (
        <div className="flex items-center justify-center pt-2">
          <button
            type="button"
            onClick={handleLoadMore}
            disabled={isLoading || isLoadingMore}
            className="min-h-[40px] px-5 py-2 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73] disabled:opacity-50"
          >
            {isLoadingMore ? 'Loading More...' : 'Load More Companies'}
          </button>
        </div>
      )}
    </div>
  );
};
