import React, { useEffect, useMemo, useState } from 'react';
import {
  Receipt,
  ShieldCheck,
  CalendarClock,
  MapPin,
  Sliders,
  CheckCircle2,
  Lock,
  Plus,
  Edit2,
  Eye,
  AlertTriangle,
  History,
  Sparkles,
  CreditCard,
  Filter,
  Download,
  FileSpreadsheet,
  RotateCcw,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useClaims } from '../context/ClaimsContext';
import { useAttendance } from '../context/AttendanceContext';
import { getAssignedEmployeesForManager } from '../utils/managerScope';
import { formatPaiseAsINR, sumPaise, toPaise } from '../utils/claimsCurrency';
import {
  getClaimTotalsPaise,
  getClaimsSettingsPaise,
  getPaymentAmountPaise,
  getSiteAllowancePaise,
} from '../utils/claimsMoneyHelpers';
import { ClaimStatus, ExpenseCategoryKey, MonthlyClaim } from '../types/claims';
import { PageId } from '../types';
import { ClaimBuilderModal } from '../components/claims/ClaimBuilderModal';
import { ClaimReviewAndHistoryModal } from '../components/claims/ClaimReviewAndHistoryModal';
import { AdvanceManagementSection } from '../components/claims/AdvanceManagementSection';
import { ClaimPaymentModal } from '../components/claims/ClaimPaymentModal';
import {
  CLAIMS_REPORT_CATALOG,
  ClaimsFilterCriteria,
  ClaimsReportType,
  computeClaimsDashboardKpis,
  DEFAULT_CLAIMS_FILTERS,
  downloadClaimsExcelReport,
  filterScopedClaimsData,
  PaymentFilterStatus,
  scopeClaimsDataByRole,
} from '../utils/claimsReports';
import { getIstNowParts } from '../utils/dateUtils';

interface ClaimsPortalPageProps {
  portalMode: 'employee' | 'manager' | 'admin';
  onNavigate: (page: PageId) => void;
}

const getStatusBadgeClasses = (status: ClaimStatus): string => {
  switch (status) {
    case 'Approved':
    case 'Paid':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'Partially Approved':
    case 'Awaiting Payment':
    case 'Partially Paid':
      return 'bg-blue-50 text-[#123B66] border-blue-200';
    case 'Submitted':
    case 'Manager Approved':
    case 'Pending Admin Review':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    case 'Returned':
      return 'bg-orange-50 text-orange-800 border-orange-200';
    case 'Rejected':
      return 'bg-red-50 text-red-700 border-red-200';
    default:
      return 'bg-slate-100 text-[#667085] border-[#E4EAF1]';
  }
};

