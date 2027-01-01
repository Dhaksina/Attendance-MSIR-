import React, { useMemo } from 'react';
import {
  ArrowRight,
  CalendarCheck,
  CalendarDays,
  ChevronRight,
  Clock,
  Receipt,
  Settings,
  User,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useAttendance } from '../context/AttendanceContext';
import { useClaims } from '../context/ClaimsContext';
import { AttendanceCard } from '../components/attendance/AttendanceCard';
import { AttendanceStatCards } from '../components/attendance/AttendanceStatCards';
import { WeeklyAttendanceChart } from '../components/attendance/WeeklyAttendanceChart';
import { PageId } from '../types';
import {
  formatIstDisplayDate,
  getCompanyNow,
  getCompanyNowParts,
  getWeekdayFromIso,
  IST_TIMEZONE,
  normalizeToIsoDateString,
} from '../utils/dateUtils';
import { calculateEmployeeMonthlyAttendance, formatMinutesToHoursText } from '../utils/monthlyAttendanceReport';
import { resolvePolicyForDate } from '../utils/attendanceStatusEngine';
import { EmptyState, PageHeader, StatusBadge, StatusTone } from '../components/ui';

interface DashboardPageProps {
  onNavigate: (page: PageId) => void;
}

function getTimeOfDayGreeting(hour24: number): string {
  if (hour24 >= 5 && hour24 < 12) return 'Good Morning';
  if (hour24 >= 12 && hour24 < 17) return 'Good Afternoon';
  return 'Good Evening';
}

