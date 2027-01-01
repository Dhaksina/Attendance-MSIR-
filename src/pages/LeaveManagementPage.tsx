import React, { useEffect, useState } from 'react';
import {
  CalendarDays,
  Plus,
  Clock,
  CheckCircle2,
  XCircle,
  AlertCircle,
  FileText,
  Upload,
  Calendar,
  X,
  Sparkles,
  Timer,
} from 'lucide-react';
import { useAttendance } from '../context/AttendanceContext';
import { useAuth } from '../context/AuthContext';
import { LeaveRequest, LeaveSettlementProposal } from '../types';
import { fetchLeaveSettlementProposalsApi } from '../services/authApi';
import {
  deleteLeaveAttachmentFile,
  openLeaveAttachmentFile,
  uploadLeaveAttachmentFile,
  validateLeaveAttachmentFile,
} from '../services/leaveStorageService';
import {
  calculateLeaveDaysAndDates,
  computeProbationDates,
  expandCalendarDatesBetween,
} from '../utils/leavePolicyEngine';
import {
  DEFAULT_WEEKLY_OFF_DAYS,
  getCompanyDateString,
  getIstDateString,
  getWeekdayFromIso,
  isWeekendIso,
} from '../utils/dateUtils';
import {
  getCompOffCreditAwardDate,
  getCompOffCreditPaidPaise,
  getCompOffDisplayState,
  getCompOffPayoutAmountsPaise,
  isCompOffCreditEligibleForLeave,
  isLegacyRetrospectiveCompOffCredit,
  summarizeCompOffCreditsWithPendingPayout,
} from '../utils/compOffHelpers';
import { ModalPortal, PageHeader, StateBanner } from '../components/ui';
import { formatPaiseAsINR } from '../utils/moneyEngine';

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function getDayLabelFromIso(iso?: string): string {
  if (!iso) return 'Weekly Off';
  const dow = getWeekdayFromIso(iso);
  return dow >= 0 ? WEEKDAY_NAMES[dow] : 'Weekly Off';
}

