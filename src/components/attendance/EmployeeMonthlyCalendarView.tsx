import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  XCircle,
  Clock,
  CalendarDays,
  Coffee,
  MapPin,
  ExternalLink,
  X,
  User,
  Briefcase,
  Mail,
  Phone,
  ShieldCheck,
  Compass,
  Navigation,
  Award,
  FileText,
  RefreshCw,
  AlertTriangle,
} from 'lucide-react';
import { DailyAttendanceRecord, EmployeeDirectoryItem } from '../../types';
import { useAttendance } from '../../context/AttendanceContext';
import { useAuth } from '../../context/AuthContext';
import {
  CALENDAR_STATUS_STYLES,
  CalendarDayCell,
  CalendarDisplayStatus,
  computeEmployeeMonthCalendar,
} from '../../utils/employeeCalendarData';
import { getDaysInMonthUtc, getIstNow } from '../../utils/dateUtils';
import { dbService } from '../../services/dbService';
import { mergeQueryBucketsById } from '../../utils/queryHelpers';
import {
  getCompOffCreditAwardDate,
  getCompOffCreditPaidPaise,
  getCompOffDisplayState,
  isLegacyRetrospectiveCompOffCredit,
  summarizeCompOffCreditsWithPendingPayout,
} from '../../utils/compOffHelpers';
import { EmployeeLocationModal } from './EmployeeLocationModal';
import { ModalPortal, UserAvatar } from '../ui';

type DetailTab = 'calendar' | 'profile' | 'leave' | 'compoff';

interface EmployeeMonthlyCalendarViewProps {
  employee: EmployeeDirectoryItem;
  onBack: () => void;
  backLabel?: string;
  initialTab?: DetailTab;
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

const getCardStyle = (status: CalendarDisplayStatus): string => {
  switch (status) {
    case 'Present':
      return CALENDAR_STATUS_STYLES.Present;
    case 'Incomplete':
      return CALENDAR_STATUS_STYLES.Incomplete;
    case 'Absent':
      return CALENDAR_STATUS_STYLES.Absent;
    case 'Half Day Leave':
      return CALENDAR_STATUS_STYLES.HalfDay;
    case 'Leave':
      return CALENDAR_STATUS_STYLES.Leave;
    case 'Weekend':
      return CALENDAR_STATUS_STYLES.Weekend;
    case 'Weekly Off – Pending Approval':
      return CALENDAR_STATUS_STYLES.WeeklyOffPending;
    case 'Weekly Off – Approved':
      return CALENDAR_STATUS_STYLES.WeeklyOffApproved;
    case 'Weekly Off – Rejected':
      return CALENDAR_STATUS_STYLES.WeeklyOffRejected;
    case 'Holiday':
      return CALENDAR_STATUS_STYLES.Holiday;
    case 'Upcoming':
    default:
      return CALENDAR_STATUS_STYLES.Upcoming;
  }
};

export const EmployeeMonthlyCalendarView: React.FC<EmployeeMonthlyCalendarViewProps> = ({
  employee,
  onBack,
  backLabel = 'Back to Team List',
  initialTab = 'calendar',
}) => {
  const {
    attendanceHistory,
    leaveRequests,
    regularizationRequests,
    attendanceCalendarPolicy,
    effectiveLeavePolicy,
    getEmployeeTodayStatus,
    getEmployeeLeaveBalances,
    compOffCredits,
    compOffPayouts,
    hasLoadedFullCompOffHistory,
    isLoadingCompOffHistory,
    loadHistoricalCompOffData,
  } = useAttendance();
  const { companyId } = useAuth();

  const [activeTab, setActiveTab] = useState<DetailTab>(initialTab);
  const [today] = useState(() => getIstNow());
  const [selectedYear, setSelectedYear] = useState(() => today.getFullYear());
  const [selectedMonth, setSelectedMonth] = useState(() => today.getMonth());
  const [inspectedDay, setInspectedDay] = useState<CalendarDayCell | null>(null);
  const [isLocationModalOpen, setIsLocationModalOpen] = useState(false);

  // On-demand single-employee monthly attendance fetch (ensures complete month even when Admin live listener is today-only or >62 days old)
  const [fetchedMonthAttendance, setFetchedMonthAttendance] = useState<DailyAttendanceRecord[]>([]);
  const [isLoadingMonth, setIsLoadingMonth] = useState(false);
  const [monthLoadError, setMonthLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    setActiveTab(initialTab);
    setInspectedDay(null);
  }, [employee.employeeId, initialTab]);

