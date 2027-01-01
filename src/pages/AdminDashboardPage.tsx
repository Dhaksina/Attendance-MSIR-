import React, { useState } from 'react';
import {
  Users,
  UserCheck,
  UserX,
  CalendarDays,
  ClockAlert,
  TrendingUp,
  BarChart3,
  ShieldCheck,
  ArrowUpRight,
  Filter,
  Download,
  Building2,
  ChevronRight,
  Plus,
  Clock,
  Check,
  X,
  FileCheck2,
  Trash2,
  MapPin,
  ExternalLink,
  FileSpreadsheet,
  HardDrive,
} from 'lucide-react';
import { useAttendance } from '../context/AttendanceContext';
import { PageId, EmployeeDirectoryItem } from '../types';
import { EmployeeLocationModal } from '../components/attendance/EmployeeLocationModal';
import { EmployeeMonthlyCalendarView } from '../components/attendance/EmployeeMonthlyCalendarView';
import { getIstDateString, getIstNow, getIstNowParts } from '../utils/dateUtils';
import { calculateAllEmployeesMonthlyAttendance, MONTH_NAMES } from '../utils/monthlyAttendanceReport';
import {
  CompanyBillingOverviewResponse,
  CompanyStorageStatusResponse,
  fetchCompanyStorageStatusApi,
  getCompanyBillingOverviewApi,
} from '../services/authApi';
import { formatStorageBytes, getStorageWarningMeta } from '../utils/storageFormat';
import { PageHeader, StatCard, StatusBadge, UserAvatar } from '../components/ui';
import { dispatchSettingsTab } from '../config/navigation';
import { useAuth } from '../context/AuthContext';
import { dbService } from '../services/dbService';
import { getRollingStartDate, mergeQueryBucketsById } from '../utils/queryHelpers';
import { isSelfApprovalRequest } from '../utils/selfApproval';
import type { DailyAttendanceRecord } from '../types';

interface AdminDashboardPageProps {
  onNavigate: (page: PageId) => void;
}

