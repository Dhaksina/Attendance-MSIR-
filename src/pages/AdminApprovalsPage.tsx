import React, { useState, useEffect, useCallback } from 'react';
import {
  ShieldCheck,
  CheckCircle2,
  XCircle,
  Clock,
  Calendar,
  AlertCircle,
  Filter,
  Check,
  X,
  FileCheck2,
  CalendarDays,
  User,
  ArrowRight,
  Sparkles,
  Timer,
  FileText,
  BadgeAlert,
} from 'lucide-react';
import { useAttendance } from '../context/AttendanceContext';
import { openLeaveAttachmentFile } from '../services/leaveStorageService';
import { fetchLeaveQueuesApi } from '../services/authApi';
import { useAuth } from '../context/AuthContext';
import { dbService } from '../services/dbService';
import { getRollingStartDate, mergeQueryBucketsById } from '../utils/queryHelpers';
import { RegularizationRequest, LeaveRequest, DailyAttendanceRecord } from '../types';
import { MONTH_NAMES } from '../utils/monthlyAttendanceReport';
import { resolveLeaveCategoryBalancePreview } from '../utils/leavePolicyEngine';
import {
  DEFAULT_WEEKLY_OFF_DAYS,
  getIstDateString,
  getIstNowParts,
  getWeekdayFromIso,
  normalizeToIsoDateString,
} from '../utils/dateUtils';
import {
  EligibleCompOffPayoutRow,
  computeEligibleCompOffPayoutPreview,
  filterCompOffCreditsByMonth,
  filterCompOffPayoutsByMonth,
  filterCompOffRecordsByEmployee,
  getCompOffCreditAwardDate,
  getCompOffCreditPaidPaise,
  getCompOffDisplayState,
  getCompOffPayoutAmountsPaise,
  getCompOffPayoutEligibleFromDate,
  getEmployeeGrossSalaryPaise,
  getIndividualCompOffPayoutStatus,
  isCompOffCreditEligibleForLeave,
  isLegacyRetrospectiveCompOffCredit,
  isMonthCompletedForCompOffPayout,
  summarizeCompOffCreditsWithPendingPayout,
} from '../utils/compOffHelpers';
import { formatPaiseAsINR } from '../utils/moneyEngine';
import { isSelfApprovalRequest } from '../utils/selfApproval';
import { ModalPortal, PageHeader, StatCard, StateBanner, UserAvatar } from '../components/ui';

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function getDayLabelFromIso(iso?: string): string {
  if (!iso) return 'Weekly Off';
  const dow = getWeekdayFromIso(iso);
  return dow >= 0 ? WEEKDAY_NAMES[dow] : 'Weekly Off';
}

