import React, { useMemo, useState } from 'react';
import {
  Receipt,
  ShieldCheck,
  Wallet,
  CalendarClock,
  MapPin,
  Sliders,
  CheckCircle2,
  Clock,
  FileText,
  Users,
  ArrowUpRight,
  Lock,
  Plus,
  Edit2,
  Eye,
  AlertTriangle,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useClaims } from '../context/ClaimsContext';
import { useAttendance } from '../context/AttendanceContext';
import { getAssignedEmployeesForManager } from '../utils/managerScope';
import { formatINR } from '../utils/claimsCurrency';
import { ClaimStatus, MonthlyClaim } from '../types/claims';
import { PageId } from '../types';
import { ClaimBuilderModal } from '../components/claims/ClaimBuilderModal';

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
  const { companyId, entitlement, claimsSettings, claims, advances } = useClaims();

  const [isBuilderOpen, setIsBuilderOpen] = useState(false);
  const [selectedClaim, setSelectedClaim] = useState<MonthlyClaim | null>(null);

  const currentEmpId = user?.employeeId || '';
  const assignedTeam = useMemo(
    () => getAssignedEmployeesForManager(employees, user?.name || ''),
    [employees, user?.name]
  );
  const assignedIds = useMemo(
    () => new Set(assignedTeam.map((e) => e.employeeId.toLowerCase())),
    [assignedTeam]
  );

  // Strictly scope visible metrics & list by role & portalMode
  const scopedClaims = useMemo(() => {
    const list =
      portalMode === 'admin'
        ? claims
        : portalMode === 'manager'
        ? claims.filter((c) => c.employeeId && assignedIds.has(c.employeeId.toLowerCase()))
        : claims.filter((c) => c.employeeId.toLowerCase() === currentEmpId.toLowerCase());
    return [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [claims, portalMode, assignedIds, currentEmpId]);

  const scopedAdvances = useMemo(
    () =>
      portalMode === 'admin'
        ? advances
        : portalMode === 'manager'
        ? advances.filter((a) => a.employeeId && assignedIds.has(a.employeeId.toLowerCase()))
        : advances.filter((a) => a.employeeId.toLowerCase() === currentEmpId.toLowerCase()),
    [advances, portalMode, assignedIds, currentEmpId]
  );

  const mySiteAllowance = claimsSettings.employeeSiteAllowance[currentEmpId];
  const enabledCategories = claimsSettings.categories.filter((c) => c.enabled);

  const myDesignationCap = claimsSettings.designationCaps.find(
    (d) => d.designation.toLowerCase() === (user?.designation || '').toLowerCase()
  );

  const [activeClaimMonth] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  });

  const deadlineLabel = useMemo(() => {
    const [yStr, mStr] = activeClaimMonth.split('-');
    const year = parseInt(yStr, 10);
    const month = parseInt(mStr, 10); // 1-12
    const nextMonth = new Date(year, month, claimsSettings.submissionDeadlineDay);
    return nextMonth.toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }, [activeClaimMonth, claimsSettings.submissionDeadlineDay]);

  const currentMonthClaim = useMemo(
    () =>
      scopedClaims.find(
        (c) =>
          c.employeeId.toLowerCase() === currentEmpId.toLowerCase() &&
          c.claimMonthKey === activeClaimMonth
      ) || null,
    [scopedClaims, currentEmpId, activeClaimMonth]
  );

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
    setSelectedClaim(claim);
    setIsBuilderOpen(true);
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

      {/* Role Summary KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#667085] uppercase tracking-wider">
              {portalMode === 'employee' ? 'My Claims' : 'Total Claims'}
            </span>
            <div className="w-8 h-8 rounded-xl bg-[#EAF2FB] text-[#3D78C5] flex items-center justify-center">
              <FileText className="w-4 h-4" />
            </div>
          </div>
          <p className="text-2xl font-extrabold text-[#172033] mt-2 font-mono">{scopedClaims.length}</p>
          <span className="text-[11px] text-[#667085] mt-0.5 block">Period: {activeClaimMonth}</span>
        </div>

        <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#667085] uppercase tracking-wider">
              Pending Review
            </span>
            <div className="w-8 h-8 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center">
              <Clock className="w-4 h-4" />
            </div>
          </div>
          <p className="text-2xl font-extrabold text-[#172033] mt-2 font-mono">
            {
              scopedClaims.filter(
                (c) =>
                  c.status === 'Submitted' ||
                  c.status === 'Manager Approved' ||
                  c.status === 'Pending Admin Review'
              ).length
            }
          </p>
          <span className="text-[11px] text-amber-700 font-semibold mt-0.5 block">
            {portalMode === 'manager' ? 'Assigned Team Queue' : 'Awaiting Approval'}
          </span>
        </div>

        <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#667085] uppercase tracking-wider">
              Active Advances
            </span>
            <div className="w-8 h-8 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center">
              <Wallet className="w-4 h-4" />
            </div>
          </div>
          <p className="text-2xl font-extrabold text-[#172033] mt-2 font-mono">
            {formatINR(
              scopedAdvances.reduce((sum, a) => sum + (a.outstandingBalance || 0), 0)
            )}
          </p>
          <span className="text-[11px] text-[#667085] mt-0.5 block">
            {scopedAdvances.length} ledger(s) • ≤ {claimsSettings.advanceSettlementMaxDays}d limit
          </span>
        </div>

        <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#667085] uppercase tracking-wider">
              {portalMode === 'manager' ? 'Assigned Team' : 'Site Allowance'}
            </span>
            <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center">
              {portalMode === 'manager' ? (
                <Users className="w-4 h-4" />
              ) : (
                <MapPin className="w-4 h-4" />
              )}
            </div>
          </div>
          {portalMode === 'manager' ? (
            <>
              <p className="text-2xl font-extrabold text-[#172033] mt-2 font-mono">
                {assignedTeam.length}
              </p>
              <span className="text-[11px] text-emerald-700 font-semibold mt-0.5 block">
                Scoped Direct Reports
              </span>
            </>
          ) : portalMode === 'admin' ? (
            <>
              <p className="text-2xl font-extrabold text-[#172033] mt-2 font-mono">
                {
                  Object.values(claimsSettings.employeeSiteAllowance).filter((s) => s.enabled)
                    .length
                }
              </p>
              <span className="text-[11px] text-emerald-700 font-semibold mt-0.5 block">
                Eligible Employees Configured
              </span>
            </>
          ) : (
            <>
              <p className="text-2xl font-extrabold text-[#172033] mt-2 font-mono">
                {mySiteAllowance?.enabled ? formatINR(mySiteAllowance.dailyRate) : 'Not Enabled'}
              </p>
              <span className="text-[11px] text-[#667085] mt-0.5 block">
                {mySiteAllowance?.enabled ? 'Per verified Present day' : 'Configured by Admin'}
              </span>
            </>
          )}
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
          <div className="overflow-x-auto">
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
                        {formatINR(claim.totalClaimed)}
                      </td>
                      <td className="py-3 px-3 text-[11px] font-mono">
                        <span className="text-emerald-700 font-bold block">
                          Personal: {formatINR(claim.personalClaimed)}
                        </span>
                        <span className="text-indigo-700 font-bold block">
                          Advance: {formatINR(claim.advanceClaimed)}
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
                      <td className="py-3 px-3 text-right">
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
                              <span>Inspect</span>
                            </>
                          )}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Live Company Claims Policy Snapshot */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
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
                {formatINR(claimsSettings.ownBikeRatePerKm)} / km
              </p>
              <p className="text-[11px] text-[#667085] mt-0.5">No separate petrol claims allowed</p>
            </div>

            <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
              <span className="text-[11px] font-bold text-[#667085] uppercase">Meal Receipt Rule</span>
              <p className="text-base font-extrabold text-[#123B66] font-mono mt-0.5">
                Optional ≤ {formatINR(claimsSettings.mealReceiptRequiredAbove)}/day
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
                    Meals: {formatINR(myDesignationCap.mealLocalDailyCap)} Local /{' '}
                    {formatINR(myDesignationCap.mealOutstationDailyCap)} Out
                  </p>
                  <p className="text-xs font-bold text-[#123B66] mt-0.5 font-mono">
                    Lodge: {formatINR(myDesignationCap.lodgeLocalDailyCap)} Local /{' '}
                    {formatINR(myDesignationCap.lodgeOutstationDailyCap)} Out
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

        {/* Integration Rollout Status Card */}
        <div className="lg:col-span-5 bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs flex flex-col justify-between space-y-4">
          <div className="space-y-3">
            <h3 className="font-extrabold text-[#172033] text-base pb-3 border-b border-[#E4EAF1]">
              Claims Module Integration Status
            </h3>

            {[
              {
                label: 'Phase 2: Entitlement, Firestore Schema & Admin Settings',
                done: true,
              },
              {
                label: 'Phase 3: Monthly Claim Builder, Visits & Receipt Uploads',
                done: true,
              },
              {
                label: 'Phase 4: Manager/Admin Approvals, Revisions & Audit Logs',
                done: false,
              },
              {
                label: 'Phase 5: Automatic Site Allowance from Attendance',
                done: false,
              },
              {
                label: 'Phase 6: Site-Wise Advance Ledger & Cash Settlement',
                done: false,
              },
              {
                label: 'Phase 7: Instalment Payments, Dashboards & Excel Reports',
                done: false,
              },
            ].map((step) => (
              <div
                key={step.label}
                className="flex items-start gap-2.5 text-xs p-2.5 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1]"
              >
                {step.done ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                ) : (
                  <Clock className="w-4 h-4 text-[#667085] shrink-0 mt-0.5" />
                )}
                <span className={step.done ? 'font-bold text-[#172033]' : 'text-[#667085]'}>
                  {step.label}
                </span>
              </div>
            ))}
          </div>

          {role === 'admin' && (
            <button
              type="button"
              onClick={() => onNavigate('claims-settings')}
              className="w-full py-2.5 px-4 rounded-xl font-bold text-xs text-white bg-[#123B66] hover:bg-[#1a4a7f] transition-colors flex items-center justify-center gap-1.5"
            >
              <span>Open Claims Settings & Caps</span>
              <ArrowUpRight className="w-4 h-4 text-[#F5C542]" />
            </button>
          )}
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
    </div>
  );
};