export const AdminDashboardPage: React.FC<AdminDashboardPageProps> = ({ onNavigate }) => {
  const {
    employees,
    attendanceHistory,
    leaveRequests,
    regularizationRequests,
    compOffCredits,
    attendanceCalendarPolicy,
    effectiveLeavePolicy,
    getEmployeeTodayStatus,
    approveRegularization,
    rejectRegularization,
    pendingRegularizationCount,
    deleteEmployee,
  } = useAttendance();

  const { user, companyId, role } = useAuth();
  const [selectedDept, setSelectedDept] = useState('All');
  const [selectedWorkforceEmployee, setSelectedWorkforceEmployee] = useState<EmployeeDirectoryItem | null>(null);
  const [locationModalEmployee, setLocationModalEmployee] = useState<EmployeeDirectoryItem | null>(null);
  const [actionBanner, setActionBanner] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [storageStatus, setStorageStatus] = useState<CompanyStorageStatusResponse | null>(null);
  const [billingOverview, setBillingOverview] = useState<CompanyBillingOverviewResponse | null>(null);
  const [recentAttendanceSnap, setRecentAttendanceSnap] = useState<DailyAttendanceRecord[]>([]);

  React.useEffect(() => {
    if (!companyId || !user?.employeeId || role !== 'admin') return;
    const controller = new AbortController();
    const startDate = getRollingStartDate(attendanceCalendarPolicy?.timezone, 62);
    dbService
      .getAttendanceRecords(
        { companyId, role, employeeId: user.employeeId },
        { startDate, signal: controller.signal }
      )
      .then((rows) => {
        if (!controller.signal.aborted) setRecentAttendanceSnap(rows);
      })
      .catch((err: any) => {
        if (controller.signal.aborted) return;
        console.warn('Admin dashboard attendance trend load failed:', err?.code || 'unknown');
        setActionBanner((prev) => prev || { type: 'error', message: 'Unable to load recent attendance trend data. Please refresh to retry.' });
      });
    return () => {
      controller.abort();
    };
  }, [companyId, role, user?.employeeId, attendanceCalendarPolicy?.timezone]);

  const mergedTrendAttendance = React.useMemo(
    () =>
      mergeQueryBucketsById<DailyAttendanceRecord>(
        { recent: recentAttendanceSnap, live: attendanceHistory },
        { companyId: companyId || undefined }
      ),
    [recentAttendanceSnap, attendanceHistory, companyId]
  );

  React.useEffect(() => {
    let active = true;
    fetchCompanyStorageStatusApi()
      .then((res) => {
        if (active && res?.success) setStorageStatus(res);
      })
      .catch((err: any) => {
        if (active) {
          console.warn('Storage status load failed:', err?.status || 'unknown');
        }
      });
    getCompanyBillingOverviewApi()
      .then((res) => {
        if (active && res?.success) setBillingOverview(res);
      })
      .catch((err: any) => {
        if (active) {
          console.warn('Billing overview load failed:', err?.status || 'unknown');
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const handleRegDecision = async (id: string, decision: 'approve' | 'reject') => {
    const targetReg = regularizationRequests.find((r) => r.id === id);
    if (targetReg && isSelfApprovalRequest(targetReg.employeeId, user?.employeeId)) {
      setActionBanner({
        type: 'error',
        message: 'Self-approval restricted: you cannot approve or reject your own regularization.',
      });
      return;
    }
    setActionBanner(null);
    setBusyId(id);
    try {
      if (decision === 'approve') {
        await approveRegularization(id, 'Approved by HR Administrator');
        setActionBanner({ type: 'success', message: `Regularization ${id} approved.` });
      } else {
        await rejectRegularization(id, 'Discrepancy with access log.');
        setActionBanner({ type: 'success', message: `Regularization ${id} rejected.` });
      }
    } catch (err: any) {
      setActionBanner({ type: 'error', message: err?.message || `Unable to ${decision} regularization.` });
    } finally {
      setBusyId(null);
    }
  };

  const handleDeactivateEmployee = async (emp: EmployeeDirectoryItem) => {
    const todayIst = getIstDateString();
    if (
      !window.confirm(
        `Deactivate & relieve ${emp.fullName} (ID: ${emp.employeeId}) as of ${todayIst}? Login access will be revoked while audit history is preserved.`
      )
    ) {
      return;
    }
    setActionBanner(null);
    setBusyId(emp.id);
    try {
      await deleteEmployee(emp.id, { relievingDate: todayIst });
      setActionBanner({ type: 'success', message: `${emp.fullName} deactivated (relieving date: ${todayIst}).` });
    } catch (err: any) {
      setActionBanner({ type: 'error', message: err?.message || 'Unable to deactivate employee.' });
    } finally {
      setBusyId(null);
    }
  };

  const todayIst = getIstDateString();
  const istNow = getIstNow();
  const istParts = getIstNowParts();

  const getEffectiveTodayStatus = (emp: EmployeeDirectoryItem) => {
    if (emp.status === 'Inactive') return 'Inactive';
    return getEmployeeTodayStatus(emp).status;
  };

  const activeEmployees = employees.filter((e) => e.status !== 'Inactive');
  const totalStaff = activeEmployees.length;
  const presentToday = activeEmployees.filter((e) => {
    const st = getEffectiveTodayStatus(e);
    return st === 'Present' || st === 'Half Day';
  }).length;
  const absentToday = activeEmployees.filter((e) => getEffectiveTodayStatus(e) === 'Absent').length;
  const onLeaveToday = activeEmployees.filter((e) => getEffectiveTodayStatus(e) === 'Leave').length;
  const lateToday = activeEmployees.filter((e) => {
    const st = getEffectiveTodayStatus(e);
    return st === 'Half Day';
  }).length;
  const turnoutRate = totalStaff > 0 ? ((presentToday / totalStaff) * 100).toFixed(1) : '0';
  const absentRate = totalStaff > 0 ? ((absentToday / totalStaff) * 100).toFixed(1) : '0';

  const departmentStats = React.useMemo(() => {
    if (activeEmployees.length === 0) return [];
    const map: Record<string, { total: number; present: number; leave: number; absent: number }> = {};
    activeEmployees.forEach((emp) => {
      const dept = emp.department || 'General';
      if (!map[dept]) map[dept] = { total: 0, present: 0, leave: 0, absent: 0 };
      map[dept].total += 1;
      const st = getEffectiveTodayStatus(emp);
      if (st === 'Present' || st === 'Half Day') {
        map[dept].present += 1;
      } else if (st === 'Leave') {
        map[dept].leave += 1;
      } else if (st === 'Absent') {
        map[dept].absent += 1;
      }
    });
    return Object.entries(map).map(([name, stat]) => ({
      name,
      total: stat.total,
      present: stat.present,
      leave: stat.leave,
      absent: stat.absent,
      rate: stat.total > 0 ? Number(((stat.present / stat.total) * 100).toFixed(1)) : 0,
    }));
  }, [activeEmployees, todayIst]);

  const companyAvgToday =
    totalStaff > 0 ? ((presentToday / totalStaff) * 100).toFixed(1) : '0.0';

  // Compute last 6 IST calendar months strictly from real attendanceHistory & leaveRequests
  const monthlyTrendData = React.useMemo(() => {
    const points: { month: string; rate: number }[] = [];
    for (let offset = 5; offset >= 0; offset--) {
      const d = new Date(Date.UTC(istParts.year, istParts.month0 - offset, 1));
      const yr = d.getUTCFullYear();
      const mo = d.getUTCMonth();
      const summaries = calculateAllEmployeesMonthlyAttendance({
        employees: activeEmployees,
        year: yr,
        month: mo,
        leaves: leaveRequests,
        regularizations: regularizationRequests,
        historicalRecords: mergedTrendAttendance,
        systemDate: istNow,
        calendarPolicy: attendanceCalendarPolicy,
        compOffCredits,
        leavePolicy: effectiveLeavePolicy,
      });
      const avg =
        summaries.length > 0
          ? Number(
            (
              summaries.reduce((acc, s) => acc + s.attendancePercentage, 0) /
              summaries.length
            ).toFixed(1)
          )
          : 0;
      const label = MONTH_NAMES[mo]?.slice(0, 3) || String(mo + 1);
      points.push({
        month: offset === 0 ? `${label} (Current)` : label,
        rate: avg,
      });
    }
    return points;
  }, [activeEmployees, leaveRequests, regularizationRequests, mergedTrendAttendance, istParts.year, istParts.month0, attendanceCalendarPolicy, compOffCredits, effectiveLeavePolicy]);

  const peakTrendRate = monthlyTrendData.reduce((mx, d) => Math.max(mx, d.rate), 0);
  const previousMonthRate = monthlyTrendData.length >= 2 ? monthlyTrendData[monthlyTrendData.length - 2].rate : 0;
  const currentMonthRate = monthlyTrendData.length >= 1 ? monthlyTrendData[monthlyTrendData.length - 1].rate : 0;
  const momDelta = Number((currentMonthRate - previousMonthRate).toFixed(1));
  const pendingRegsOnly = regularizationRequests.filter((r) => r.status === 'Pending');

  const sub = billingOverview?.subscription || null;
  const remainingStorageBytes =
    storageStatus?.storageQuotaBytes && storageStatus.storageQuotaBytes > 0
      ? Math.max(0, storageStatus.storageQuotaBytes - storageStatus.storageUsedBytes)
      : null;

  if (selectedWorkforceEmployee) {
    return (
      <div className="pb-10">
        <EmployeeMonthlyCalendarView
          employee={selectedWorkforceEmployee}
          onBack={() => setSelectedWorkforceEmployee(null)}
          backLabel="Back to Admin Dashboard"
        />
      </div>
    );
  }

  return (
    <div className="space-y-6 pb-10">
      {/* Compact Enterprise PageHeader */}
      <PageHeader
        title="Admin & HR Command Center"
        subtitle="Real-time workforce headcount, attendance turnout, subscription allowance, and storage health."
        actions={
          <>
            <button
              type="button"
              onClick={() => onNavigate('admin-approvals')}
              className="min-h-[44px] px-4 py-2 rounded-[8px] font-semibold text-xs text-white bg-[#0F2D52] hover:bg-[#163F73] transition-colors inline-flex items-center gap-1.5"
            >
              <Clock className="w-4 h-4 text-[#F5C542]" />
              <span>Approvals Hub</span>
              {pendingRegularizationCount > 0 && (
                <span className="text-[10px] font-bold bg-[#B91C1C] text-white px-1.5 py-0.5 rounded-full tabular-nums">
                  {pendingRegularizationCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => onNavigate('employee-management')}
              className="min-h-[44px] px-3.5 py-2 rounded-[8px] font-semibold text-xs text-[#0F2D52] bg-white hover:bg-[#F1F5F9] border border-[#CBD5E1] transition-colors inline-flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4 text-[#2563EB]" />
              <span>Manage Employees</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate('monthly-reports')}
              className="min-h-[44px] px-3.5 py-2 rounded-[8px] font-semibold text-xs text-[#0F2D52] bg-white hover:bg-[#F1F5F9] border border-[#CBD5E1] transition-colors inline-flex items-center gap-1.5"
            >
              <FileSpreadsheet className="w-4 h-4 text-[#047857]" />
              <span>Monthly Reports</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate('reports')}
              className="min-h-[44px] px-3.5 py-2 rounded-[8px] font-semibold text-xs text-[#0F2D52] bg-white hover:bg-[#F1F5F9] border border-[#CBD5E1] transition-colors inline-flex items-center gap-1.5"
            >
              <BarChart3 className="w-4 h-4 text-[#2563EB]" />
              <span>Analytics</span>
            </button>
          </>
        }
      />

      {/* Balanced 5-Card KPI Row */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4">
        <StatCard
          label="Total Staff"
          value={totalStaff}
          meta={totalStaff > 0 ? `${totalStaff} Active Staff` : 'No staff uploaded yet'}
          tone="info"
          icon={<Users className="w-4 h-4" />}
        />
        <StatCard
          label="Present Today"
          value={presentToday}
          meta={`${turnoutRate}% turnout rate`}
          tone="success"
          icon={<UserCheck className="w-4 h-4" />}
        />
        <StatCard
          label="Absent Today"
          value={absentToday}
          meta={`${absentRate}% of workforce`}
          tone="danger"
          icon={<UserX className="w-4 h-4" />}
        />
        <StatCard
          label="On Leave"
          value={onLeaveToday}
          meta="Approved leaves"
          tone="warning"
          icon={<CalendarDays className="w-4 h-4" />}
        />
        <StatCard
          label="Late Arrivals"
          value={lateToday}
          meta="After grace cutoff"
          tone="warning"
          icon={<ClockAlert className="w-4 h-4" />}
          className="col-span-2 md:col-span-1"
        />
      </div>

      {/* Side-by-Side Subscription / Employee Allowance & Company Storage Usage Strip */}
      {(billingOverview || storageStatus) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Panel 1: Employee Allowance & Subscription */}
          {billingOverview && (
            <section className="bg-white rounded-[12px] p-5 border border-[#E2E8F0] flex flex-col justify-between gap-4">
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-9 h-9 rounded-[8px] bg-[#EFF6FF] text-[#1D4ED8] flex items-center justify-center shrink-0">
                      <Users className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-[15px] font-semibold text-[#0F172A] truncate">
                        Employee Allowance &amp; Subscription
                      </h3>
                      <p className="text-xs text-[#475569] truncate">
                        {sub
                          ? `${String(sub.planTier || sub.packageTier || 'Plan').replace('_', ' ').toUpperCase()} • ${
                              sub.edition === 'standard_plus_claims' ? 'Standard + Claims' : 'Standard'
                            }`
                          : 'Legacy Tenant Agreement'}
                      </p>
                    </div>
                  </div>
                  <StatusBadge
                    label={
                      billingOverview.employeeUsage.warningLevel === 'blocked_100'
                        ? 'Limit Reached (100%)'
                        : billingOverview.employeeUsage.warningLevel === 'warning_80'
                        ? 'Approaching Limit'
                        : String(sub?.status || billingOverview.companyStatus || 'Active')
                    }
                    tone={
                      billingOverview.employeeUsage.warningLevel === 'blocked_100'
                        ? 'danger'
                        : billingOverview.employeeUsage.warningLevel === 'warning_80'
                        ? 'warning'
                        : 'success'
                    }
                  />
                </div>

                <div className="grid grid-cols-3 gap-2 pt-1 text-xs">
                  <div className="bg-[#F6F8FB] rounded-[8px] px-3 py-2 border border-[#E2E8F0]">
                    <span className="text-[11px] text-[#5B6B7F] block">Active Count</span>
                    <span className="text-sm font-bold text-[#0F172A] tabular-nums">
                      {billingOverview.employeeUsage.activeCount}
                    </span>
                  </div>
                  <div className="bg-[#F6F8FB] rounded-[8px] px-3 py-2 border border-[#E2E8F0]">
                    <span className="text-[11px] text-[#5B6B7F] block">Contract Limit</span>
                    <span className="text-sm font-bold text-[#0F172A] tabular-nums">
                      {billingOverview.employeeUsage.maxLimit ?? 'Unrestricted'}
                    </span>
                  </div>
                  <div className="bg-[#F6F8FB] rounded-[8px] px-3 py-2 border border-[#E2E8F0]">
                    <span className="text-[11px] text-[#5B6B7F] block">Remaining</span>
                    <span className="text-sm font-bold text-[#0F172A] tabular-nums">
                      {billingOverview.employeeUsage.remainingSlots ?? '—'}
                    </span>
                  </div>
                </div>

                {billingOverview.employeeUsage.maxLimit ? (
                  <div className="space-y-1">
                    <div className="w-full h-1.5 bg-[#E2E8F0] rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all ${
                          billingOverview.employeeUsage.warningLevel === 'blocked_100'
                            ? 'bg-[#B91C1C]'
                            : billingOverview.employeeUsage.warningLevel === 'warning_80'
                            ? 'bg-[#B45309]'
                            : 'bg-[#047857]'
                        }`}
                        style={{ width: `${Math.min(100, billingOverview.employeeUsage.usagePercent)}%` }}
                      />
                    </div>
                    <p className="text-[11px] text-[#5B6B7F] tabular-nums">
                      {billingOverview.employeeUsage.usagePercent}% utilized (active employees &amp; managers; Company Admin excluded)
                    </p>
                  </div>
                ) : null}
              </div>

              <div className="flex items-center justify-end pt-2 border-t border-[#E2E8F0]">
                <button
                  type="button"
                  onClick={() => {
                    dispatchSettingsTab('billing');
                    onNavigate('settings');
                  }}
                  className="min-h-[44px] px-3.5 py-2 rounded-[8px] border border-[#CBD5E1] bg-white hover:bg-[#F1F5F9] text-xs font-semibold text-[#0F2D52] inline-flex items-center gap-1.5"
                >
                  <span>Billing &amp; Subscription</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </section>
          )}

          {/* Panel 2: Company Storage Usage */}
          {storageStatus && (
            <section className="bg-white rounded-[12px] p-5 border border-[#E2E8F0] flex flex-col justify-between gap-4">
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-9 h-9 rounded-[8px] bg-[#EFF6FF] text-[#1D4ED8] flex items-center justify-center shrink-0">
                      <HardDrive className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-[15px] font-semibold text-[#0F172A] truncate">
                        Company Storage Usage
                      </h3>
                      <p className="text-xs text-[#475569] tabular-nums">
                        {storageStatus.storageFileCount} stored file(s)
                      </p>
                    </div>
                  </div>
                  {storageStatus.storageQuotaBytes ? (
                    <StatusBadge
                      label={getStorageWarningMeta(storageStatus.warningLevel).label}
                      tone={
                        storageStatus.warningLevel === 'blocked_100'
                          ? 'danger'
                          : storageStatus.warningLevel === 'warning_90' || storageStatus.warningLevel === 'warning_80'
                          ? 'warning'
                          : 'success'
                      }
                    />
                  ) : (
                    <StatusBadge label="Not Configured" tone="neutral" />
                  )}
                </div>

                <div className="grid grid-cols-3 gap-2 pt-1 text-xs">
                  <div className="bg-[#F6F8FB] rounded-[8px] px-3 py-2 border border-[#E2E8F0]">
                    <span className="text-[11px] text-[#5B6B7F] block">Used</span>
                    <span className="text-sm font-bold text-[#0F172A] tabular-nums">
                      {formatStorageBytes(storageStatus.storageUsedBytes)}
                    </span>
                  </div>
                  <div className="bg-[#F6F8FB] rounded-[8px] px-3 py-2 border border-[#E2E8F0]">
                    <span className="text-[11px] text-[#5B6B7F] block">Quota</span>
                    <span className="text-sm font-bold text-[#0F172A] tabular-nums">
                      {storageStatus.storageQuotaBytes ? formatStorageBytes(storageStatus.storageQuotaBytes) : 'Not set'}
                    </span>
                  </div>
                  <div className="bg-[#F6F8FB] rounded-[8px] px-3 py-2 border border-[#E2E8F0]">
                    <span className="text-[11px] text-[#5B6B7F] block">Remaining</span>
                    <span className="text-sm font-bold text-[#0F172A] tabular-nums">
                      {remainingStorageBytes !== null ? formatStorageBytes(remainingStorageBytes) : '—'}
                    </span>
                  </div>
                </div>

                {storageStatus.storageQuotaBytes ? (
                  <div className="space-y-1">
                    <div className="w-full h-1.5 bg-[#E2E8F0] rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all ${getStorageWarningMeta(storageStatus.warningLevel).barClass}`}
                        style={{ width: `${Math.min(100, storageStatus.usagePercent)}%` }}
                      />
                    </div>
                    <p className="text-[11px] text-[#5B6B7F] tabular-nums">
                      {storageStatus.usagePercent}% utilized
                      {getStorageWarningMeta(storageStatus.warningLevel).message
                        ? ` — ${getStorageWarningMeta(storageStatus.warningLevel).message}`
                        : ''}
                    </p>
                  </div>
                ) : null}
              </div>

              <div className="flex items-center justify-end pt-2 border-t border-[#E2E8F0]">
                <button
                  type="button"
                  onClick={() => {
                    dispatchSettingsTab('storage');
                    onNavigate('settings');
                  }}
                  className="min-h-[44px] px-3.5 py-2 rounded-[8px] border border-[#CBD5E1] bg-white hover:bg-[#F1F5F9] text-xs font-semibold text-[#0F2D52] inline-flex items-center gap-1.5"
                >
                  <span>Manage Storage &amp; Request More</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </section>
          )}
        </div>
      )}

      {/* Grid: Department Attendance Chart & Monthly Attendance Trend */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Department Attendance Breakdown (Left 7 Cols) */}
        <div className="lg:col-span-7 bg-white rounded-3xl p-6 sm:p-7 border border-[#E4EAF1] shadow-soft-xs flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between pb-4 border-b border-[#E4EAF1]/70">
              <div>
                <h3 className="font-bold text-[#172033] text-base sm:text-lg">
                  Department Attendance
                </h3>
                <p className="text-xs text-[#667085] mt-0.5">
                  Present vs Absent ratios per business unit
                </p>
              </div>
              <span className="text-xs font-semibold text-[#3D78C5] bg-[#EAF2FB] px-2.5 py-1 rounded-full">
                Live Roster
              </span>
            </div>

            <div className="space-y-4 mt-5">
              {departmentStats.length === 0 ? (
                <div className="py-12 text-center text-xs text-[#667085]">
                  <Building2 className="w-8 h-8 text-[#94A3B8] mx-auto mb-2 opacity-60" />
                  <p className="font-bold text-[#172033]">No employee data uploaded yet</p>
                  <p className="mt-1">Upload employees in the Directory to see department analytics.</p>
                </div>
              ) : (
                departmentStats.map((dept) => (
                  <div key={dept.name} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-[#172033]">{dept.name}</span>
                      <span className="font-mono font-semibold text-[#667085]">
                        <span className="text-[#3D78C5] font-bold">{dept.present}</span> / {dept.total} Present ({dept.rate}%)
                      </span>
                    </div>

                    <div className="w-full h-3 bg-[#F1F5F9] rounded-full overflow-hidden flex">
                      <div
                        className="bg-[#3D78C5] h-full"
                        style={{ width: `${dept.total > 0 ? (dept.present / dept.total) * 100 : 0}%` }}
                        title={`Present: ${dept.present}`}
                      />
                      <div
                        className="bg-[#F5C542] h-full"
                        style={{ width: `${dept.total > 0 ? (dept.leave / dept.total) * 100 : 0}%` }}
                        title={`Leave: ${dept.leave}`}
                      />
                      <div
                        className="bg-red-400 h-full"
                        style={{ width: `${dept.total > 0 ? (dept.absent / dept.total) * 100 : 0}%` }}
                        title={`Absent: ${dept.absent}`}
                      />
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="flex items-center justify-between pt-5 mt-5 border-t border-[#E4EAF1]/70 text-xs text-[#667085]">
            <div className="flex items-center gap-3">
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-[#3D78C5]" />
                Present
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-[#F5C542]" />
                Leave
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-red-400" />
                Absent
              </span>
            </div>
            <span className="font-semibold text-emerald-600">Company Avg: {companyAvgToday}%</span>
          </div>
        </div>

        {/* Monthly Attendance Trend (Right 5 Cols) */}
        <div className="lg:col-span-5 bg-white rounded-3xl p-6 sm:p-7 border border-[#E4EAF1] shadow-soft-xs flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between pb-4 border-b border-[#E4EAF1]/70">
              <div>
                <h3 className="font-bold text-[#172033] text-base sm:text-lg">
                  Monthly Trend
                </h3>
                <p className="text-xs text-[#667085] mt-0.5">Actual 6-month attendance history</p>
              </div>
              <span className={`text-xs font-bold flex items-center gap-1 ${momDelta >= 0 ? 'text-emerald-600' : 'text-amber-600'}`}>
                <TrendingUp className="w-3.5 h-3.5" />
                {momDelta >= 0 ? `+${momDelta}%` : `${momDelta}%`} vs prev month
              </span>
            </div>

            {/* Vertical Bar Representation */}
            <div className="grid grid-cols-6 gap-2 sm:gap-3 items-end h-52 mt-6 pt-4 border-t border-[#E4EAF1]/40">
              {monthlyTrendData.map((d) => {
                const heightPercent = d.rate;
                return (
                  <div key={d.month} className="flex flex-col items-center justify-end h-full group">
                    <span className="text-[10px] font-bold text-[#123B66] mb-1 opacity-0 group-hover:opacity-100 transition-opacity">
                      {d.rate}%
                    </span>

                    <div className="w-full bg-[#F1F5F9] rounded-xl p-1 flex flex-col justify-end h-full">
                      <div
                        style={{ height: `${Math.max(4, Math.min(100, heightPercent))}%` }}
                        className="w-full bg-gradient-to-t from-[#123B66] to-[#3D78C5] group-hover:from-[#1b4b7d] group-hover:to-[#4e8ad8] rounded-lg transition-all shadow-soft-xs"
                      />
                    </div>

                    <span className="text-[11px] font-bold text-[#667085] mt-2 group-hover:text-[#123B66]">
                      {d.month.split(' ')[0]}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="p-3.5 rounded-2xl bg-[#EAF2FB] text-xs text-[#123B66] mt-4 flex items-center justify-between font-medium">
            <span>Peak Monthly Turnout:</span>
            <span className="font-bold font-mono">{peakTrendRate.toFixed(1)}%</span>
          </div>
        </div>
      </div>

      {/* Missed Attendance Regularization Approvals (Admin Action Needed) */}
      <div className="bg-white rounded-3xl p-6 sm:p-7 border border-[#E4EAF1] shadow-soft-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#E4EAF1]/70">
          <div>
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-amber-500 animate-pulse" />
              <h3 className="font-bold text-[#172033] text-base sm:text-lg">
                Missed Attendance Regularization Approvals
              </h3>
              {pendingRegularizationCount > 0 && (
                <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">
                  {pendingRegularizationCount} Awaiting Decision
                </span>
              )}
            </div>
            <p className="text-xs text-[#667085] mt-0.5">
              Review missed attendance claims. <strong>Attendance is marked as Present only when you approve.</strong>
            </p>
          </div>

          <button
            onClick={() => onNavigate('admin-approvals')}
            className="text-xs font-bold text-[#3D78C5] hover:text-[#123B66] transition-colors flex items-center gap-1 self-start sm:self-auto"
          >
            <span>Open Approvals Hub ({pendingRegularizationCount})</span>
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-3">
          {actionBanner && (
            <div
              className={`p-3 rounded-2xl border flex items-center justify-between gap-2 text-xs ${actionBanner.type === 'error'
                  ? 'bg-red-50 border-red-200 text-red-700'
                  : 'bg-emerald-50 border-emerald-200 text-emerald-800'
                }`}
            >
              <span className="font-semibold">{actionBanner.message}</span>
              <button
                type="button"
                onClick={() => setActionBanner(null)}
                className="p-1 rounded-lg hover:bg-black/5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          {pendingRegsOnly.length === 0 ? (
            <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs text-[#667085] text-center">
              No pending attendance regularization requests.
            </div>
          ) : (
            pendingRegsOnly.slice(0, 3).map((item) => (
              <div
                key={item.id}
                className={`p-4 rounded-2xl border transition-all ${item.status === 'Pending'
                    ? 'bg-[#F4F8FD] border-[#CBE0F7]'
                    : 'bg-[#F8FAFC] border-[#E4EAF1]'
                  } flex flex-col md:flex-row md:items-center justify-between gap-4`}
              >
                <div className="flex items-start gap-3.5">
                  <UserAvatar name={item.employeeName} src={item.avatarUrl} size="md" />
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-sm text-[#172033]">{item.employeeName}</span>
                      <span className="text-xs font-mono font-semibold text-[#3D78C5]">({item.employeeId})</span>
                      <span className="text-[10px] font-semibold px-2 py-0.2 rounded-full bg-white text-[#123B66] border border-[#E4EAF1]">
                        {item.department}
                      </span>
                    </div>
                    <p className="text-xs text-[#667085] mt-1">
                      Missed Date: <strong className="text-[#172033]">{item.date}</strong> • Requested: <span className="font-mono font-bold text-[#3D78C5]">{item.requestedCheckIn} → {item.requestedCheckOut}</span>
                    </p>
                    <p className="text-xs text-[#667085] mt-0.5 italic">
                      Reason: "{item.reason}" ({item.category})
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 flex-shrink-0">
                  {item.status === 'Pending' ? (
                    isSelfApprovalRequest(item.employeeId, user?.employeeId) ? (
                      <span className="px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold">
                        Self-approval restricted
                      </span>
                    ) : (
                    <>
                      <button
                        disabled={busyId === item.id}
                        onClick={() => handleRegDecision(item.id, 'reject')}
                        className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-red-600 bg-red-50 hover:bg-red-100 border border-red-200 transition-colors disabled:opacity-50"
                      >
                        Reject
                      </button>
                      <button
                        disabled={busyId === item.id}
                        onClick={() => handleRegDecision(item.id, 'approve')}
                        className="px-4 py-1.5 rounded-xl text-xs font-extrabold text-white bg-emerald-600 hover:bg-emerald-700 shadow-soft-xs transition-colors flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>{busyId === item.id ? 'Processing...' : 'Approve & Grant Present'}</span>
                      </button>
                    </>
                    )
                  ) : (
                    <span
                      className={`text-xs font-bold px-3 py-1 rounded-full ${item.status === 'Approved'
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          : 'bg-red-50 text-red-600 border border-red-200'
                        }`}
                    >
                      {item.status === 'Approved' ? 'Regularized as Present' : 'Rejected'}
                    </span>
                  )}
                </div>
              </div>
            )))}
        </div>
      </div>

      {/* Live Floor Attendance Stream */}
      <div className="bg-white rounded-3xl p-6 sm:p-7 border border-[#E4EAF1] shadow-soft-xs space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-[#E4EAF1]/70">
          <div>
            <h3 className="font-bold text-[#172033] text-base sm:text-lg">
              Live Workforce Check-In Roster
            </h3>
            <p className="text-xs text-[#667085] mt-0.5">Biometric punches logged today</p>
          </div>
          <button
            onClick={() => onNavigate('employee-management')}
            className="text-xs font-bold text-[#3D78C5] hover:underline flex items-center gap-1"
          >
            <span>Full Directory</span>
            <ChevronRight className="w-3 h-3" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          {activeEmployees.slice(0, 8).map((emp) => {
            const todayRes = getEmployeeTodayStatus(emp);
            const effStatus = emp.status === 'Inactive' ? 'Inactive' : todayRes.status;
            return (
              <div
                key={emp.id}
                onClick={() => setSelectedWorkforceEmployee(emp)}
                className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex items-center gap-3 group relative hover:border-[#3D78C5] hover:bg-[#EAF2FB]/40 transition-all cursor-pointer"
                title={`Open full attendance, leave & comp-off view for ${emp.fullName}`}
              >
                <UserAvatar name={emp.fullName} src={emp.avatarUrl} size="md" />
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-bold text-[#172033] truncate">{emp.fullName}</p>
                  <p className="text-[10px] text-[#667085] truncate">{emp.designation}</p>
                  <div className="flex items-center gap-1.5 mt-1">
                    <span
                      className={`w-2 h-2 rounded-full ${effStatus === 'Present'
                          ? 'bg-emerald-500'
                          : effStatus === 'Half Day'
                            ? 'bg-orange-500'
                            : effStatus === 'Leave'
                              ? 'bg-yellow-400'
                              : effStatus === 'Absent'
                                ? 'bg-red-400'
                                : 'bg-slate-400'
                        }`}
                    />
                    <span className="text-[10px] font-semibold text-[#667085]">
                      {effStatus} {todayRes.checkIn ? `(${todayRes.checkIn})` : ''}
                    </span>
                  </div>

                  {/* Where the employee is - Location indicator */}
                  {todayRes.checkIn && emp.todayLocation && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setLocationModalEmployee(emp);
                      }}
                      className="text-[10px] text-[#123B66] bg-[#EAF2FB] hover:bg-[#d5e7fa] px-2 py-0.5 rounded-lg flex items-center gap-1 mt-1.5 transition-colors max-w-full text-left font-medium"
                      title={`View ${emp.fullName}'s exact punch location`}
                    >
                      <MapPin className="w-3 h-3 text-[#3D78C5] flex-shrink-0" />
                      <span className="truncate">{emp.todayLocation}</span>
                    </button>
                  )}
                </div>

                <button
                  disabled={busyId === emp.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDeactivateEmployee(emp);
                  }}
                  className="p-1.5 rounded-lg text-[#667085] hover:text-red-600 hover:bg-red-50 transition-colors opacity-0 group-hover:opacity-100 disabled:opacity-40"
                  title={`Deactivate / relieve ${emp.fullName}`}
                >
                  <UserX className="w-4 h-4" />
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* Admin View Employee Location Modal */}
      <EmployeeLocationModal
        isOpen={!!locationModalEmployee}
        onClose={() => setLocationModalEmployee(null)}
        employee={locationModalEmployee}
      />
    </div>
  );
};
