import React, { useMemo, useRef, useState } from 'react';
import { ModalPortal } from '../ui';
import {
  Wallet,
  Plus,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Lock,
  X,
  ArrowRightLeft,
  Banknote,
  FileCheck2,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useAttendance } from '../../context/AttendanceContext';
import { useClaims } from '../../context/ClaimsContext';
import { ExpenseCategoryKey, SiteAdvance } from '../../types/claims';
import { formatPaiseAsINR, fromPaise } from '../../utils/claimsCurrency';
import {
  getAdvanceTotalsPaise,
  getClaimTotalsPaise,
  parseExactRupeeInputToPaise,
  readClaimAmountPaise,
} from '../../utils/claimsMoneyHelpers';
import { addDaysIso, getIstDateString } from '../../utils/dateUtils';
import { getAssignedEmployeesForManager } from '../../utils/managerScope';

interface AdvanceManagementSectionProps {
  portalMode: 'employee' | 'manager' | 'admin';
  filteredAdvances?: SiteAdvance[];
}

const getAdvanceBadgeClass = (status: SiteAdvance['settlementStatus'], isOverdue: boolean) => {
  if (isOverdue) return 'bg-red-50 text-red-700 border-red-200';
  switch (status) {
    case 'Closed':
      return 'bg-slate-100 text-[#667085] border-[#E4EAF1]';
    case 'Settled':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'Partially Settled':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    default:
      return 'bg-blue-50 text-[#123B66] border-blue-200';
  }
};