export const AdminApprovalsPage: React.FC = () => {
  const {
    regularizationRequests,
    approveRegularization,
    rejectRegularization,
    overtimeRequests,
    reviewOvertime,
    leaveRequests,
    effectiveLeavePolicy,
    approveLeave,
    rejectLeave,
    getEmployeeLeaveBalances,
    employees,
    attendanceHistory,
    compOffCredits,
    compOffPayouts,
    isLoadingCompOffHistory,
    compOffHistoryError,
    hasLoadedFullCompOffHistory,
    loadHistoricalCompOffData,
    awardSundayCompOff,
    rejectSundayCompOff,
    generateCompOffPayout,
    reviewLeaveCancellation,
    attendanceCalendarPolicy,
  } = useAttendance();

  const { user, companyId, role } = useAuth();
  const [activeTab, setActiveTab] = useState<'leaves_permissions' | 'regularization' | 'comp_off' | 'overtime'>('leaves_permissions');
  const [otBusyId, setOtBusyId] = useState<string | null>(null);
  const [cancelReviewModal, setCancelReviewModal] = useState<{
    req: LeaveRequest;
    decision: 'Approved' | 'Rejected';
  } | null>(null);
  const [cancelReviewRemarks, setCancelReviewRemarks] = useState('');
  const [cancelReviewError, setCancelReviewError] = useState<string | null>(null);
  const [isSubmittingCancelReview, setIsSubmittingCancelReview] = useState(false);
  const [otStatusFilter, setOtStatusFilter] = useState<'Pending' | 'Approved' | 'Rejected' | 'All'>('Pending');
  const [compOffAttendanceSnap, setCompOffAttendanceSnap] = useState<DailyAttendanceRecord[]>([]);

  React.useEffect(() => {
    if (activeTab !== 'comp_off' || !companyId || !user?.employeeId || role !== 'admin') return;
    const controller = new AbortController();
    const startDate = getRollingStartDate(attendanceCalendarPolicy?.timezone, 62);
    dbService
      .getAttendanceRecords(
        { companyId, role, employeeId: user.employeeId },
        { startDate, signal: controller.signal }
      )
      .then((rows) => {
        if (!controller.signal.aborted) setCompOffAttendanceSnap(rows);
      })
      .catch((err: any) => {
        if (controller.signal.aborted) return;
        console.warn('Comp Off attendance history load failed:', err?.code || 'unknown');
        setActionBanner({
          type: 'error',
          message: err?.message || 'Unable to load attendance records for Comp Off review. Please refresh to retry.',
        });
      });
    return () => {
      controller.abort();
    };
  }, [activeTab, companyId, role, user?.employeeId, attendanceCalendarPolicy?.timezone]);

  const mergedCompOffAttendance = React.useMemo(
    () =>
      mergeQueryBucketsById<DailyAttendanceRecord>(
        { recent: compOffAttendanceSnap, live: attendanceHistory },
        { companyId: companyId || undefined }
      ),
    [compOffAttendanceSnap, attendanceHistory, companyId]
  );
  const [payoutMode, setPayoutMode] = useState<'bulk' | 'individual'>('bulk');
  const [ledgerMonthScope, setLedgerMonthScope] = useState<'selected_month' | 'all_months'>('selected_month');
  const [payoutEmpId, setPayoutEmpId] = useState<string>('');
  const [payoutMonthKey, setPayoutMonthKey] = useState<string>(() => {
    const ist = getIstNowParts();
    return `${ist.year}-${String(ist.month).padStart(2, '0')}`;
  });
  const payoutSelectionVersionRef = React.useRef(0);
  const [selectedBulkEmpIds, setSelectedBulkEmpIds] = useState<string[]>([]);
  const [payoutConfirmState, setPayoutConfirmState] = useState<{
    mode: 'bulk' | 'individual';
    monthKey: string;
    targets: EligibleCompOffPayoutRow[];
    totalPaise: number;
  } | null>(null);
  const [payoutResults, setPayoutResults] = useState<
    Array<{
      employeeId: string;
      employeeName: string;
      status: 'success' | 'failed';
      payoutId?: string;
      totalPayoutPaise?: number;
      creditsPaidCount?: number;
      error?: string;
    }>
  >([]);
  const [isExecutingPayout, setIsExecutingPayout] = useState(false);
  const [compOffBusyKey, setCompOffBusyKey] = useState<string | null>(null);

  const currentMonthKey = React.useMemo(() => {
    const ist = getIstNowParts();
    return `${ist.year}-${String(ist.month).padStart(2, '0')}`;
  }, []);
  const isSelectedMonthCompleted = isMonthCompletedForCompOffPayout(payoutMonthKey, currentMonthKey);
  const selectedMonthEligibleFrom = getCompOffPayoutEligibleFromDate(payoutMonthKey);

  const eligibleBulkRows = React.useMemo(
    () =>
      computeEligibleCompOffPayoutPreview({
        employees,
        compOffCredits,
        compOffPayouts,
        monthKey: payoutMonthKey,
        currentMonthKey,
      }),
    [employees, compOffCredits, compOffPayouts, payoutMonthKey, currentMonthKey]
  );

  const selectableBulkRows = React.useMemo(
    () => eligibleBulkRows.filter((r) => r.hasValidSalary && !r.alreadyPaidForMonth),
    [eligibleBulkRows]
  );

  const activeSelectedBulkRows = React.useMemo(() => {
    const selectedSet = new Set(selectedBulkEmpIds);
    return selectableBulkRows.filter((r) => selectedSet.has(r.employeeId));
  }, [selectableBulkRows, selectedBulkEmpIds]);

  const combinedSelectedBulkPaise = React.useMemo(
    () => activeSelectedBulkRows.reduce((sum, r) => sum + r.totalPayoutPaise, 0),
    [activeSelectedBulkRows]
  );

  const individualPreviewRow = React.useMemo(
    () => (payoutEmpId ? eligibleBulkRows.find((r) => r.employeeId === payoutEmpId) || null : null),
    [eligibleBulkRows, payoutEmpId]
  );

  // B3: Automatically load full historical Comp Off data when opening Comp Off Payout Management
  React.useEffect(() => {
    if (
      activeTab === 'comp_off' &&
      role === 'admin' &&
      !hasLoadedFullCompOffHistory &&
      !isLoadingCompOffHistory &&
      !compOffHistoryError
    ) {
      void loadHistoricalCompOffData();
    }
  }, [
    activeTab,
    role,
    hasLoadedFullCompOffHistory,
    isLoadingCompOffHistory,
    compOffHistoryError,
    loadHistoricalCompOffData,
  ]);

  // B4: Clear stale payoutResults and bump selection version whenever month, employee, or mode changes
  React.useEffect(() => {
    payoutSelectionVersionRef.current += 1;
    setPayoutResults([]);
  }, [payoutMonthKey, payoutEmpId, payoutMode]);

  const scopedEmployeeFilterId = payoutMode === 'individual' && payoutEmpId ? payoutEmpId : '';
  const scopedSelectedEmployee = React.useMemo(
    () => (scopedEmployeeFilterId ? employees.find((e) => e.employeeId === scopedEmployeeFilterId) || null : null),
    [employees, scopedEmployeeFilterId]
  );
  const individualPayoutStatus = React.useMemo(
    () =>
      getIndividualCompOffPayoutStatus({
        employee: scopedSelectedEmployee,
        compOffCredits,
        compOffPayouts,
        monthKey: payoutMonthKey,
        currentMonthKey,
      }),
    [scopedSelectedEmployee, compOffCredits, compOffPayouts, payoutMonthKey, currentMonthKey]
  );
  const empScopedCredits = React.useMemo(
    () => filterCompOffRecordsByEmployee(compOffCredits, scopedEmployeeFilterId),
    [compOffCredits, scopedEmployeeFilterId]
  );
  const empScopedPayouts = React.useMemo(
    () => filterCompOffRecordsByEmployee(compOffPayouts, scopedEmployeeFilterId),
    [compOffPayouts, scopedEmployeeFilterId]
  );
  const scopedCompOffCredits = React.useMemo(
    () =>
      filterCompOffCreditsByMonth(
        empScopedCredits,
        ledgerMonthScope === 'selected_month' ? payoutMonthKey : null
      ),
    [empScopedCredits, ledgerMonthScope, payoutMonthKey]
  );
  const scopedCompOffPayouts = React.useMemo(
    () =>
      filterCompOffPayoutsByMonth(
        empScopedPayouts,
        ledgerMonthScope === 'selected_month' ? payoutMonthKey : null
      ),
    [empScopedPayouts, ledgerMonthScope, payoutMonthKey]
  );
  const scopedLedgerSummary = React.useMemo(
    () => summarizeCompOffCreditsWithPendingPayout(scopedCompOffCredits, currentMonthKey),
    [scopedCompOffCredits, currentMonthKey]
  );
  const [categoryFilter, setCategoryFilter] = useState<'All' | 'Leave' | 'Permission'>('All');
  const [statusFilter, setStatusFilter] = useState<'All' | 'Pending' | 'Approved' | 'Rejected'>('Pending');

  // Leave approval confirmation modal with live remaining balance review
  const [approvingLeave, setApprovingLeave] = useState<LeaveRequest | null>(null);
  const [approvalRemark, setApprovalRemark] = useState('');

  // Rejection remark modal state
  const [rejectingItem, setRejectingItem] = useState<{
    id: string;
    type: 'regularization' | 'leave' | 'permission' | 'comp_off' | 'overtime';
    name?: string;
    employeeId?: string;
    date?: string;
  } | null>(null);
  const [rejectRemark, setRejectRemark] = useState('');

  // Server-side >62d pending leave cancellation queue (Stage 2/3)
  const [serverCancellations, setServerCancellations] = useState<LeaveRequest[]>([]);
  const [serverCancellationsLoaded, setServerCancellationsLoaded] = useState(false);
  const [cancelQueueLoading, setCancelQueueLoading] = useState(false);
  const [cancelQueueHasMore, setCancelQueueHasMore] = useState(false);
  const [cancelQueueCursor, setCancelQueueCursor] = useState<string | null>(null);
  const [cancelQueueError, setCancelQueueError] = useState<string | null>(null);

  const loadServerCancellations = useCallback(async (cursor?: string | null) => {
    setCancelQueueLoading(true);
    setCancelQueueError(null);
    try {
      const res = await fetchLeaveQueuesApi({
        view: 'pending_cancellations',
        limit: 25,
        ...(cursor ? { cursor } : {}),
      });
      const incoming = Array.isArray(res.items) ? res.items : [];
      setServerCancellations((prev) => {
        if (!cursor) return incoming;
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...incoming.filter((x) => !seen.has(x.id))];
      });
      setCancelQueueHasMore(Boolean(res.hasMore));
      setCancelQueueCursor(res.nextCursor || null);
      setServerCancellationsLoaded(true);
    } catch (err: any) {
      setCancelQueueError(err?.message || 'Unable to load pending leave cancellations.');
    } finally {
      setCancelQueueLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadServerCancellations(null);
  }, [loadServerCancellations]);

  // Async action loading & error feedback
  const [actionBanner, setActionBanner] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [isSubmittingAction, setIsSubmittingAction] = useState(false);
  const [processingRegId, setProcessingRegId] = useState<string | null>(null);

  const filteredRegularizations = regularizationRequests.filter((r) => {
    if (statusFilter === 'All') return true;
    return r.status === statusFilter;
  });

  const filteredLeavesAndPermissions = leaveRequests.filter((l) => {
    const matchStatus = statusFilter === 'All' ? true : l.status === statusFilter;
    const isPermission = l.category === 'Permission' || l.leaveType.toLowerCase().includes('permission');
    const matchCat =
      categoryFilter === 'All'
        ? true
        : categoryFilter === 'Permission'
          ? isPermission
          : !isPermission;

    return matchStatus && matchCat;
  });

  const selfEmpUpper = String(user?.employeeId || '').trim().toUpperCase();
  const pendingLeaveCancellations = (serverCancellationsLoaded ? serverCancellations : leaveRequests).filter(
    (l) =>
      l.status === 'Approved' &&
      l.cancellationStatus === 'Pending' &&
      (!selfEmpUpper || String(l.employeeId || '').trim().toUpperCase() !== selfEmpUpper)
  );

  const handleConfirmCancelReview = async () => {
    if (!cancelReviewModal || isSubmittingCancelReview) return;
    if (isSelfApprovalRequest(cancelReviewModal.req.employeeId, user?.employeeId)) {
      setCancelReviewError('Self-approval restricted: you cannot review your own leave cancellation.');
      return;
    }
    const trimmed = cancelReviewRemarks.trim();
    if (cancelReviewModal.decision === 'Rejected' && trimmed.length < 2) {
      setCancelReviewError('Rejection remarks are required (minimum 2 non-whitespace characters).');
      return;
    }
    if (trimmed.length > 400) {
      setCancelReviewError('Remarks cannot exceed 400 characters.');
      return;
    }
    setCancelReviewError(null);
    setIsSubmittingCancelReview(true);
    try {
      await reviewLeaveCancellation(cancelReviewModal.req.id, cancelReviewModal.decision, trimmed || undefined);
      await loadServerCancellations(null);
      setActionBanner({
        type: 'success',
        message: `Leave cancellation request for ${cancelReviewModal.req.employeeName || cancelReviewModal.req.employeeId} was ${cancelReviewModal.decision.toLowerCase()}.`,
      });
      setCancelReviewModal(null);
      setCancelReviewRemarks('');
    } catch (err: any) {
      setCancelReviewError(err?.message || 'Unable to process leave cancellation review.');
    } finally {
      setIsSubmittingCancelReview(false);
    }
  };

  const pendingRegCount = regularizationRequests.filter((r) => r.status === 'Pending').length;
  const pendingLeaveCount = leaveRequests.filter(
    (l) => l.status === 'Pending' && l.category !== 'Permission' && !l.leaveType.toLowerCase().includes('permission')
  ).length;
  const pendingPermCount = leaveRequests.filter(
    (l) => l.status === 'Pending' && (l.category === 'Permission' || l.leaveType.toLowerCase().includes('permission'))
  ).length;

  const handleApproveRegularization = async (id: string) => {
    const targetReg = regularizationRequests.find((r) => r.id === id);
    if (targetReg && isSelfApprovalRequest(targetReg.employeeId, user?.employeeId)) {
      setActionBanner({ type: 'error', message: 'Self-approval restricted: you cannot approve your own regularization.' });
      return;
    }
    setActionBanner(null);
    setProcessingRegId(id);
    try {
      await approveRegularization(id, 'Approved by HR Administrator. Attendance regularized to Present.');
      setActionBanner({ type: 'success', message: `Regularization request ${id} approved.` });
    } catch (err: any) {
      setActionBanner({ type: 'error', message: err?.message || 'Unable to approve regularization request.' });
    } finally {
      setProcessingRegId(null);
    }
  };

  const handleOpenApproveModal = (req: LeaveRequest) => {
    if (isSelfApprovalRequest(req.employeeId, user?.employeeId)) {
      setActionBanner({ type: 'error', message: 'Self-approval restricted: you cannot approve your own leave request.' });
      return;
    }
    const isPermission = req.category === 'Permission' || req.leaveType.toLowerCase().includes('permission');
    const empBalances = getEmployeeLeaveBalances(req.employeeId);
    const empCompOffAvail = compOffCredits.filter(
      (c) =>
        c.employeeId.toLowerCase() === (req.employeeId || '').toLowerCase() &&
        isCompOffCreditEligibleForLeave(c, req.fromDate, req.appliedDate || getIstDateString())
    ).length;
    const preview = resolveLeaveCategoryBalancePreview({
      leaveType: req.leaveType,
      category: req.category,
      categoryCode: req.categoryCode,
      isPaid: req.isPaid,
      policyVersionId: req.policyVersionId,
      leaveYearKey: req.leaveYearKey,
      days: req.days,
      status: req.status,
      empBalances,
      effectivePolicy: effectiveLeavePolicy,
      compOffAvailableCount: empCompOffAvail,
    });
    const defaultRemark = isPermission
      ? `Official Permission Approved by HR Administrator (${req.permissionTime || '2 Hours'}).`
      : !preview.isQuotaTracked
        ? `Leave Application Approved by HR Administrator (${req.days} Day(s) — ${req.leaveType}, non-quota).`
        : `Leave Application Approved by HR Administrator. Deducted ${req.days} Day(s) from ${req.leaveType} balance.`;
    setModalError(null);
    setApprovingLeave(req);
    setApprovalRemark(defaultRemark);
  };

  const handleConfirmApproval = async () => {
    if (!approvingLeave) return;
    const finalRemark = approvalRemark.trim() || 'Approved by HR Administrator.';
    setModalError(null);
    setIsSubmittingAction(true);
    try {
      await approveLeave(approvingLeave.id, finalRemark);
      setActionBanner({ type: 'success', message: `Leave request ${approvingLeave.id} approved.` });
      setApprovingLeave(null);
      setApprovalRemark('');
    } catch (err: any) {
      setModalError(err?.message || 'Unable to approve leave request.');
    } finally {
      setIsSubmittingAction(false);
    }
  };

  const handleConfirmReject = async () => {
    if (!rejectingItem) return;
    const trimmedRemark = rejectRemark.trim();
    if (rejectingItem.type === 'comp_off' && trimmedRemark.length < 3) {
      setModalError('Rejection reason (minimum 3 characters) is required when rejecting weekly-off Comp Off.');
      return;
    }
    if (rejectingItem.type !== 'comp_off' && trimmedRemark.length < 2) {
      setModalError('Rejection remarks are required (minimum 2 non-whitespace characters).');
      return;
    }
    if (trimmedRemark.length > 400) {
      setModalError('Rejection remarks cannot exceed 400 characters.');
      return;
    }

    setModalError(null);
    setIsSubmittingAction(true);
    try {
      if (rejectingItem.type === 'comp_off' && rejectingItem.employeeId && rejectingItem.date) {
        await rejectSundayCompOff(rejectingItem.employeeId, rejectingItem.date, trimmedRemark);
      } else if (rejectingItem.type === 'overtime') {
        await reviewOvertime(rejectingItem.id, 'Rejected', trimmedRemark);
      } else if (rejectingItem.type === 'regularization') {
        await rejectRegularization(rejectingItem.id, trimmedRemark);
      } else {
        await rejectLeave(rejectingItem.id, trimmedRemark);
      }
      setActionBanner({ type: 'success', message: `Request ${rejectingItem.id} rejected.` });
      setRejectingItem(null);
      setRejectRemark('');
    } catch (err: any) {
      setModalError(err?.message || 'Unable to reject request.');
    } finally {
      setIsSubmittingAction(false);
    }
  };

  const availableCompOffCount = compOffCredits.filter(
    (c) => getCompOffDisplayState(c, currentMonthKey).isLeaveUsable
  ).length;

  return (
    <div className="space-y-5 animate-fade-in pb-12">
      {/* Header */}
      <PageHeader
        title="Approvals Hub"
        subtitle="Review and process employee leave applications, short-duration permissions, attendance regularizations, and Comp Off credits with audit remarks."
      />

      {/* 4 Balanced KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <StatCard
          label="Pending Leaves"
          value={pendingLeaveCount}
          meta="Awaiting HR decision"
          icon={<CalendarDays className="w-4 h-4" />}
          tone={pendingLeaveCount > 0 ? 'info' : 'neutral'}
        />
        <StatCard
          label="Pending Permissions"
          value={pendingPermCount}
          meta="Short-duration exits"
          icon={<Timer className="w-4 h-4" />}
          tone={pendingPermCount > 0 ? 'warning' : 'neutral'}
        />
        <StatCard
          label="Regularizations"
          value={pendingRegCount}
          meta="Missed / late punches"
          icon={<Clock className="w-4 h-4" />}
          tone={pendingRegCount > 0 ? 'danger' : 'neutral'}
        />
        <StatCard
          label="Available Comp Off"
          value={availableCompOffCount}
          meta="Active ledger credits"
          icon={<Sparkles className="w-4 h-4" />}
          tone="success"
        />
      </div>

      {actionBanner && (
        <StateBanner
          variant={actionBanner.type === 'error' ? 'error' : 'success'}
          message={actionBanner.message}
          onDismiss={() => setActionBanner(null)}
        />
      )}

      {/* Main Switcher Tabs & Filter */}
      <div className="flex flex-col gap-3 border-b border-[#E2E8F0] pb-3">
        <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
          <button
            type="button"
            onClick={() => setActiveTab('leaves_permissions')}
            className={`min-h-[44px] px-4 py-2 rounded-[8px] text-xs font-semibold whitespace-nowrap shrink-0 transition-colors inline-flex items-center gap-2 ${
              activeTab === 'leaves_permissions'
                ? 'bg-[#0F2D52] text-white'
                : 'bg-white border border-[#E2E8F0] text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A]'
            }`}
          >
            <CalendarDays className="w-4 h-4" />
            <span>Leave &amp; Permission Requests</span>
            {pendingLeaveCount + pendingPermCount > 0 && (
              <span className="text-[10px] font-bold bg-[#2563EB] text-white px-1.5 py-0.5 rounded-full tabular-nums">
                {pendingLeaveCount + pendingPermCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('regularization')}
            className={`min-h-[44px] px-4 py-2 rounded-[8px] text-xs font-semibold whitespace-nowrap shrink-0 transition-colors inline-flex items-center gap-2 ${
              activeTab === 'regularization'
                ? 'bg-[#0F2D52] text-white'
                : 'bg-white border border-[#E2E8F0] text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A]'
            }`}
          >
            <Clock className="w-4 h-4" />
            <span>Attendance Regularizations</span>
            {pendingRegCount > 0 && (
              <span className="text-[10px] font-bold bg-[#B91C1C] text-white px-1.5 py-0.5 rounded-full tabular-nums">
                {pendingRegCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('comp_off')}
            className={`min-h-[44px] px-4 py-2 rounded-[8px] text-xs font-semibold whitespace-nowrap shrink-0 transition-colors inline-flex items-center gap-2 ${
              activeTab === 'comp_off'
                ? 'bg-[#0F2D52] text-white'
                : 'bg-white border border-[#E2E8F0] text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A]'
            }`}
          >
            <Sparkles className="w-4 h-4" />
            <span>Comp Off Ledger &amp; Payouts</span>
            <span className="text-[10px] font-bold bg-[#047857] text-white px-1.5 py-0.5 rounded-full tabular-nums">
              {availableCompOffCount}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('overtime')}
            className={`min-h-[44px] px-4 py-2 rounded-[8px] text-xs font-semibold whitespace-nowrap shrink-0 transition-colors inline-flex items-center gap-2 ${
              activeTab === 'overtime'
                ? 'bg-[#0F2D52] text-white'
                : 'bg-white border border-[#E2E8F0] text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A]'
            }`}
          >
            <Clock className="w-4 h-4" />
            <span>Overtime Approvals</span>
            {overtimeRequests.filter((o) => o.status === 'Pending').length > 0 && (
              <span className="text-[10px] font-bold bg-[#B45309] text-white px-1.5 py-0.5 rounded-full tabular-nums">
                {overtimeRequests.filter((o) => o.status === 'Pending').length}
              </span>
            )}
          </button>
        </div>

        {/* Secondary Category and Status Filter */}
        <div className="flex flex-wrap items-center gap-2">
          {activeTab === 'leaves_permissions' && (
            <div className="flex items-center p-1 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs">
              {(['All', 'Leave', 'Permission'] as const).map((cat) => (
                <button
                  key={cat}
                  onClick={() => setCategoryFilter(cat)}
                  className={`px-3 py-1 rounded-lg font-semibold transition-colors ${categoryFilter === cat
                    ? 'bg-white text-[#123B66] font-bold shadow-soft-xs'
                    : 'text-[#667085] hover:text-[#172033]'
                    }`}
                >
                  {cat === 'All' ? 'All Types' : cat === 'Leave' ? 'Leaves' : 'Permissions'}
                </button>
              ))}
            </div>
          )}

          {/* Status Filter */}
          <div className="flex items-center gap-1.5">
            {(['Pending', 'Approved', 'Rejected', 'All'] as const).map((filter) => (
              <button
                key={filter}
                onClick={() => setStatusFilter(filter)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors ${statusFilter === filter
                  ? 'bg-white border border-[#123B66] text-[#123B66] font-bold shadow-soft-xs'
                  : 'bg-white border border-[#E4EAF1] text-[#667085] hover:bg-[#F8FAFC]'
                  }`}
              >
                {filter}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* SECTION 1: Leave & Permission Requests Queue (Requirement 6) */}
      {activeTab === 'leaves_permissions' && (
        <div className="space-y-4">
          {cancelQueueError && (
            <div className="rounded-2xl px-4 py-3 text-xs font-semibold border bg-red-50 border-red-200 text-red-700 flex items-center justify-between gap-2">
              <span>{cancelQueueError}</span>
              <button
                type="button"
                onClick={() => void loadServerCancellations(null)}
                className="text-xs font-bold underline shrink-0"
              >
                Retry
              </button>
            </div>
          )}
          {(pendingLeaveCancellations.length > 0 || cancelQueueLoading) && (
            <div className="bg-white rounded-3xl p-5 sm:p-6 border border-amber-200 shadow-soft-xs space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E4EAF1]">
                <div>
                  <h4 className="font-extrabold text-sm sm:text-base text-[#172033]">
                    Approved Leave Cancellation Requests ({pendingLeaveCancellations.length})
                  </h4>
                  <p className="text-xs text-[#667085] mt-0.5">
                    Review employee-requested full, half-day, or partial reversals of approved leaves (includes &gt;62d history)
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={cancelQueueLoading}
                    onClick={() => void loadServerCancellations(null)}
                    className="px-3 py-1 rounded-xl border border-[#E4EAF1] text-xs font-bold text-[#123B66] hover:bg-[#F8FAFC] disabled:opacity-50"
                  >
                    {cancelQueueLoading ? 'Refreshing...' : 'Refresh'}
                  </button>
                  <span className="text-xs font-bold text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-full">
                    Action Required
                  </span>
                </div>
              </div>
              <div className="space-y-3">
                {pendingLeaveCancellations.map((req) => {
                  const cancelReq = req.cancellationRequest;
                  const isSelfCancel = isSelfApprovalRequest(req.employeeId, user?.employeeId);
                  return (
                    <div
                      key={`cancel_${req.id}`}
                      className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                    >
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-extrabold text-sm text-[#172033]">
                            {req.employeeName || req.employeeId}
                          </span>
                          <span className="text-[11px] font-mono font-bold text-[#3D78C5] bg-[#EAF2FB] px-2 py-0.5 rounded-full">
                            ID: {req.employeeId}
                          </span>
                          {req.department && (
                            <span className="text-xs text-[#667085]">• {req.department}</span>
                          )}
                          <span className="text-xs font-bold text-[#123B66] bg-white border border-[#E4EAF1] px-2 py-0.5 rounded-full">
                            {req.leaveType}
                          </span>
                        </div>
                        <p className="text-xs text-[#334155]">
                          Approved: <strong>{req.fromDate === req.toDate ? req.fromDate : `${req.fromDate} to ${req.toDate}`}</strong> ({req.days}d) •{' '}
                          Requested Cancel: <strong>{cancelReq?.requestedDays ?? req.days}d</strong> ({cancelReq?.requestedDates?.join(', ') || req.fromDate}) [{cancelReq?.mode || 'full'}]
                        </p>
                        <p className="text-xs text-[#667085] italic">
                          "{cancelReq?.reason || req.reason}"
                        </p>
                        {req.attachmentPath && (
                          <button
                            type="button"
                            onClick={() => openLeaveAttachmentFile(req.attachmentPath!)}
                            className="inline-flex items-center gap-1 text-[11px] text-[#3D78C5] font-bold hover:underline"
                          >
                            <FileText className="w-3.5 h-3.5" />
                            <span>View Attachment ({req.attachmentName || 'Document'})</span>
                          </button>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {isSelfCancel ? (
                          <span className="px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold">
                            Self-approval restricted
                          </span>
                        ) : (
                          <>
                        <button
                          type="button"
                          onClick={() => {
                            setCancelReviewRemarks('');
                            setCancelReviewError(null);
                            setCancelReviewModal({ req, decision: 'Rejected' });
                          }}
                          className="px-3.5 py-2 rounded-xl text-xs font-bold text-red-600 bg-red-50 hover:bg-red-100 border border-red-200"
                        >
                          Reject
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setCancelReviewRemarks('');
                            setCancelReviewError(null);
                            setCancelReviewModal({ req, decision: 'Approved' });
                          }}
                          className="px-4 py-2 rounded-xl text-xs font-extrabold text-white bg-emerald-600 hover:bg-emerald-700"
                        >
                          Approve Reversal
                        </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {cancelQueueHasMore && (
                <div className="pt-2 flex justify-center">
                  <button
                    type="button"
                    disabled={cancelQueueLoading}
                    onClick={() => void loadServerCancellations(cancelQueueCursor)}
                    className="px-4 py-1.5 rounded-xl border border-[#CBD5E1] bg-white hover:bg-[#F8FAFC] text-xs font-bold text-[#123B66] disabled:opacity-50"
                  >
                    {cancelQueueLoading ? 'Loading...' : 'Load More Cancellations'}
                  </button>
                </div>
              )}
            </div>
          )}

          {cancelReviewModal && (
            <ModalPortal>
            <div className="fixed inset-0 z-[60] bg-[#172033]/50 backdrop-blur-sm flex items-center justify-center p-4">
              <div className="bg-white rounded-3xl max-w-md w-full p-6 border border-[#E4EAF1] shadow-2xl space-y-4">
                <h4 className="font-extrabold text-base text-[#172033]">
                  {cancelReviewModal.decision === 'Approved' ? 'Approve Leave Reversal' : 'Reject Leave Cancellation'}
                </h4>
                <p className="text-xs text-[#667085]">
                  {cancelReviewModal.req.employeeName || cancelReviewModal.req.employeeId} • {cancelReviewModal.req.leaveType} ({cancelReviewModal.req.cancellationRequest?.requestedDays ?? cancelReviewModal.req.days}d)
                </p>
                <div>
                  <label className="block text-xs font-bold text-[#172033] mb-1">
                    Remarks {cancelReviewModal.decision === 'Rejected' && <span className="text-red-500">*</span>}
                  </label>
                  <textarea
                    rows={3}
                    maxLength={400}
                    value={cancelReviewRemarks}
                    onChange={(e) => setCancelReviewRemarks(e.target.value)}
                    placeholder={
                      cancelReviewModal.decision === 'Rejected'
                        ? 'Enter mandatory rejection reason (2–400 characters)...'
                        : 'Optional approval remarks...'
                    }
                    className="w-full px-3 py-2 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs text-[#172033]"
                  />
                  <div className="text-right text-[10px] font-mono text-[#64748B] mt-0.5">
                    {cancelReviewRemarks.trim().length}/400
                  </div>
                </div>
                {cancelReviewError && (
                  <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 font-semibold">
                    {cancelReviewError}
                  </div>
                )}
                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    disabled={isSubmittingCancelReview}
                    onClick={() => setCancelReviewModal(null)}
                    className="px-4 py-2 rounded-xl text-xs font-bold text-[#667085] hover:bg-[#F8FAFC]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={isSubmittingCancelReview}
                    onClick={handleConfirmCancelReview}
                    className={`px-4 py-2 rounded-xl text-xs font-extrabold text-white disabled:opacity-50 ${
                      cancelReviewModal.decision === 'Approved'
                        ? 'bg-emerald-600 hover:bg-emerald-700'
                        : 'bg-red-600 hover:bg-red-700'
                    }`}
                  >
                    {isSubmittingCancelReview ? 'Processing...' : `Confirm ${cancelReviewModal.decision}`}
                  </button>
                </div>
              </div>
            </div>
            </ModalPortal>
          )}
          {filteredLeavesAndPermissions.length === 0 ? (
            <div className="bg-white rounded-3xl p-12 text-center border border-[#E4EAF1]">
              <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto mb-2" />
              <h4 className="font-bold text-[#172033] text-base">
                No {statusFilter !== 'All' ? statusFilter : ''} {categoryFilter !== 'All' ? categoryFilter : 'Leave / Permission'} Requests
              </h4>
              <p className="text-xs text-[#667085] mt-1">All requests have been reviewed and tracked.</p>
            </div>
          ) : (
            filteredLeavesAndPermissions.map((req) => {
              const isPermission =
                req.category === 'Permission' || req.leaveType.toLowerCase().includes('permission');

              return (
                <div
                  key={req.id}
                  className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4 hover:border-[#CBD5E1] transition-all"
                >
                  {/* Top Bar: Employee & Category Badges */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[#E4EAF1]">
                    <div className="flex items-center gap-3.5">
                      <UserAvatar
                        name={req.employeeName || 'Staff Member'}
                        src={req.avatarUrl}
                        size="md"
                        className="w-11 h-11 rounded-2xl border-[#E4EAF1]"
                      />
                      <div>
                        <div className="flex items-center gap-2">
                          <h4 className="font-extrabold text-sm text-[#172033]">
                            {req.employeeName || 'Staff Member'}
                          </h4>
                          <span className="text-[11px] font-mono font-bold text-[#3D78C5] bg-[#EAF2FB] px-2 py-0.5 rounded-full">
                            ID: {req.employeeId || 'N/A'}
                          </span>
                          <span className="text-xs text-[#667085] hidden md:inline">
                            • {req.department || 'Calibration Division'}
                          </span>
                        </div>

                        {/* Request Type and Category Tag */}
                        <div className="flex flex-wrap items-center gap-2 mt-1">
                          <span
                            className={`text-xs font-bold px-2.5 py-0.5 rounded-full inline-flex items-center gap-1 ${isPermission
                              ? 'bg-amber-50 text-amber-800 border border-amber-200'
                              : 'bg-blue-50 text-blue-800 border border-blue-200'
                              }`}
                          >
                            {isPermission ? (
                              <Timer className="w-3.5 h-3.5 text-amber-600" />
                            ) : (
                              <Calendar className="w-3.5 h-3.5 text-blue-600" />
                            )}
                            {isPermission ? 'Official Permission Request' : req.leaveType}
                          </span>

                          <span className="text-xs font-mono font-bold text-[#123B66]">
                            {isPermission
                              ? req.permissionTime || '02:30 PM - 04:30 PM (2 Hours)'
                              : `${req.days} Day(s)`}
                          </span>

                          <span className="text-[11px] font-mono text-[#667085]">
                            • Ref: {req.id}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Status Badge & Approve / Reject Action Buttons */}
                    <div className="flex flex-wrap items-center gap-3">
                      <span
                        className={`text-xs font-bold px-3 py-1 rounded-full ${req.status === 'Approved'
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          : req.status === 'Pending'
                            ? 'bg-amber-50 text-amber-700 border border-amber-200'
                            : 'bg-red-50 text-red-600 border border-red-200'
                          }`}
                      >
                        {req.status}
                      </span>

                      {req.status === 'Pending' && isSelfApprovalRequest(req.employeeId, user?.employeeId) && (
                        <span className="px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold">
                          Self-approval restricted
                        </span>
                      )}

                      {req.status === 'Pending' && !isSelfApprovalRequest(req.employeeId, user?.employeeId) && (
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            onClick={() => {
                              setModalError(null);
                              setRejectingItem({
                                id: req.id,
                                type: isPermission ? 'permission' : 'leave',
                                name: req.employeeName,
                              });
                            }}
                            className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-red-600 bg-red-50 hover:bg-red-100 border border-red-200 transition-colors"
                          >
                            Reject
                          </button>
                          <button
                            onClick={() => handleOpenApproveModal(req)}
                            className="px-4 py-1.5 rounded-xl text-xs font-extrabold text-white bg-emerald-600 hover:bg-emerald-700 shadow-soft-xs transition-colors flex items-center gap-1.5"
                          >
                            <Check className="w-3.5 h-3.5" />
                            <span>{isPermission ? 'Approve Permission' : 'Approve Leave'}</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Detail Grid */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs bg-[#F8FAFC] p-3.5 rounded-2xl border border-[#E4EAF1]">
                    <div>
                      <span className="text-[10px] uppercase font-bold text-[#667085] tracking-wider block">
                        Requested Date / Period
                      </span>
                      <span className="font-semibold text-[#172033] mt-0.5 block">
                        {req.fromDate} {req.fromDate !== req.toDate ? `to ${req.toDate}` : ''}
                      </span>
                    </div>

                    <div>
                      <span className="text-[10px] uppercase font-bold text-[#667085] tracking-wider block">
                        Applied On
                      </span>
                      <span className="font-semibold text-[#172033] mt-0.5 block">
                        {req.appliedDate}
                      </span>
                    </div>

                    <div>
                      <span className="text-[10px] uppercase font-bold text-[#667085] tracking-wider block">
                        Approval Authority
                      </span>
                      <span className="font-semibold text-[#123B66] mt-0.5 block">
                        HR Administrator & Reporting Manager
                      </span>
                    </div>
                  </div>

                  {/* Employee Remaining Leave Balance Summary Strip (Requirement: Show employee remaining leave during approval) */}
                  {(() => {
                    const empBalances = getEmployeeLeaveBalances(req.employeeId);
                    const reqCompOffAvail = compOffCredits.filter(
                      (c) =>
                        c.employeeId.toLowerCase() === (req.employeeId || '').toLowerCase() &&
                        isCompOffCreditEligibleForLeave(c, req.fromDate, req.appliedDate || getIstDateString())
                    ).length;
                    const preview = resolveLeaveCategoryBalancePreview({
                      leaveType: req.leaveType,
                      category: req.category,
                      categoryCode: req.categoryCode,
                      isPaid: req.isPaid,
                      policyVersionId: req.policyVersionId,
                      leaveYearKey: req.leaveYearKey,
                      days: req.days,
                      status: req.status,
                      empBalances,
                      effectivePolicy: effectiveLeavePolicy,
                      compOffAvailableCount: reqCompOffAvail,
                    });
                    if (!preview.isQuotaTracked) {
                      return (
                        <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex items-center justify-between gap-2 text-xs">
                          <span className="font-bold text-[#172033]">
                            {preview.categoryName} ({preview.categoryCode})
                          </span>
                          <span className="text-[#667085]">Non-quota / LOP or special category (no CL/SL/EL deduction)</span>
                        </div>
                      );
                    }
                    const currentRemaining = preview.available;
                    const projectedRemaining = preview.afterApproval;
                    const isSufficient = preview.isSufficient;

                    return (
                      <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-3">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                          <div className="flex items-center gap-2">
                            <div className="w-7 h-7 rounded-lg bg-[#EAF2FB] text-[#3D78C5] flex items-center justify-center flex-shrink-0">
                              <Sparkles className="w-3.5 h-3.5" />
                            </div>
                            <div>
                              <span className="text-[11px] uppercase font-bold text-[#172033] tracking-wider block">
                                Employee Remaining Leave Balance
                              </span>
                              <span className="text-[10px] text-[#667085]">
                                Verified quota tracking for {req.employeeName} (ID: {req.employeeId})
                              </span>
                            </div>
                          </div>

                          {/* Live Balance Impact Preview */}
                          <div className="flex items-center gap-2">
                            <div className="px-3 py-1.5 rounded-xl bg-white border border-[#E4EAF1] text-xs font-mono font-bold text-[#172033] shadow-soft-xs flex items-center gap-2">
                              <span className="text-[#667085] font-sans font-medium">Available Now:</span>
                              <span className="text-[#123B66] font-extrabold text-sm">
                                {isPermission ? `${currentRemaining} / ${empBalances.permissionsTotal} Slots` : `${currentRemaining} Days`}
                              </span>

                              {req.status === 'Pending' && (
                                <>
                                  <ArrowRight className="w-3.5 h-3.5 text-[#667085]" />
                                  <span className="text-[#667085] font-sans font-medium">After Approval:</span>
                                  <span
                                    className={`text-sm font-extrabold ${!isSufficient
                                      ? 'text-red-600'
                                      : projectedRemaining < 2
                                        ? 'text-amber-600'
                                        : 'text-emerald-600'
                                      }`}
                                  >
                                    {isPermission ? `${projectedRemaining} Slots` : `${projectedRemaining} Days`}
                                  </span>
                                </>
                              )}

                              {req.status === 'Approved' && (
                                <span className="text-[11px] font-sans font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                                  Deducted from Quota
                                </span>
                              )}
                            </div>

                            {/* Low Balance Warning Badge if applicable */}
                            {req.status === 'Pending' && !isSufficient && (
                              <span className="text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 px-2 py-1 rounded-lg flex items-center gap-1">
                                <AlertCircle className="w-3 h-3 text-red-600" />
                                Quota Exceeded
                              </span>
                            )}
                          </div>
                        </div>

                        {/* All Leave Types Breakdown Pills */}
                        {(() => {
                          const cl = empBalances?.casualLeave ?? empBalances?.categories?.CL;
                          const clAvail = Number(cl?.available ?? 0);
                          const clTotal = Number(cl?.total ?? 0);
                          const sl = empBalances?.sickLeave ?? empBalances?.categories?.SL;
                          const slAvail = Number(sl?.available ?? 0);
                          const slTotal = Number(sl?.total ?? 0);
                          const el = empBalances?.earnedLeave ?? empBalances?.categories?.EL;
                          const elAvail = Number(el?.available ?? 0);
                          const elTotal = Number(el?.total ?? 0);
                          const permRem = Number(empBalances?.permissionsRemaining ?? 0);
                          const permTot = Number(empBalances?.permissionsTotal ?? 0);
                          return (
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-[#E4EAF1]">
                          {/* Casual Leave */}
                          <div
                            className={`p-2.5 rounded-xl border text-xs transition-all ${req.leaveType === 'Casual Leave' && !isPermission
                              ? 'bg-[#EAF2FB] border-[#3D78C5] ring-2 ring-[#3D78C5]/20 shadow-soft-xs'
                              : 'bg-white border-[#E4EAF1]'
                              }`}
                          >
                            <div className="flex items-center justify-between text-[10px] text-[#667085]">
                              <span className="font-semibold">Casual Leave</span>
                              {req.leaveType === 'Casual Leave' && !isPermission && (
                                <span className="font-bold text-[#3D78C5] bg-white px-1.5 py-0.2 rounded">Requested</span>
                              )}
                            </div>
                            <div className="mt-1 flex items-baseline gap-1">
                              <span className="text-sm font-extrabold text-[#172033] font-mono">
                                {clAvail}
                              </span>
                              <span className="text-[10px] text-[#667085]">
                                / {clTotal} Days left
                              </span>
                            </div>
                            <div className="w-full bg-slate-200 h-1 rounded-full mt-1.5 overflow-hidden">
                              <div
                                className="bg-[#3D78C5] h-full rounded-full"
                                style={{
                                  width: `${clTotal > 0 ? Math.min(100, Math.max(0, (clAvail / clTotal) * 100)) : 0}%`,
                                }}
                              />
                            </div>
                          </div>

                          {/* Sick Leave */}
                          <div
                            className={`p-2.5 rounded-xl border text-xs transition-all ${req.leaveType === 'Sick Leave' && !isPermission
                              ? 'bg-[#EAF2FB] border-[#3D78C5] ring-2 ring-[#3D78C5]/20 shadow-soft-xs'
                              : 'bg-white border-[#E4EAF1]'
                              }`}
                          >
                            <div className="flex items-center justify-between text-[10px] text-[#667085]">
                              <span className="font-semibold">Sick Leave</span>
                              {req.leaveType === 'Sick Leave' && !isPermission && (
                                <span className="font-bold text-[#3D78C5] bg-white px-1.5 py-0.2 rounded">Requested</span>
                              )}
                            </div>
                            <div className="mt-1 flex items-baseline gap-1">
                              <span className="text-sm font-extrabold text-[#172033] font-mono">
                                {slAvail}
                              </span>
                              <span className="text-[10px] text-[#667085]">
                                / {slTotal} Days left
                              </span>
                            </div>
                            <div className="w-full bg-slate-200 h-1 rounded-full mt-1.5 overflow-hidden">
                              <div
                                className="bg-[#123B66] h-full rounded-full"
                                style={{
                                  width: `${slTotal > 0 ? Math.min(100, Math.max(0, (slAvail / slTotal) * 100)) : 0}%`,
                                }}
                              />
                            </div>
                          </div>

                          {/* Earned Leave */}
                          <div
                            className={`p-2.5 rounded-xl border text-xs transition-all ${req.leaveType === 'Earned Leave' && !isPermission
                              ? 'bg-[#EAF2FB] border-[#3D78C5] ring-2 ring-[#3D78C5]/20 shadow-soft-xs'
                              : 'bg-white border-[#E4EAF1]'
                              }`}
                          >
                            <div className="flex items-center justify-between text-[10px] text-[#667085]">
                              <span className="font-semibold">Earned Leave</span>
                              {req.leaveType === 'Earned Leave' && !isPermission && (
                                <span className="font-bold text-[#3D78C5] bg-white px-1.5 py-0.2 rounded">Requested</span>
                              )}
                            </div>
                            <div className="mt-1 flex items-baseline gap-1">
                              <span className="text-sm font-extrabold text-[#172033] font-mono">
                                {elAvail}
                              </span>
                              <span className="text-[10px] text-[#667085]">
                                / {elTotal} Days left
                              </span>
                            </div>
                            <div className="w-full bg-slate-200 h-1 rounded-full mt-1.5 overflow-hidden">
                              <div
                                className="bg-[#F5C542] h-full rounded-full"
                                style={{
                                  width: `${elTotal > 0 ? Math.min(100, Math.max(0, (elAvail / elTotal) * 100)) : 0}%`,
                                }}
                              />
                            </div>
                          </div>

                          {/* Permission Slots */}
                          <div
                            className={`p-2.5 rounded-xl border text-xs transition-all ${isPermission
                              ? 'bg-amber-50 border-amber-300 ring-2 ring-amber-300/30 shadow-soft-xs'
                              : 'bg-white border-[#E4EAF1]'
                              }`}
                          >
                            <div className="flex items-center justify-between text-[10px] text-[#667085]">
                              <span className="font-semibold">Permissions (Monthly)</span>
                              {isPermission && (
                                <span className="font-bold text-amber-800 bg-white px-1.5 py-0.2 rounded">Requested</span>
                              )}
                            </div>
                            <div className="mt-1 flex items-baseline gap-1">
                              <span className="text-sm font-extrabold text-[#172033] font-mono">
                                {empBalances.permissionsRemaining}
                              </span>
                              <span className="text-[10px] text-[#667085]">
                                / {empBalances.permissionsTotal} Slots left
                              </span>
                            </div>
                            <div className="w-full bg-slate-200 h-1 rounded-full mt-1.5 overflow-hidden">
                              <div
                                className="bg-amber-500 h-full rounded-full"
                                style={{
                                  width: `${permTot > 0 ? Math.min(100, Math.max(0, (permRem / permTot) * 100)) : 0}%`,
                                }}
                              />
                            </div>
                          </div>
                        </div>
                          );
                        })()}
                      </div>
                    );
                  })()}

                  {/* Reason */}
                  <div className="p-3.5 rounded-2xl bg-white border border-[#E4EAF1] text-xs">
                    <span className="font-bold text-[#172033] block mb-0.5">
                      {isPermission ? 'Reason for Permission:' : 'Reason for Leave:'}
                    </span>
                    <p className="text-[#667085] leading-relaxed">{req.reason}</p>
                    {req.attachmentPath && (
                      <button
                        type="button"
                        onClick={() => void openLeaveAttachmentFile(req.attachmentPath!)}
                        className="mt-2 inline-flex items-center gap-1 text-[11px] font-bold text-[#3D78C5] hover:underline"
                      >
                        <FileText className="w-3.5 h-3.5" />
                        <span>View Attachment ({req.attachmentName || 'Document'})</span>
                      </button>
                    )}
                  </div>

                  {/* Audit Trail (Requirement 6 - Tracking Status & Remarks) */}
                  {(req.adminRemarks || req.reviewedBy) && (
                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-[#172033] flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-[#123B66]">Audit Record:</span>
                        <span className="text-[#667085]">
                          Reviewed by {req.reviewedBy || 'HR Administrator'}
                        </span>
                        {req.adminRemarks && (
                          <span className="text-slate-800 font-medium">
                            • Remarks: "{req.adminRemarks}"
                          </span>
                        )}
                      </div>
                      {req.reviewedAt && (
                        <span className="text-[#667085] text-[11px] font-mono">{req.reviewedAt}</span>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* SECTION 2: Attendance Regularization Requests Queue */}
      {activeTab === 'regularization' && (
        <div className="space-y-4">
          {filteredRegularizations.length === 0 ? (
            <div className="bg-white rounded-3xl p-12 text-center border border-[#E4EAF1]">
              <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto mb-2" />
              <h4 className="font-bold text-[#172033] text-base">
                No {statusFilter} Regularization Claims
              </h4>
              <p className="text-xs text-[#667085] mt-1">All missed attendance claims are resolved.</p>
            </div>
          ) : (
            filteredRegularizations.map((item) => (
              <div
                key={item.id}
                className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4 hover:border-[#CBD5E1] transition-all"
              >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[#E4EAF1]">
                  <div className="flex items-center gap-3.5">
                    <UserAvatar
                      name={item.employeeName}
                      src={item.avatarUrl}
                      size="md"
                      className="w-11 h-11 rounded-2xl border-[#E4EAF1]"
                    />
                    <div>
                      <div className="flex items-center gap-2">
                        <h4 className="font-extrabold text-sm text-[#172033]">{item.employeeName}</h4>
                        <span className="text-[11px] font-mono font-bold text-[#3D78C5] bg-[#EAF2FB] px-2 py-0.5 rounded-full">
                          ID: {item.employeeId}
                        </span>
                        <span className="text-xs text-[#667085] hidden md:inline">• {item.department}</span>
                      </div>
                      <p className="text-xs text-[#667085] mt-0.5">
                        Claimed Date:{' '}
                        <span className="font-bold text-[#172033] font-mono">{item.date}</span> •
                        Applied: {item.appliedDate} • Ref: {item.id}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    <span
                      className={`text-xs font-bold px-3 py-1 rounded-full ${item.status === 'Approved'
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : item.status === 'Pending'
                          ? 'bg-amber-50 text-amber-700 border border-amber-200'
                          : 'bg-red-50 text-red-600 border border-red-200'
                        }`}
                    >
                      {item.status}
                    </span>

                    {item.status === 'Pending' && isSelfApprovalRequest(item.employeeId, user?.employeeId) && (
                      <span className="px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold">
                        Self-approval restricted
                      </span>
                    )}

                    {item.status === 'Pending' && !isSelfApprovalRequest(item.employeeId, user?.employeeId) && (
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => {
                            setModalError(null);
                            setRejectingItem({
                              id: item.id,
                              type: 'regularization',
                              name: item.employeeName,
                            });
                          }}
                          className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-red-600 bg-red-50 hover:bg-red-100 border border-red-200 transition-colors"
                        >
                          Reject
                        </button>
                        <button
                          onClick={() => handleApproveRegularization(item.id)}
                          disabled={processingRegId === item.id}
                          className="px-4 py-1.5 rounded-xl text-xs font-extrabold text-white bg-emerald-600 hover:bg-emerald-700 shadow-soft-xs transition-colors flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>{processingRegId === item.id ? 'Approving...' : 'Approve & Grant Present'}</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs bg-[#F8FAFC] p-3.5 rounded-2xl border border-[#E4EAF1]">
                  <div>
                    <span className="text-[10px] uppercase font-bold text-[#667085] tracking-wider block">
                      Discrepancy Category
                    </span>
                    <span className="font-semibold text-[#172033] mt-0.5 block">{item.category}</span>
                  </div>
                  <div>
                    <span className="text-[10px] uppercase font-bold text-[#667085] tracking-wider block">
                      Punch Type Claimed
                    </span>
                    <span className="font-semibold text-[#172033] mt-0.5 block">{item.punchType}</span>
                  </div>
                  <div>
                    <span className="text-[10px] uppercase font-bold text-[#667085] tracking-wider block">
                      Claimed Timings
                    </span>
                    <span className="font-bold text-[#123B66] font-mono mt-0.5 block">
                      In: {item.requestedCheckIn} • Out: {item.requestedCheckOut}
                    </span>
                  </div>
                </div>

                <div className="p-3.5 rounded-2xl bg-white border border-[#E4EAF1] text-xs">
                  <span className="font-bold text-[#172033] block mb-0.5">Employee Explanation:</span>
                  <p className="text-[#667085] leading-relaxed">{item.reason}</p>
                </div>

                {item.adminRemarks && (
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-[#172033] flex items-center justify-between">
                    <div>
                      <span className="font-bold">Admin Remarks:</span> {item.adminRemarks}
                    </div>
                    {item.reviewedAt && (
                      <span className="text-[#667085] text-[11px] font-mono">{item.reviewedAt}</span>
                    )}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* SECTION 3: Comp Off Credits, Weekly-Off Attendance & Month-End Cash Payouts (D1) */}
      {activeTab === 'overtime' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-white rounded-2xl p-4 border border-[#E4EAF1]">
            <div className="text-xs font-bold text-[#172033]">
              Overtime Requests ({overtimeRequests.filter((o) => otStatusFilter === 'All' || o.status === otStatusFilter).length})
            </div>
            <div className="flex items-center gap-1.5">
              {(['Pending', 'Approved', 'Rejected', 'All'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setOtStatusFilter(st)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold ${
                    otStatusFilter === st
                      ? 'bg-[#0F2D52] text-white'
                      : 'bg-[#F8FAFC] text-[#475569] border border-[#E2E8F0]'
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>

          {overtimeRequests
            .filter((o) => otStatusFilter === 'All' || o.status === otStatusFilter)
            .map((ot) => {
              const isSelfRequest = isSelfApprovalRequest(ot.employeeId, user?.employeeId);
              return (
              <div
                key={ot.id}
                className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-sm text-[#172033]">{ot.employeeName}</span>
                    <span className="text-xs text-[#667085]">({ot.employeeId})</span>
                    <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-[#EFF6FF] text-[#1D4ED8]">
                      {ot.calculatedOvertimeMinutes}m OT
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
                        ot.status === 'Approved'
                          ? 'bg-emerald-50 text-emerald-700'
                          : ot.status === 'Rejected'
                            ? 'bg-red-50 text-red-700'
                            : 'bg-amber-50 text-amber-700'
                      }`}
                    >
                      {ot.status}
                    </span>
                  </div>
                  <p className="text-xs text-[#475569]">
                    Date: <span className="font-semibold">{ot.date}</span>
                    {ot.shiftId ? ` · Shift: ${ot.shiftId}` : ''} · Net Worked: {Math.floor((ot.netWorkedMinutes || 0) / 60)}h {(ot.netWorkedMinutes || 0) % 60}m
                  </p>
                  <p className="text-xs text-[#667085]">Reason: {ot.reason}</p>
                  {ot.status === 'Rejected' && ot.remarks && (
                    <p className="text-xs text-red-700">Remarks: {ot.remarks}</p>
                  )}
                </div>

                {ot.status === 'Pending' && isSelfRequest && (
                  <span className="px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold shrink-0">
                    Self-approval restricted
                  </span>
                )}

                {ot.status === 'Pending' && !isSelfRequest && (
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={otBusyId === ot.id}
                      onClick={async () => {
                        if (otBusyId) return;
                        setOtBusyId(ot.id);
                        setActionBanner(null);
                        try {
                          await reviewOvertime(ot.id, 'Approved');
                          setActionBanner({ type: 'success', message: `Approved ${ot.calculatedOvertimeMinutes}m overtime for ${ot.employeeName}.` });
                        } catch (err: any) {
                          setActionBanner({ type: 'error', message: err?.message || 'Unable to approve overtime.' });
                        } finally {
                          setOtBusyId(null);
                        }
                      }}
                      className="px-3.5 py-2 rounded-lg bg-[#047857] hover:bg-[#065F46] text-white text-xs font-semibold disabled:opacity-60"
                    >
                      {otBusyId === ot.id ? 'Processing...' : 'Approve'}
                    </button>
                    <button
                      type="button"
                      disabled={otBusyId === ot.id}
                      onClick={() => {
                        setModalError(null);
                        setRejectRemark('');
                        setRejectingItem({
                          id: ot.id,
                          type: 'overtime',
                          name: ot.employeeName,
                          employeeId: ot.employeeId,
                          date: ot.date,
                        });
                      }}
                      className="px-3.5 py-2 rounded-lg bg-[#B91C1C] hover:bg-[#991B1B] text-white text-xs font-semibold disabled:opacity-60"
                    >
                      Reject
                    </button>
                  </div>
                )}
              </div>
              );
            })}
          {overtimeRequests.filter((o) => otStatusFilter === 'All' || o.status === otStatusFilter).length === 0 && (
            <div className="bg-white rounded-2xl p-8 border border-[#E4EAF1] text-center text-xs text-[#667085]">
              No overtime requests match the selected status.
            </div>
          )}
        </div>
      )}

      {activeTab === 'comp_off' && (
        <div className="space-y-6">
          <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
            <h3 className="font-extrabold text-[#172033] text-base">
              Verified Weekly-Off Attendance → Award or Reject Comp Off Credit
            </h3>
            {(() => {
              const weeklyOffSet = new Set<number>(
                attendanceCalendarPolicy?.weeklyOffDays ?? DEFAULT_WEEKLY_OFF_DAYS
              );
              const holidaySet = new Set<string>(
                (attendanceCalendarPolicy?.holidays ?? []).map((h) => h.date)
              );
              const todayIst = getIstDateString();
              const empById = new Map(employees.map((e) => [e.employeeId.toLowerCase(), e]));
              const decidedByKey = new Map(
                compOffCredits.map((c) => [`${c.employeeId.toLowerCase()}_${normalizeToIsoDateString(c.earnedDate)}`, c])
              );
              const weeklyOffPresents = mergedCompOffAttendance.filter((r) => {
                if (
                  r.status !== 'Present' ||
                  !r.checkIn ||
                  !String(r.checkIn).trim() ||
                  !r.checkOut ||
                  !String(r.checkOut).trim() ||
                  String(r.checkOut).trim() === '-' ||
                  Boolean((r as any).isIncomplete) ||
                  !r.employeeId
                ) {
                  return false;
                }
                const normDate = normalizeToIsoDateString(r.date);
                if (!normDate || normDate > todayIst || holidaySet.has(normDate)) return false;
                const dow = getWeekdayFromIso(normDate);
                if (!weeklyOffSet.has(dow)) return false;
                const emp = empById.get(r.employeeId.toLowerCase());
                if (emp?.joiningDate && normDate < emp.joiningDate) return false;
                if (emp?.relievingDate && normDate > emp.relievingDate) return false;
                return true;
              });
              if (weeklyOffPresents.length === 0) {
                return (
                  <p className="text-xs text-[#667085]">
                    No complete Present attendance punches recorded on configured weekly-off days yet.
                  </p>
                );
              }
              return (
                <div className="space-y-2 text-xs">
                  {weeklyOffPresents.map((rec) => {
                    const normDate = normalizeToIsoDateString(rec.date);
                    const key = `${rec.employeeId!.toLowerCase()}_${normDate}`;
                    const decision = decidedByKey.get(key);
                    const dayLabel = getDayLabelFromIso(normDate);
                    return (
                      <div
                        key={rec.id}
                        className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex flex-wrap items-center justify-between gap-3"
                      >
                        <div>
                          <span className="font-bold text-[#172033]">
                            {rec.employeeName || rec.employeeId} ({rec.employeeId})
                          </span>
                          <span className="block text-[11px] text-[#667085] font-mono mt-0.5">
                            {dayLabel} {normDate} • Check-In: {rec.checkIn} • Check-Out: {rec.checkOut} • {rec.workingHours || '-'}
                          </span>
                        </div>
                        {decision?.status === 'Rejected' ? (
                          <span className="px-3 py-1 rounded-full font-bold text-[11px] bg-red-50 text-red-700 border border-red-200">
                            Rejected
                          </span>
                        ) : decision ? (
                          <span className="px-3 py-1 rounded-full font-bold text-[11px] bg-emerald-50 text-emerald-700 border border-emerald-200">
                            {decision.status === 'Available' ? 'Credit Awarded' : `Credit (${decision.status})`}
                          </span>
                        ) : isSelfApprovalRequest(rec.employeeId, user?.employeeId) ? (
                          <span className="px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold">
                            Self-approval restricted
                          </span>
                        ) : (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={compOffBusyKey === key}
                              onClick={() => {
                                setModalError(null);
                                setRejectRemark('');
                                setRejectingItem({
                                  id: `COMP_${key}`,
                                  type: 'comp_off',
                                  name: `${rec.employeeName || rec.employeeId} (${dayLabel} ${normDate})`,
                                  employeeId: rec.employeeId!,
                                  date: normDate,
                                });
                              }}
                              className="px-3 py-1.5 rounded-xl font-bold text-red-600 bg-red-50 hover:bg-red-100 border border-red-200 disabled:opacity-50"
                            >
                              Reject
                            </button>
                            <button
                              type="button"
                              disabled={compOffBusyKey === key}
                              onClick={async () => {
                                setActionBanner(null);
                                setCompOffBusyKey(key);
                                try {
                                  await awardSundayCompOff(rec.employeeId!, normDate);
                                  setActionBanner({
                                    type: 'success',
                                    message: `Awarded 1 Comp Off credit to ${rec.employeeId} for ${dayLabel} ${normDate}.`,
                                  });
                                } catch (err: any) {
                                  setActionBanner({
                                    type: 'error',
                                    message: err?.message || 'Unable to award Comp Off credit.',
                                  });
                                } finally {
                                  setCompOffBusyKey(null);
                                }
                              }}
                              className="px-3.5 py-1.5 rounded-xl font-bold text-white bg-[#123B66] hover:bg-[#194c80] disabled:opacity-50"
                            >
                              {compOffBusyKey === key ? 'Awarding...' : 'Award 1 Comp Off Credit'}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })()}
          </div>

          <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h3 className="font-extrabold text-[#172033] text-base">
                  Month-End Comp Off Payout Management (Gross Salary ÷ 30)
                </h3>
                <p className="text-xs text-[#667085] mt-0.5">
                  Encashes only unused Available credits using each employee&apos;s configured monthly gross salary. Used, Paid, and Expired credits are strictly excluded.
                </p>
              </div>
              <div className="inline-flex p-1 bg-[#F1F5F9] border border-[#E2E8F0] rounded-xl text-xs shrink-0">
                <button
                  type="button"
                  onClick={() => setPayoutMode('bulk')}
                  className={`px-3.5 py-1.5 rounded-lg font-bold transition-colors ${
                    payoutMode === 'bulk'
                      ? 'bg-[#0F2D52] text-white shadow-soft-xs'
                      : 'text-[#475569] hover:text-[#0F172A]'
                  }`}
                >
                  Bulk Payout ({selectableBulkRows.length})
                </button>
                <button
                  type="button"
                  onClick={() => setPayoutMode('individual')}
                  className={`px-3.5 py-1.5 rounded-lg font-bold transition-colors ${
                    payoutMode === 'individual'
                      ? 'bg-[#0F2D52] text-white shadow-soft-xs'
                      : 'text-[#475569] hover:text-[#0F172A]'
                  }`}
                >
                  Individual Payout
                </button>
              </div>
            </div>

            {payoutMode === 'bulk' ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div>
                    <label className="font-bold text-[#172033] text-xs block mb-1">Payout Month (YYYY-MM)</label>
                    <input
                      type="month"
                      value={payoutMonthKey}
                      onChange={(e) => {
                        setPayoutMonthKey(e.target.value);
                        setSelectedBulkEmpIds([]);
                        setPayoutResults([]);
                      }}
                      className="px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <span className="px-3 py-1.5 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1] font-semibold text-[#172033]">
                      Selected: <strong className="font-mono">{activeSelectedBulkRows.length}</strong> / {selectableBulkRows.length} employee(s)
                    </span>
                    <span className="px-3 py-1.5 rounded-xl bg-emerald-50 border border-emerald-200 font-bold text-emerald-800">
                      Combined Total: <strong className="font-mono">{formatPaiseAsINR(combinedSelectedBulkPaise)}</strong>
                    </span>
                    <button
                      type="button"
                      disabled={activeSelectedBulkRows.length === 0 || isExecutingPayout}
                      onClick={() =>
                        setPayoutConfirmState({
                          mode: 'bulk',
                          monthKey: payoutMonthKey,
                          targets: activeSelectedBulkRows,
                          totalPaise: combinedSelectedBulkPaise,
                        })
                      }
                      className="px-4 py-2 rounded-xl font-bold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50"
                    >
                      Generate Bulk Payout ({activeSelectedBulkRows.length})
                    </button>
                  </div>
                </div>

                {!isSelectedMonthCompleted ? (
                  <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
                    <strong>Month-end settlement not yet open:</strong> Month-end Comp Off payout for{' '}
                    <span className="font-mono font-bold">{payoutMonthKey}</span> is allowed only after the month finishes (eligible from{' '}
                    <span className="font-mono font-bold">{selectedMonthEligibleFrom}</span>). Select a completed previous month to settle unused credits.
                  </div>
                ) : eligibleBulkRows.length === 0 ? (
                  <div className="p-6 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] text-center text-xs text-[#667085]">
                    No active employees have eligible unused Comp Off credits for <span className="font-mono font-bold">{payoutMonthKey}</span>.
                  </div>
                ) : (
                  <div className="overflow-x-auto rounded-2xl border border-[#E4EAF1]">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-[#F8FAFC] border-b border-[#E4EAF1] text-[11px] uppercase text-[#667085]">
                        <tr>
                          <th className="py-2.5 px-3 w-10">
                            <input
                              type="checkbox"
                              aria-label="Select all eligible employees"
                              disabled={selectableBulkRows.length === 0}
                              checked={
                                selectableBulkRows.length > 0 &&
                                activeSelectedBulkRows.length === selectableBulkRows.length
                              }
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setSelectedBulkEmpIds(selectableBulkRows.map((r) => r.employeeId));
                                } else {
                                  setSelectedBulkEmpIds([]);
                                }
                              }}
                              className="rounded border-[#CBD5E1]"
                            />
                          </th>
                          <th className="py-2.5 px-3">Employee</th>
                          <th className="py-2.5 px-3 text-right">Gross Salary</th>
                          <th className="py-2.5 px-3 text-center">Eligible Credits</th>
                          <th className="py-2.5 px-3 text-right">Per-Credit Payout</th>
                          <th className="py-2.5 px-3 text-right">Total Payout</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E4EAF1]">
                        {eligibleBulkRows.map((row) => {
                          const canSelect = row.hasValidSalary && !row.alreadyPaidForMonth;
                          const checked = selectedBulkEmpIds.includes(row.employeeId);
                          return (
                            <tr key={row.employeeId} className={checked ? 'bg-emerald-50/40' : 'hover:bg-[#F8FAFC]'}>
                              <td className="py-2.5 px-3">
                                <input
                                  type="checkbox"
                                  aria-label={`Select ${row.employeeName} (${row.employeeId})`}
                                  disabled={!canSelect}
                                  checked={canSelect && checked}
                                  onChange={(e) => {
                                    setSelectedBulkEmpIds((prev) =>
                                      e.target.checked
                                        ? [...new Set([...prev, row.employeeId])]
                                        : prev.filter((id) => id !== row.employeeId)
                                    );
                                  }}
                                  className="rounded border-[#CBD5E1]"
                                />
                              </td>
                              <td className="py-2.5 px-3">
                                <div className="font-bold text-[#172033]">
                                  {row.employeeName} <span className="font-mono text-[#667085]">({row.employeeId})</span>
                                </div>
                                {!row.hasValidSalary && (
                                  <span className="inline-block mt-0.5 text-[10px] font-bold px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
                                    Missing Gross Salary
                                  </span>
                                )}
                                {row.alreadyPaidForMonth && (
                                  <span className="inline-block mt-0.5 text-[10px] font-bold px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                                    Already Paid ({payoutMonthKey})
                                  </span>
                                )}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono">
                                {row.hasValidSalary && row.grossSalaryPaise !== null
                                  ? formatPaiseAsINR(row.grossSalaryPaise)
                                  : '--'}
                              </td>
                              <td className="py-2.5 px-3 text-center font-mono font-bold text-[#0F2D52]">
                                {row.eligibleCreditCount}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono">
                                {row.hasValidSalary ? formatPaiseAsINR(row.perCreditPaise) : '--'}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono font-extrabold text-emerald-700">
                                {row.hasValidSalary ? formatPaiseAsINR(row.totalPayoutPaise) : '--'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs items-end">
                  <div>
                    <label className="font-bold text-[#172033] block mb-1">Employee</label>
                    <select
                      value={payoutEmpId}
                      onChange={(e) => {
                        setPayoutEmpId(e.target.value);
                        setPayoutResults([]);
                      }}
                      className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-semibold"
                    >
                      <option value="">Select Employee (All Employees Shown Below)...</option>
                      {employees
                        .filter((e) => e.role !== 'admin')
                        .map((emp) => {
                          const empGrossPaise = getEmployeeGrossSalaryPaise(emp);
                          return (
                            <option key={emp.employeeId} value={emp.employeeId}>
                              {emp.fullName} ({emp.employeeId}) —{' '}
                              {empGrossPaise !== undefined && empGrossPaise > 0
                                ? formatPaiseAsINR(empGrossPaise)
                                : 'No Gross Salary'}
                            </option>
                          );
                        })}
                    </select>
                  </div>
                  <div>
                    <label className="font-bold text-[#172033] block mb-1">Payout Month (YYYY-MM)</label>
                    <input
                      type="month"
                      value={payoutMonthKey}
                      onChange={(e) => setPayoutMonthKey(e.target.value)}
                      className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-mono"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={
                      !individualPreviewRow ||
                      !individualPreviewRow.hasValidSalary ||
                      individualPreviewRow.alreadyPaidForMonth ||
                      isExecutingPayout
                    }
                    onClick={() => {
                      if (!individualPreviewRow) return;
                      setPayoutConfirmState({
                        mode: 'individual',
                        monthKey: payoutMonthKey,
                        targets: [individualPreviewRow],
                        totalPaise: individualPreviewRow.totalPayoutPaise,
                      });
                    }}
                    className="px-4 py-2.5 rounded-xl font-bold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50"
                  >
                    {isExecutingPayout ? 'Processing...' : 'Generate Month-End Payout'}
                  </button>
                </div>

                {payoutEmpId && (
                  <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs flex flex-wrap items-center justify-between gap-2">
                    {individualPayoutStatus.state === 'month_not_completed' ? (
                      <>
                        <span className="text-amber-900">
                          <strong>Settlement not yet open:</strong> Month-end Comp Off payout for{' '}
                          <span className="font-mono font-bold">{payoutMonthKey}</span> opens on{' '}
                          <span className="font-mono font-bold">{individualPayoutStatus.eligibleFromDate}</span> (only completed months can be settled).
                        </span>
                        <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                          Month In Progress
                        </span>
                      </>
                    ) : individualPayoutStatus.state === 'eligible' ? (
                      <>
                        <span>
                          <strong>
                            {individualPayoutStatus.previewRow.employeeName} ({individualPayoutStatus.previewRow.employeeId})
                          </strong>{' '}
                          • <span className="font-mono">{individualPayoutStatus.previewRow.eligibleCreditCount}</span> eligible credit(s) ×{' '}
                          <span className="font-mono">
                            {individualPayoutStatus.previewRow.hasValidSalary
                              ? formatPaiseAsINR(individualPayoutStatus.previewRow.perCreditPaise)
                              : 'No Gross Salary'}
                          </span>
                        </span>
                        <span className="font-mono font-extrabold text-emerald-700">
                          {individualPayoutStatus.previewRow.hasValidSalary
                            ? formatPaiseAsINR(individualPayoutStatus.previewRow.totalPayoutPaise)
                            : 'Configure Gross Salary First (Button Disabled)'}
                        </span>
                      </>
                    ) : individualPayoutStatus.state === 'already_paid' ? (
                      <>
                        <span className="text-indigo-900">
                          <strong>
                            Already Paid – {formatPaiseAsINR(individualPayoutStatus.payoutTotalPaise)}
                          </strong>{' '}
                          for <span className="font-mono">{payoutMonthKey}</span> • Ref:{' '}
                          <span className="font-mono font-semibold">{individualPayoutStatus.payout.id}</span>
                        </span>
                        <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200">
                          Paid Out
                        </span>
                      </>
                    ) : individualPayoutStatus.state === 'no_unused_credits' ? (
                      <>
                        <span className="text-[#475569]">
                          <strong>No unused credits available</strong> for{' '}
                          <strong>{scopedSelectedEmployee?.fullName || payoutEmpId}</strong> in{' '}
                          <span className="font-mono">{payoutMonthKey}</span> (all recorded credits are already Used, Paid, or Expired).
                        </span>
                        <span className="text-[11px] font-semibold text-[#64748B]">Button Disabled</span>
                      </>
                    ) : (
                      <>
                        <span className="text-[#475569]">
                          No Comp Off credits exist for{' '}
                          <strong>{scopedSelectedEmployee?.fullName || payoutEmpId}</strong> — payout button is disabled.
                        </span>
                        <span className="text-[11px] font-semibold text-[#64748B]">0 Credits</span>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            {payoutResults.length > 0 && (
              <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase text-[#667085]">
                    Payout Execution Results ({payoutResults.filter((r) => r.status === 'success').length} succeeded,{' '}
                    {payoutResults.filter((r) => r.status === 'failed').length} failed)
                  </span>
                  <button
                    type="button"
                    onClick={() => setPayoutResults([])}
                    className="text-[11px] font-semibold text-[#667085] hover:text-[#172033]"
                  >
                    Dismiss
                  </button>
                </div>
                <div className="space-y-1.5">
                  {payoutResults.map((res) => (
                    <div
                      key={res.employeeId}
                      className={`p-2.5 rounded-xl border flex flex-wrap items-center justify-between gap-2 ${
                        res.status === 'success'
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                          : 'bg-red-50 border-red-200 text-red-900'
                      }`}
                    >
                      <span>
                        <strong>{res.employeeName} ({res.employeeId})</strong>:{' '}
                        {res.status === 'success'
                          ? `${res.payoutId} — ${res.creditsPaidCount} credit(s)`
                          : res.error}
                      </span>
                      <span className="font-mono font-bold">
                        {res.status === 'success' && res.totalPayoutPaise !== undefined
                          ? formatPaiseAsINR(res.totalPayoutPaise)
                          : 'FAILED'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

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

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E4EAF1]">
              <div>
                <span className="text-[11px] font-bold uppercase text-[#667085] block">
                  {scopedSelectedEmployee
                    ? `Comp Off Ledger — ${scopedSelectedEmployee.fullName} (${scopedSelectedEmployee.employeeId})`
                    : 'Employee Comp Off Ledger & Weekly-Off Decisions — All Employees'}{' '}
                  •{' '}
                  {ledgerMonthScope === 'selected_month'
                    ? `Earned in ${payoutMonthKey} (${scopedCompOffCredits.length} record(s))`
                    : `All Months (${scopedCompOffCredits.length} record(s))`}
                </span>
                <span className="text-[11px] text-[#64748B] font-mono">
                  Earned: {scopedLedgerSummary.earned} • Available: {scopedLedgerSummary.available}
                  {scopedLedgerSummary.pendingPayout > 0
                    ? ` • Pending Payout: ${scopedLedgerSummary.pendingPayout}`
                    : ''}
                  {' '}• Used: {scopedLedgerSummary.used} • Paid Out: {scopedLedgerSummary.paidOut} • Expired: {scopedLedgerSummary.expired}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex p-0.5 bg-[#F1F5F9] border border-[#E2E8F0] rounded-lg text-[11px]">
                  <button
                    type="button"
                    onClick={() => setLedgerMonthScope('selected_month')}
                    className={`px-2.5 py-1 rounded-md font-bold transition-colors ${
                      ledgerMonthScope === 'selected_month'
                        ? 'bg-[#0F2D52] text-white'
                        : 'text-[#475569] hover:text-[#0F172A]'
                    }`}
                  >
                    Selected Month ({payoutMonthKey})
                  </button>
                  <button
                    type="button"
                    onClick={() => setLedgerMonthScope('all_months')}
                    className={`px-2.5 py-1 rounded-md font-bold transition-colors ${
                      ledgerMonthScope === 'all_months'
                        ? 'bg-[#0F2D52] text-white'
                        : 'text-[#475569] hover:text-[#0F172A]'
                    }`}
                  >
                    All Months
                  </button>
                </div>
                {!hasLoadedFullCompOffHistory && (
                  <button
                    type="button"
                    disabled={isLoadingCompOffHistory}
                    onClick={() => void loadHistoricalCompOffData()}
                    className="px-3 py-1.5 rounded-xl text-[11px] font-bold text-[#123B66] bg-[#EAF2FB] hover:bg-[#d8e8fa] border border-[#CBE0F7] disabled:opacity-50"
                  >
                    {isLoadingCompOffHistory ? 'Loading Full History...' : 'Load Full Comp Off History'}
                  </button>
                )}
              </div>
            </div>

            {scopedCompOffCredits.length === 0 ? (
              <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs text-[#667085]">
                {scopedSelectedEmployee
                  ? `No Comp Off credits recorded for ${scopedSelectedEmployee.fullName} (${scopedSelectedEmployee.employeeId}).`
                  : 'No Comp Off credits recorded yet.'}
              </div>
            ) : (
              <div className="space-y-2 text-xs">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {scopedCompOffCredits.map((c) => {
                    const awardDate = getCompOffCreditAwardDate(c);
                    const isLegacy = isLegacyRetrospectiveCompOffCredit(c);
                    const txRef = c.usedLeaveRequestId || c.payoutId || c.id;
                    return (
                      <div
                        key={c.id}
                        className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <span className="font-bold text-[#172033]">
                            {c.employeeName} ({c.employeeId})
                          </span>
                          <span className="block text-[11px] text-[#667085] font-mono">
                            {c.dayName || getDayLabelFromIso(c.earnedDate)}: {c.earnedDate}
                            {awardDate ? ` • Awarded: ${awardDate}` : ''}
                            {c.usedDate ? ` • Used: ${c.usedDate}` : ''}
                            {c.payoutMonthKey
                              ? ` • Paid Out: ${c.payoutMonthKey} (${formatPaiseAsINR(getCompOffCreditPaidPaise(c))})`
                              : ''}
                            {c.status === 'Rejected' && c.rejectionReason ? ` • Rejected: ${c.rejectionReason}` : ''}
                          </span>
                          <span className="block text-[10px] text-[#64748B] font-mono truncate">
                            Approver: {c.approvedBy || '--'} • Ref: {txRef}
                          </span>
                        </div>
                        <div className="flex flex-col items-end gap-1 shrink-0">
                          {(() => {
                            const displayState = getCompOffDisplayState(c, currentMonthKey);
                            return (
                              <span
                                className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${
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
                            );
                          })()}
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
              </div>
            )}

            <div className="pt-3 border-t border-[#E4EAF1] space-y-2 text-xs">
              <span className="text-[11px] font-bold uppercase text-[#667085] block">
                {scopedSelectedEmployee
                  ? `Comp Off Payout History — ${scopedSelectedEmployee.fullName} (${scopedSelectedEmployee.employeeId})`
                  : 'Comp Off Payout History — All Employees'}{' '}
                •{' '}
                {ledgerMonthScope === 'selected_month'
                  ? `Settlement Month ${payoutMonthKey} (${scopedCompOffPayouts.length})`
                  : `All Months (${scopedCompOffPayouts.length})`}
              </span>
              {scopedCompOffPayouts.length === 0 ? (
                <p className="text-xs text-[#667085]">
                  {scopedSelectedEmployee
                    ? `No Comp Off payouts recorded for ${scopedSelectedEmployee.fullName} (${scopedSelectedEmployee.employeeId}).`
                    : 'No Comp Off payouts recorded yet.'}
                </p>
              ) : (
                scopedCompOffPayouts.map((p) => {
                  const pAmounts = getCompOffPayoutAmountsPaise(p);
                  return (
                    <div
                      key={p.id}
                      className={`p-3 rounded-2xl border flex flex-wrap items-center justify-between gap-2 ${
                        p.status === 'Reversed'
                          ? 'bg-slate-50 border-slate-200 text-slate-600'
                          : 'bg-indigo-50/60 border-indigo-200'
                      }`}
                    >
                      <span>
                        <strong>{p.employeeName} ({p.employeeId})</strong> • <span className="font-mono">{p.monthKey}</span> • {p.creditsPaidCount} credit(s) × {formatPaiseAsINR(pAmounts.perDayRatePaise)}
                        {p.status === 'Reversed' && (
                          <span className="ml-2 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                            Reversed
                          </span>
                        )}
                      </span>
                      <span className={`font-mono font-extrabold ${p.status === 'Reversed' ? 'line-through text-slate-500' : 'text-indigo-700'}`}>
                        {formatPaiseAsINR(pAmounts.totalPayoutPaise)}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {payoutConfirmState && (
            <ModalPortal>
            <div className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
              <div className="bg-white rounded-3xl p-6 max-w-lg w-full border border-[#E4EAF1] shadow-soft-2xl space-y-4">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-700 bg-emerald-50 px-2.5 py-0.5 rounded-full border border-emerald-200">
                      Confirm Comp Off Payout
                    </span>
                    <h4 className="text-lg font-extrabold text-[#172033] mt-1.5">
                      {payoutConfirmState.mode === 'bulk' ? 'Bulk Month-End Payout' : 'Individual Month-End Payout'}
                    </h4>
                  </div>
                  <button
                    type="button"
                    disabled={isExecutingPayout}
                    onClick={() => setPayoutConfirmState(null)}
                    className="p-1.5 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB] disabled:opacity-50"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs space-y-1.5">
                  <div className="flex justify-between">
                    <span className="text-[#667085]">Payout Month</span>
                    <span className="font-mono font-bold text-[#172033]">{payoutConfirmState.monthKey}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#667085]">Selected Employees</span>
                    <span className="font-mono font-bold text-[#172033]">{payoutConfirmState.targets.length}</span>
                  </div>
                  <div className="flex justify-between pt-1.5 border-t border-[#E4EAF1]">
                    <span className="font-bold text-[#172033]">Total Payout Amount</span>
                    <span className="font-mono font-extrabold text-emerald-700">
                      {formatPaiseAsINR(payoutConfirmState.totalPaise)}
                    </span>
                  </div>
                </div>

                <div className="max-h-40 overflow-y-auto space-y-1.5 text-xs">
                  {payoutConfirmState.targets.map((t) => (
                    <div
                      key={t.employeeId}
                      className="px-3 py-2 rounded-xl bg-white border border-[#E4EAF1] flex justify-between items-center"
                    >
                      <span>
                        <strong>{t.employeeName}</strong> ({t.employeeId}) • {t.eligibleCreditCount} credit(s)
                      </span>
                      <span className="font-mono font-bold text-[#172033]">
                        {formatPaiseAsINR(t.totalPayoutPaise)}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    disabled={isExecutingPayout}
                    onClick={() => setPayoutConfirmState(null)}
                    className="px-4 py-2 rounded-xl text-xs font-bold text-[#475569] bg-[#F1F5F9] hover:bg-[#E2E8F0] disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={isExecutingPayout}
                    onClick={async () => {
                      const snapshot = payoutConfirmState;
                      if (!snapshot || isExecutingPayout) return;
                      const execSelectionVersion = payoutSelectionVersionRef.current;
                      setIsExecutingPayout(true);
                      setActionBanner(null);
                      const results: Array<{
                        employeeId: string;
                        employeeName: string;
                        status: 'success' | 'failed';
                        payoutId?: string;
                        totalPayoutPaise?: number;
                        creditsPaidCount?: number;
                        error?: string;
                      }> = [];
                      const succeededIds = new Set<string>();

                      for (const target of snapshot.targets) {
                        try {
                          const payout = await generateCompOffPayout(target.employeeId, snapshot.monthKey);
                          const pAmounts = getCompOffPayoutAmountsPaise(payout);
                          succeededIds.add(target.employeeId);
                          results.push({
                            employeeId: target.employeeId,
                            employeeName: target.employeeName,
                            status: 'success',
                            payoutId: payout.id,
                            totalPayoutPaise: pAmounts.totalPayoutPaise,
                            creditsPaidCount: payout.creditsPaidCount,
                          });
                        } catch (err: any) {
                          results.push({
                            employeeId: target.employeeId,
                            employeeName: target.employeeName,
                            status: 'failed',
                            error: err?.message || 'Unable to generate Comp Off payout.',
                          });
                        }
                      }

                      if (payoutSelectionVersionRef.current === execSelectionVersion) {
                        setPayoutResults(results);
                        setSelectedBulkEmpIds((prev) => prev.filter((id) => !succeededIds.has(id)));
                        const successCount = results.filter((r) => r.status === 'success').length;
                        const failCount = results.length - successCount;
                        const succeededTotalPaise = results
                          .filter((r) => r.status === 'success')
                          .reduce((sum, r) => sum + (r.totalPayoutPaise || 0), 0);

                        setActionBanner({
                          type: failCount > 0 ? 'error' : 'success',
                          message:
                            failCount === 0
                              ? `Generated ${successCount} Comp Off payout(s) totaling ${formatPaiseAsINR(succeededTotalPaise)}.`
                              : `Completed with ${successCount} success(es) (${formatPaiseAsINR(succeededTotalPaise)}) and ${failCount} failure(s). See results below.`,
                        });
                      }
                      setIsExecutingPayout(false);
                      setPayoutConfirmState(null);
                    }}
                    className="px-4 py-2 rounded-xl text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50"
                  >
                    {isExecutingPayout ? 'Executing Payouts...' : 'Confirm & Execute Payout'}
                  </button>
                </div>
              </div>
            </div>
            </ModalPortal>
          )}
        </div>
      )}

      {/* Leave & Permission Approval Modal with Live Remaining Leave Calculation */}
      {approvingLeave && (() => {
        const isPermission =
          approvingLeave.category === 'Permission' ||
          approvingLeave.leaveType.toLowerCase().includes('permission');
        const isCompOff = approvingLeave.leaveType.toLowerCase().includes('comp');
        const empBalances = getEmployeeLeaveBalances(approvingLeave.employeeId);
        const empCompOffAvail = compOffCredits.filter(
          (c) =>
            c.employeeId.toLowerCase() === (approvingLeave.employeeId || '').toLowerCase() &&
            isCompOffCreditEligibleForLeave(
              c,
              approvingLeave.fromDate,
              approvingLeave.appliedDate || getIstDateString()
            )
        ).length;
        const preview = resolveLeaveCategoryBalancePreview({
          leaveType: approvingLeave.leaveType,
          category: approvingLeave.category,
          categoryCode: approvingLeave.categoryCode,
          isPaid: approvingLeave.isPaid,
          policyVersionId: approvingLeave.policyVersionId,
          leaveYearKey: approvingLeave.leaveYearKey,
          days: approvingLeave.days,
          status: approvingLeave.status,
          empBalances,
          effectivePolicy: effectiveLeavePolicy,
          compOffAvailableCount: empCompOffAvail,
        });
        const currentRemaining = preview.available;
        const deduction = isPermission ? 1 : approvingLeave.days;
        const projectedRemaining = preview.afterApproval;
        const isSufficient = preview.isSufficient;

        return (
          <ModalPortal>
          <div className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-fade-in">
            <div className="bg-white rounded-3xl p-6 sm:p-7 max-w-lg w-full border border-[#E4EAF1] shadow-soft-2xl relative my-6">
              <button
                onClick={() => setApprovingLeave(null)}
                className="absolute top-5 right-5 p-2 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB] transition-colors"
              >
                <X className="w-5 h-5" />
              </button>

              <div className="flex items-center gap-2">
                <span className="text-xs font-bold uppercase tracking-wider text-emerald-700 bg-emerald-50 px-2.5 py-0.5 rounded-full border border-emerald-200 flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                  Leave Approval & Quota Review
                </span>
              </div>

              <h3 className="text-lg sm:text-xl font-extrabold text-[#172033] tracking-tight mt-1.5">
                Approve {isPermission ? 'Official Permission' : 'Leave Request'}
              </h3>
              <p className="text-xs text-[#667085] mt-0.5">
                Review this employee's remaining leave balance and confirm approval deduction.
              </p>

              {/* Employee Header Strip */}
              <div className="mt-4 p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex items-center gap-3">
                <UserAvatar
                  name={approvingLeave.employeeName}
                  src={approvingLeave.avatarUrl}
                  size="md"
                  className="w-11 h-11 rounded-2xl border-[#E4EAF1]"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <h4 className="font-extrabold text-sm text-[#172033] truncate">
                      {approvingLeave.employeeName}
                    </h4>
                    <span className="text-[11px] font-mono font-bold text-[#3D78C5] bg-[#EAF2FB] px-2 py-0.5 rounded-full">
                      ID: {approvingLeave.employeeId}
                    </span>
                  </div>
                  <p className="text-xs text-[#667085] truncate">
                    {approvingLeave.department} • Ref: {approvingLeave.id}
                  </p>
                </div>
              </div>

              {/* Leave Request Particulars */}
              <div className="mt-3.5 p-3.5 rounded-2xl bg-white border border-[#E4EAF1] space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-[#667085] uppercase tracking-wider">Requested Period</span>
                  <span className="font-extrabold text-[#172033]">
                    {approvingLeave.fromDate} {approvingLeave.fromDate !== approvingLeave.toDate ? `to ${approvingLeave.toDate}` : ''}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-[#667085] uppercase tracking-wider">Type & Duration</span>
                  <span className="font-extrabold text-[#123B66]">
                    {isPermission ? approvingLeave.permissionTime || '2 Hours' : `${approvingLeave.leaveType} (${approvingLeave.days} Day(s))`}
                  </span>
                </div>
                <div className="pt-2 border-t border-[#E4EAF1]/70">
                  <span className="text-[11px] font-bold text-[#667085] uppercase tracking-wider block mb-0.5">Reason</span>
                  <p className="text-[#667085] leading-relaxed italic">"{approvingLeave.reason}"</p>
                </div>
              </div>

              {/* REMAINING LEAVE AUDIT CARD (User Request: Show the employee remaining leave when giving approval) */}
              <div className="mt-4 p-4 rounded-2xl bg-gradient-to-br from-[#F8FAFC] to-[#EFF6FF] border border-[#BFDBFE] space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-extrabold text-[#123B66] flex items-center gap-1.5 uppercase tracking-wider">
                    <Sparkles className="w-4 h-4 text-[#3D78C5]" />
                    Employee Remaining Leave Calculation
                  </span>
                  <span
                    className={`text-[10px] font-extrabold px-2 py-0.5 rounded-full border ${isSufficient
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : 'bg-red-50 text-red-700 border-red-200'
                      }`}
                  >
                    {isSufficient ? 'Sufficient Quota' : 'Insufficient Quota'}
                  </span>
                </div>

                {/* 3-Column Calculation: Before -> Deduction -> After */}
                {preview.isQuotaTracked ? (
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="bg-white p-2.5 rounded-xl border border-[#E4EAF1] shadow-soft-xs">
                      <span className="text-[10px] font-bold text-[#667085] uppercase block">
                        {preview.wasReservedOnSubmit ? 'Available (Excl. Reserved)' : 'Current Balance'}
                      </span>
                      <span className="text-base sm:text-lg font-black text-[#172033] font-mono block mt-0.5">
                        {isPermission ? currentRemaining : `${currentRemaining}d`}
                      </span>
                      <span className="text-[10px] text-[#667085]">
                        {isPermission ? 'Slots left' : 'Remaining'}
                      </span>
                    </div>

                    <div className="bg-white p-2.5 rounded-xl border border-red-200 shadow-soft-xs">
                      <span className="text-[10px] font-bold text-red-600 uppercase block">
                        {preview.wasReservedOnSubmit ? 'Already Reserved' : 'This Request'}
                      </span>
                      <span className="text-base sm:text-lg font-black text-red-600 font-mono block mt-0.5">
                        -{deduction}{isPermission ? ' slot' : 'd'}
                      </span>
                      <span className="text-[10px] text-red-500">
                        {preview.wasReservedOnSubmit ? 'Reserved on submit' : 'Deduction'}
                      </span>
                    </div>

                    <div className="bg-white p-2.5 rounded-xl border border-emerald-300 shadow-soft-xs ring-2 ring-emerald-500/20">
                      <span className="text-[10px] font-bold text-emerald-700 uppercase block">Remaining After</span>
                      <span className="text-base sm:text-lg font-black text-emerald-700 font-mono block mt-0.5">
                        {isPermission ? projectedRemaining : `${projectedRemaining}d`}
                      </span>
                      <span className="text-[10px] text-emerald-600 font-medium">New Balance</span>
                    </div>
                  </div>
                ) : (
                  <div className="p-3 rounded-xl bg-white border border-[#E4EAF1] text-xs text-[#475569]">
                    <span className="font-bold text-[#172033]">{preview.categoryName} ({preview.categoryCode})</span>
                    {' — '}Non-quota / LOP or special category (no CL/SL/EL balance deduction).
                  </div>
                )}

                {/* Other category balances snapshot */}
                <div className="pt-2 border-t border-[#BFDBFE]/60 text-[11px] text-[#475569] flex flex-wrap items-center justify-between gap-1">
                  <span>Other Balances:</span>
                  <span className="font-semibold text-[#123B66]">
                    Casual: {Number(empBalances?.casualLeave?.available ?? empBalances?.categories?.CL?.available ?? 0)}d • Sick: {Number(empBalances?.sickLeave?.available ?? empBalances?.categories?.SL?.available ?? 0)}d • Earned: {Number(empBalances?.earnedLeave?.available ?? empBalances?.categories?.EL?.available ?? 0)}d
                  </span>
                </div>
              </div>

              {/* Admin Approval Remarks */}
              <div className="mt-4">
                <label className="text-xs font-bold text-[#172033] block mb-1">
                  Official Approval Remarks / Audit Note
                </label>
                <input
                  type="text"
                  value={approvalRemark}
                  onChange={(e) => setApprovalRemark(e.target.value)}
                  placeholder="e.g. Leave approved. Deducted from leave balance."
                  className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs text-[#172033] focus:outline-none focus:border-emerald-600 font-medium"
                />
              </div>

              {modalError && (
                <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2 text-xs text-red-700">
                  <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                  <span className="font-semibold">{modalError}</span>
                </div>
              )}

              {/* Modal Actions */}
              <div className="flex items-center justify-end gap-2.5 mt-5 pt-3 border-t border-[#E4EAF1]">
                <button
                  type="button"
                  disabled={isSubmittingAction}
                  onClick={() => {
                    setModalError(null);
                    setApprovingLeave(null);
                  }}
                  className="px-4 py-2.5 rounded-xl text-xs font-bold text-[#667085] hover:bg-[#F8FAFC] transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isSubmittingAction}
                  onClick={handleConfirmApproval}
                  className="px-5 py-2.5 rounded-xl text-xs font-extrabold text-white bg-emerald-600 hover:bg-emerald-700 shadow-soft-md transition-all flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Check className="w-4 h-4" />
                  <span>
                    {isSubmittingAction
                      ? 'Approving...'
                      : `Confirm & Approve (${isPermission ? '1 Slot' : `${approvingLeave.days} Day(s)`} Deducted)`}
                  </span>
                </button>
              </div>
            </div>
          </div>
          </ModalPortal>
        );
      })()}

      {/* Reject Remarks Modal with Custom Reason */}
      {rejectingItem && (
        <ModalPortal>
        <div className="fixed inset-0 z-[60] bg-black/40 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white rounded-3xl p-6 sm:p-7 max-w-md w-full border border-[#E4EAF1] shadow-soft-xl relative">
            <button
              onClick={() => setRejectingItem(null)}
              className="absolute top-5 right-5 p-1.5 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB]"
            >
              <X className="w-5 h-5" />
            </button>

            <h4 className="text-base font-extrabold text-[#172033]">
              Reject{' '}
              {rejectingItem.type === 'comp_off'
                ? 'Weekly-Off Comp Off Claim'
                : rejectingItem.type === 'overtime'
                  ? 'Overtime Request'
                  : rejectingItem.type === 'permission'
                    ? 'Permission'
                    : rejectingItem.type === 'leave'
                      ? 'Leave Application'
                      : 'Attendance Regularization'}
            </h4>
            <p className="text-xs text-[#667085] mt-1">
              Provide an official administrator remark or justification for this rejection to {rejectingItem.name || 'the employee'} (2–400 characters).
            </p>

            <div className="mt-4">
              <label className="text-xs font-bold text-[#172033] block mb-1">
                Admin Rejection Remarks <span className="text-red-500">*</span>
              </label>
              <textarea
                rows={3}
                maxLength={400}
                placeholder="Enter mandatory rejection reason (2–400 characters)..."
                value={rejectRemark}
                onChange={(e) => setRejectRemark(e.target.value)}
                className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs text-[#172033] focus:outline-none focus:border-red-500"
              />
              <div className="text-right text-[10px] font-mono text-[#64748B] mt-0.5">
                {rejectRemark.trim().length}/400
              </div>
            </div>

            {modalError && (
              <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2 text-xs text-red-700">
                <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                <span className="font-semibold">{modalError}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 mt-4 pt-3 border-t border-[#E4EAF1]">
              <button
                type="button"
                disabled={isSubmittingAction}
                onClick={() => {
                  setModalError(null);
                  setRejectingItem(null);
                }}
                className="px-4 py-2 rounded-xl text-xs font-bold text-[#667085] hover:bg-[#F8FAFC] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isSubmittingAction}
                onClick={handleConfirmReject}
                className="px-5 py-2 rounded-xl text-xs font-bold text-white bg-red-600 hover:bg-red-700 transition-colors shadow-soft-xs disabled:opacity-50"
              >
                {isSubmittingAction ? 'Rejecting...' : 'Confirm Rejection'}
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  );
};