export const LeaveManagementPage: React.FC = () => {
  const {
    leaveBalances,
    leaveLedger,
    effectiveLeavePolicy,
    leaveRequests,
    applyLeave,
    cancelLeaveRequest,
    requestLeaveCancellation,
    compOffCredits,
    compOffPayouts,
    isLoadingCompOffHistory,
    compOffHistoryError,
    hasLoadedFullCompOffHistory,
    loadHistoricalCompOffData,
    attendanceCalendarPolicy,
  } = useAttendance();
  const { user, companyId } = useAuth();
  const [myProposals, setMyProposals] = useState<LeaveSettlementProposal[]>([]);
  const [cancelTarget, setCancelTarget] = useState<LeaveRequest | null>(null);
  const [cancelMode, setCancelMode] = useState<'full' | 'half_day' | 'partial'>('full');
  const [selectedCancelDates, setSelectedCancelDates] = useState<string[]>([]);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [isSubmittingCancel, setIsSubmittingCancel] = useState(false);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const getSelectableLeaveDates = (req: LeaveRequest): string[] => {
    if (Array.isArray(req.approvedDates) && req.approvedDates.length > 0) {
      return [...req.approvedDates].sort();
    }
    const f = String(req.fromDate || '').trim();
    const t = String(req.toDate || f).trim();
    if (!f) return [];
    const reversedSet = new Set(Array.isArray(req.reversedDates) ? req.reversedDates : []);
    const allCal = expandCalendarDatesBetween(f, t);
    if (allCal.length === 0) return [f];
    const weeklyOffs = Array.isArray(attendanceCalendarPolicy?.weeklyOffDays)
      ? attendanceCalendarPolicy.weeklyOffDays
      : DEFAULT_WEEKLY_OFF_DAYS;
    const holidays = new Set<string>(
      Array.isArray(attendanceCalendarPolicy?.holidays)
        ? attendanceCalendarPolicy.holidays.map((h: any) => (typeof h === 'string' ? h : String(h?.date || '')))
        : []
    );
    const working = allCal.filter((iso) => !isWeekendIso(iso, weeklyOffs) && !holidays.has(iso));
    const ltLower = String(req.leaveType || '').toLowerCase();
    const isPerm = req.category === 'Permission' || ltLower.includes('permission');
    const isHalf = ltLower.includes('half day') || Number(req.days) === 0.5;
    const calc = calculateLeaveDaysAndDates({
      fromDate: f,
      toDate: t,
      isHalfDay: isHalf,
      isPermission: isPerm,
      sandwichLeaveEnabled: Boolean(effectiveLeavePolicy?.sandwichLeaveEnabled),
      workingDates: working.length > 0 ? working : allCal,
    });
    return calc.activeDates.filter((iso) => !reversedSet.has(iso));
  };

  const openApprovedCancelModal = (req: LeaveRequest) => {
    const dates = getSelectableLeaveDates(req);
    setCancelTarget(req);
    setCancelMode('full');
    setSelectedCancelDates(dates);
    setCancelReason('');
    setCancelError(null);
  };

  const handleSubmitApprovedCancellation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cancelTarget || isSubmittingCancel) return;
    const trimmed = cancelReason.trim();
    if (trimmed.length < 2) {
      setCancelError('Please provide a reason for requesting cancellation (minimum 2 characters).');
      return;
    }
    if (cancelMode === 'partial' && selectedCancelDates.length === 0) {
      setCancelError('Please select at least one date to cancel.');
      return;
    }
    setCancelError(null);
    setIsSubmittingCancel(true);
    try {
      await requestLeaveCancellation({
        requestId: cancelTarget.id,
        mode: cancelMode,
        ...(cancelMode === 'partial' ? { selectedDates: selectedCancelDates } : {}),
        ...(cancelMode === 'half_day' ? { cancelDays: 0.5 } : {}),
        reason: trimmed,
      });
      setActionSuccess(`Cancellation request submitted for ${cancelTarget.leaveType} (${cancelTarget.fromDate}).`);
      setCancelTarget(null);
    } catch (err: any) {
      setCancelError(err?.message || 'Unable to submit cancellation request.');
    } finally {
      setIsSubmittingCancel(false);
    }
  };

  useEffect(() => {
    let active = true;
    fetchLeaveSettlementProposalsApi()
      .then((res) => {
        if (active && Array.isArray(res.proposals)) {
          setMyProposals(res.proposals);
        }
      })
      .catch((err: any) => {
        if (active) {
          console.warn('Leave settlement proposals load failed:', err?.status || 'unknown');
          setPageError((prev) => prev || err?.message || 'Unable to load leave settlement proposals. Please refresh to retry.');
        }
      });
    return () => {
      active = false;
    };
  }, [user?.employeeId]);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [requestCategory, setRequestCategory] = useState<'Leave' | 'Permission'>('Leave');
  const [leaveType, setLeaveType] = useState<string>('Casual Leave');
  const [selectedCategoryCode, setSelectedCategoryCode] = useState<string>('CL');
  const [isHalfDaySelected, setIsHalfDaySelected] = useState<boolean>(false);
  const todayStr = getCompanyDateString(attendanceCalendarPolicy?.timezone) || getIstDateString();
  const [fromDate, setFromDate] = useState(todayStr);
  const [toDate, setToDate] = useState(todayStr);
  const [permFrom, setPermFrom] = useState('02:30 PM');
  const [permTo, setPermTo] = useState('04:30 PM');
  const [reason, setReason] = useState('');
  const [fileName, setFileName] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [openingAttachmentId, setOpeningAttachmentId] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submitInFlightRef = React.useRef(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!isModalOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isSubmitting) {
        setIsModalOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isModalOpen, isSubmitting]);
  const [pageError, setPageError] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const holidayDateSet = React.useMemo(() => {
    const activeHolidays = attendanceCalendarPolicy?.holidays ?? [];
    return new Set(activeHolidays.map((h) => h.date));
  }, [attendanceCalendarPolicy?.holidays]);

  const weeklyOffDays = attendanceCalendarPolicy?.weeklyOffDays ?? DEFAULT_WEEKLY_OFF_DAYS;

  const myCompOffCredits = React.useMemo(
    () =>
      compOffCredits
        .filter((c) => c.employeeId.toLowerCase() === (user?.employeeId || '').toLowerCase())
        .sort((a, b) => (b.earnedDate || '').localeCompare(a.earnedDate || '')),
    [compOffCredits, user?.employeeId]
  );

  const myCompOffPayouts = React.useMemo(
    () =>
      compOffPayouts
        .filter((p) => p.employeeId.toLowerCase() === (user?.employeeId || '').toLowerCase())
        .sort((a, b) => (b.monthKey || '').localeCompare(a.monthKey || '')),
    [compOffPayouts, user?.employeeId]
  );

  const selectedPolicyCat = React.useMemo(() => {
    const cats = Array.isArray(effectiveLeavePolicy?.categories) ? effectiveLeavePolicy!.categories : [];
    if (cats.length === 0) return null;
    if (selectedCategoryCode) {
      const byCode = cats.find(
        (c) => c.enabled && c.code.toUpperCase() === selectedCategoryCode.toUpperCase()
      );
      if (byCode) return byCode;
    }
    const lowerType = String(leaveType || '').trim().toLowerCase();
    return (
      cats.find(
        (c) =>
          c.enabled &&
          (c.code.toLowerCase() === lowerType || c.name.toLowerCase() === lowerType)
      ) || null
    );
  }, [effectiveLeavePolicy, selectedCategoryCode, leaveType]);

  const allowHalfDayForSelected = selectedPolicyCat ? selectedPolicyCat.allowHalfDay !== false : true;
  const allowBackdatedForSelected = selectedPolicyCat ? selectedPolicyCat.allowBackdated !== false : true;

  React.useEffect(() => {
    if (!allowHalfDayForSelected && isHalfDaySelected) {
      setIsHalfDaySelected(false);
    }
  }, [allowHalfDayForSelected, isHalfDaySelected]);

  // Calculate leave days using shared Stage 1 single-source engine (supports inclusive sandwich counting)
  const dateRangeInvalid = Boolean(fromDate && toDate && toDate < fromDate);
  const isHalfDayLeave = leaveType === 'Half Day Leave' || isHalfDaySelected;
  const leaveCalculation = React.useMemo(() => {
    if (!fromDate) return { days: 0, activeDates: [] as string[], sandwichApplied: false };
    const effectiveTo = isHalfDayLeave ? fromDate : toDate || fromDate;
    if (effectiveTo < fromDate) return { days: 0, activeDates: [] as string[], sandwichApplied: false };
    const allDates = expandCalendarDatesBetween(fromDate, effectiveTo);
    const workingDates = allDates.filter(
      (iso) => !isWeekendIso(iso, weeklyOffDays) && !holidayDateSet.has(iso)
    );
    return calculateLeaveDaysAndDates({
      fromDate,
      toDate: effectiveTo,
      isHalfDay: isHalfDayLeave,
      isPermission: requestCategory === 'Permission',
      sandwichLeaveEnabled: Boolean(effectiveLeavePolicy?.sandwichLeaveEnabled),
      workingDates,
    });
  }, [
    fromDate,
    toDate,
    isHalfDayLeave,
    requestCategory,
    effectiveLeavePolicy?.sandwichLeaveEnabled,
    holidayDateSet,
    weeklyOffDays,
  ]);
  const calculatedDays = leaveCalculation.days;
  const sandwichApplied = leaveCalculation.sandwichApplied;

  const probationStatus = React.useMemo(() => {
    if (!effectiveLeavePolicy?.probationPolicy?.enabled || !user?.joiningDate) {
      return { onProbation: false, firstEligibleDate: null as string | null };
    }
    const prob = computeProbationDates(
      user.joiningDate,
      Number(effectiveLeavePolicy.probationPolicy.durationMonths || 6)
    );
    const userProbationEndDate = (user as { probationEndDate?: string } | null)?.probationEndDate;
    const firstEligibleDate = userProbationEndDate || prob?.firstEligibleDate || null;
    const referenceDate = fromDate || todayStr;
    const onProbation = Boolean(firstEligibleDate && referenceDate < firstEligibleDate);
    return { onProbation, firstEligibleDate };
  }, [effectiveLeavePolicy, user, fromDate, todayStr]);

  const isSpecialOrFixedType = (val: string) =>
    val === 'Unpaid Leave (LOP)' ||
    val === 'Compensatory Off' ||
    val === 'Maternity/Paternity' ||
    val === 'Half Day Leave';

  React.useEffect(() => {
    if (leaveBalances.length > 0 && !isSpecialOrFixedType(leaveType)) {
      const exists = leaveBalances.some(
        (b) => b.categoryCode === selectedCategoryCode || b.type === leaveType
      );
      if (!exists) {
        setLeaveType(leaveBalances[0].type);
        setSelectedCategoryCode(leaveBalances[0].categoryCode || '');
      }
    }
  }, [leaveBalances, leaveType, selectedCategoryCode]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    setIsSubmitting(true);
    try {
    if (!reason.trim()) {
      setSubmitError('Please provide a reason for your request.');
      return;
    }
    if (!fromDate) {
      setSubmitError('Please select a valid start date.');
      return;
    }
    if (user?.joiningDate && fromDate < user.joiningDate) {
      setSubmitError(`Cannot apply leave prior to your joining date (${user.joiningDate}).`);
      return;
    }
    const effectiveEnd = requestCategory === 'Permission' || isHalfDayLeave ? fromDate : toDate || fromDate;
    if (user?.relievingDate && effectiveEnd > user.relievingDate) {
      setSubmitError(`Cannot apply leave after your relieving date (${user.relievingDate}).`);
      return;
    }
    if (requestCategory === 'Leave') {
      if (!allowHalfDayForSelected && isHalfDayLeave) {
        setSubmitError(
          `Half-day leave is not permitted for ${selectedPolicyCat?.name || leaveType} under company policy.`
        );
        return;
      }
      if (!allowBackdatedForSelected && fromDate < todayStr) {
        setSubmitError(
          `Backdated leave requests are not permitted for ${selectedPolicyCat?.name || leaveType} under company policy.`
        );
        return;
      }
      if (!isHalfDayLeave && dateRangeInvalid) {
        setSubmitError('End date ("To Date") cannot be earlier than start date ("From Date").');
        return;
      }
      if (calculatedDays <= 0) {
        setSubmitError('Selected date range contains only weekends or company holidays (0 working days).');
        return;
      }
      if (leaveType === 'Compensatory Off') {
        const todayIso = getIstDateString();
        const hasEligible = myCompOffCredits.some((c) => isCompOffCreditEligibleForLeave(c, fromDate, todayIso));
        if (!hasEligible) {
          setSubmitError(
            `No eligible Comp Off credit for ${fromDate}. Credits must already be awarded, fall in ${fromDate.slice(0, 7)}, and be used only for dates after the credit award date.`
          );
          return;
        }
      }
    }

    setSubmitError(null);
    let uploadedAttachment: Awaited<ReturnType<typeof uploadLeaveAttachmentFile>> | null = null;
    try {
      const resolvedLeaveType =
        requestCategory === 'Permission'
          ? 'Official Permission (1-2 Hours)'
          : isHalfDaySelected && !isSpecialOrFixedType(leaveType)
            ? `${leaveType} (Half Day)`
            : leaveType;
      const resolvedCatCode =
        requestCategory === 'Leave' && !isSpecialOrFixedType(leaveType)
          ? selectedCategoryCode || undefined
          : undefined;

      if (selectedFile && user?.employeeId && (companyId || user?.companyId)) {
        uploadedAttachment = await uploadLeaveAttachmentFile({
          companyId: companyId || user.companyId || '',
          employeeId: user.employeeId,
          leaveId: `LATT-${Date.now()}`,
          file: selectedFile,
        });
      }

      await applyLeave({
        category: requestCategory,
        categoryCode: resolvedCatCode,
        leaveType: resolvedLeaveType,
        fromDate,
        toDate: requestCategory === 'Permission' || isHalfDayLeave ? fromDate : toDate,
        permissionTime: requestCategory === 'Permission' ? `${permFrom} - ${permTo}` : undefined,
        days: requestCategory === 'Permission' ? 0.25 : calculatedDays,
        reason,
        attachmentName: uploadedAttachment?.attachmentName || fileName || undefined,
        attachmentPath: uploadedAttachment?.attachmentPath,
        attachmentContentType: uploadedAttachment?.attachmentContentType,
        attachmentSizeBytes: uploadedAttachment?.attachmentSizeBytes,
        employeeId: user?.employeeId || '',
        employeeName: user?.name || 'Staff Member',
        department: user?.department || 'General',
        avatarUrl: user?.avatarUrl,
      });
      setIsModalOpen(false);
      setReason('');
      setFileName('');
      setSelectedFile(null);
    } catch (err: any) {
      if (uploadedAttachment?.attachmentPath) {
        await deleteLeaveAttachmentFile(uploadedAttachment.attachmentPath).catch((cleanupErr: any) => {
          console.warn('Leave attachment cleanup failed:', cleanupErr?.code || 'unknown');
        });
      }
      setSubmitError(err?.message || 'Unable to submit leave request.');
    }
    } finally {
      submitInFlightRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleCancelLeave = async (id: string) => {
    setPageError(null);
    setCancellingId(id);
    try {
      await cancelLeaveRequest(id);
    } catch (err: any) {
      setPageError(err?.message || 'Unable to cancel leave request.');
    } finally {
      setCancellingId(null);
    }
  };

  const getStatusBadge = (req: LeaveRequest) => {
    switch (req.status) {
      case 'Approved':
        return (
          <div className="flex flex-col items-start gap-1">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
              <CheckCircle2 className="w-3.5 h-3.5" />
              Approved
            </span>
            {req.cancellationStatus === 'Pending' && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                <Clock className="w-3 h-3" />
                Cancellation Pending
              </span>
            )}
            {req.cancellationStatus === 'Rejected' && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-red-50 text-red-700 border border-red-200">
                <XCircle className="w-3 h-3" />
                Cancellation Rejected
              </span>
            )}
          </div>
        );
      case 'Reversed':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-slate-100 text-slate-700 border border-slate-300">
            <CheckCircle2 className="w-3.5 h-3.5" />
            Reversed
          </span>
        );
      case 'Pending':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-50 text-amber-700 border border-amber-200">
            <Clock className="w-3.5 h-3.5" />
            Pending Review
          </span>
        );
      case 'Rejected':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-red-50 text-red-600 border border-red-200">
            <XCircle className="w-3.5 h-3.5" />
            Rejected
          </span>
        );
      default:
        return null;
    }
  };

  const myLeaveRequests = leaveRequests.filter(
    (req) => !user?.employeeId || !req.employeeId || req.employeeId.toLowerCase() === user.employeeId.toLowerCase()
  );

  return (
    <div className="space-y-5 animate-fade-in pb-12">
      {/* Top Header */}
      <PageHeader
        title="Leave Management"
        subtitle="Monitor accrued paid leave balances, apply for time off, and track managerial approvals."
        actions={
          <button
            type="button"
            onClick={() => {
              setSubmitError(null);
              setIsModalOpen(true);
            }}
            className="min-h-[44px] px-4 py-2 rounded-[8px] font-semibold text-xs text-white bg-[#0F2D52] hover:bg-[#163F73] transition-colors inline-flex items-center justify-center gap-2"
          >
            <Plus className="w-4 h-4" />
            <span>Apply Leave</span>
          </button>
        }
      />

      {pageError && (
        <StateBanner
          variant="error"
          message={pageError}
          onDismiss={() => setPageError(null)}
        />
      )}

      {/* Leave Balance Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {leaveBalances.map((bal) => (
          <div
            key={bal.type}
            className="bg-white rounded-[12px] p-5 border border-[#E2E8F0] relative overflow-hidden flex flex-col justify-between"
          >
            {/* Ambient accent stripe */}
            <div
              className="absolute top-0 left-0 right-0 h-1.5"
              style={{ backgroundColor: bal.color }}
            />

            <div>
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-[#667085]">
                  {bal.type}
                </span>
                <span className="text-xs font-semibold px-2 py-0.5 rounded-md bg-[#F8FAFC] text-[#667085] border border-[#E4EAF1]">
                  Total: {bal.total}
                </span>
              </div>

              <div className="mt-4 flex items-baseline gap-2">
                <span className="text-3xl sm:text-4xl font-extrabold text-[#172033] tracking-tight font-mono">
                  {bal.available}
                </span>
                <span className="text-sm font-semibold text-[#667085]">Available</span>
              </div>

              <p className="text-xs text-[#667085] mt-2">
                {bal.used} days utilized
                {typeof bal.pendingReserved === 'number' && bal.pendingReserved > 0
                  ? ` · ${bal.pendingReserved} pending`
                  : ''}
              </p>
            </div>

            {/* Progress Bar */}
            <div className="mt-5 pt-3 border-t border-[#E4EAF1]/70">
              <div className="w-full bg-[#F1F5F9] h-2 rounded-full overflow-hidden">
                <div
                  className="h-full rounded-full transition-all duration-500"
                  style={{
                    backgroundColor: bal.color,
                    width: `${
                      bal.total > 0
                        ? Math.min(100, Math.max(0, (bal.available / bal.total) * 100))
                        : 0
                    }%`,
                  }}
                />
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Comp Off Credits & Month-End Payout Ledger (D1) */}
      <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#E4EAF1]/70">
          <div>
            <h3 className="font-bold text-[#172033] text-base">Compensatory Off (Weekly-Off / Sunday Work) Ledger</h3>
            <p className="text-xs text-[#667085] mt-0.5">
              1 credit earned per approved configured weekly-off attendance; unused credits encashed at month-end (monthly gross ÷ 30).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {(() => {
              const currentMonthKey = getCompanyDateString(attendanceCalendarPolicy?.timezone).slice(0, 7);
              const ledgerSum = summarizeCompOffCreditsWithPendingPayout(myCompOffCredits, currentMonthKey);
              return (
                <>
                  <span className="px-2.5 py-1 rounded-full font-bold bg-slate-50 text-[#172033] border border-slate-200 font-mono">
                    Earned: {ledgerSum.earned}
                  </span>
                  <span className="px-2.5 py-1 rounded-full font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 font-mono">
                    Available: {ledgerSum.available}
                  </span>
                  {ledgerSum.pendingPayout > 0 && (
                    <span className="px-2.5 py-1 rounded-full font-bold bg-amber-50 text-amber-800 border border-amber-200 font-mono">
                      Pending Payout: {ledgerSum.pendingPayout}
                    </span>
                  )}
                  <span className="px-2.5 py-1 rounded-full font-bold bg-blue-50 text-[#123B66] border border-blue-200 font-mono">
                    Used: {ledgerSum.used}
                  </span>
                  <span className="px-2.5 py-1 rounded-full font-bold bg-indigo-50 text-indigo-700 border border-indigo-200 font-mono">
                    Paid Out: {ledgerSum.paidOut}
                  </span>
                  <span className="px-2.5 py-1 rounded-full font-bold bg-slate-100 text-slate-700 border border-slate-300 font-mono">
                    Expired: {ledgerSum.expired}
                  </span>
                </>
              );
            })()}
            {!hasLoadedFullCompOffHistory && (
              <button
                type="button"
                disabled={isLoadingCompOffHistory}
                onClick={() => void loadHistoricalCompOffData()}
                className="px-3 py-1 rounded-full font-bold text-[#123B66] bg-[#EAF2FB] hover:bg-[#d8e8fa] border border-[#CBE0F7] disabled:opacity-50"
              >
                {isLoadingCompOffHistory ? 'Loading...' : 'Load Full History'}
              </button>
            )}
          </div>
        </div>

        {compOffHistoryError && (
          <div className="p-3 rounded-2xl bg-red-50 border border-red-200 flex items-center justify-between gap-2 text-xs text-red-800">
            <span>{compOffHistoryError}</span>
            <button
              type="button"
              onClick={() => void loadHistoricalCompOffData()}
              className="px-3 py-1 rounded-xl bg-red-600 text-white font-bold hover:bg-red-700"
            >
              Retry
            </button>
          </div>
        )}

        {myCompOffCredits.length === 0 ? (
          <p className="text-xs text-[#667085]">No Comp Off credits recorded yet.</p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            {myCompOffCredits.map((credit) => {
              const currentMonthKey = getCompanyDateString(attendanceCalendarPolicy?.timezone).slice(0, 7);
              const displayState = getCompOffDisplayState(credit, currentMonthKey);
              const awardDate = getCompOffCreditAwardDate(credit);
              const isLegacy = isLegacyRetrospectiveCompOffCredit(credit);
              const txRef = credit.usedLeaveRequestId || credit.payoutId || credit.id;
              return (
                <div
                  key={credit.id}
                  className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <span className="font-mono font-bold text-[#123B66] block">
                      {credit.dayName || getDayLabelFromIso(credit.earnedDate)} {credit.earnedDate}
                      {awardDate ? ` • Awarded ${awardDate}` : ''}
                    </span>
                    <span className="text-[11px] text-[#667085] block mt-0.5">
                      {credit.status === 'Used'
                        ? `Used on ${credit.usedDate || '-'}`
                        : credit.status === 'Paid'
                        ? `Paid Out in ${credit.payoutMonthKey || '-'} (${formatPaiseAsINR(getCompOffCreditPaidPaise(credit))})`
                        : credit.status === 'Expired'
                        ? `Expired ${credit.expiredAt ? credit.expiredAt.slice(0, 10) : ''}`
                        : credit.status === 'Rejected'
                        ? `Rejected by ${credit.rejectedBy || credit.approvedBy}: ${credit.rejectionReason || 'No reason provided'}`
                        : displayState.isPendingPayout
                        ? `Leave window closed • Approved by ${credit.approvedBy} (awaiting month-end payout)`
                        : `Approved by ${credit.approvedBy}`}
                    </span>
                    <span className="text-[10px] font-mono text-[#64748B] block mt-0.5 truncate">
                      Ref: {txRef}
                    </span>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <span
                      className={`px-2.5 py-0.5 rounded-full font-bold text-[10px] border ${
                        displayState.label === 'Available'
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : displayState.label === 'Pending Payout'
                          ? 'bg-amber-50 text-amber-800 border-amber-200'
                          : displayState.label === 'Used'
                          ? 'bg-blue-50 text-[#123B66] border-blue-200'
                          : displayState.label === 'Paid Out'
                          ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                          : displayState.label === 'Expired'
                          ? 'bg-slate-100 text-slate-700 border-slate-300'
                          : 'bg-red-50 text-red-700 border-red-200'
                      }`}
                    >
                      {displayState.label}
                    </span>
                    {isLegacy && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 text-[9px] font-bold">
                        Legacy Policy
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {myCompOffPayouts.length > 0 && (
          <div className="pt-3 border-t border-[#E4EAF1]/70 space-y-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-[#667085] block">
              Month-End Comp Off Cash Payout History
            </span>
            {myCompOffPayouts.map((p) => {
              const pAmounts = getCompOffPayoutAmountsPaise(p);
              return (
                <div
                  key={p.id}
                  className="px-3.5 py-2.5 rounded-xl bg-indigo-50/60 border border-indigo-200 flex items-center justify-between text-xs"
                >
                  <span className="font-semibold text-[#172033]">
                    Month <strong className="font-mono">{p.monthKey}</strong> • {p.creditsPaidCount} credit(s) × {formatPaiseAsINR(pAmounts.perDayRatePaise)} (Gross {formatPaiseAsINR(pAmounts.grossSalaryPaise)} ÷ 30)
                  </span>
                  <span className="font-mono font-extrabold text-indigo-700">
                    {formatPaiseAsINR(pAmounts.totalPayoutPaise)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Leave Policy Notice Card */}
      <div className="p-4 sm:p-5 rounded-2xl bg-[#EAF2FB]/60 border border-[#CBE0F7] flex items-start gap-3.5">
        <Sparkles className="w-5 h-5 text-[#3D78C5] flex-shrink-0 mt-0.5" />
        <div className="text-xs text-[#123B66] leading-relaxed">
          <span className="font-bold">Leave Guidelines:</span> Casual leave requests for 2 or more days require submission at least 48 hours in advance. Sick leaves exceeding 2 consecutive days require a certified medical practitioner note.
        </div>
      </div>

      {/* My Leave Requests Table */}
      <div className="bg-white rounded-3xl p-6 sm:p-7 border border-[#E4EAF1] shadow-soft-xs space-y-5">
        <div className="flex items-center justify-between pb-3 border-b border-[#E4EAF1]/70">
          <div>
            <h3 className="font-bold text-[#172033] text-base sm:text-lg">My Leave Requests</h3>
            <p className="text-xs text-[#667085] mt-0.5">History of submitted time-off requests</p>
          </div>
          <span className="text-xs font-semibold text-[#667085]">
            {myLeaveRequests.length} Total Applications
          </span>
        </div>

        {/* Table View */}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-[#F8FAFC] border-b border-[#E4EAF1] text-xs font-bold text-[#667085] uppercase tracking-wider">
              <tr>
                <th className="py-3.5 px-4">Leave Type</th>
                <th className="py-3.5 px-4">Dates</th>
                <th className="py-3.5 px-4">Duration</th>
                <th className="py-3.5 px-4">Reason & Notes</th>
                <th className="py-3.5 px-4">Status</th>
                <th className="py-3.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4EAF1]/70">
              {myLeaveRequests.map((req) => {
                const isPermission = req.category === 'Permission' || req.leaveType.toLowerCase().includes('permission');
                return (
                  <tr key={req.id} className="hover:bg-[#F8FAFC] transition-colors">
                    <td className="py-4 px-4 font-bold text-[#172033] whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        {isPermission ? (
                          <div className="w-7 h-7 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center flex-shrink-0">
                            <Timer className="w-4 h-4" />
                          </div>
                        ) : (
                          <div className="w-7 h-7 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center flex-shrink-0">
                            <Calendar className="w-4 h-4" />
                          </div>
                        )}
                        <div>
                          <span>{req.leaveType}</span>
                          <span className="block text-[10px] text-[#667085] font-mono font-normal">
                            Ref: {req.id}
                          </span>
                        </div>
                      </div>
                    </td>

                    <td className="py-4 px-4 whitespace-nowrap text-xs text-[#172033] font-medium">
                      {isPermission ? (
                        <div>
                          <span className="font-bold">{req.fromDate}</span>
                          <span className="block text-[11px] text-amber-700 font-mono font-semibold">
                            {req.permissionTime || '02:30 PM - 04:30 PM'}
                          </span>
                        </div>
                      ) : (
                        <span>{req.fromDate} to {req.toDate}</span>
                      )}
                    </td>

                    <td className="py-4 px-4 whitespace-nowrap">
                      <span
                        className={`text-xs font-bold font-mono px-2 py-0.5 rounded-md ${
                          isPermission ? 'bg-amber-50 text-amber-800' : 'bg-[#EAF2FB] text-[#3D78C5]'
                        }`}
                      >
                        {isPermission
                          ? req.permissionTime || '1-2 Hours'
                          : req.days === 0.5
                          ? '0.5 day'
                          : `${req.days} ${req.days === 1 ? 'day' : 'days'}`}
                      </span>
                    </td>

                  <td className="py-4 px-4 text-xs text-[#667085] max-w-xs">
                    <p className="line-clamp-1">{req.reason}</p>
                    {req.cancellationStatus === 'Pending' && req.cancellationRequest && (
                      <p className="text-[11px] text-amber-800 font-semibold mt-1">
                        Cancel Req: {req.cancellationRequest.requestedDays}d ({req.cancellationRequest.requestedDates?.join(', ')}) — {req.cancellationRequest.reason}
                      </p>
                    )}
                    {Number(req.reversedDays || 0) > 0 && (
                      <p className="text-[11px] text-[#475467] font-medium mt-1">
                        Reversed: {req.reversedDays}d{req.reversedDates?.length ? ` (${req.reversedDates.join(', ')})` : ''}
                      </p>
                    )}
                    {Array.isArray(req.reversalHistory) && req.reversalHistory.length > 0 && (
                      <p className="text-[10px] text-[#667085] mt-0.5">
                        History: {req.reversalHistory.map((h) => `#${h.seq} ${h.status} (${h.requestedDays}d)`).join(' • ')}
                      </p>
                    )}
                    {req.attachmentName && (
                      req.attachmentPath ? (
                        <button
                          type="button"
                          disabled={openingAttachmentId === req.id}
                          onClick={async () => {
                            setOpeningAttachmentId(req.id);
                            try {
                              await openLeaveAttachmentFile(req.attachmentPath!);
                            } catch (err: any) {
                              setPageError(err?.message || 'Unable to open attachment.');
                            } finally {
                              setOpeningAttachmentId(null);
                            }
                          }}
                          className="inline-flex items-center gap-1 text-[11px] text-[#3D78C5] font-semibold mt-1 hover:underline disabled:opacity-50"
                        >
                          <FileText className="w-3 h-3" />
                          <span>{openingAttachmentId === req.id ? 'Opening...' : req.attachmentName}</span>
                        </button>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[11px] text-[#3D78C5] font-medium mt-1">
                          <FileText className="w-3 h-3" />
                          {req.attachmentName}
                        </span>
                      )
                    )}
                  </td>

                  <td className="py-4 px-4 whitespace-nowrap">
                    {getStatusBadge(req)}
                  </td>

                  <td className="py-4 px-4 text-right whitespace-nowrap">
                    {req.status === 'Pending' ? (
                      <button
                        onClick={() => handleCancelLeave(req.id)}
                        disabled={cancellingId === req.id}
                        className="text-xs font-semibold text-red-600 hover:text-red-700 hover:underline disabled:opacity-50"
                      >
                        {cancellingId === req.id ? 'Cancelling...' : 'Cancel'}
                      </button>
                    ) : req.status === 'Approved' && req.cancellationStatus !== 'Pending' ? (
                      <button
                        type="button"
                        onClick={() => openApprovedCancelModal(req)}
                        className="text-xs font-semibold text-[#123B66] hover:text-[#3D78C5] hover:underline"
                      >
                        Request Cancellation
                      </button>
                    ) : (
                      <span className="text-xs text-[#667085]">
                        {req.reviewedBy ? `Reviewed by ${req.reviewedBy}` : '-'}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Leave Ledger Transaction History (B5.2 Signed-Delta Ledger) */}
      {leaveLedger.length > 0 && (
        <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
          <div>
            <h3 className="font-bold text-[#172033] text-base sm:text-lg">
              Leave Balance Ledger
            </h3>
            <p className="text-xs text-[#667085] mt-0.5">
              Immutable credit, reservation, usage, and reversal transactions
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F8FAFC] border-b border-[#E4EAF1] text-[11px] font-bold text-[#667085] uppercase tracking-wider">
                <tr>
                  <th className="py-2.5 px-3">Date</th>
                  <th className="py-2.5 px-3">Category</th>
                  <th className="py-2.5 px-3">Transaction</th>
                  <th className="py-2.5 px-3 text-right">Days Delta</th>
                  <th className="py-2.5 px-3 text-right">Reserved Delta</th>
                  <th className="py-2.5 px-3">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4EAF1]/70">
                {leaveLedger
                  .filter(
                    (tx) =>
                      !user?.employeeId ||
                      tx.employeeId.toLowerCase() === user.employeeId.toLowerCase()
                  )
                  .slice(0, 20)
                  .map((tx) => (
                    <tr key={tx.id} className="hover:bg-[#F8FAFC]">
                      <td className="py-2.5 px-3 font-mono text-[#475467]">
                        {String(tx.createdAt || '').slice(0, 10)}
                      </td>
                      <td className="py-2.5 px-3 font-bold text-[#123B66]">{tx.categoryCode}</td>
                      <td className="py-2.5 px-3 font-mono text-[#172033]">{tx.txType}</td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold">
                        {tx.daysDelta > 0 ? `+${tx.daysDelta}` : tx.daysDelta}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono">
                        {(() => {
                          const totalRes =
                            Number(tx.reservedDelta || 0) +
                            Number(tx.allocationReservedDelta || 0) +
                            Number(tx.settlementReservedDelta || 0);
                          return totalRes ? (totalRes > 0 ? `+${totalRes}` : totalRes) : '0';
                        })()}
                      </td>
                      <td className="py-2.5 px-3 text-[#667085]">{tx.reason || tx.periodKey}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {myProposals.length > 0 && (
        <div className="bg-white rounded-[12px] border border-[#E2E8F0] overflow-hidden">
          <div className="px-6 py-4 border-b border-[#E2E8F0]">
            <h3 className="font-bold text-[#172033]">Allocation &amp; Encashment Proposals</h3>
            <p className="text-xs text-[#667085] mt-0.5">
              Read-only status of your quarter/year-end carry-forward, encashment (days), and expiry drafts.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-[#F8FAFC] border-b border-[#E4EAF1] text-[#667085] font-semibold">
                  <th className="py-2.5 px-3">Period</th>
                  <th className="py-2.5 px-3">Category</th>
                  <th className="py-2.5 px-3">CF / Encash / Exp</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3">Remarks</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4EAF1]/70">
                {myProposals.slice(0, 15).map((p) => (
                  <tr key={p.id} className="hover:bg-[#F8FAFC]">
                    <td className="py-2.5 px-3 font-semibold text-[#172033]">{p.periodKey}</td>
                    <td className="py-2.5 px-3 font-bold text-[#123B66]">{p.categoryName} ({p.categoryCode})</td>
                    <td className="py-2.5 px-3 text-[#334155]">
                      CF {p.carryForwardDays ?? 0}d • Encash {p.payableDays ?? 0}d • Exp {p.expiredDays ?? 0}d
                    </td>
                    <td className="py-2.5 px-3 font-semibold">{p.status}</td>
                    <td className="py-2.5 px-3 text-[#667085]">{p.reviewRemarks || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {actionSuccess && (
        <StateBanner
          variant="success"
          title="Leave Cancellation Requested"
          message={actionSuccess}
          onDismiss={() => setActionSuccess(null)}
        />
      )}

      {/* Request Approved Leave Cancellation Modal */}
      {cancelTarget && (
        <ModalPortal>
        <div className="fixed inset-0 z-[60] bg-[#172033]/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-lg w-full p-6 sm:p-7 border border-[#E4EAF1] shadow-2xl space-y-5 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4EAF1]">
              <div>
                <h3 className="font-extrabold text-[#172033] text-lg">Request Leave Cancellation</h3>
                <p className="text-xs text-[#667085] mt-0.5">
                  {cancelTarget.leaveType} • {cancelTarget.fromDate === cancelTarget.toDate ? cancelTarget.fromDate : `${cancelTarget.fromDate} to ${cancelTarget.toDate}`} ({cancelTarget.days}d remaining)
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCancelTarget(null)}
                className="p-2 rounded-xl text-[#667085] hover:bg-[#F8FAFC]"
              >
                <XCircle className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSubmitApprovedCancellation} className="space-y-4">
              {(() => {
                const ltLower = String(cancelTarget.leaveType || '').toLowerCase();
                const isCompOrPerm =
                  cancelTarget.category === 'Permission' ||
                  ltLower.includes('permission') ||
                  ltLower.includes('comp');
                const canHalfDay = !isCompOrPerm && (Number(cancelTarget.days) === 1 || Number(cancelTarget.days) === 0.5);
                const selectableDates = getSelectableLeaveDates(cancelTarget);
                const canPartialDates = !isCompOrPerm && selectableDates.length > 1;
                return (
                  <>
                    <div>
                      <label className="block text-xs font-bold text-[#172033] mb-1.5">Cancellation Type</label>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setCancelMode('full');
                            setSelectedCancelDates(selectableDates);
                          }}
                          className={`px-3 py-2 rounded-xl text-xs font-bold border text-center ${
                            cancelMode === 'full'
                              ? 'bg-[#123B66] text-white border-[#123B66]'
                              : 'bg-[#F8FAFC] text-[#172033] border-[#E4EAF1]'
                          }`}
                        >
                          Full ({cancelTarget.days}d)
                        </button>
                        {canHalfDay && (
                          <button
                            type="button"
                            onClick={() => {
                              setCancelMode('half_day');
                              setSelectedCancelDates(selectableDates.slice(0, 1));
                            }}
                            className={`px-3 py-2 rounded-xl text-xs font-bold border text-center ${
                              cancelMode === 'half_day'
                                ? 'bg-[#123B66] text-white border-[#123B66]'
                                : 'bg-[#F8FAFC] text-[#172033] border-[#E4EAF1]'
                            }`}
                          >
                            Half-Day (0.5d)
                          </button>
                        )}
                        {canPartialDates && (
                          <button
                            type="button"
                            onClick={() => {
                              setCancelMode('partial');
                              setSelectedCancelDates(selectableDates.slice(0, 1));
                            }}
                            className={`px-3 py-2 rounded-xl text-xs font-bold border text-center ${
                              cancelMode === 'partial'
                                ? 'bg-[#123B66] text-white border-[#123B66]'
                                : 'bg-[#F8FAFC] text-[#172033] border-[#E4EAF1]'
                            }`}
                          >
                            Select Dates
                          </button>
                        )}
                      </div>
                    </div>

                    {cancelMode === 'partial' && (
                      <div>
                        <label className="block text-xs font-bold text-[#172033] mb-1.5">
                          Select Exact Dates to Cancel ({selectedCancelDates.length} selected)
                        </label>
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-40 overflow-y-auto p-2 bg-[#F8FAFC] rounded-xl border border-[#E4EAF1]">
                          {selectableDates.map((d) => {
                            const checked = selectedCancelDates.includes(d);
                            return (
                              <label
                                key={d}
                                className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-mono cursor-pointer border ${
                                  checked
                                    ? 'bg-[#EAF2FB] text-[#123B66] border-[#3D78C5] font-bold'
                                    : 'bg-white text-[#475467] border-[#E4EAF1]'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => {
                                    setSelectedCancelDates((prev) =>
                                      prev.includes(d)
                                        ? prev.filter((x) => x !== d)
                                        : [...prev, d].sort()
                                    );
                                  }}
                                />
                                <span>{d}</span>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </>
                );
              })()}

              <div>
                <label className="block text-xs font-bold text-[#172033] mb-1.5">
                  Reason for Cancellation <span className="text-red-500">*</span>
                </label>
                <textarea
                  rows={3}
                  required
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  placeholder="Explain why you need to cancel this approved leave..."
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs font-medium text-[#172033]"
                />
              </div>

              {cancelError && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2 text-xs text-red-700">
                  <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                  <span className="font-semibold">{cancelError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setCancelTarget(null)}
                  className="px-4 py-2.5 rounded-xl text-xs font-bold text-[#667085] hover:bg-[#F8FAFC]"
                >
                  Close
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingCancel}
                  className="px-5 py-2.5 rounded-xl font-bold text-xs text-white bg-[#123B66] hover:bg-[#1a4b7f] transition-colors disabled:opacity-50"
                >
                  {isSubmittingCancel ? 'Submitting...' : 'Submit Cancellation Request'}
                </button>
              </div>
            </form>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Apply Leave Modal Form */}
      {isModalOpen && (
        <ModalPortal>
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget && !isSubmitting) {
              setIsModalOpen(false);
            }
          }}
          className="fixed inset-0 z-[60] bg-black/40 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="apply-leave-modal-title"
            className="bg-white rounded-3xl p-6 sm:p-8 max-w-lg w-full max-h-[90vh] overflow-y-auto border border-[#E4EAF1] shadow-soft-xl relative"
          >
            <button
              type="button"
              aria-label="Close modal"
              onClick={() => setIsModalOpen(false)}
              className="absolute top-6 right-6 p-2 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB] transition-colors"
            >
              <X className="w-5 h-5" />
            </button>

            <div>
              <span className="text-xs font-bold uppercase tracking-wider text-[#3D78C5]">
                New Request
              </span>
              <h3 id="apply-leave-modal-title" className="text-xl font-extrabold text-[#172033] tracking-tight mt-1">
                {requestCategory === 'Permission' ? 'Apply for Short Permission' : 'Apply for Leave'}
              </h3>
              <p className="text-xs text-[#667085] mt-1">
                {requestCategory === 'Permission'
                  ? 'Request an authorized 1-2 hour permission window during work hours.'
                  : 'Fill in your leave details for managerial review.'}
              </p>
            </div>

            {/* Category Switcher Tabs */}
            <div className="flex items-center gap-2 p-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-2xl mt-4">
              <button
                type="button"
                onClick={() => setRequestCategory('Leave')}
                className={`flex-1 py-2 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 ${
                  requestCategory === 'Leave'
                    ? 'bg-[#123B66] text-white shadow-soft-xs'
                    : 'text-[#667085] hover:text-[#172033]'
                }`}
              >
                <Calendar className="w-3.5 h-3.5" />
                <span>Full-Day Leave</span>
              </button>

              <button
                type="button"
                onClick={() => setRequestCategory('Permission')}
                className={`flex-1 py-2 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 ${
                  requestCategory === 'Permission'
                    ? 'bg-[#123B66] text-white shadow-soft-xs'
                    : 'text-[#667085] hover:text-[#172033]'
                }`}
              >
                <Timer className="w-3.5 h-3.5 text-[#F5C542]" />
                <span>Short Permission (1-2 Hours)</span>
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4 mt-4">
              {requestCategory === 'Leave' ? (
                <>
                  {probationStatus.onProbation && (
                    <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 font-medium">
                      Probation Period Active (eligible from{' '}
                      <span className="font-mono font-bold">{probationStatus.firstEligibleDate}</span>):
                      {effectiveLeavePolicy?.probationPolicy?.blockPaidLeaveDuringProbation
                        ? ' Paid leave is blocked during probation; Unpaid Leave (LOP) is available.'
                        : ' Prorated leave rules apply.'}
                    </div>
                  )}

                  <div>
                    <label className="text-xs font-bold text-[#172033] block mb-1.5">Leave Type</label>
                    <select
                      value={leaveType}
                      onChange={(e) => {
                        const next = e.target.value;
                        setLeaveType(next);
                        const matched = leaveBalances.find((b) => b.type === next);
                        setSelectedCategoryCode(matched?.categoryCode || '');
                        if (isSpecialOrFixedType(next)) {
                          setIsHalfDaySelected(false);
                        }
                        if (next === 'Half Day Leave') {
                          setToDate(fromDate);
                        }
                      }}
                      className="w-full px-3.5 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
                    >
                      {leaveBalances.map((b) => (
                        <option key={b.categoryCode || b.type} value={b.type}>
                          {b.type} ({b.available} Available)
                        </option>
                      ))}
                      <option value="Unpaid Leave (LOP)">Unpaid Leave (LOP)</option>
                      <option value="Compensatory Off">Compensatory Off</option>
                      <option value="Maternity/Paternity">Maternity/Paternity</option>
                    </select>
                  </div>

                  {!isSpecialOrFixedType(leaveType) && (
                    allowHalfDayForSelected ? (
                      <label className="flex items-center gap-2 text-xs font-semibold text-[#172033] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={isHalfDaySelected}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setIsHalfDaySelected(checked);
                            if (checked) setToDate(fromDate);
                          }}
                          className="rounded border-[#CBD5E1] text-[#123B66] focus:ring-[#3D78C5]"
                        />
                        <span>Apply as Half Day (0.5 Day)</span>
                      </label>
                    ) : (
                      <p className="text-[11px] font-medium text-[#64748B]">
                        Half-day leave is not permitted for {selectedPolicyCat?.name || leaveType} under company policy.
                      </p>
                    )
                  )}

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-xs font-bold text-[#172033] block mb-1.5">From Date</label>
                      <input
                        type="date"
                        value={fromDate}
                        min={!allowBackdatedForSelected ? todayStr : undefined}
                        onChange={(e) => {
                          const v = e.target.value;
                          setFromDate(v);
                          if (isHalfDayLeave || toDate < v) {
                            setToDate(v);
                          }
                        }}
                        required
                        className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
                      />
                      {!allowBackdatedForSelected && (
                        <p className="text-[10px] text-[#64748B] mt-1">
                          Backdated leave is disabled for this category (earliest: {todayStr}).
                        </p>
                      )}
                    </div>
                    <div>
                      <label className="text-xs font-bold text-[#172033] block mb-1.5">To Date</label>
                      <input
                        type="date"
                        value={isHalfDayLeave ? fromDate : toDate}
                        min={fromDate}
                        disabled={isHalfDayLeave}
                        onChange={(e) => setToDate(e.target.value)}
                        required
                        className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5] disabled:opacity-60"
                      />
                    </div>
                  </div>

                  <div className="p-3 rounded-xl bg-[#EAF2FB] text-xs text-[#123B66] font-medium flex items-center justify-between gap-2">
                    <span>
                      {sandwichApplied
                        ? 'Calculated Leave Days (incl. sandwich weekends/holidays):'
                        : 'Calculated Working Days (excl. weekends/holidays):'}
                    </span>
                    <span className="font-bold font-mono text-sm whitespace-nowrap">
                      {calculatedDays} Day{calculatedDays === 1 ? '' : 's'}
                    </span>
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <label className="text-xs font-bold text-[#172033] block mb-1.5">Permission Date</label>
                    <input
                      type="date"
                      value={fromDate}
                      onChange={(e) => {
                        setFromDate(e.target.value);
                        setToDate(e.target.value);
                      }}
                      required
                      className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-xs font-bold text-[#172033] block mb-1.5">From Time</label>
                      <input
                        type="text"
                        placeholder="e.g. 02:30 PM"
                        value={permFrom}
                        onChange={(e) => setPermFrom(e.target.value)}
                        required
                        className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-bold text-[#172033] block mb-1.5">To Time</label>
                      <input
                        type="text"
                        placeholder="e.g. 04:30 PM"
                        value={permTo}
                        onChange={(e) => setPermTo(e.target.value)}
                        required
                        className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
                      />
                    </div>
                  </div>

                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-center justify-between">
                    <span className="font-medium">Requested Permission Duration:</span>
                    <span className="font-bold font-mono">{permFrom} to {permTo} (Up to 2 Hours)</span>
                  </div>
                </>
              )}

              <div>
                <label className="text-xs font-bold text-[#172033] block mb-1.5">
                  {requestCategory === 'Permission' ? 'Reason for Permission' : 'Reason for Absence'}
                </label>
                <textarea
                  rows={3}
                  placeholder={
                    requestCategory === 'Permission'
                      ? 'e.g. Hospital visit / Personal emergency / Bank appointment...'
                      : 'Provide brief context for your supervisor...'
                  }
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  required
                  className="w-full px-3.5 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm text-[#172033] focus:outline-none focus:border-[#3D78C5]"
                />
              </div>

              <div>
                <label className="text-xs font-bold text-[#172033] block mb-1.5">Attachment (Optional)</label>
                <div className="border-2 border-dashed border-[#E4EAF1] rounded-xl p-3 text-center bg-[#F8FAFC] hover:bg-brand-50 transition-colors cursor-pointer">
                  <Upload className="w-5 h-5 text-[#667085] mx-auto mb-1" />
                  <p className="text-xs text-[#667085]">
                    {fileName ? (
                      <span className="font-bold text-[#3D78C5]">{fileName}</span>
                    ) : (
                      'Attach supporting document (PNG, JPG, WebP, or PDF, max 5 MB)'
                    )}
                  </p>
                  <input
                    type="file"
                    accept=".png,.jpg,.jpeg,.webp,.pdf,image/png,image/jpeg,image/webp,application/pdf"
                    className="hidden"
                    id="leaveFile"
                    onChange={(e) => {
                      const picked = e.target.files?.[0];
                      if (!picked) return;
                      const validation = validateLeaveAttachmentFile(picked);
                      if (!validation.valid) {
                        setSubmitError(validation.error || 'Invalid attachment.');
                        setSelectedFile(null);
                        setFileName('');
                        e.target.value = '';
                        return;
                      }
                      setSubmitError(null);
                      setSelectedFile(picked);
                      setFileName(picked.name);
                    }}
                  />
                  <label htmlFor="leaveFile" className="text-xs text-[#3D78C5] font-bold cursor-pointer hover:underline">
                    Browse files
                  </label>
                </div>
              </div>

              {submitError && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2 text-xs text-red-700">
                  <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                  <span className="font-semibold">{submitError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-3">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2.5 rounded-xl text-xs font-bold text-[#667085] hover:bg-[#F8FAFC]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-6 py-2.5 rounded-xl font-bold text-xs text-white bg-[#123B66] hover:bg-[#1a4b7f] transition-colors disabled:opacity-50"
                >
                  {isSubmitting ? 'Submitting...' : 'Submit Leave Request'}
                </button>
              </div>
            </form>
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  );
};