function formatTime24To12(hhmm: string): string {
  const parts = String(hhmm || '').split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1] ?? 0);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${suffix}`;
}

function computeGraceCutoffLabel(shiftStart: string, graceMinutes: number): string {
  const parts = String(shiftStart || '09:00').split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1] ?? 0);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return formatTime24To12(shiftStart);
  const total = h * 60 + m + (Number.isFinite(graceMinutes) ? graceMinutes : 0);
  const cutoffH = Math.floor(total / 60) % 24;
  const cutoffM = total % 60;
  return formatTime24To12(`${String(cutoffH).padStart(2, '0')}:${String(cutoffM).padStart(2, '0')}`);
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function getRecordTone(status: string): StatusTone {
  if (status === 'Present' || status === 'Approved') return 'success';
  if (status === 'Late' || status === 'Half Day' || status === 'Half Day Leave' || status === 'Pending') {
    return 'warning';
  }
  if (status === 'Leave') return 'info';
  if (status === 'Absent' || status === 'Rejected') return 'danger';
  return 'neutral';
}

export const DashboardPage: React.FC<DashboardPageProps> = ({ onNavigate }) => {
  const { user } = useAuth();
  const { attendanceHistory, leaveRequests, regularizationRequests, employees, attendanceCalendarPolicy, effectiveLeavePolicy, compOffCredits } =
    useAttendance();
  const { claimsEnabled } = useClaims();

  // Dynamic time-of-day greeting strictly using company-configured timezone
  const companyTz = attendanceCalendarPolicy?.timezone || IST_TIMEZONE;
  const companyNow = getCompanyNow(companyTz);
  const companyParts = getCompanyNowParts(companyTz);
  const greeting = getTimeOfDayGreeting(companyParts.hour);
  const todayDateString = formatIstDisplayDate(companyParts.dateStr);
  const currentMonthPrefix = `${companyParts.year}-${String(companyParts.month).padStart(2, '0')}`;
  const currentMonthLabel = `${MONTH_NAMES[companyParts.month0] || ''} ${companyParts.year}`;
  const empIdLower = (user?.employeeId || '').trim().toLowerCase();

  const effectivePolicy = useMemo(
    () => resolvePolicyForDate(attendanceCalendarPolicy, companyParts.dateStr),
    [attendanceCalendarPolicy, companyParts.dateStr]
  );
  const shiftStartLabel = formatTime24To12(effectivePolicy.shiftStart);
  const shiftEndLabel = formatTime24To12(effectivePolicy.shiftEnd);
  const graceCutoffLabel = computeGraceCutoffLabel(
    effectivePolicy.shiftStart,
    effectivePolicy.gracePeriodMinutes
  );

  const myHistory = useMemo(
    () =>
      attendanceHistory.filter(
        (r) => !empIdLower || (r.employeeId && r.employeeId.trim().toLowerCase() === empIdLower)
      ),
    [attendanceHistory, empIdLower]
  );

  const myLeaves = useMemo(
    () =>
      leaveRequests.filter(
        (r) => !empIdLower || (r.employeeId && r.employeeId.trim().toLowerCase() === empIdLower)
      ),
    [leaveRequests, empIdLower]
  );

  const monthSummary = useMemo(() => {
    const selfEmp = employees.find((e) => e.employeeId.toLowerCase() === empIdLower);
    if (!selfEmp) return null;
    return calculateEmployeeMonthlyAttendance(
      selfEmp,
      companyParts.year,
      companyParts.month0,
      leaveRequests,
      regularizationRequests,
      myHistory,
      companyNow,
      attendanceCalendarPolicy,
      compOffCredits,
      effectiveLeavePolicy
    );
  }, [
    employees,
    empIdLower,
    companyParts.year,
    companyParts.month0,
    leaveRequests,
    regularizationRequests,
    myHistory,
    companyNow,
    attendanceCalendarPolicy,
    compOffCredits,
    effectiveLeavePolicy,
  ]);

  const monthRecords = myHistory.filter((r) =>
    normalizeToIsoDateString(r.date).startsWith(currentMonthPrefix)
  );
  const presentDaysCount = monthSummary
    ? monthSummary.daysPresent
    : monthRecords.filter((r) => r.status === 'Present').length;
  const absentDaysCount = monthSummary
    ? monthSummary.daysAbsent
    : monthRecords.filter((r) => r.status === 'Absent').length;
  const lateOrHalfDaysCount = monthSummary
    ? monthSummary.lateArrivals + monthSummary.halfDays
    : monthRecords.filter(
        (r) => r.status === 'Late' || r.status === 'Half Day Leave' || r.status === 'Half Day'
      ).length;
  const loggedHoursText = monthSummary
    ? monthSummary.totalWorkingHours
    : formatMinutesToHoursText(monthRecords.reduce((sum, r) => sum + (r.workingMinutes || 0), 0));
  const workingDaysCount = monthSummary ? monthSummary.totalWorkingDays : 0;

  const quickActions: Array<{
    id: PageId;
    label: string;
    icon: React.ReactNode;
  }> = [
    { id: 'attendance', label: 'Attendance', icon: <Clock className="w-4 h-4" /> },
    { id: 'attendance-history', label: 'Attendance History', icon: <CalendarCheck className="w-4 h-4" /> },
    { id: 'leave', label: 'Leave Management', icon: <CalendarDays className="w-4 h-4" /> },
    ...(claimsEnabled
      ? [{ id: 'claims' as PageId, label: 'Claims & Reimbursements', icon: <Receipt className="w-4 h-4" /> }]
      : []),
    { id: 'profile', label: 'Profile', icon: <User className="w-4 h-4" /> },
    { id: 'settings', label: 'Settings', icon: <Settings className="w-4 h-4" /> },
  ];

  return (
    <div className="space-y-5 animate-fade-in pb-16">
      {/* 1. Dynamic Company-Timezone Greeting Header */}
      <PageHeader
        title={`${greeting}, ${user?.name || 'Employee'}`}
        subtitle={`${todayDateString} · Shift ${shiftStartLabel} – ${shiftEndLabel}`}
      />

      {/* 2. Clean Attendance Hero Card with Secondary Apply Leave Link */}
      <AttendanceCard
        variant="hero"
        secondaryAction={
          <button
            type="button"
            onClick={() => onNavigate('leave')}
            className="w-full min-h-[44px] px-4 py-2 rounded-[10px] bg-white/10 hover:bg-white/20 text-white text-xs font-semibold border border-white/15 inline-flex items-center justify-center gap-1.5 transition-colors"
          >
            <CalendarDays className="w-3.5 h-3.5 text-amber-300" />
            <span>Apply Leave</span>
          </button>
        }
      />

      {/* 3. Monthly KPI Grid (4 Balanced Cards, 2-col mobile, 4-col desktop) */}
      <section className="space-y-2.5" aria-label="Monthly attendance metrics">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[#5B6B7F]">
            Monthly Attendance — {currentMonthLabel}
          </h2>
          <button
            type="button"
            onClick={() => onNavigate('attendance-history')}
            className="text-xs font-semibold text-[#0F2D52] hover:underline inline-flex items-center gap-1"
          >
            <span>View Full Log</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
        <AttendanceStatCards
          presentDays={presentDaysCount}
          absentDays={absentDaysCount}
          lateDays={lateOrHalfDaysCount}
          workingHours={loggedHoursText}
          totalWorkingDays={workingDaysCount}
          monthLabel={MONTH_NAMES[companyParts.month0]}
          graceCutoffLabel={graceCutoffLabel}
        />
      </section>

      {/* 4. Employee Self-Service Quick Actions */}
      <section className="bg-white rounded-[12px] border border-[#E2E8F0] p-4 sm:p-5 space-y-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[#5B6B7F]">
          Quick Actions
        </h2>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
          {quickActions.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onNavigate(item.id)}
              className="min-h-[44px] px-3 py-2.5 rounded-[10px] border border-[#E2E8F0] bg-[#F6F8FB]/70 hover:bg-[#F1F5F9] hover:border-[#CBD5E1] text-left flex items-center gap-2.5 text-xs font-semibold text-[#0F172A] transition-colors"
            >
              <span className="w-8 h-8 rounded-[8px] bg-white border border-[#E2E8F0] text-[#0F2D52] flex items-center justify-center shrink-0">
                {item.icon}
              </span>
              <span className="leading-tight">{item.label}</span>
            </button>
          ))}
        </div>
      </section>

      {/* 5. Weekly Attendance Chart */}
      <div>
        <WeeklyAttendanceChart />
      </div>

      {/* 6. Recent Attendance Activity & Leave Requests */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="bg-white rounded-[12px] p-5 border border-[#E2E8F0] space-y-4">
          <div className="flex items-center justify-between pb-3 border-b border-[#E2E8F0]">
            <div>
              <h3 className="font-semibold text-[#0F172A] text-[15px]">Recent Attendance Activity</h3>
              <p className="text-xs text-[#5B6B7F]">Latest punches and verified shift duration</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('attendance-history')}
              className="text-xs font-semibold text-[#0F2D52] hover:underline inline-flex items-center gap-1"
            >
              <span>Full History</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="space-y-2.5">
            {myHistory.length === 0 ? (
              <EmptyState
                title="No attendance punches recorded yet"
                description="Use Check In above to log today's attendance."
              />
            ) : (
              myHistory.slice(0, 4).map((record) => (
                <button
                  key={record.id}
                  type="button"
                  onClick={() => onNavigate('attendance-history')}
                  className="w-full text-left p-3.5 rounded-[10px] bg-[#F6F8FB] hover:bg-[#F1F5F9] border border-[#E2E8F0] transition-colors flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-[#0F172A] tabular-nums">{record.date}</span>
                      {(() => {
                        const weekdayLabel =
                          record.dayName?.trim() ||
                          (() => {
                            const dow = getWeekdayFromIso(normalizeToIsoDateString(record.date));
                            return dow >= 0
                              ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dow]
                              : '';
                          })();
                        return weekdayLabel ? (
                          <span className="text-[11px] text-[#5B6B7F]">({weekdayLabel})</span>
                        ) : null;
                      })()}
                    </div>
                    <p className="text-xs text-[#475569] mt-0.5 tabular-nums">
                      {record.checkIn ? `${record.checkIn} – ${record.checkOut || 'Active'}` : 'No punch recorded'}
                      {record.workingHours && record.workingHours !== '-' ? ` · ${record.workingHours}` : ''}
                    </p>
                  </div>
                  <StatusBadge label={record.status} tone={getRecordTone(record.status)} />
                </button>
              ))
            )}
          </div>
        </section>

        <section className="bg-white rounded-[12px] p-5 border border-[#E2E8F0] space-y-4">
          <div className="flex items-center justify-between pb-3 border-b border-[#E2E8F0]">
            <div>
              <h3 className="font-semibold text-[#0F172A] text-[15px]">Leave Requests</h3>
              <p className="text-xs text-[#5B6B7F]">Recent applications and approval status</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('leave')}
              className="text-xs font-semibold text-[#0F2D52] hover:underline inline-flex items-center gap-1"
            >
              <span>View All</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="space-y-2.5">
            {myLeaves.length === 0 ? (
              <EmptyState
                title="No leave requests submitted"
                description="Need time off? Apply directly from Leave Management."
                action={
                  <button
                    type="button"
                    onClick={() => onNavigate('leave')}
                    className="min-h-[38px] px-3.5 py-1.5 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73]"
                  >
                    Apply Leave
                  </button>
                }
              />
            ) : (
              myLeaves.slice(0, 4).map((req) => (
                <div
                  key={req.id}
                  className="p-3.5 rounded-[10px] bg-[#F6F8FB] border border-[#E2E8F0] flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-[#0F172A]">{req.leaveType}</span>
                      <span className="text-[11px] text-[#5B6B7F]">({req.days} day{req.days === 1 ? '' : 's'})</span>
                    </div>
                    <p className="text-xs text-[#475569] mt-0.5 tabular-nums">
                      {req.fromDate} to {req.toDate}
                    </p>
                  </div>
                  <StatusBadge label={req.status} tone={getRecordTone(req.status)} />
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