export const AdvanceManagementSection: React.FC<AdvanceManagementSectionProps> = ({
  portalMode,
  filteredAdvances,
}) => {
  const { user, role } = useAuth();
  const { employees } = useAttendance();
  const { advances, claims, claimsSettings, manageAdvance } = useClaims();

  const currentEmpId = user?.employeeId || '';
  const todayIst = getIstDateString();
  const maxPeriodDays = Math.min(30, Math.max(1, claimsSettings.advanceSettlementMaxDays || 30));
  const isAdminPanel = portalMode === 'admin' && role === 'admin';

  const assignedIds = useMemo(
    () =>
      new Set(
        getAssignedEmployeesForManager(employees, currentEmpId).map((e) =>
          e.employeeId.toLowerCase()
        )
      ),
    [employees, currentEmpId]
  );

  const scopedAdvances = useMemo(() => {
    const base =
      filteredAdvances !== undefined
        ? filteredAdvances
        : portalMode === 'admin'
        ? advances
        : portalMode === 'manager'
        ? advances.filter((a) => a.employeeId && assignedIds.has(a.employeeId.toLowerCase()))
        : advances.filter((a) => a.employeeId.toLowerCase() === currentEmpId.toLowerCase());
    return [...base].sort((a, b) => (b.issuedDate || '').localeCompare(a.issuedDate || ''));
  }, [filteredAdvances, advances, portalMode, assignedIds, currentEmpId]);

  const activeEmployees = useMemo(
    () =>
      employees.filter(
        (e) =>
          e.status !== 'Inactive' &&
          e.employeeId.toUpperCase() !== currentEmpId.toUpperCase()
      ),
    [employees, currentEmpId]
  );

  const [issueEmpId, setIssueEmpId] = useState<string>('');
  const effectiveEmpId = issueEmpId || activeEmployees[0]?.employeeId || '';
  const [customerName, setCustomerName] = useState('');
  const [siteLocation, setSiteLocation] = useState('');
  const [issuedAmount, setIssuedAmount] = useState('');
  const [issuedDate, setIssuedDate] = useState(() => getIstDateString());
  const [settlementDays, setSettlementDays] = useState<number>(maxPeriodDays);
  const [exceptionReason, setExceptionReason] = useState('');
  const [issueRemarks, setIssueRemarks] = useState('');

  const selectedEmpOpenUnsettledCount = useMemo(
    () =>
      advances.filter(
        (a) =>
          a.employeeId === effectiveEmpId &&
          a.settlementStatus !== 'Settled' &&
          a.settlementStatus !== 'Closed' &&
          getAdvanceTotalsPaise(a).outstandingPaise > 0
      ).length,
    [advances, effectiveEmpId]
  );

  const computedDueDate = useMemo(
    () => addDaysIso(issuedDate || todayIst, Math.min(30, Math.max(1, settlementDays || maxPeriodDays))),
    [issuedDate, todayIst, settlementDays, maxPeriodDays]
  );

  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [ledgerAdvanceId, setLedgerAdvanceId] = useState<string | null>(null);
  const activeLedgerAdvance = useMemo(
    () => scopedAdvances.find((a) => a.id === ledgerAdvanceId) || null,
    [scopedAdvances, ledgerAdvanceId]
  );

  // Ledger Drawer form states
  const [selectedClaimId, setSelectedClaimId] = useState('');
  const [includeLocalExpenses, setIncludeLocalExpenses] = useState(true);
  const [manualCategory, setManualCategory] = useState<ExpenseCategoryKey>('public_transport');
  const [manualDate, setManualDate] = useState(() => getIstDateString());
  const [manualAmount, setManualAmount] = useState('');
  const [manualDesc, setManualDesc] = useState('');

  const [cashAmount, setCashAmount] = useState('');
  const [cashDate, setCashDate] = useState(() => getIstDateString());
  const [cashMode, setCashMode] = useState<'Cash' | 'Bank Transfer' | 'UPI'>('Cash');
  const [cashRef, setCashRef] = useState('');
  const [cashRemarks, setCashRemarks] = useState('');

  const [reimbAmount, setReimbAmount] = useState('');
  const [reimbDate, setReimbDate] = useState(() => getIstDateString());
  const [reimbMode, setReimbMode] = useState<'Cash' | 'Bank Transfer' | 'UPI'>('Bank Transfer');
  const [reimbRef, setReimbRef] = useState('');

  const [ledgerBanner, setLedgerBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const lockRef = useRef(false);

  const runAction = async (
    payload: Record<string, any>,
    onSuccessMsg: string,
    targetBanner: 'main' | 'ledger' = 'ledger'
  ) => {
    if (lockRef.current || isSubmitting) return;
    if (targetBanner === 'main') setBanner(null);
    else setLedgerBanner(null);
    lockRef.current = true;
    setIsSubmitting(true);
    try {
      await manageAdvance(payload);
      if (targetBanner === 'main') {
        setBanner({ type: 'ok', text: onSuccessMsg });
      } else {
        setLedgerBanner({ type: 'ok', text: onSuccessMsg });
      }
      return true;
    } catch (err: any) {
      const msg = err?.message || 'Advance operation failed.';
      if (targetBanner === 'main') setBanner({ type: 'err', text: msg });
      else setLedgerBanner({ type: 'err', text: msg });
      return false;
    } finally {
      lockRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleIssueSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedIssued = parseExactRupeeInputToPaise(issuedAmount, { allowZero: false });
    if (!parsedIssued.ok) {
      setBanner({ type: 'err', text: `Issued amount: ${parsedIssued.error}` });
      return;
    }
    const ok = await runAction(
      {
        action: 'issue',
        employeeId: effectiveEmpId,
        customerName: customerName.trim(),
        siteLocation: siteLocation.trim(),
        issuedAmount: parsedIssued.rupees,
        issuedPaise: parsedIssued.paise,
        issuedDate,
        settlementPeriodDays: settlementDays,
        unsettledExceptionReason: exceptionReason.trim() || undefined,
        remarks: issueRemarks.trim() || undefined,
      },
      `Site advance issued cleanly to ${effectiveEmpId} (Due: ${computedDueDate}).`,
      'main'
    );
    if (ok) {
      setCustomerName('');
      setSiteLocation('');
      setIssuedAmount('');
      setExceptionReason('');
      setIssueRemarks('');
    }
  };

  const employeeClaimsForLedger = useMemo(() => {
    if (!activeLedgerAdvance) return [];
    return claims.filter(
      (c) =>
        c.employeeId.toLowerCase() === activeLedgerAdvance.employeeId.toLowerCase() &&
        c.status !== 'Draft' &&
        c.status !== 'Returned' &&
        c.status !== 'Rejected'
    );
  }, [claims, activeLedgerAdvance]);

  const overdueCount = useMemo(
    () =>
      scopedAdvances.filter(
        (a) =>
          a.settlementStatus !== 'Settled' &&
          a.settlementStatus !== 'Closed' &&
          Boolean(a.settlementDueDate) &&
          a.settlementDueDate < todayIst
      ).length,
    [scopedAdvances, todayIst]
  );

  const totalIssuedPaise = scopedAdvances.reduce((s, a) => s + getAdvanceTotalsPaise(a).issuedPaise, 0);
  const totalOutstandingPaise = scopedAdvances.reduce(
    (s, a) => s + getAdvanceTotalsPaise(a).outstandingPaise,
    0
  );

  return (
    <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#E4EAF1]">
        <div>
          <h3 className="font-extrabold text-[#172033] text-base flex items-center gap-2">
            <Wallet className="w-4 h-4 text-[#3D78C5]" />
            <span>
              {isAdminPanel
                ? 'Site-Wise Advance Issuance & Settlement Ledgers'
                : portalMode === 'manager'
                ? 'Assigned Team Site Advances'
                : 'My Site Advances & Settlement History'}
            </span>
          </h3>
          <p className="text-xs text-[#667085] mt-0.5">
            Max settlement window: {maxPeriodDays} days • Issued: <strong className="font-mono">{formatPaiseAsINR(totalIssuedPaise)}</strong> • Outstanding:{' '}
            <strong className="font-mono text-[#123B66]">{formatPaiseAsINR(totalOutstandingPaise)}</strong>
            {overdueCount > 0 && (
              <span className="ml-2 inline-flex items-center gap-1 text-red-700 font-bold">
                • {overdueCount} Overdue
              </span>
            )}
          </p>
        </div>
      </div>

      {banner && (
        <div
          className={`p-3.5 rounded-2xl border text-xs font-semibold flex items-center gap-2 ${
            banner.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          {banner.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
          )}
          <span>{banner.text}</span>
        </div>
      )}

      {/* Admin Issue Advance Form */}
      {isAdminPanel && (
        <form
          onSubmit={handleIssueSubmit}
          className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-3 text-xs"
        >
          <p className="font-extrabold text-[#123B66] flex items-center gap-1.5">
            <Plus className="w-4 h-4 text-[#3D78C5]" />
            <span>Issue Site Advance to Engineer</span>
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <div>
              <label className="font-bold text-[#172033] block mb-1">Employee *</label>
              <select
                value={effectiveEmpId}
                onChange={(e) => setIssueEmpId(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl font-semibold"
              >
                {activeEmployees.map((emp) => (
                  <option key={emp.employeeId} value={emp.employeeId}>
                    {emp.fullName} ({emp.employeeId})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="font-bold text-[#172033] block mb-1">Customer *</label>
              <input
                type="text"
                placeholder="e.g. Ansell"
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl"
              />
            </div>

            <div>
              <label className="font-bold text-[#172033] block mb-1">Site Location *</label>
              <input
                type="text"
                placeholder="e.g. Erode"
                value={siteLocation}
                onChange={(e) => setSiteLocation(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl"
              />
            </div>

            <div>
              <label className="font-bold text-[#172033] block mb-1">Advance Amount (₹) *</label>
              <input
                type="number"
                min="1"
                step="0.01"
                placeholder="5000"
                value={issuedAmount}
                onChange={(e) => setIssuedAmount(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl font-mono font-bold"
              />
            </div>

            <div>
              <label className="font-bold text-[#172033] block mb-1">
                Settlement Days (≤ {maxPeriodDays}d)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min="1"
                  max={maxPeriodDays}
                  value={settlementDays}
                  onChange={(e) =>
                    setSettlementDays(
                      Math.min(maxPeriodDays, Math.max(1, parseInt(e.target.value, 10) || maxPeriodDays))
                    )
                  }
                  className="w-20 px-2.5 py-2 bg-white border border-[#E4EAF1] rounded-xl font-mono font-bold"
                />
                <span className="text-[11px] font-mono text-[#667085]">Due: {computedDueDate}</span>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
            <div>
              <label className="font-bold text-[#172033] block mb-1">Issue Date (IST)</label>
              <input
                type="date"
                value={issuedDate}
                onChange={(e) => setIssuedDate(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl font-mono"
              />
            </div>

            {selectedEmpOpenUnsettledCount > 0 ? (
              <div>
                <label className="font-bold text-amber-800 block mb-1">
                  Mandatory Exception Reason ({selectedEmpOpenUnsettledCount} unsettled advance exists) *
                </label>
                <input
                  type="text"
                  placeholder="Authorize secondary advance..."
                  value={exceptionReason}
                  onChange={(e) => setExceptionReason(e.target.value)}
                  className="w-full px-3 py-2 bg-amber-50 border border-amber-300 rounded-xl"
                />
              </div>
            ) : (
              <div>
                <label className="font-bold text-[#172033] block mb-1">Remarks (Optional)</label>
                <input
                  type="text"
                  placeholder="Purpose / advance voucher notes..."
                  value={issueRemarks}
                  onChange={(e) => setIssueRemarks(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl"
                />
              </div>
            )}

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={isSubmitting}
                className="px-5 py-2.5 rounded-xl font-extrabold text-white bg-[#123B66] hover:bg-[#1a4a7f] disabled:opacity-50"
              >
                {isSubmitting ? 'Issuing Advance...' : 'Issue Advance'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Advances List: Responsive Mobile Cards + Desktop Table */}
      {scopedAdvances.length === 0 ? (
        <div className="p-6 text-center bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1] text-xs text-[#667085]">
          No site advances match the current selection.
        </div>
      ) : (
        <>
          <div className="md:hidden space-y-3 text-xs">
            {scopedAdvances.map((adv) => {
              const isOverdue =
                adv.settlementStatus !== 'Settled' &&
                adv.settlementStatus !== 'Closed' &&
                Boolean(adv.settlementDueDate) &&
                adv.settlementDueDate < todayIst;
              const advTotals = getAdvanceTotalsPaise(adv);
              const utilisedPaise = advTotals.expensesAdjustedPaise + advTotals.cashReturnedPaise;
              return (
                <div
                  key={adv.id}
                  className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="font-bold text-[#172033]">
                        {adv.customerName} • {adv.siteLocation}
                      </p>
                      {portalMode !== 'employee' && (
                        <p className="text-[11px] text-[#667085] font-mono">
                          {adv.employeeName} ({adv.employeeId})
                        </p>
                      )}
                    </div>
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border ${getAdvanceBadgeClass(
                        adv.settlementStatus,
                        isOverdue
                      )}`}
                    >
                      {isOverdue ? `Overdue (${adv.settlementStatus})` : adv.settlementStatus}
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2 font-mono text-[11px] bg-white p-2.5 rounded-xl border border-[#E4EAF1]">
                    <div>
                      <span className="text-[#667085] block text-[10px]">Issued</span>
                      <span className="font-bold text-[#123B66]">{formatPaiseAsINR(advTotals.issuedPaise)}</span>
                    </div>
                    <div>
                      <span className="text-[#667085] block text-[10px]">Utilised</span>
                      <span className="font-bold text-emerald-700">{formatPaiseAsINR(utilisedPaise)}</span>
                    </div>
                    <div>
                      <span className="text-[#667085] block text-[10px]">Remaining</span>
                      <span className="font-extrabold text-[#172033]">
                        {formatPaiseAsINR(advTotals.outstandingPaise)}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1">
                    <span className={`font-mono text-[11px] ${isOverdue ? 'text-red-700 font-bold' : 'text-[#667085]'}`}>
                      Due: {adv.settlementDueDate}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setLedgerBanner(null);
                        setLedgerAdvanceId(adv.id);
                      }}
                      className="px-3 py-1.5 rounded-xl font-bold text-[#123B66] bg-[#EAF2FB] border border-[#CBE0F7]"
                    >
                      {isAdminPanel && adv.settlementStatus !== 'Closed' ? 'Settle / Ledger' : 'View Ledger'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[820px] text-xs">
            <thead>
              <tr className="border-b border-[#E4EAF1] text-[11px] font-bold uppercase tracking-wider text-[#667085]">
                <th className="py-2.5 px-3">Customer / Site</th>
                {portalMode !== 'employee' && <th className="py-2.5 px-3">Employee</th>}
                <th className="py-2.5 px-3">Issued</th>
                <th className="py-2.5 px-3">Adjusted / Returned</th>
                <th className="py-2.5 px-3">Remaining Balance</th>
                <th className="py-2.5 px-3">Settlement Due (IST)</th>
                <th className="py-2.5 px-3">Status</th>
                <th className="py-2.5 px-3 text-right">Ledger</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4EAF1]/70">
              {scopedAdvances.map((adv) => {
                const isOverdue =
                  adv.settlementStatus !== 'Settled' &&
                  adv.settlementStatus !== 'Closed' &&
                  Boolean(adv.settlementDueDate) &&
                  adv.settlementDueDate < todayIst;
                const advTotals = getAdvanceTotalsPaise(adv);
                const utilisedPaise = advTotals.expensesAdjustedPaise + advTotals.cashReturnedPaise;

                return (
                  <tr key={adv.id} className="hover:bg-[#F8FAFC]">
                    <td className="py-3 px-3">
                      <p className="font-bold text-[#172033]">{adv.customerName}</p>
                      <p className="text-[11px] text-[#667085]">{adv.siteLocation}</p>
                      {adv.unsettledExceptionFlag && (
                        <span className="inline-block mt-0.5 text-[10px] font-bold px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
                          Concurrent Exception
                        </span>
                      )}
                    </td>
                    {portalMode !== 'employee' && (
                      <td className="py-3 px-3">
                        <p className="font-bold text-[#172033]">{adv.employeeName}</p>
                        <p className="font-mono text-[11px] text-[#667085]">{adv.employeeId}</p>
                      </td>
                    )}
                    <td className="py-3 px-3 font-mono font-bold text-[#123B66]">
                      {formatPaiseAsINR(advTotals.issuedPaise)}
                      <span className="block text-[10px] font-normal text-[#667085]">
                        {adv.issuedDate}
                      </span>
                    </td>
                    <td className="py-3 px-3 font-mono text-[11px]">
                      <span className="block text-emerald-700 font-bold">
                        Exp Adj: {formatPaiseAsINR(advTotals.expensesAdjustedPaise)}
                      </span>
                      <span className="block text-[#667085]">
                        Cash Ret: {formatPaiseAsINR(advTotals.cashReturnedPaise)}
                      </span>
                      <span className="block text-[10px] text-[#172033]">
                        Total Utilised: {formatPaiseAsINR(utilisedPaise)}
                      </span>
                    </td>
                    <td className="py-3 px-3 font-mono font-extrabold">
                      <span
                        className={
                          advTotals.outstandingPaise > 0 ? 'text-amber-700' : 'text-emerald-700'
                        }
                      >
                        {formatPaiseAsINR(advTotals.outstandingPaise)}
                      </span>
                      {advTotals.shortfallDuePaise > 0 && (
                        <span className="block text-[10px] text-blue-700 mt-0.5">
                          Shortfall Due: {formatPaiseAsINR(advTotals.shortfallDuePaise)}
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-3 font-mono">
                      <span className={isOverdue ? 'text-red-700 font-bold' : 'text-[#172033]'}>
                        {adv.settlementDueDate}
                      </span>
                      <span className="block text-[10px] text-[#667085]">
                        {adv.settlementPeriodDays}d window
                      </span>
                    </td>
                    <td className="py-3 px-3">
                      <span
                        className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${getAdvanceBadgeClass(
                          adv.settlementStatus,
                          isOverdue
                        )}`}
                      >
                        {isOverdue ? (
                          <>
                            <Clock className="w-3 h-3" />
                            <span>Overdue ({adv.settlementStatus})</span>
                          </>
                        ) : (
                          <span>{adv.settlementStatus}</span>
                        )}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right">
                      <button
                        type="button"
                        onClick={() => {
                          setLedgerBanner(null);
                          setLedgerAdvanceId(adv.id);
                        }}
                        className="px-3 py-1.5 rounded-xl font-bold text-[#123B66] bg-[#EAF2FB] hover:bg-[#d8e8fa] border border-[#CBE0F7]"
                      >
                        {isAdminPanel && adv.settlementStatus !== 'Closed' ? 'Settle / Ledger' : 'View Ledger'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        </>
      )}

      {/* Advance Settlement Ledger Modal */}
      {activeLedgerAdvance && (
        <ModalPortal>
        <div className="fixed inset-0 z-[60] bg-black/55 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4 overflow-y-auto animate-fade-in">
          <div className="bg-white rounded-3xl max-w-4xl w-full border border-[#E4EAF1] shadow-soft-2xl flex flex-col max-h-[92vh] overflow-hidden text-xs">
            <div className="p-5 sm:p-6 border-b border-[#E4EAF1] bg-[#F8FAFC] flex items-center justify-between gap-3">
              <div>
                <span className="text-[11px] font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-[#123B66] text-white">
                  {activeLedgerAdvance.id} • {activeLedgerAdvance.settlementStatus}
                </span>
                <h4 className="text-lg font-extrabold text-[#172033] mt-1">
                  {activeLedgerAdvance.employeeName} ({activeLedgerAdvance.employeeId}) — {activeLedgerAdvance.customerName} ({activeLedgerAdvance.siteLocation})
                </h4>
                {(() => {
                  const ledgerTotals = getAdvanceTotalsPaise(activeLedgerAdvance);
                  return (
                    <p className="text-[#667085] font-mono">
                      Issued: {formatPaiseAsINR(ledgerTotals.issuedPaise)} • Adjusted:{' '}
                      {formatPaiseAsINR(ledgerTotals.expensesAdjustedPaise)} • Returned:{' '}
                      {formatPaiseAsINR(ledgerTotals.cashReturnedPaise)} • Remaining Balance:{' '}
                      <strong className="text-[#123B66]">{formatPaiseAsINR(ledgerTotals.outstandingPaise)}</strong>
                      {ledgerTotals.shortfallDuePaise > 0 && (
                        <> • Shortfall Due to Employee: <strong className="text-blue-700">{formatPaiseAsINR(ledgerTotals.shortfallDuePaise)}</strong></>
                      )}
                    </p>
                  );
                })()}
              </div>
              <button
                type="button"
                onClick={() => setLedgerAdvanceId(null)}
                className="p-2 rounded-xl hover:bg-white text-[#667085]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-5">
              {ledgerBanner && (
                <div
                  className={`p-3 rounded-2xl border font-semibold flex items-center gap-2 ${
                    ledgerBanner.type === 'ok'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : 'bg-red-50 border-red-200 text-red-900'
                  }`}
                >
                  {ledgerBanner.type === 'ok' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                  )}
                  <span>{ledgerBanner.text}</span>
                </div>
              )}

              {/* Adjustments & Cash Returns Ledger History */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2">
                  <h5 className="font-extrabold text-[#172033] flex items-center gap-1.5">
                    <ArrowRightLeft className="w-4 h-4 text-[#3D78C5]" />
                    <span>Site & Local Expense Adjustments ({activeLedgerAdvance.adjustments.length})</span>
                  </h5>
                  {activeLedgerAdvance.adjustments.length === 0 ? (
                    <p className="text-[#667085]">No expense adjustments recorded yet.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {activeLedgerAdvance.adjustments.map((adj) => (
                        <div key={adj.id} className="p-2.5 rounded-xl bg-white border border-[#E4EAF1] flex justify-between gap-2">
                          <div>
                            <p className="font-bold text-[#172033]">
                              {adj.customerName || 'Site'} • {adj.category}
                            </p>
                            <p className="text-[11px] text-[#667085]">
                              {adj.date} — {adj.description}
                            </p>
                          </div>
                          <span className="font-mono font-extrabold text-[#123B66] shrink-0">
                            {formatPaiseAsINR(readClaimAmountPaise(adj as Record<string, any>, 'amountPaise', 'amount'))}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2">
                  <h5 className="font-extrabold text-[#172033] flex items-center gap-1.5">
                    <Banknote className="w-4 h-4 text-emerald-600" />
                    <span>Cash Returns & Shortfall Reimbursements</span>
                  </h5>
                  {activeLedgerAdvance.cashReturns.length === 0 &&
                  (activeLedgerAdvance.shortfallReimbursements || []).length === 0 ? (
                    <p className="text-[#667085]">No cash returns or shortfall settlements yet.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {activeLedgerAdvance.cashReturns.map((ret) => (
                        <div key={ret.id} className="p-2.5 rounded-xl bg-white border border-[#E4EAF1] flex justify-between gap-2">
                          <div>
                            <p className="font-bold text-emerald-800">
                              Cash Return ({ret.mode}) {ret.referenceNo ? `• ${ret.referenceNo}` : ''}
                            </p>
                            <p className="text-[11px] text-[#667085]">
                              {ret.returnedDate} {ret.remarks ? `— ${ret.remarks}` : ''}
                            </p>
                          </div>
                          <span className="font-mono font-extrabold text-emerald-700 shrink-0">
                            {formatPaiseAsINR(readClaimAmountPaise(ret as Record<string, any>, 'amountPaise', 'amount'))}
                          </span>
                        </div>
                      ))}
                      {(activeLedgerAdvance.shortfallReimbursements || []).map((re) => (
                        <div key={re.id} className="p-2.5 rounded-xl bg-blue-50/70 border border-blue-200 flex justify-between gap-2">
                          <div>
                            <p className="font-bold text-[#123B66]">
                              Shortfall Reimbursed ({re.mode}) {re.referenceNo ? `• ${re.referenceNo}` : ''}
                            </p>
                            <p className="text-[11px] text-[#667085]">{re.reimbursedDate}</p>
                          </div>
                          <span className="font-mono font-extrabold text-[#123B66] shrink-0">
                            {formatPaiseAsINR(readClaimAmountPaise(re as Record<string, any>, 'amountPaise', 'amount'))}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Admin Interactive Settlement Controls */}
              {isAdminPanel && activeLedgerAdvance.settlementStatus !== 'Closed' && (
                <div className="space-y-4 pt-2 border-t border-[#E4EAF1]">
                  {/* 1. Settle Claim Expenses */}
                  <div className="p-4 rounded-2xl bg-[#EAF2FB]/50 border border-[#CBE0F7] space-y-2.5">
                    <h5 className="font-extrabold text-[#123B66]">1. Adjust Advance Against Submitted Monthly Claim Expenses</h5>
                    <div className="flex flex-wrap items-center gap-3">
                      <select
                        value={selectedClaimId || employeeClaimsForLedger[0]?.id || ''}
                        onChange={(e) => setSelectedClaimId(e.target.value)}
                        className="flex-1 min-w-[220px] px-3 py-2 bg-white border border-[#CBE0F7] rounded-xl font-semibold"
                      >
                        {employeeClaimsForLedger.length === 0 ? (
                          <option value="">No submitted claims for this employee</option>
                        ) : (
                          employeeClaimsForLedger.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.claimMonthKey} ({c.status}) — Advance Claimed: {formatPaiseAsINR(getClaimTotalsPaise(c).advanceClaimedPaise)}
                            </option>
                          ))
                        )}
                      </select>
                      <label className="inline-flex items-center gap-1.5 font-semibold text-[#172033]">
                        <input
                          type="checkbox"
                          checked={includeLocalExpenses}
                          onChange={(e) => setIncludeLocalExpenses(e.target.checked)}
                        />
                        <span>Include eligible local expenses</span>
                      </label>
                      <button
                        type="button"
                        disabled={isSubmitting || !(selectedClaimId || employeeClaimsForLedger[0]?.id)}
                        onClick={() =>
                          runAction(
                            {
                              action: 'adjust_claim',
                              advanceId: activeLedgerAdvance.id,
                              claimId: selectedClaimId || employeeClaimsForLedger[0]?.id,
                              includeLocalExpenses,
                            },
                            'Claim expenses adjusted against advance ledger.'
                          )
                        }
                        className="px-4 py-2 rounded-xl font-bold text-white bg-[#123B66] hover:bg-[#1a4a7f] disabled:opacity-50"
                      >
                        Adjust Claim Expenses
                      </button>
                    </div>
                  </div>

                  {/* 2. Manual Local/Site Adjustment & Record Cash Return */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2.5">
                      <h5 className="font-extrabold text-[#172033]">2. Record Direct Local / Site Adjustment</h5>
                      <div className="grid grid-cols-2 gap-2">
                        <select
                          value={manualCategory}
                          onChange={(e) => setManualCategory(e.target.value as ExpenseCategoryKey)}
                          className="px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-xl"
                        >
                          <option value="public_transport">Public Transport</option>
                          <option value="cab_taxi">Cab / Taxi</option>
                          <option value="meals">Meals</option>
                          <option value="lodge_hotel">Lodge / Hotel</option>
                          <option value="parking">Parking</option>
                          <option value="tolls">Tolls</option>
                          <option value="other_approved">Other Approved</option>
                        </select>
                        <input
                          type="date"
                          value={manualDate}
                          onChange={(e) => setManualDate(e.target.value)}
                          className="px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-xl font-mono"
                        />
                      </div>
                      <div className="flex gap-2">
                        <input
                          type="number"
                          min="1"
                          placeholder="Amount ₹"
                          value={manualAmount}
                          onChange={(e) => setManualAmount(e.target.value)}
                          className="w-28 px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-xl font-mono font-bold"
                        />
                        <input
                          type="text"
                          placeholder="Expense description..."
                          value={manualDesc}
                          onChange={(e) => setManualDesc(e.target.value)}
                          className="flex-1 px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-xl"
                        />
                      </div>
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={async () => {
                          const parsedManual = parseExactRupeeInputToPaise(manualAmount, { allowZero: false });
                          if (!parsedManual.ok) {
                            setLedgerBanner({ type: 'err', text: `Adjustment amount: ${parsedManual.error}` });
                            return;
                          }
                          const ok = await runAction(
                            {
                              action: 'adjust_manual',
                              advanceId: activeLedgerAdvance.id,
                              category: manualCategory,
                              date: manualDate,
                              amount: parsedManual.rupees,
                              amountPaise: parsedManual.paise,
                              description: manualDesc.trim(),
                              requestId: `ADJ-${Date.now()}-${Math.floor(Math.random() * 100000)}`,
                            },
                            'Direct site/local expense adjusted.'
                          );
                          if (ok) {
                            setManualAmount('');
                            setManualDesc('');
                          }
                        }}
                        className="px-3.5 py-1.5 rounded-xl font-bold text-[#123B66] bg-white hover:bg-[#EAF2FB] border border-[#CBE0F7] disabled:opacity-50"
                      >
                        Add Expense Adjustment
                      </button>
                    </div>

                    <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2.5">
                      <h5 className="font-extrabold text-[#172033]">3. Record Cash / Bank / UPI Return</h5>
                      <div className="grid grid-cols-3 gap-2">
                        <input
                          type="number"
                          min="1"
                          placeholder="Return ₹"
                          value={cashAmount}
                          onChange={(e) => setCashAmount(e.target.value)}
                          className="px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-xl font-mono font-bold"
                        />
                        <select
                          value={cashMode}
                          onChange={(e) => setCashMode(e.target.value as any)}
                          className="px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-xl font-semibold"
                        >
                          <option value="Cash">Cash</option>
                          <option value="Bank Transfer">Bank Transfer</option>
                          <option value="UPI">UPI</option>
                        </select>
                        <input
                          type="date"
                          value={cashDate}
                          onChange={(e) => setCashDate(e.target.value)}
                          className="px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-xl font-mono"
                        />
                      </div>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          placeholder="Ref # (req for Bank/UPI)"
                          value={cashRef}
                          onChange={(e) => setCashRef(e.target.value)}
                          className="flex-1 px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-xl"
                        />
                        <input
                          type="text"
                          placeholder="Remarks"
                          value={cashRemarks}
                          onChange={(e) => setCashRemarks(e.target.value)}
                          className="flex-1 px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-xl"
                        />
                      </div>
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={async () => {
                          const parsedCash = parseExactRupeeInputToPaise(cashAmount, { allowZero: false });
                          if (!parsedCash.ok) {
                            setLedgerBanner({ type: 'err', text: `Return amount: ${parsedCash.error}` });
                            return;
                          }
                          const ok = await runAction(
                            {
                              action: 'record_cash_return',
                              advanceId: activeLedgerAdvance.id,
                              amount: parsedCash.rupees,
                              amountPaise: parsedCash.paise,
                              returnedDate: cashDate,
                              mode: cashMode,
                              referenceNo: cashRef.trim() || undefined,
                              remarks: cashRemarks.trim() || undefined,
                              idempotencyKey: `RET-${Date.now()}-${Math.floor(Math.random() * 100000)}`,
                            },
                            'Cash return recorded cleanly on advance ledger.'
                          );
                          if (ok) {
                            setCashAmount('');
                            setCashRef('');
                            setCashRemarks('');
                          }
                        }}
                        className="px-3.5 py-1.5 rounded-xl font-bold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50"
                      >
                        Record Return
                      </button>
                    </div>
                  </div>

                  {/* 4. Reimburse Shortfall (when expenses > advance) */}
                  {getAdvanceTotalsPaise(activeLedgerAdvance).shortfallDuePaise > 0 && (
                    <div className="p-4 rounded-2xl bg-blue-50/70 border border-blue-200 space-y-2.5">
                      <h5 className="font-extrabold text-[#123B66]">
                        4. Reimburse Employee Expense Shortfall ({formatPaiseAsINR(getAdvanceTotalsPaise(activeLedgerAdvance).shortfallDuePaise)} due)
                      </h5>
                      <div className="flex flex-wrap gap-2 items-center">
                        <input
                          type="number"
                          min="1"
                          step="0.01"
                          placeholder={String(fromPaise(getAdvanceTotalsPaise(activeLedgerAdvance).shortfallDuePaise))}
                          value={reimbAmount}
                          onChange={(e) => setReimbAmount(e.target.value)}
                          className="w-32 px-3 py-1.5 bg-white border border-blue-200 rounded-xl font-mono font-bold"
                        />
                        <select
                          value={reimbMode}
                          onChange={(e) => setReimbMode(e.target.value as any)}
                          className="px-3 py-1.5 bg-white border border-blue-200 rounded-xl font-semibold"
                        >
                          <option value="Bank Transfer">Bank Transfer</option>
                          <option value="UPI">UPI</option>
                          <option value="Cash">Cash</option>
                        </select>
                        <input
                          type="date"
                          value={reimbDate}
                          onChange={(e) => setReimbDate(e.target.value)}
                          className="px-3 py-1.5 bg-white border border-blue-200 rounded-xl font-mono"
                        />
                        <input
                          type="text"
                          placeholder="Transaction / UPI Reference *"
                          value={reimbRef}
                          onChange={(e) => setReimbRef(e.target.value)}
                          className="flex-1 min-w-[160px] px-3 py-1.5 bg-white border border-blue-200 rounded-xl"
                        />
                        <button
                          type="button"
                          disabled={isSubmitting}
                          onClick={async () => {
                            const shortfallPaise = getAdvanceTotalsPaise(activeLedgerAdvance).shortfallDuePaise;
                            const rawReimb = reimbAmount.trim() || String(fromPaise(shortfallPaise));
                            const parsedReimb = parseExactRupeeInputToPaise(rawReimb, { allowZero: false });
                            if (!parsedReimb.ok) {
                              setLedgerBanner({ type: 'err', text: `Shortfall reimbursement: ${parsedReimb.error}` });
                              return;
                            }
                            const ok = await runAction(
                              {
                                action: 'reimburse_shortfall',
                                advanceId: activeLedgerAdvance.id,
                                amount: parsedReimb.rupees,
                                amountPaise: parsedReimb.paise,
                                reimbursedDate: reimbDate,
                                mode: reimbMode,
                                referenceNo: reimbRef.trim() || undefined,
                                idempotencyKey: `REIMB-${Date.now()}-${Math.floor(Math.random() * 100000)}`,
                              },
                              'Employee expense shortfall reimbursed cleanly.'
                            );
                            if (ok) {
                              setReimbAmount('');
                              setReimbRef('');
                            }
                          }}
                          className="px-4 py-1.5 rounded-xl font-bold text-white bg-[#123B66] hover:bg-[#1a4a7f] disabled:opacity-50"
                        >
                          Reimburse Shortfall
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Confirm & Close Ledger */}
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                    <span className="text-[11px] text-[#667085] flex items-center gap-1.5">
                      <Lock className="w-3.5 h-3.5" />
                      Ledger closure requires ₹0.00 remaining balance & ₹0.00 unpaid shortfall.
                    </span>
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() =>
                        runAction(
                          { action: 'close_ledger', advanceId: activeLedgerAdvance.id },
                          'Advance ledger confirmed and permanently closed.'
                        )
                      }
                      className="px-5 py-2 rounded-xl font-extrabold text-white bg-[#123B66] hover:bg-[#1a4a7f] flex items-center gap-1.5 disabled:opacity-50"
                    >
                      <FileCheck2 className="w-4 h-4 text-[#F5C542]" />
                      <span>Confirm & Close Advance Ledger</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  );
};