export const ClaimsPortalPage: React.FC<ClaimsPortalPageProps> = ({ portalMode, onNavigate }) => {
  const { user, role } = useAuth();
  const { employees } = useAttendance();
  const {
    companyId,
    entitlement,
    isLoadingClaims,
    claimsSettings,
    claims,
    advances,
    payments,
    siteAllowanceRuns,
    moneyIntegrityWarnings,
    generateMonthlySiteAllowance,
    claimsLoadError,
    ensureHistoricalFinancialsForMonth,
    retryHistoricalFinancials,
    isLoadingHistoricalFinancials,
    historicalFinancialsError,
    isHistoricalFinancialsReady,
  } = useClaims();

  const [isBuilderOpen, setIsBuilderOpen] = useState(false);
  const [selectedClaim, setSelectedClaim] = useState<MonthlyClaim | null>(null);
  const [reviewModalClaim, setReviewModalClaim] = useState<{
    claim: MonthlyClaim;
    tab: 'review' | 'history';
  } | null>(null);
  const [paymentModalClaim, setPaymentModalClaim] = useState<MonthlyClaim | null>(null);

  const [filters, setFilters] = useState<ClaimsFilterCriteria>(DEFAULT_CLAIMS_FILTERS);
  const [selectedReport, setSelectedReport] = useState<ClaimsReportType>('monthly_expense_summary');
  const [exportBanner, setExportBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    void ensureHistoricalFinancialsForMonth(filters.monthKey);
  }, [filters.monthKey, ensureHistoricalFinancialsForMonth]);

  const blockHistoricalClaimsExport =
    isLoadingHistoricalFinancials || Boolean(historicalFinancialsError) || !isHistoricalFinancialsReady;

  const [saMonth, setSaMonth] = useState(() => {
    const ist = getIstNowParts();
    return `${ist.year}-${String(ist.month).padStart(2, '0')}`;
  });
  const [saEmployeeId, setSaEmployeeId] = useState<string>('');
  const [isGeneratingSa, setIsGeneratingSa] = useState(false);
  const [saBanner, setSaBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const currentEmpId = user?.employeeId || '';
  const assignedTeam = useMemo(
    () => getAssignedEmployeesForManager(employees, currentEmpId),
    [employees, currentEmpId]
  );
  const assignedIds = useMemo(
    () => new Set(assignedTeam.map((e) => e.employeeId.toLowerCase())),
    [assignedTeam]
  );

  // 1. Strict role-based scoping first (Admin company-wide, Manager assigned-only, Employee self-only)
  const roleScoped = useMemo(
    () =>
      scopeClaimsDataByRole({
        portalMode,
        currentEmpId,
        assignedEmployeeIds: assignedIds,
        claims,
        advances,
        payments,
        siteAllowanceRuns,
      }),
    [portalMode, currentEmpId, assignedIds, claims, advances, payments, siteAllowanceRuns]
  );

  // 2. Apply interactive filters strictly inside role boundary
  const filteredData = useMemo(
    () => filterScopedClaimsData(roleScoped, filters),
    [roleScoped, filters]
  );

  const scopedClaims = useMemo(
    () => [...filteredData.claims].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')),
    [filteredData.claims]
  );

  const scopedPayments = useMemo(
    () => [...filteredData.payments].sort((a, b) => (b.paymentDate || '').localeCompare(a.paymentDate || '')),
    [filteredData.payments]
  );

  const kpis = useMemo(() => computeClaimsDashboardKpis(filteredData), [filteredData]);

  const filterableEmployees = useMemo(() => {
    if (portalMode === 'admin') return employees;
    if (portalMode === 'manager') return assignedTeam;
    return employees.filter((e) => e.employeeId.toLowerCase() === currentEmpId.toLowerCase());
  }, [portalMode, employees, assignedTeam, currentEmpId]);

  const mySiteAllowance = claimsSettings.employeeSiteAllowance[currentEmpId];
  const enabledCategories = claimsSettings.categories.filter((c) => c.enabled);

  const myDesignationCap = claimsSettings.designationCaps.find(
    (d) => d.designation.toLowerCase() === (user?.designation || '').toLowerCase()
  );

  const [activeClaimMonth] = useState(() => {
    const ist = getIstNowParts();
    return `${ist.year}-${String(ist.month).padStart(2, '0')}`;
  });

  const deadlineLabel = useMemo(() => {
    const [yStr, mStr] = activeClaimMonth.split('-');
    const year = parseInt(yStr, 10);
    const month = parseInt(mStr, 10); // 1-12
    const nextUtc = new Date(Date.UTC(year, month, claimsSettings.submissionDeadlineDay));
    return nextUtc.toLocaleDateString('en-IN', {
      timeZone: 'UTC',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }, [activeClaimMonth, claimsSettings.submissionDeadlineDay]);

  const currentMonthClaim = useMemo(
    () =>
      roleScoped.claims.find(
        (c) =>
          c.employeeId.toLowerCase() === currentEmpId.toLowerCase() &&
          c.claimMonthKey === activeClaimMonth
      ) || null,
    [roleScoped.claims, currentEmpId, activeClaimMonth]
  );

  const handleExportReport = (reportType: ClaimsReportType = selectedReport) => {
    if (blockHistoricalClaimsExport) return;
    setExportBanner(null);
    try {
      const filename = downloadClaimsExcelReport({
        reportType,
        data: filteredData,
        companyName: entitlement.companyName || companyId,
        portalMode,
        filters,
        settings: claimsSettings,
      });
      setExportBanner({
        type: 'ok',
        text: `Downloaded genuine Excel workbook "${filename}".`,
      });
    } catch (err: any) {
      setExportBanner({
        type: 'err',
        text: err?.message || 'Failed to generate Excel report.',
      });
    }
  };

  if (!entitlement.claimsEnabled) {
    return (
      <div className="bg-white rounded-3xl p-8 border border-[#E4EAF1] shadow-soft-xs text-center space-y-3">
        <div className="w-12 h-12 rounded-2xl bg-slate-100 text-[#667085] flex items-center justify-center mx-auto">
          <Lock className="w-6 h-6" />
        </div>
        <h3 className="text-lg font-extrabold text-[#172033]">
          Claims & Reimbursement Module Disabled
        </h3>
        <p className="text-xs text-[#667085] max-w-md mx-auto">
          Your company is currently on the <strong>HRMS Standard</strong> package. Contact HR Administrator to enable the <strong>HRMS + Claims</strong> add-on.
        </p>
      </div>
    );
  }

  const handleOpenNewClaim = () => {
    // Only preload currentMonthClaim when it is still editable (Draft / Returned);
    // otherwise open a fresh builder so the user can choose another month cleanly.
    if (currentMonthClaim && (currentMonthClaim.status === 'Draft' || currentMonthClaim.status === 'Returned')) {
      setSelectedClaim(currentMonthClaim);
    } else {
      setSelectedClaim(null);
    }
    setIsBuilderOpen(true);
  };

  const handleOpenClaim = (claim: MonthlyClaim) => {
    const canEditOwn =
      portalMode === 'employee' && (claim.status === 'Draft' || claim.status === 'Returned');
    if (canEditOwn) {
      setSelectedClaim(claim);
      setIsBuilderOpen(true);
    } else {
      setReviewModalClaim({ claim, tab: 'review' });
    }
  };

  const handleGenerateSiteAllowance = async () => {
    const targetEmpId =
      saEmployeeId ||
      employees.find((e) => claimsSettings.employeeSiteAllowance[e.employeeId]?.enabled)?.employeeId ||
      employees[0]?.employeeId ||
      '';
    if (!targetEmpId) {
      setSaBanner({ type: 'err', text: 'Select an employee first.' });
      return;
    }
    setSaBanner(null);
    setIsGeneratingSa(true);
    try {
      const res = await generateMonthlySiteAllowance({
        employeeId: targetEmpId,
        claimMonthKey: saMonth,
      });
      const sa = res.claim.siteAllowance;
      const saP = getSiteAllowancePaise(sa);
      setSaBanner({
        type: 'ok',
        text: `Generated Site Allowance for ${res.claim.employeeName} (${saMonth}): ${sa?.eligiblePresentDays || 0
          } approved onsite day(s) × ${formatPaiseAsINR(saP.dailyRatePaise || 5000)} = ${formatPaiseAsINR(
            saP.generatedPaise
          )}.`,
      });
    } catch (err: any) {
      setSaBanner({ type: 'err', text: err?.message || 'Site allowance generation failed.' });
    } finally {
      setIsGeneratingSa(false);
    }
  };

  return (
    <div className="space-y-6 sm:space-y-8 animate-fade-in pb-12">
      {/* Header Banner */}
      <div className="bg-white rounded-3xl p-6 sm:p-7 border border-[#E4EAF1] shadow-soft-xs flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-bold uppercase tracking-wider text-white bg-[#123B66] px-2.5 py-0.5 rounded-full flex items-center gap-1">
              <Receipt className="w-3.5 h-3.5 text-[#F5C542]" />
              {portalMode === 'admin'
                ? 'Admin Claims Hub'
                : portalMode === 'manager'
                  ? 'Manager Team Claims'
                  : 'Employee Claims & Advances'}
            </span>
            <span className="text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-full">
              {entitlement.packageType} • {companyId}
            </span>
          </div>

          <h2 className="text-2xl sm:text-3xl font-extrabold text-[#172033] tracking-tight mt-2">
            {portalMode === 'admin'
              ? 'Claims, Advances & Reimbursements'
              : portalMode === 'manager'
                ? 'Team Expense Claim Approvals'
                : 'My Monthly Expense Claims & Advances'}
          </h2>
          <p className="text-xs sm:text-sm text-[#667085] mt-1 max-w-2xl">
            {portalMode === 'admin'
              ? 'Company-wide claims review, site-wise advance ledgers, automatic site allowance, payments, and Excel reporting.'
              : portalMode === 'manager'
                ? `Review, approve, reject, or return monthly expense claims for your ${assignedTeam.length} assigned team member(s).`
                : 'Submit consolidated monthly customer/site visit claims, upload bills/tickets, track manager/admin comments, and monitor advances.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {portalMode === 'employee' && (
            <button
              type="button"
              onClick={handleOpenNewClaim}
              className="px-5 py-3 rounded-2xl font-extrabold text-xs sm:text-sm text-white bg-[#123B66] hover:bg-[#194c80] shadow-soft-md transition-colors flex items-center gap-2"
            >
              <Plus className="w-4 h-4 text-[#F5C542]" />
              <span>
                {currentMonthClaim
                  ? currentMonthClaim.status === 'Draft'
                    ? `Continue ${activeClaimMonth} Draft`
                    : currentMonthClaim.status === 'Returned'
                      ? `Fix & Resubmit ${activeClaimMonth}`
                      : `Apply Claim (New Month)`
                  : `Apply Monthly Claim`}
              </span>
            </button>
          )}

          {role === 'admin' && (
            <button
              type="button"
              onClick={() => onNavigate('claims-settings')}
              className="px-4 py-2.5 rounded-xl font-bold text-xs text-white bg-[#123B66] hover:bg-[#1a4a7f] shadow-soft-xs transition-colors flex items-center gap-1.5"
            >
              <Sliders className="w-4 h-4 text-[#F5C542]" />
              <span>Claims Settings & Rules</span>
            </button>
          )}

          {portalMode === 'manager' && (
            <button
              type="button"
              onClick={() => onNavigate('claims')}
              className="px-4 py-2.5 rounded-xl font-bold text-xs text-white bg-[#123B66] hover:bg-[#194c80] shadow-soft-xs transition-colors flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4 text-[#F5C542]" />
              <span>Apply / View My Own Claims</span>
            </button>
          )}
        </div>
      </div>

      {moneyIntegrityWarnings.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 text-xs text-amber-900 space-y-1">
          <div className="flex items-center gap-2 font-extrabold">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              Financial Precision Notice ({moneyIntegrityWarnings.length} record{moneyIntegrityWarnings.length === 1 ? '' : 's'}): Displaying authoritative paise values without modifying stored records.
            </span>
          </div>
          <ul className="list-disc pl-6 space-y-0.5 text-[11px] font-medium">
            {moneyIntegrityWarnings.slice(0, 3).map((warn, idx) => (
              <li key={idx}>{warn}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Role-Based Dashboard KPIs (Derived strictly from scoped live Firestore records) */}
      {isLoadingClaims && roleScoped.claims.length === 0 ? (
        <div className="bg-white rounded-3xl p-8 border border-[#E4EAF1] shadow-soft-xs text-center text-xs font-semibold text-[#667085]">
          Loading Claims, Advances & Payment Ledgers from Firestore...
        </div>
      ) : portalMode === 'admin' ? (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Total Submitted Claims</span>
            <p className="text-2xl font-extrabold text-[#172033] mt-1.5 font-mono">{kpis.totalSubmittedCount}</p>
            <span className="text-[11px] text-[#667085] mt-0.5 block">
              Claimed: {formatPaiseAsINR(toPaise(kpis.totalClaimedAmount))}
            </span>
          </div>
          <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Approval Queue</span>
            <p className="text-2xl font-extrabold text-amber-700 mt-1.5 font-mono">
              {kpis.pendingManagerCount} / {kpis.pendingAdminCount}
            </p>
            <span className="text-[11px] text-amber-800 font-semibold mt-0.5 block">
              Pending Mgr / Pending Admin
            </span>
          </div>
          <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Approved & Payable</span>
            <p className="text-xl font-extrabold text-[#123B66] mt-1.5 font-mono">
              {formatPaiseAsINR(toPaise(kpis.approvedAmount))}
            </p>
            <span className="text-[11px] text-[#667085] mt-0.5 block">
              Paid: <strong className="text-emerald-700">{formatPaiseAsINR(toPaise(kpis.paidAmount))}</strong> • Due:{' '}
              <strong className="text-amber-700">{formatPaiseAsINR(toPaise(kpis.outstandingPaymentAmount))}</strong>
            </span>
          </div>
          <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Advances & Site Allowance</span>
            <p className="text-xl font-extrabold text-indigo-700 mt-1.5 font-mono">
              {formatPaiseAsINR(toPaise(kpis.advanceBalanceTotal))}
            </p>
            <span className="text-[11px] text-emerald-700 font-semibold mt-0.5 block">
              Site Allowance: {formatPaiseAsINR(toPaise(kpis.siteAllowanceTotal))} ({kpis.siteAllowanceDaysCount}d)
              {kpis.advanceShortfallTotal > 0 && (
                <span className="text-rose-700"> • Shortfall: {formatPaiseAsINR(toPaise(kpis.advanceShortfallTotal))}</span>
              )}
            </span>
          </div>
        </div>
      ) : portalMode === 'manager' ? (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Assigned Team Claims</span>
            <p className="text-2xl font-extrabold text-[#172033] mt-1.5 font-mono">{kpis.totalClaimsCount}</p>
            <span className="text-[11px] text-[#667085] mt-0.5 block">{assignedTeam.length} direct report(s)</span>
          </div>
          <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Pending Your Review</span>
            <p className="text-2xl font-extrabold text-amber-700 mt-1.5 font-mono">{kpis.pendingManagerCount}</p>
            <span className="text-[11px] text-amber-800 font-semibold mt-0.5 block">Submitted queue</span>
          </div>
          <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Approved / Returned</span>
            <p className="text-2xl font-extrabold text-emerald-700 mt-1.5 font-mono">
              {kpis.approvedClaimsCount} / <span className="text-orange-700">{kpis.returnedClaimsCount}</span>
            </p>
            <span className="text-[11px] text-[#667085] mt-0.5 block">Approved vs Returned</span>
          </div>
          <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Team Expense Summary</span>
            <p className="text-xl font-extrabold text-[#123B66] mt-1.5 font-mono">
              {formatPaiseAsINR(toPaise(kpis.totalClaimedAmount))}
            </p>
            <span className="text-[11px] text-emerald-700 font-semibold mt-0.5 block">
              Approved: {formatPaiseAsINR(toPaise(kpis.approvedAmount))}
            </span>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
            <span className="text-[11px] font-bold text-[#667085] uppercase">My Claims</span>
            <p className="text-2xl font-extrabold text-[#172033] mt-1.5 font-mono">{kpis.totalClaimsCount}</p>
            <span className="text-[11px] text-[#667085] mt-0.5 block">
              Pending Review: {formatPaiseAsINR(toPaise(kpis.pendingAmount))}
            </span>
          </div>
          <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Approved Amount</span>
            <p className="text-xl font-extrabold text-emerald-700 mt-1.5 font-mono">
              {formatPaiseAsINR(toPaise(kpis.approvedAmount))}
            </p>
            <span className="text-[11px] text-[#667085] mt-0.5 block">
              Paid: <strong className="text-emerald-700">{formatPaiseAsINR(toPaise(kpis.paidAmount))}</strong>
            </span>
          </div>
          <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Outstanding & Advances</span>
            <p className="text-xl font-extrabold text-[#123B66] mt-1.5 font-mono">
              {formatPaiseAsINR(toPaise(kpis.outstandingPaymentAmount))}
            </p>
            <span className="text-[11px] text-indigo-700 font-semibold mt-0.5 block">
              Active Advances: {formatPaiseAsINR(toPaise(kpis.advanceBalanceTotal))}
              {kpis.advanceShortfallTotal > 0 && (
                <span className="text-rose-700"> • Shortfall: {formatPaiseAsINR(toPaise(kpis.advanceShortfallTotal))}</span>
              )}
            </span>
          </div>
          <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
            <span className="text-[11px] font-bold text-[#667085] uppercase">My Site Allowance</span>
            <p className="text-xl font-extrabold text-[#172033] mt-1.5 font-mono">
              {kpis.siteAllowanceTotal > 0
                ? formatPaiseAsINR(toPaise(kpis.siteAllowanceTotal))
                : mySiteAllowance?.enabled
                  ? `${formatPaiseAsINR(toPaise(mySiteAllowance.dailyRate))}/d`
                  : 'Not Enabled'}
            </p>
            <span className="text-[11px] text-[#667085] mt-0.5 block">
              {kpis.siteAllowanceDaysCount > 0
                ? `${kpis.siteAllowanceDaysCount} approved onsite day(s)`
                : mySiteAllowance?.enabled
                  ? 'Per approved onsite day'
                  : 'Configured by Admin'}
            </span>
          </div>
        </div>
      )}

      {/* Role-Scoped Filters & 7 Genuine Excel (.xlsx) Reports Bar */}
      {(claimsLoadError || isLoadingHistoricalFinancials || historicalFinancialsError) && (
        <div className="space-y-2">
          {isLoadingHistoricalFinancials && (
            <div className="p-3.5 rounded-2xl bg-blue-50 border border-blue-200 text-xs font-semibold text-blue-800">
              Loading historical claims, advances, payments, and site allowance runs for {filters.monthKey}...
            </div>
          )}
          {(historicalFinancialsError || claimsLoadError) && (
            <div className="p-3.5 rounded-2xl bg-red-50 border border-red-200 flex items-center justify-between gap-3">
              <span className="text-xs font-semibold text-red-800">
                {historicalFinancialsError || claimsLoadError}
              </span>
              <button
                type="button"
                onClick={() => void retryHistoricalFinancials()}
                className="px-3 py-1.5 rounded-xl bg-red-600 text-white text-xs font-bold hover:bg-red-700"
              >
                Retry
              </button>
            </div>
          )}
        </div>
      )}
      <div className="bg-white rounded-3xl p-5 sm:p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#E4EAF1]">
          <div className="flex items-center gap-2">
            <Filter className="w-4 h-4 text-[#3D78C5]" />
            <h3 className="font-extrabold text-[#172033] text-sm sm:text-base">
              Claims Filters & Excel Report Exports (.xlsx)
            </h3>
          </div>
          <button
            type="button"
            onClick={() => setFilters(DEFAULT_CLAIMS_FILTERS)}
            className="px-3 py-1.5 rounded-xl text-xs font-bold text-[#667085] hover:text-[#123B66] bg-[#F8FAFC] border border-[#E4EAF1] inline-flex items-center gap-1"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset Filters</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div>
            <label className="font-bold text-[#172033] block mb-1">Month</label>
            <input
              type="month"
              value={filters.monthKey}
              onChange={(e) => setFilters((p) => ({ ...p, monthKey: e.target.value }))}
              className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-mono"
            />
          </div>
          <div>
            <label className="font-bold text-[#172033] block mb-1">From Date (IST)</label>
            <input
              type="date"
              value={filters.fromDate}
              onChange={(e) => setFilters((p) => ({ ...p, fromDate: e.target.value }))}
              className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-mono"
            />
          </div>
          <div>
            <label className="font-bold text-[#172033] block mb-1">To Date (IST)</label>
            <input
              type="date"
              value={filters.toDate}
              onChange={(e) => setFilters((p) => ({ ...p, toDate: e.target.value }))}
              className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-mono"
            />
          </div>
          {portalMode !== 'employee' ? (
            <div>
              <label className="font-bold text-[#172033] block mb-1">Employee</label>
              <select
                value={filters.employeeId}
                onChange={(e) => setFilters((p) => ({ ...p, employeeId: e.target.value }))}
                className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-semibold"
              >
                <option value="ALL">All Scoped Employees ({filterableEmployees.length})</option>
                {filterableEmployees.map((emp) => (
                  <option key={emp.employeeId} value={emp.employeeId}>
                    {emp.fullName} ({emp.employeeId})
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div>
              <label className="font-bold text-[#172033] block mb-1">Site / Customer</label>
              <input
                type="text"
                placeholder="Search customer or site..."
                value={filters.site}
                onChange={(e) => setFilters((p) => ({ ...p, site: e.target.value }))}
                className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl"
              />
            </div>
          )}

          <div>
            <label className="font-bold text-[#172033] block mb-1">Expense Category</label>
            <select
              value={filters.category}
              onChange={(e) =>
                setFilters((p) => ({ ...p, category: e.target.value as 'ALL' | ExpenseCategoryKey }))
              }
              className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-semibold"
            >
              <option value="ALL">All Categories</option>
              {claimsSettings.categories.map((cat) => (
                <option key={cat.key} value={cat.key}>
                  {cat.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="font-bold text-[#172033] block mb-1">Claim Status</label>
            <select
              value={filters.claimStatus}
              onChange={(e) =>
                setFilters((p) => ({ ...p, claimStatus: e.target.value as 'ALL' | ClaimStatus }))
              }
              className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-semibold"
            >
              <option value="ALL">All Claim Statuses</option>
              <option value="Draft">Draft</option>
              <option value="Submitted">Submitted</option>
              <option value="Returned">Returned</option>
              <option value="Manager Approved">Manager Approved</option>
              <option value="Pending Admin Review">Pending Admin Review</option>
              <option value="Awaiting Payment">Awaiting Payment</option>
              <option value="Partially Paid">Partially Paid</option>
              <option value="Paid">Paid</option>
              <option value="Rejected">Rejected</option>
            </select>
          </div>

          <div>
            <label className="font-bold text-[#172033] block mb-1">Payment Status</label>
            <select
              value={filters.paymentStatus}
              onChange={(e) =>
                setFilters((p) => ({ ...p, paymentStatus: e.target.value as PaymentFilterStatus }))
              }
              className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-semibold"
            >
              <option value="ALL">All Payment States</option>
              <option value="Pending Payment">Pending Payment</option>
              <option value="Partially Paid">Partially Paid</option>
              <option value="Paid">Paid</option>
              <option value="Not Payable">Not Yet Payable</option>
            </select>
          </div>

          {portalMode !== 'employee' && (
            <div>
              <label className="font-bold text-[#172033] block mb-1">Site / Customer</label>
              <input
                type="text"
                placeholder="Search customer or site..."
                value={filters.site}
                onChange={(e) => setFilters((p) => ({ ...p, site: e.target.value }))}
                className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl"
              />
            </div>
          )}
        </div>

        {/* Excel Reports Selector & Quick Export */}
        <div className="pt-3 border-t border-[#E4EAF1] space-y-3">
          {exportBanner && (
            <div
              className={`p-3 rounded-2xl border text-xs font-semibold flex items-center gap-2 ${exportBanner.type === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-red-50 border-red-200 text-red-900'
                }`}
            >
              {exportBanner.type === 'ok' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              )}
              <span>{exportBanner.text}</span>
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-end gap-3 text-xs">
            <div className="flex-1">
              <label className="font-bold text-[#172033] block mb-1 flex items-center gap-1.5">
                <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                <span>Select Excel Report (.xlsx)</span>
              </label>
              <select
                value={selectedReport}
                onChange={(e) => setSelectedReport(e.target.value as ClaimsReportType)}
                className="w-full px-3.5 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-semibold text-[#172033]"
              >
                {CLAIMS_REPORT_CATALOG.map((rep) => (
                  <option key={rep.id} value={rep.id}>
                    {rep.label}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={() => handleExportReport(selectedReport)}
              disabled={blockHistoricalClaimsExport}
              className="px-5 py-2.5 rounded-xl font-extrabold text-white bg-emerald-600 hover:bg-emerald-700 shadow-soft-xs flex items-center justify-center gap-2 shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Download className="w-4 h-4" />
              <span>Export Selected .xlsx</span>
            </button>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {CLAIMS_REPORT_CATALOG.map((rep) => (
              <button
                key={rep.id}
                type="button"
                disabled={blockHistoricalClaimsExport}
                onClick={() => handleExportReport(rep.id)}
                className="px-2.5 py-1 rounded-xl text-[11px] font-bold text-[#123B66] bg-[#EAF2FB] hover:bg-[#d7e8fb] border border-[#CBE0F7] inline-flex items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed"
                title={rep.description}
              >
                <Download className="w-3 h-3" />
                <span>{rep.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Monthly Claims Records List */}
      <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#E4EAF1]">
          <div>
            <h3 className="font-extrabold text-[#172033] text-base">
              {portalMode === 'employee'
                ? 'My Monthly Claims History'
                : portalMode === 'manager'
                  ? 'Assigned Team Monthly Claims'
                  : 'All Company Monthly Claims'}
            </h3>
            <p className="text-xs text-[#667085] mt-0.5">
              Synced live across devices via Cloud Firestore ({companyId}).
            </p>
          </div>

          {portalMode === 'employee' && (
            <button
              type="button"
              onClick={handleOpenNewClaim}
              className="px-4 py-2 rounded-xl text-xs font-bold text-[#123B66] bg-[#EAF2FB] hover:bg-[#d7e8fb] border border-[#CBE0F7] flex items-center gap-1.5 self-start sm:self-auto"
            >
              <Plus className="w-4 h-4 text-[#3D78C5]" />
              <span>Apply / Edit Monthly Claim</span>
            </button>
          )}
        </div>

        {scopedClaims.length === 0 ? (
          <div className="p-8 text-center bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1] space-y-3">
            <Receipt className="w-8 h-8 text-[#3D78C5] mx-auto" />
            <p className="text-sm font-bold text-[#172033]">No monthly expense claims recorded yet</p>
            <p className="text-xs text-[#667085] max-w-md mx-auto">
              {portalMode === 'employee'
                ? 'Click "Apply Monthly Claim" to add your customer site visits, expenses, and upload receipts for this month.'
                : 'Claims submitted by employees will appear here immediately in real time.'}
            </p>
            {portalMode === 'employee' && (
              <button
                type="button"
                onClick={handleOpenNewClaim}
                className="px-5 py-2.5 rounded-xl font-bold text-xs text-white bg-[#123B66] hover:bg-[#1a4a7f] inline-flex items-center gap-1.5"
              >
                <Plus className="w-4 h-4 text-[#F5C542]" />
                <span>Apply Monthly Claim Now</span>
              </button>
            )}
          </div>
        ) : (
          <>
            {/* Mobile Card Layout for Monthly Claims */}
            <div className="md:hidden space-y-3 text-xs">
              {scopedClaims.map((claim) => {
                const expenseCount = claim.visits.reduce(
                  (sum, v) => sum + (v.expenses?.length || 0),
                  0
                );
                const canEditOwn =
                  portalMode === 'employee' &&
                  (claim.status === 'Draft' || claim.status === 'Returned');

                return (
                  <div
                    key={claim.id}
                    className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <span className="font-mono font-extrabold text-[#123B66] text-sm">
                          {claim.claimMonthKey}
                        </span>
                        {claim.currentVersion > 0 && (
                          <span className="ml-2 text-[10px] text-[#667085] font-mono">
                            Rev v{claim.currentVersion}
                          </span>
                        )}
                        {portalMode !== 'employee' && (
                          <p className="font-bold text-[#172033] mt-0.5">
                            {claim.employeeName} ({claim.employeeId})
                          </p>
                        )}
                      </div>
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${getStatusBadgeClasses(
                          claim.status
                        )}`}
                      >
                        {claim.status}
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-2 font-mono text-[11px] bg-white p-2.5 rounded-xl border border-[#E4EAF1]">
                      <div>
                        <span className="text-[#667085] block text-[10px]">Claimed</span>
                        <span className="font-extrabold text-[#172033]">
                          {formatPaiseAsINR(getClaimTotalsPaise(claim).totalClaimedPaise)}
                        </span>
                      </div>
                      <div>
                        <span className="text-[#667085] block text-[10px]">Approved</span>
                        <span className="font-bold text-emerald-700">
                          {formatPaiseAsINR(getClaimTotalsPaise(claim).totalApprovedPaise)}
                        </span>
                      </div>
                      <div>
                        <span className="text-[#667085] block text-[10px]">Payable</span>
                        <span className="font-bold text-[#123B66]">
                          {formatPaiseAsINR(getClaimTotalsPaise(claim).outstandingPayablePaise)}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] text-[#667085]">
                        {claim.visits.length} visit(s) • {expenseCount} item(s)
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleOpenClaim(claim)}
                          className="px-3 py-1.5 rounded-xl font-bold text-[#123B66] bg-[#EAF2FB] border border-[#CBE0F7]"
                        >
                          {canEditOwn
                            ? claim.status === 'Returned'
                              ? 'Fix & Resubmit'
                              : 'Edit Draft'
                            : (portalMode === 'manager' && claim.status === 'Submitted') ||
                              (portalMode === 'admin' &&
                                ['Manager Approved', 'Pending Admin Review'].includes(claim.status))
                              ? 'Review'
                              : 'Inspect'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setReviewModalClaim({ claim, tab: 'history' })}
                          className="px-2.5 py-1.5 rounded-xl font-bold text-[#667085] bg-white border border-[#E4EAF1]"
                        >
                          History
                        </button>
                        {portalMode === 'admin' &&
                          role === 'admin' &&
                          ['Awaiting Payment', 'Partially Paid', 'Approved', 'Partially Approved'].includes(
                            claim.status
                          ) &&
                          getClaimTotalsPaise(claim).outstandingPayablePaise > 0 && (
                            <button
                              type="button"
                              onClick={() => setPaymentModalClaim(claim)}
                              className="px-3 py-1.5 rounded-xl font-bold text-white bg-emerald-600"
                            >
                              Pay
                            </button>
                          )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse min-w-[760px]">
                <thead>
                  <tr className="border-b border-[#E4EAF1] text-[11px] font-bold uppercase tracking-wider text-[#667085]">
                    <th className="py-3 px-3">Claim Month</th>
                    {portalMode !== 'employee' && <th className="py-3 px-3">Employee</th>}
                    <th className="py-3 px-3">Visits & Items</th>
                    <th className="py-3 px-3">Total Claimed</th>
                    <th className="py-3 px-3">Personal / Advance</th>
                    <th className="py-3 px-3">Status</th>
                    <th className="py-3 px-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4EAF1]/70 text-xs">
                  {scopedClaims.map((claim) => {
                    const expenseCount = claim.visits.reduce(
                      (sum, v) => sum + (v.expenses?.length || 0),
                      0
                    );
                    const canEditOwn =
                      portalMode === 'employee' &&
                      (claim.status === 'Draft' || claim.status === 'Returned');

                    return (
                      <tr key={claim.id} className="hover:bg-[#F8FAFC]">
                        <td className="py-3 px-3 font-mono font-bold text-[#123B66]">
                          <div>{claim.claimMonthKey}</div>
                          {claim.currentVersion > 0 && (
                            <span className="text-[10px] text-[#667085] font-normal">
                              Rev v{claim.currentVersion}
                            </span>
                          )}
                        </td>
                        {portalMode !== 'employee' && (
                          <td className="py-3 px-3">
                            <p className="font-bold text-[#172033]">{claim.employeeName}</p>
                            <p className="text-[11px] text-[#667085] font-mono">
                              {claim.employeeId} • {claim.designation}
                            </p>
                          </td>
                        )}
                        <td className="py-3 px-3">
                          <p className="font-semibold text-[#172033]">
                            {claim.visits.length} site visit(s) • {expenseCount} expense(s)
                          </p>
                          {claim.hasExcessClaims && (
                            <span className="inline-flex items-center gap-1 text-[10px] font-bold text-orange-700 mt-0.5">
                              <AlertTriangle className="w-3 h-3" />
                              Excess Above Cap Flagged
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3 font-mono font-extrabold text-[#172033]">
                          {formatPaiseAsINR(getClaimTotalsPaise(claim).totalClaimedPaise)}
                        </td>
                        <td className="py-3 px-3 text-[11px] font-mono">
                          <span className="text-emerald-700 font-bold block">
                            Personal: {formatPaiseAsINR(getClaimTotalsPaise(claim).personalClaimedPaise)}
                          </span>
                          <span className="text-indigo-700 font-bold block">
                            Advance: {formatPaiseAsINR(getClaimTotalsPaise(claim).advanceClaimedPaise)}
                          </span>
                        </td>
                        <td className="py-3 px-3">
                          <span
                            className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${getStatusBadgeClasses(
                              claim.status
                            )}`}
                          >
                            {claim.status}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-right whitespace-nowrap space-x-1.5">
                          <button
                            type="button"
                            onClick={() => handleOpenClaim(claim)}
                            className="px-3 py-1.5 rounded-xl text-xs font-bold text-[#123B66] bg-[#EAF2FB] hover:bg-[#d8e8fa] border border-[#CBE0F7] inline-flex items-center gap-1"
                          >
                            {canEditOwn ? (
                              <>
                                <Edit2 className="w-3.5 h-3.5" />
                                <span>{claim.status === 'Returned' ? 'Fix & Resubmit' : 'Edit Draft'}</span>
                              </>
                            ) : (
                              <>
                                <Eye className="w-3.5 h-3.5" />
                                <span>
                                  {(portalMode === 'manager' && claim.status === 'Submitted') ||
                                    (portalMode === 'admin' &&
                                      ['Manager Approved', 'Pending Admin Review'].includes(claim.status))
                                    ? 'Review'
                                    : 'Inspect'}
                                </span>
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => setReviewModalClaim({ claim, tab: 'history' })}
                            className="px-2.5 py-1.5 rounded-xl text-xs font-bold text-[#667085] hover:text-[#123B66] bg-white hover:bg-[#F8FAFC] border border-[#E4EAF1] inline-flex items-center gap-1"
                            title="View Immutable Revisions & Audit History"
                          >
                            <History className="w-3.5 h-3.5" />
                            <span>History</span>
                          </button>
                          {portalMode === 'admin' &&
                            role === 'admin' &&
                            ['Awaiting Payment', 'Partially Paid', 'Approved', 'Partially Approved'].includes(
                              claim.status
                            ) &&
                            getClaimTotalsPaise(claim).outstandingPayablePaise > 0 && (
                              <button
                                type="button"
                                onClick={() => setPaymentModalClaim(claim)}
                                className="px-3 py-1.5 rounded-xl text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 inline-flex items-center gap-1"
                              >
                                <CreditCard className="w-3.5 h-3.5" />
                                <span>Pay</span>
                              </button>
                            )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* Admin Automatic Monthly Site Allowance Generator */}
      {portalMode === 'admin' && role === 'admin' && (
        <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E4EAF1]">
            <div>
              <h3 className="font-extrabold text-[#172033] text-base flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-[#3D78C5]" />
                <span>Automatic Monthly Site Allowance (₹50 / Approved Onsite Day)</span>
              </h3>
              <p className="text-xs text-[#667085] mt-0.5">
                Calculates once-per-day onsite allowance from verified attendance (excludes Office, Leave, Holidays & Half Days) and adds it to the employee&apos;s monthly claim.
              </p>
            </div>
          </div>

          {saBanner && (
            <div
              className={`p-3 rounded-2xl border text-xs font-semibold flex items-center gap-2 ${saBanner.type === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-red-50 border-red-200 text-red-900'
                }`}
            >
              {saBanner.type === 'ok' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              )}
              <span>{saBanner.text}</span>
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-end gap-3 text-xs">
            <div>
              <label className="font-bold text-[#172033] block mb-1">Claim Month</label>
              <input
                type="month"
                value={saMonth}
                onChange={(e) => setSaMonth(e.target.value)}
                className="px-3.5 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-mono font-bold text-[#172033]"
              />
            </div>

            <div className="flex-1">
              <label className="font-bold text-[#172033] block mb-1">Employee</label>
              <select
                value={
                  saEmployeeId ||
                  employees.find((e) => claimsSettings.employeeSiteAllowance[e.employeeId]?.enabled)
                    ?.employeeId ||
                  employees[0]?.employeeId ||
                  ''
                }
                onChange={(e) => setSaEmployeeId(e.target.value)}
                className="w-full px-3.5 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-semibold text-[#172033]"
              >
                {employees.map((e) => {
                  const saCfg = claimsSettings.employeeSiteAllowance[e.employeeId];
                  return (
                    <option key={e.employeeId} value={e.employeeId}>
                      {e.fullName} ({e.employeeId}) —{' '}
                      {saCfg?.enabled ? `Enabled @ ₹${saCfg.dailyRate || 50}/day` : 'Disabled in Settings'}
                    </option>
                  );
                })}
              </select>
            </div>

            <button
              type="button"
              disabled={isGeneratingSa}
              onClick={handleGenerateSiteAllowance}
              className="px-5 py-2.5 rounded-xl font-extrabold text-white bg-[#123B66] hover:bg-[#1a4a7f] shadow-soft-xs disabled:opacity-50 flex items-center gap-2 shrink-0"
            >
              <MapPin className="w-4 h-4 text-[#F5C542]" />
              <span>{isGeneratingSa ? 'Calculating Onsite Days...' : 'Generate Site Allowance'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Site-Wise Advances & Settlement Ledgers */}
      <AdvanceManagementSection
        portalMode={portalMode}
        filteredAdvances={filteredData.advances}
      />

      {/* Reimbursement Payments & Instalments History */}
      <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E4EAF1]">
          <div>
            <h3 className="font-extrabold text-[#172033] text-base flex items-center gap-2">
              <CreditCard className="w-4 h-4 text-emerald-600" />
              <span>
                {portalMode === 'admin'
                  ? 'Claims Reimbursement Payments Ledger'
                  : portalMode === 'manager'
                    ? 'Assigned Team Payment Instalments'
                    : 'My Reimbursement Payment History'}
              </span>
            </h3>
            <p className="text-xs text-[#667085] mt-0.5">
              Separate from HRMS Payroll. Tracks full & partial payment instalments (Cash, Bank Transfer, UPI).
            </p>
          </div>
          <span className="font-mono text-xs font-extrabold text-emerald-700 bg-emerald-50 border border-emerald-200 px-3 py-1 rounded-full">
            Total Paid:{' '}
            {formatPaiseAsINR(
              sumPaise(scopedPayments.map((p) => getPaymentAmountPaise(p)))
            )}
          </span>
        </div>

        {scopedPayments.length === 0 ? (
          <div className="p-6 text-center bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1] text-xs text-[#667085]">
            No reimbursement payment instalments recorded for the selected filters.
          </div>
        ) : (
          <>
            <div className="md:hidden space-y-2.5 text-xs">
              {scopedPayments.map((pay) => (
                <div
                  key={pay.id}
                  className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-bold text-[#123B66]">
                      {pay.paymentDate} • #{pay.instalmentNumber}
                    </span>
                    <span className="font-mono font-extrabold text-emerald-700">
                      {formatPaiseAsINR(getPaymentAmountPaise(pay))}
                    </span>
                  </div>
                  {portalMode !== 'employee' && (
                    <p className="font-bold text-[#172033]">
                      {pay.employeeName} ({pay.employeeId})
                    </p>
                  )}
                  <p className="text-[11px] text-[#667085] font-mono">
                    {pay.claimMonthKey} • {pay.paymentMode}
                    {pay.referenceNo ? ` • ${pay.referenceNo}` : ''}
                  </p>
                </div>
              ))}
            </div>

            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse min-w-[740px] text-xs">
                <thead>
                  <tr className="border-b border-[#E4EAF1] text-[11px] font-bold uppercase tracking-wider text-[#667085]">
                    <th className="py-2.5 px-3">Date & Instalment</th>
                    {portalMode !== 'employee' && <th className="py-2.5 px-3">Employee</th>}
                    <th className="py-2.5 px-3">Claim Month</th>
                    <th className="py-2.5 px-3">Mode & Ref #</th>
                    <th className="py-2.5 px-3">Amount Paid</th>
                    <th className="py-2.5 px-3">Recorded By</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4EAF1]/70">
                  {scopedPayments.map((pay) => (
                    <tr key={pay.id} className="hover:bg-[#F8FAFC]">
                      <td className="py-3 px-3 font-mono font-bold text-[#123B66]">
                        {pay.paymentDate}
                        <span className="block text-[10px] font-normal text-[#667085]">
                          Instalment #{pay.instalmentNumber}
                        </span>
                      </td>
                      {portalMode !== 'employee' && (
                        <td className="py-3 px-3">
                          <p className="font-bold text-[#172033]">{pay.employeeName}</p>
                          <p className="font-mono text-[11px] text-[#667085]">{pay.employeeId}</p>
                        </td>
                      )}
                      <td className="py-3 px-3 font-mono font-bold text-[#172033]">
                        {pay.claimMonthKey}
                      </td>
                      <td className="py-3 px-3">
                        <span className="font-semibold text-[#172033] block">{pay.paymentMode}</span>
                        <span className="font-mono text-[11px] text-[#667085]">
                          {pay.referenceNo || pay.remarks || '—'}
                        </span>
                      </td>
                      <td className="py-3 px-3 font-mono font-extrabold text-emerald-700">
                        {formatPaiseAsINR(getPaymentAmountPaise(pay))}
                      </td>
                      <td className="py-3 px-3 text-[#667085]">{pay.recordedBy}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* Live Company Claims Policy Snapshot */}
      <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-[#E4EAF1]">
          <h3 className="font-extrabold text-[#172033] text-base flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#3D78C5]" />
            Active Reimbursement Policy Rules ({companyId})
          </h3>
          <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-[#EAF2FB] text-[#123B66]">
            Synced from Firestore
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Own Bike Rate</span>
            <p className="text-base font-extrabold text-[#123B66] font-mono mt-0.5">
              {formatPaiseAsINR(getClaimsSettingsPaise(claimsSettings).ownBikeRatePerKmPaise)} / km
            </p>
            <p className="text-[11px] text-[#667085] mt-0.5">No separate petrol claims allowed</p>
          </div>

          <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Meal Receipt Rule</span>
            <p className="text-base font-extrabold text-[#123B66] font-mono mt-0.5">
              Optional ≤ {formatPaiseAsINR(getClaimsSettingsPaise(claimsSettings).mealReceiptRequiredAbovePaise)}/day
            </p>
            <p className="text-[11px] text-[#667085] mt-0.5">
              Receipt mandatory above threshold (personal + advance combined)
            </p>
          </div>

          <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
            <span className="text-[11px] font-bold text-[#667085] uppercase">Monthly Cutoff</span>
            <p className="text-base font-extrabold text-[#123B66] mt-0.5 flex items-center gap-1.5">
              <CalendarClock className="w-4 h-4 text-[#3D78C5]" />
              {deadlineLabel}
            </p>
            <p className="text-[11px] text-[#667085] mt-0.5">
              Day {claimsSettings.submissionDeadlineDay} of following month
            </p>
          </div>

          <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
            <span className="text-[11px] font-bold text-[#667085] uppercase">
              {myDesignationCap ? `Your Caps (${user?.designation})` : 'Active Categories'}
            </span>
            {myDesignationCap ? (
              <>
                <p className="text-xs font-bold text-[#123B66] mt-1 font-mono">
                  Meals: {formatPaiseAsINR(toPaise(myDesignationCap.mealLocalDailyCap))} Local /{' '}
                  {formatPaiseAsINR(toPaise(myDesignationCap.mealOutstationDailyCap))} Out
                </p>
                <p className="text-xs font-bold text-[#123B66] mt-0.5 font-mono">
                  Lodge: {formatPaiseAsINR(toPaise(myDesignationCap.lodgeLocalDailyCap))} Local /{' '}
                  {formatPaiseAsINR(toPaise(myDesignationCap.lodgeOutstationDailyCap))} Out
                </p>
              </>
            ) : (
              <>
                <p className="text-base font-extrabold text-[#123B66] font-mono mt-0.5">
                  {enabledCategories.length} / {claimsSettings.categories.length} Enabled
                </p>
                <p className="text-[11px] text-[#667085] mt-0.5">
                  Public transport, Cab, Bike, Lodge, Meals, Parking, Tolls
                </p>
              </>
            )}
          </div>
        </div>

        <div className="pt-2">
          <p className="text-[11px] font-bold text-[#667085] uppercase tracking-wider mb-2">
            Enabled Claim Categories
          </p>
          <div className="flex flex-wrap gap-1.5">
            {enabledCategories.map((cat) => (
              <span
                key={cat.key}
                className="text-[11px] font-semibold px-2.5 py-1 rounded-xl bg-[#EAF2FB] text-[#123B66] border border-[#CBE0F7]"
              >
                {cat.label}
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* Monthly Claim Builder Modal */}
      {isBuilderOpen && (
        <ClaimBuilderModal
          isOpen={isBuilderOpen}
          onClose={() => {
            setIsBuilderOpen(false);
            setSelectedClaim(null);
          }}
          initialClaim={selectedClaim}
          defaultMonthKey={activeClaimMonth}
        />
      )}

      {/* Manager/Admin Review, Site Allowance Adjustment & Revision/Audit History Modal */}
      {reviewModalClaim && (
        <ClaimReviewAndHistoryModal
          claim={reviewModalClaim.claim}
          portalMode={portalMode}
          initialTab={reviewModalClaim.tab}
          onClose={() => setReviewModalClaim(null)}
        />
      )}

      {/* Admin Instalment Payment Modal */}
      {paymentModalClaim && (
        <ClaimPaymentModal
          claim={paymentModalClaim}
          onClose={() => setPaymentModalClaim(null)}
        />
      )}
    </div>
  );
};