  useEffect(() => {
    if (!companyId || !employee.employeeId) {
      setFetchedMonthAttendance([]);
      setIsLoadingMonth(false);
      setMonthLoadError(null);
      return;
    }

    const controller = new AbortController();
    const mm = String(selectedMonth + 1).padStart(2, '0');
    const lastDay = String(getDaysInMonthUtc(selectedYear, selectedMonth)).padStart(2, '0');
    const startDate = `${selectedYear}-${mm}-01`;
    const endDate = `${selectedYear}-${mm}-${lastDay}`;

    setIsLoadingMonth(true);
    setMonthLoadError(null);

    dbService
      .getAttendanceRecords(
        { companyId, role: 'employee', employeeId: employee.employeeId },
        { startDate, endDate, signal: controller.signal }
      )
      .then((records) => {
        if (controller.signal.aborted) return;
        setFetchedMonthAttendance(records);
        setIsLoadingMonth(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setMonthLoadError(err?.message || 'Unable to load monthly attendance records.');
        setIsLoadingMonth(false);
      });

    return () => {
      controller.abort();
    };
  }, [companyId, employee.employeeId, selectedYear, selectedMonth, reloadNonce]);

  useEffect(() => {
    if (activeTab === 'compoff' && !hasLoadedFullCompOffHistory && !isLoadingCompOffHistory) {
      void loadHistoricalCompOffData();
    }
  }, [activeTab, hasLoadedFullCompOffHistory, isLoadingCompOffHistory, loadHistoricalCompOffData]);

  const mergedAttendance = useMemo(
    () =>
      mergeQueryBucketsById<DailyAttendanceRecord>(
        { month: fetchedMonthAttendance, live: attendanceHistory },
        { companyId: companyId || undefined }
      ),
    [fetchedMonthAttendance, attendanceHistory, companyId]
  );

  const summary = useMemo(
    () =>
      computeEmployeeMonthCalendar(
        employee,
        selectedYear,
        selectedMonth,
        mergedAttendance,
        leaveRequests,
        regularizationRequests,
        today,
        attendanceCalendarPolicy,
        compOffCredits,
        effectiveLeavePolicy
      ),
    [
      employee,
      selectedYear,
      selectedMonth,
      mergedAttendance,
      leaveRequests,
      regularizationRequests,
      today,
      attendanceCalendarPolicy,
      compOffCredits,
      effectiveLeavePolicy,
    ]
  );

  const todayStatus = useMemo(() => getEmployeeTodayStatus(employee), [employee, getEmployeeTodayStatus]);
  const leaveBalances = useMemo(
    () => getEmployeeLeaveBalances(employee.employeeId),
    [employee.employeeId, getEmployeeLeaveBalances]
  );

  const empLeaveHistory = useMemo(() => {
    const targetId = employee.employeeId.toLowerCase();
    const targetName = employee.fullName.toLowerCase();
    return leaveRequests
      .filter(
        (l) =>
          l.employeeId?.toLowerCase() === targetId ||
          (!l.employeeId && (l.employeeName || '').toLowerCase() === targetName)
      )
      .sort((a, b) => (b.fromDate || '').localeCompare(a.fromDate || ''));
  }, [leaveRequests, employee.employeeId, employee.fullName]);

  const empRegularizations = useMemo(() => {
    const targetId = employee.employeeId.toLowerCase();
    const targetName = employee.fullName.toLowerCase();
    return regularizationRequests
      .filter(
        (r) =>
          r.employeeId?.toLowerCase() === targetId ||
          (!r.employeeId && r.employeeName.toLowerCase() === targetName)
      )
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  }, [regularizationRequests, employee.employeeId, employee.fullName]);

  const empCompOffCredits = useMemo(() => {
    const targetId = employee.employeeId.toLowerCase();
    return compOffCredits
      .filter((c) => c.employeeId?.toLowerCase() === targetId)
      .sort((a, b) => (b.earnedDate || '').localeCompare(a.earnedDate || ''));
  }, [compOffCredits, employee.employeeId]);

  const empCompOffPayouts = useMemo(() => {
    const targetId = employee.employeeId.toLowerCase();
    return compOffPayouts
      .filter((p) => p.employeeId?.toLowerCase() === targetId)
      .sort((a, b) => (b.monthKey || '').localeCompare(a.monthKey || ''));
  }, [compOffPayouts, employee.employeeId]);

  const compOffStats = useMemo(
    () => summarizeCompOffCreditsWithPendingPayout(empCompOffCredits),
    [empCompOffCredits]
  );

  const monthlyPunchRows = useMemo(
    () =>
      summary.cells.filter(
        (c) => Boolean(c.checkIn || c.checkOut || c.workedOnOffDay || c.status === 'Regularization Pending')
      ),
    [summary.cells]
  );

  const handlePrevMonth = () => {
    if (selectedMonth === 0) {
      setSelectedMonth(11);
      setSelectedYear((y) => y - 1);
    } else {
      setSelectedMonth((m) => m - 1);
    }
  };

  const handleNextMonth = () => {
    if (selectedMonth === 11) {
      setSelectedMonth(0);
      setSelectedYear((y) => y + 1);
    } else {
      setSelectedMonth((m) => m + 1);
    }
  };

  const years = [today.getFullYear() - 2, today.getFullYear() - 1, today.getFullYear(), today.getFullYear() + 1];

  return (
    <div className="space-y-5 animate-fade-in">
      {/* Header Bar with Employee Details, Back Button & Today Quick Status */}
      <div className="bg-white rounded-3xl p-5 sm:p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex flex-wrap sm:flex-nowrap items-start sm:items-center gap-3.5 min-w-0">
            <button
              type="button"
              onClick={onBack}
              className="px-3.5 py-2.5 rounded-xl bg-[#F8FAFC] hover:bg-[#EAF2FB] border border-[#E4EAF1] text-xs font-extrabold text-[#123B66] flex items-center gap-1.5 transition-colors shrink-0"
            >
              <ArrowLeft className="w-4 h-4 text-[#3D78C5]" />
              <span>{backLabel}</span>
            </button>

            <UserAvatar name={employee.fullName} src={employee.avatarUrl} size="lg" />

            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-lg sm:text-xl font-black text-[#172033] truncate">
                  {employee.fullName}
                </h3>
                <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded-full bg-[#EAF2FB] text-[#123B66] border border-[#CBE0F7]">
                  {employee.employeeId}
                </span>
                {employee.isManager && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                    Manager
                  </span>
                )}
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${employee.status === 'Active'
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : employee.status === 'On Probation'
                      ? 'bg-amber-50 text-amber-700 border-amber-200'
                      : 'bg-red-50 text-red-700 border-red-200'
                    }`}
                >
                  {employee.status}
                </span>
              </div>
              <p className="text-xs text-[#667085] truncate mt-0.5">
                {employee.designation} • {employee.department}
                {employee.manager ? ` • Reports to ${employee.manager}` : ''}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 self-start lg:self-auto">
            <button
              type="button"
              onClick={() => setIsLocationModalOpen(true)}
              className="px-3 py-2 rounded-xl bg-[#F8FAFC] hover:bg-[#EAF2FB] border border-[#E4EAF1] text-xs font-bold text-[#123B66] inline-flex items-center gap-1.5 transition-colors"
            >
              <Navigation className="w-3.5 h-3.5 text-[#3D78C5]" />
              <span>Today GPS ({todayStatus.status})</span>
            </button>

            {activeTab === 'calendar' && (
              <div className="flex items-center gap-1 bg-[#F8FAFC] border border-[#E4EAF1] rounded-2xl p-1">
                <button
                  type="button"
                  onClick={handlePrevMonth}
                  className="p-2 rounded-xl hover:bg-white text-[#667085] hover:text-[#123B66] transition-colors"
                  title="Previous Month"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>

                <select
                  value={selectedMonth}
                  onChange={(e) => setSelectedMonth(Number(e.target.value))}
                  className="px-2 py-1 bg-transparent text-xs font-extrabold text-[#172033] focus:outline-none cursor-pointer"
                >
                  {MONTH_NAMES.map((mName, idx) => (
                    <option key={mName} value={idx}>
                      {mName}
                    </option>
                  ))}
                </select>

                <select
                  value={selectedYear}
                  onChange={(e) => setSelectedYear(Number(e.target.value))}
                  className="px-2 py-1 bg-transparent text-xs font-mono font-extrabold text-[#123B66] focus:outline-none cursor-pointer"
                >
                  {years.map((yr) => (
                    <option key={yr} value={yr}>
                      {yr}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  onClick={handleNextMonth}
                  className="p-2 rounded-xl hover:bg-white text-[#667085] hover:text-[#123B66] transition-colors"
                  title="Next Month"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Sub-navigation Tabs */}
        <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-[#E4EAF1]">
          {[
            { id: 'calendar' as const, label: 'Attendance & Punches', icon: CalendarIcon },
            { id: 'profile' as const, label: 'Profile & Employment', icon: User },
            { id: 'leave' as const, label: `Leave & Regularization (${empLeaveHistory.length})`, icon: FileText },
            { id: 'compoff' as const, label: `Comp-Off Ledger (${compOffStats.available} avail)`, icon: Award },
          ].map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition-colors border ${isActive
                  ? 'bg-[#123B66] text-white border-[#123B66] shadow-soft-xs'
                  : 'bg-[#F8FAFC] text-[#475569] border-[#E4EAF1] hover:bg-[#EAF2FB] hover:text-[#123B66]'
                  }`}
              >
                <Icon className={`w-3.5 h-3.5 ${isActive ? 'text-[#F5C542]' : 'text-[#3D78C5]'}`} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* TAB 1: ATTENDANCE CALENDAR & PUNCHES */}
      {activeTab === 'calendar' && (
        <>
          {monthLoadError && (
            <div className="bg-red-50 border border-red-200 rounded-2xl p-4 flex items-center justify-between gap-3 text-xs text-red-700">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span className="font-semibold">{monthLoadError}</span>
              </div>
              <button
                type="button"
                onClick={() => setReloadNonce((n) => n + 1)}
                className="px-3 py-1.5 rounded-xl bg-white border border-red-200 font-bold text-red-700 hover:bg-red-100 inline-flex items-center gap-1.5 shrink-0"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Retry</span>
              </button>
            </div>
          )}

          {/* 5 Top Summary KPI Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3.5">
            <div className="bg-white rounded-2xl p-4 border border-[#E4EAF1] shadow-soft-xs">
              <div className="flex items-center justify-between text-[#667085]">
                <span className="text-[11px] font-bold uppercase tracking-wider">Working Days</span>
                <CalendarDays className="w-4 h-4 text-[#3D78C5]" />
              </div>
              <p className="text-2xl font-black font-mono text-[#172033] mt-1.5">
                {summary.totalWorkingDays}
              </p>
              <span className="text-[11px] text-[#667085]">Scheduled working days</span>
            </div>

            <div className="bg-white rounded-2xl p-4 border border-emerald-200 shadow-soft-xs">
              <div className="flex items-center justify-between text-emerald-700">
                <span className="text-[11px] font-bold uppercase tracking-wider">Present Days</span>
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              </div>
              <p className="text-2xl font-black font-mono text-emerald-600 mt-1.5">
                {summary.presentDays}
              </p>
              <span className="text-[11px] text-emerald-700">
                Verified Punches
                {summary.workedOffDays > 0 && (
                  <span className="block font-bold text-indigo-700">
                    +{summary.workedOffDays} Off/Hol Worked
                  </span>
                )}
              </span>
            </div>

            <div className="bg-white rounded-2xl p-4 border border-red-200 shadow-soft-xs">
              <div className="flex items-center justify-between text-red-700">
                <span className="text-[11px] font-bold uppercase tracking-wider">Absent Days</span>
                <XCircle className="w-4 h-4 text-[#F43F3F]" />
              </div>
              <p className="text-2xl font-black font-mono text-[#F43F3F] mt-1.5">
                {summary.absentDays}
              </p>
              <span className="text-[11px] text-red-600">Unrecorded / Missed</span>
            </div>

            <div className="bg-white rounded-2xl p-4 border border-orange-200 shadow-soft-xs">
              <div className="flex items-center justify-between text-orange-700">
                <span className="text-[11px] font-bold uppercase tracking-wider">Half-Day Leaves</span>
                <Clock className="w-4 h-4 text-[#F97316]" />
              </div>
              <p className="text-2xl font-black font-mono text-[#F97316] mt-1.5">
                {summary.halfDayLeaves}
              </p>
              <span className="text-[11px] text-orange-700">Late / Half-Day Leave</span>
            </div>

            <div className="bg-white rounded-2xl p-4 border border-[#CBE0F7] shadow-soft-xs col-span-2 sm:col-span-1">
              <div className="flex items-center justify-between text-[#3D78C5]">
                <span className="text-[11px] font-bold uppercase tracking-wider">Holidays / Off</span>
                <Coffee className="w-4 h-4 text-[#3D78C5]" />
              </div>
              <p className="text-2xl font-black font-mono text-[#123B66] mt-1.5">
                {summary.holidaysAndWeekends}
              </p>
              <span className="text-[11px] text-[#667085]">
                {summary.workedOffDays > 0
                  ? `${summary.workedOffDays} Worked • ${summary.totalWorkingHours}`
                  : `Logged: ${summary.totalWorkingHours}`}
              </span>
            </div>
          </div>

          {/* Calendar Card Container */}
          <div className="bg-white rounded-3xl p-5 sm:p-7 border border-[#E4EAF1] shadow-soft-xs space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[#E4EAF1]/70">
              <div className="flex items-center gap-2.5">
                <CalendarIcon className="w-5 h-5 text-[#3D78C5]" />
                <h4 className="font-extrabold text-[#172033] text-base sm:text-lg">
                  {MONTH_NAMES[selectedMonth]} {selectedYear} Attendance Grid
                </h4>
                {isLoadingMonth && (
                  <span className="text-[11px] font-semibold text-[#3D78C5] bg-[#EAF2FB] px-2.5 py-0.5 rounded-full inline-flex items-center gap-1">
                    <RefreshCw className="w-3 h-3 animate-spin" />
                    Loading month...
                  </span>
                )}
              </div>

              {/* Legend */}
              <div className="flex flex-wrap items-center gap-3 text-[11px] font-bold text-[#475569]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded bg-[#3D78C5]" />
                  Present
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded bg-[#D97706]" />
                  Incomplete
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded bg-[#EF4444]" />
                  Absent
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded bg-[#F97316]" />
                  Half Day
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded bg-[#F5C542]" />
                  Leave
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded bg-[#DCE8F5] border border-[#B8CEE6]" />
                  Weekend
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded bg-[#DCFCE7] border border-[#86EFAC]" />
                  Holiday
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded bg-[#E5E7EB] border border-[#D1D5DB]" />
                  Upcoming
                </span>
              </div>
            </div>

            {/* Weekday Header Row */}
            <div className="grid grid-cols-7 gap-2 text-center text-[11px] font-black text-[#667085] tracking-wider">
              {WEEKDAYS.map((day) => (
                <div key={day} className="py-1">
                  {day}
                </div>
              ))}
            </div>

            {/* 7-Column Calendar Grid */}
            <div className="grid grid-cols-7 gap-2 sm:gap-2.5">
              {Array.from({ length: summary.firstDayOfWeek }).map((_, idx) => (
                <div key={`empty-${idx}`} className="h-14 sm:h-24 rounded-2xl bg-[#F8FAFC]/60 border border-dashed border-[#E4EAF1]" />
              ))}

              {summary.cells.map((cell) => (
                <button
                  key={cell.dateStr}
                  type="button"
                  onClick={() => setInspectedDay(cell)}
                  className={`h-14 sm:h-24 rounded-2xl p-2 sm:p-2.5 flex flex-col items-start justify-between text-left transition-all ${getCardStyle(
                    cell.status
                  )} ${cell.isToday ? 'ring-2 ring-[#123B66] ring-offset-1' : ''}`}
                >
                  <div className="flex items-start justify-between w-full gap-1">
                    <span className="text-xs sm:text-sm font-extrabold leading-none">
                      {cell.day}
                    </span>
                    <div className="flex items-center gap-1">
                      {cell.workedOnOffDay && (
                        <span className="hidden sm:inline-block text-[9px] font-black uppercase px-1.5 py-0.5 rounded bg-emerald-600 text-white tracking-wider leading-none">
                          WORKED
                        </span>
                      )}
                      {cell.isToday && (
                        <span className="hidden sm:inline-block text-[9px] font-black uppercase px-1.5 py-0.5 rounded bg-[#123B66] text-white tracking-wider leading-none">
                          TODAY
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="hidden sm:block min-w-0 w-full">
                    <span className="text-[11px] font-bold leading-tight block truncate">
                      {cell.status}
                    </span>
                    {cell.subLabel && (
                      <span className="text-[10px] opacity-90 font-medium block truncate leading-tight mt-0.5">
                        {cell.subLabel}
                      </span>
                    )}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Monthly Punch Log Table */}
          <div className="bg-white rounded-3xl p-5 sm:p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-[#E4EAF1]">
              <div>
                <h4 className="font-extrabold text-[#172033] text-sm sm:text-base">
                  Punch &amp; Correction Log — {MONTH_NAMES[selectedMonth]} {selectedYear}
                </h4>
                <p className="text-xs text-[#667085]">
                  Daily check-in, check-out, working hours, location, and shift remarks
                </p>
              </div>
              <span className="text-xs font-mono font-bold px-2.5 py-1 rounded-full bg-[#F8FAFC] border border-[#E4EAF1] text-[#123B66]">
                {monthlyPunchRows.length} logs
              </span>
            </div>

            {monthlyPunchRows.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#667085] bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1]">
                No punch logs recorded for {MONTH_NAMES[selectedMonth]} {selectedYear}.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E4EAF1] bg-[#F8FAFC] text-[10px] font-bold uppercase tracking-wider text-[#667085]">
                      <th className="py-2.5 px-3">Date</th>
                      <th className="py-2.5 px-3">Status</th>
                      <th className="py-2.5 px-3">Check-In</th>
                      <th className="py-2.5 px-3">Check-Out</th>
                      <th className="py-2.5 px-3">Hours</th>
                      <th className="py-2.5 px-3">Location / Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4EAF1]/70">
                    {monthlyPunchRows.map((row) => (
                      <tr
                        key={row.dateStr}
                        onClick={() => setInspectedDay(row)}
                        className="hover:bg-[#F8FAFC] cursor-pointer transition-colors"
                      >
                        <td className="py-2.5 px-3 font-mono font-bold text-[#172033] whitespace-nowrap">
                          {row.dateStr} ({row.dayName.slice(0, 3)})
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span className="font-bold text-[#123B66]">{row.status}</span>
                        </td>
                        <td className="py-2.5 px-3 font-mono font-semibold text-[#172033] whitespace-nowrap">
                          {row.checkIn || '--:--'}
                        </td>
                        <td className="py-2.5 px-3 font-mono font-semibold text-[#172033] whitespace-nowrap">
                          {row.checkOut || '--:--'}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[#475569] whitespace-nowrap">
                          {row.workingHours || '--'}
                        </td>
                        <td className="py-2.5 px-3 text-[#475569] max-w-[280px] truncate">
                          {row.location || row.note || '--'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {/* TAB 2: PROFILE & EMPLOYMENT */}
      {activeTab === 'profile' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Today's Attendance & GPS Card */}
          <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4EAF1]">
              <h4 className="font-extrabold text-[#172033] text-base">Today&apos;s Punch &amp; Location</h4>
              <span
                className={`text-xs font-bold px-2.5 py-1 rounded-full ${todayStatus.status === 'Present'
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  : todayStatus.status === 'Half Day'
                    ? 'bg-amber-50 text-amber-700 border border-amber-200'
                    : todayStatus.status === 'Leave'
                      ? 'bg-yellow-50 text-yellow-800 border border-yellow-200'
                      : 'bg-red-50 text-red-700 border border-red-200'
                  }`}
              >
                {todayStatus.status}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] text-[#667085] block">Check-In Time</span>
                <span className="font-mono font-bold text-sm text-[#172033] mt-0.5 block">
                  {todayStatus.checkIn || 'Not recorded'}
                </span>
              </div>
              <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] text-[#667085] block">Check-Out Time</span>
                <span className="font-mono font-bold text-sm text-[#172033] mt-0.5 block">
                  {todayStatus.checkOut || 'Not recorded'}
                </span>
              </div>
              <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] text-[#667085] block">Location Type</span>
                <span className="font-semibold text-[#172033] mt-0.5 block">
                  {employee.todayLocationType || 'Office / Standard'}
                </span>
              </div>
              <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] text-[#667085] block">Geofence Policy</span>
                <span className="font-bold text-[#123B66] mt-0.5 inline-flex items-center gap-1">
                  {employee.geofenceEnabled !== false ? (
                    <>
                      <ShieldCheck className="w-3.5 h-3.5 text-[#3D78C5]" />
                      <span>Required ({employee.assignedGeofence || 'Office'})</span>
                    </>
                  ) : (
                    <>
                      <Compass className="w-3.5 h-3.5 text-amber-600" />
                      <span>Exempted</span>
                    </>
                  )}
                </span>
              </div>
            </div>

            <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex items-center justify-between gap-3 text-xs">
              <div className="flex items-start gap-2 min-w-0">
                <MapPin className="w-4 h-4 text-[#3D78C5] shrink-0 mt-0.5" />
                <span className="text-[#172033] font-medium truncate">
                  {employee.todayLocation || 'No GPS location recorded today'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setIsLocationModalOpen(true)}
                className="px-3 py-1.5 rounded-xl bg-[#123B66] text-white font-bold hover:bg-[#1a4a7f] inline-flex items-center gap-1 shrink-0"
              >
                <Navigation className="w-3.5 h-3.5 text-[#F5C542]" />
                <span>Inspect Map</span>
              </button>
            </div>
          </div>

          {/* Employment & Contact Details Card */}
          <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4EAF1]">
              <h4 className="font-extrabold text-[#172033] text-base">Employment &amp; Contact Information</h4>
              <Briefcase className="w-4 h-4 text-[#3D78C5]" />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] text-[#667085] block">Reporting Manager</span>
                <span className="font-bold text-[#172033] mt-0.5 block">
                  {employee.manager || 'Not Assigned'}
                </span>
              </div>
              <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] text-[#667085] block">Joining Date</span>
                <span className="font-mono font-bold text-[#172033] mt-0.5 block">
                  {employee.joiningDate || 'Not set'}
                </span>
              </div>
              <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] text-[#667085] block">Official Email</span>
                <a
                  href={`mailto:${employee.email}`}
                  className="font-medium text-[#3D78C5] hover:underline mt-0.5 inline-flex items-center gap-1 break-all"
                >
                  <Mail className="w-3.5 h-3.5 shrink-0" />
                  <span>{employee.email || 'Not set'}</span>
                </a>
              </div>
              <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] text-[#667085] block">Contact Phone</span>
                <a
                  href={`tel:${employee.phone}`}
                  className="font-medium text-[#172033] hover:underline mt-0.5 inline-flex items-center gap-1"
                >
                  <Phone className="w-3.5 h-3.5 text-[#3D78C5] shrink-0" />
                  <span>{employee.phone || 'Not set'}</span>
                </a>
              </div>
              <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] text-[#667085] block">Department &amp; Role</span>
                <span className="font-bold text-[#172033] mt-0.5 block">
                  {employee.department} • {employee.designation}
                </span>
              </div>
              <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] text-[#667085] block">
                  {employee.relievingDate ? 'Relieving Date' : 'Work Mode / Type'}
                </span>
                <span className="font-mono font-bold text-[#172033] mt-0.5 block">
                  {employee.relievingDate || employee.role || 'Staff'}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: LEAVE BALANCES & HISTORY */}
      {activeTab === 'leave' && (
        <div className="space-y-5">
          {/* Leave Balances */}
          <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4EAF1]">
              <div>
                <h4 className="font-extrabold text-[#172033] text-base">Available Leave &amp; Permission Balances</h4>
                <p className="text-xs text-[#667085]">Live policy-derived quota utilization for {employee.fullName}</p>
              </div>
            </div>

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
              {[
                { label: 'Casual Leave', data: leaveBalances.casualLeave, accent: 'text-[#123B66] bg-[#EAF2FB] border-[#CBE0F7]' },
                { label: 'Sick Leave', data: leaveBalances.sickLeave, accent: 'text-emerald-700 bg-emerald-50 border-emerald-200' },
                { label: 'Earned Leave', data: leaveBalances.earnedLeave, accent: 'text-amber-700 bg-amber-50 border-amber-200' },
              ].map((item) => (
                <div key={item.label} className={`p-4 rounded-2xl border ${item.accent}`}>
                  <span className="text-[11px] font-bold uppercase tracking-wider block">{item.label}</span>
                  <div className="flex items-baseline gap-1.5 mt-1.5">
                    <span className="text-2xl font-black font-mono">{item.data.available}</span>
                    <span className="text-xs font-semibold opacity-80">/ {item.data.total} left</span>
                  </div>
                  <span className="text-[11px] opacity-80 block mt-1">{item.data.used} used</span>
                </div>
              ))}
              <div className="p-4 rounded-2xl border border-slate-200 bg-[#F8FAFC] text-[#334155]">
                <span className="text-[11px] font-bold uppercase tracking-wider block">Monthly Permissions</span>
                <div className="flex items-baseline gap-1.5 mt-1.5">
                  <span className="text-2xl font-black font-mono">{leaveBalances.permissionsRemaining}</span>
                  <span className="text-xs font-semibold opacity-80">/ {leaveBalances.permissionsTotal} left</span>
                </div>
                <span className="text-[11px] opacity-80 block mt-1">
                  {Math.max(0, leaveBalances.permissionsTotal - leaveBalances.permissionsRemaining)} used this month
                </span>
              </div>
            </div>
          </div>

          {/* Leave Applications History */}
          <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4EAF1]">
              <h4 className="font-extrabold text-[#172033] text-base">Leave Application History</h4>
              <span className="text-xs font-mono font-bold px-2.5 py-1 rounded-full bg-[#F8FAFC] border border-[#E4EAF1] text-[#123B66]">
                {empLeaveHistory.length} records
              </span>
            </div>

            {empLeaveHistory.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#667085] bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1]">
                No leave applications recorded for this employee.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E4EAF1] bg-[#F8FAFC] text-[10px] font-bold uppercase tracking-wider text-[#667085]">
                      <th className="py-2.5 px-3">Type</th>
                      <th className="py-2.5 px-3">Dates</th>
                      <th className="py-2.5 px-3">Days</th>
                      <th className="py-2.5 px-3">Reason</th>
                      <th className="py-2.5 px-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4EAF1]/70">
                    {empLeaveHistory.map((leave) => (
                      <tr key={leave.id} className="hover:bg-[#F8FAFC]">
                        <td className="py-2.5 px-3 font-bold text-[#172033] whitespace-nowrap">{leave.leaveType}</td>
                        <td className="py-2.5 px-3 font-mono text-[#475569] whitespace-nowrap">
                          {leave.fromDate} → {leave.toDate}
                        </td>
                        <td className="py-2.5 px-3 font-mono font-bold text-[#123B66] whitespace-nowrap">
                          {leave.days}
                        </td>
                        <td className="py-2.5 px-3 text-[#475569] max-w-[260px] truncate">{leave.reason || '--'}</td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${leave.status === 'Approved'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : leave.status === 'Rejected'
                                ? 'bg-red-50 text-red-700 border-red-200'
                                : 'bg-amber-50 text-amber-700 border-amber-200'
                              }`}
                          >
                            {leave.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Regularization History */}
          <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4EAF1]">
              <h4 className="font-extrabold text-[#172033] text-base">Attendance Regularization History</h4>
              <span className="text-xs font-mono font-bold px-2.5 py-1 rounded-full bg-[#F8FAFC] border border-[#E4EAF1] text-[#123B66]">
                {empRegularizations.length} records
              </span>
            </div>

            {empRegularizations.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#667085] bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1]">
                No attendance regularization requests recorded for this employee.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E4EAF1] bg-[#F8FAFC] text-[10px] font-bold uppercase tracking-wider text-[#667085]">
                      <th className="py-2.5 px-3">Date</th>
                      <th className="py-2.5 px-3">Requested Shift</th>
                      <th className="py-2.5 px-3">Category</th>
                      <th className="py-2.5 px-3">Reason</th>
                      <th className="py-2.5 px-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4EAF1]/70">
                    {empRegularizations.map((reg) => (
                      <tr key={reg.id} className="hover:bg-[#F8FAFC]">
                        <td className="py-2.5 px-3 font-mono font-bold text-[#172033] whitespace-nowrap">{reg.date}</td>
                        <td className="py-2.5 px-3 font-mono text-[#123B66] whitespace-nowrap">
                          {reg.requestedCheckIn} – {reg.requestedCheckOut}
                        </td>
                        <td className="py-2.5 px-3 text-[#475569] whitespace-nowrap">{reg.category}</td>
                        <td className="py-2.5 px-3 text-[#475569] max-w-[260px] truncate">{reg.reason || '--'}</td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${reg.status === 'Approved'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : reg.status === 'Rejected'
                                ? 'bg-red-50 text-red-700 border-red-200'
                                : 'bg-amber-50 text-amber-700 border-amber-200'
                              }`}
                          >
                            {reg.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: COMP-OFF & LEDGER */}
      {activeTab === 'compoff' && (
        <div className="space-y-5">
          {/* Comp-Off KPIs */}
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3.5">
            <div className="bg-white rounded-2xl p-4 border border-[#E4EAF1] shadow-soft-xs">
              <span className="text-[11px] font-bold uppercase tracking-wider text-[#667085] block">
                Earned
              </span>
              <p className="text-2xl font-black font-mono text-[#172033] mt-1.5">{compOffStats.earned}</p>
              <span className="text-[11px] text-[#667085]">Approved weekly-off credits</span>
            </div>
            <div className="bg-white rounded-2xl p-4 border border-emerald-200 shadow-soft-xs">
              <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-700 block">
                Available
              </span>
              <p className="text-2xl font-black font-mono text-emerald-600 mt-1.5">{compOffStats.available}</p>
              <span className="text-[11px] text-emerald-700">
                {compOffStats.pendingPayout > 0
                  ? `Current month • Pending Payout: ${compOffStats.pendingPayout}`
                  : 'Ready for current-month leave or payout'}
              </span>
            </div>
            <div className="bg-white rounded-2xl p-4 border border-[#CBE0F7] shadow-soft-xs">
              <span className="text-[11px] font-bold uppercase tracking-wider text-[#3D78C5] block">
                Used
              </span>
              <p className="text-2xl font-black font-mono text-[#123B66] mt-1.5">{compOffStats.used}</p>
              <span className="text-[11px] text-[#667085]">Redeemed as Comp-Off leave</span>
            </div>
            <div className="bg-white rounded-2xl p-4 border border-indigo-200 shadow-soft-xs">
              <span className="text-[11px] font-bold uppercase tracking-wider text-indigo-700 block">
                Paid Out
              </span>
              <p className="text-2xl font-black font-mono text-indigo-700 mt-1.5">{compOffStats.paidOut}</p>
              <span className="text-[11px] text-indigo-700">Month-end encashed</span>
            </div>
            <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-soft-xs col-span-2 lg:col-span-1">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-600 block">
                Expired
              </span>
              <p className="text-2xl font-black font-mono text-slate-700 mt-1.5">{compOffStats.expired}</p>
              <span className="text-[11px] text-slate-600">Lapsed credits</span>
            </div>
          </div>

          {/* Comp-Off Credits Ledger */}
          <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E4EAF1]">
              <div>
                <h4 className="font-extrabold text-[#172033] text-base">Comp-Off Credits Ledger</h4>
                <p className="text-xs text-[#667085]">
                  Earned weekly-off credits, leave redemptions, and payout settlements
                </p>
              </div>
              <div className="flex items-center gap-2">
                {isLoadingCompOffHistory && (
                  <span className="text-[11px] font-semibold text-[#3D78C5] inline-flex items-center gap-1">
                    <RefreshCw className="w-3 h-3 animate-spin" />
                    Loading full ledger...
                  </span>
                )}
                {!hasLoadedFullCompOffHistory && !isLoadingCompOffHistory && (
                  <button
                    type="button"
                    onClick={() => void loadHistoricalCompOffData()}
                    className="px-3 py-1.5 rounded-xl bg-[#EAF2FB] text-[#123B66] font-bold text-xs hover:bg-[#d5e7f9]"
                  >
                    Load Full History
                  </button>
                )}
              </div>
            </div>

            {empCompOffCredits.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#667085] bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1]">
                No Comp-Off credits recorded for this employee.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E4EAF1] bg-[#F8FAFC] text-[10px] font-bold uppercase tracking-wider text-[#667085]">
                      <th className="py-2.5 px-3">Worked Date</th>
                      <th className="py-2.5 px-3">Awarded Date</th>
                      <th className="py-2.5 px-3">Status</th>
                      <th className="py-2.5 px-3">Outcome / Settlement</th>
                      <th className="py-2.5 px-3">Approver &amp; Ref</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4EAF1]/70">
                    {empCompOffCredits.map((credit) => {
                      const displayState = getCompOffDisplayState(credit);
                      const awardDate = getCompOffCreditAwardDate(credit);
                      const isLegacy = isLegacyRetrospectiveCompOffCredit(credit);
                      const paidRupees = getCompOffCreditPaidPaise(credit) / 100;
                      const txRef = credit.usedLeaveRequestId || credit.payoutId || credit.id;
                      return (
                        <tr key={credit.id} className="hover:bg-[#F8FAFC]">
                          <td className="py-2.5 px-3 font-mono font-bold text-[#172033] whitespace-nowrap">
                            {credit.earnedDate} ({credit.dayName || 'Off'})
                          </td>
                          <td className="py-2.5 px-3 font-mono text-[#475569] whitespace-nowrap">
                            {awardDate || '--'}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${displayState.label === 'Available'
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
                          </td>
                          <td className="py-2.5 px-3 text-[#475569]">
                            {credit.status === 'Used'
                              ? `Leave on ${credit.usedDate || '--'}`
                              : credit.status === 'Paid'
                                ? `Paid in ${credit.payoutMonthKey || '--'} (₹${paidRupees.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`
                                : credit.status === 'Expired'
                                  ? `Expired ${credit.expiredAt ? credit.expiredAt.slice(0, 10) : ''}`
                                  : credit.status === 'Rejected'
                                    ? credit.rejectionReason || 'Rejected'
                                    : displayState.isPendingPayout
                                      ? 'Leave window closed — Pending Payout'
                                      : 'Available for future leave or payout'}
                          </td>
                          <td className="py-2.5 px-3 text-[#475569] whitespace-nowrap">
                            <span className="block">{credit.approvedBy || '--'}</span>
                            <span className="text-[10px] font-mono text-[#64748B]">{txRef}</span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Comp-Off Payouts */}
          <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4EAF1]">
              <h4 className="font-extrabold text-[#172033] text-base">Comp-Off Payout History</h4>
              <span className="text-xs font-mono font-bold px-2.5 py-1 rounded-full bg-[#F8FAFC] border border-[#E4EAF1] text-[#123B66]">
                {empCompOffPayouts.length} payouts
              </span>
            </div>

            {empCompOffPayouts.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#667085] bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1]">
                No Comp-Off payouts recorded for this employee.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E4EAF1] bg-[#F8FAFC] text-[10px] font-bold uppercase tracking-wider text-[#667085]">
                      <th className="py-2.5 px-3">Month</th>
                      <th className="py-2.5 px-3">Credits Paid</th>
                      <th className="py-2.5 px-3">Total Amount</th>
                      <th className="py-2.5 px-3">Remarks</th>
                      <th className="py-2.5 px-3">Generated By</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4EAF1]/70">
                    {empCompOffPayouts.map((payout) => {
                      const amountInr =
                        typeof payout.totalPayoutPaise === 'number'
                          ? payout.totalPayoutPaise / 100
                          : payout.totalPayoutAmount;
                      return (
                        <tr key={payout.id} className="hover:bg-[#F8FAFC]">
                          <td className="py-2.5 px-3 font-mono font-bold text-[#172033] whitespace-nowrap">
                            {payout.monthKey}
                          </td>
                          <td className="py-2.5 px-3 font-mono font-bold text-[#123B66] whitespace-nowrap">
                            {payout.creditsPaidCount}
                          </td>
                          <td className="py-2.5 px-3 font-mono font-bold text-emerald-700 whitespace-nowrap">
                            ₹{amountInr.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </td>
                          <td className="py-2.5 px-3 text-[#475569] max-w-[240px] truncate">
                            {payout.remarks || '--'}
                          </td>
                          <td className="py-2.5 px-3 text-[#475569] whitespace-nowrap">
                            {payout.generatedBy || '--'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Day Detail Modal on Click */}
      {inspectedDay && (
        <ModalPortal>
          <div className="fixed inset-0 z-[60] bg-black/40 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
            <div className="bg-white rounded-3xl p-6 max-w-md w-full max-h-[90vh] overflow-y-auto border border-[#E4EAF1] shadow-soft-xl relative space-y-4">
              <button
                type="button"
                onClick={() => setInspectedDay(null)}
                className="absolute top-5 right-5 p-1.5 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB]"
              >
                <X className="w-5 h-5" />
              </button>

              <div className="flex items-center gap-3 pb-3 border-b border-[#E4EAF1]">
                <div className="w-11 h-11 rounded-2xl bg-[#EAF2FB] text-[#123B66] flex items-center justify-center font-extrabold text-base font-mono">
                  {inspectedDay.day}
                </div>
                <div>
                  <h4 className="font-bold text-base text-[#172033]">
                    {inspectedDay.dayName}, {inspectedDay.dateStr}
                  </h4>
                  <span className="text-xs font-bold text-[#3D78C5]">
                    {employee.fullName} • Status: {inspectedDay.status}
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                  <span className="text-[11px] text-[#667085] block">Check In</span>
                  <span className="font-mono font-bold text-sm text-[#172033]">
                    {inspectedDay.checkIn || '--:--'}
                  </span>
                </div>
                <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                  <span className="text-[11px] text-[#667085] block">Check Out</span>
                  <span className="font-mono font-bold text-sm text-[#172033]">
                    {inspectedDay.checkOut || '--:--'}
                  </span>
                </div>
              </div>

              {(inspectedDay.workingHours || inspectedDay.breakDuration) && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  {inspectedDay.workingHours && (
                    <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex items-center justify-between gap-2">
                      <div>
                        <span className="text-[#667085] block">Logged Working Hours</span>
                        {inspectedDay.grossWorkingHours && (
                          <span className="text-[10px] text-[#667085]">
                            Gross: {inspectedDay.grossWorkingHours}
                          </span>
                        )}
                      </div>
                      <span className="font-mono font-bold text-[#123B66]">{inspectedDay.workingHours}</span>
                    </div>
                  )}
                  {inspectedDay.breakDuration && (
                    <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex items-center justify-between gap-2">
                      <span className="text-[#667085]">Break Duration</span>
                      <span className="font-mono font-bold text-[#92400E]">{inspectedDay.breakDuration}</span>
                    </div>
                  )}
                </div>
              )}

              {inspectedDay.shiftDetails &&
                (inspectedDay.shiftDetails.length > 1 ||
                  (inspectedDay.shiftDetails.length === 1 && inspectedDay.shiftDetails[0].shiftId)) && (
                  <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-[#123B66]">
                        Shift Breakdown ({inspectedDay.shiftDetails.length})
                      </span>
                    </div>
                    <div className="space-y-2">
                      {inspectedDay.shiftDetails.map((sd) => (
                        <div
                          key={sd.id}
                          className="p-2.5 rounded-xl bg-white border border-[#E4EAF1] flex flex-col gap-1"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-bold text-[#172033]">
                              {sd.shiftId ? `Shift ${sd.shiftId}` : 'Shift'}
                            </span>
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#EAF2FB] text-[#123B66]">
                              {sd.status}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-[#475569] font-mono">
                            <span>
                              {sd.checkIn || '--:--'} – {sd.checkOut || '--:--'}
                            </span>
                            <span>
                              Net: {sd.netHours} · Gross: {sd.grossHours} · Break: {sd.breakDuration}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

              {inspectedDay.location && (
                <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2">
                    <MapPin className="w-4 h-4 text-[#3D78C5] shrink-0 mt-0.5" />
                    <span className="text-[#172033] font-medium">{inspectedDay.location}</span>
                  </div>
                  {inspectedDay.mapsUrl && (
                    <a
                      href={inspectedDay.mapsUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[#3D78C5] font-bold inline-flex items-center gap-1 shrink-0 hover:underline"
                    >
                      <span>Map</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              )}

              {inspectedDay.note && (
                <div className="p-3 rounded-2xl bg-[#EAF2FB]/70 border border-[#CBE0F7] text-xs text-[#123B66]">
                  <strong>Details:</strong> {inspectedDay.note}
                </div>
              )}
            </div>
          </div>
        </ModalPortal>
      )}

      {/* GPS Location Inspection Modal */}
      <EmployeeLocationModal
        isOpen={isLocationModalOpen}
        onClose={() => setIsLocationModalOpen(false)}
        employee={employee}
      />
    </div>
  );
};
