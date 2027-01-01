import React, { useState } from 'react';
import { ModalPortal } from '../ui';
import {
  ChevronLeft,
  ChevronRight,
  Clock,
  Calendar as CalendarIcon,
  CheckCircle2,
  XCircle,
  AlertCircle,
  MapPin,
  Coffee,
  X,
  Plus,
  FileCheck,
} from 'lucide-react';
import { AttendanceStatus, DailyAttendanceRecord } from '../../types';
import { useAttendance } from '../../context/AttendanceContext';
import { useAuth } from '../../context/AuthContext';
import { formatIsoDate, getCompanyNow, getCompanyNowParts, getDaysInMonthUtc, getWeekdayFromIso, normalizeToIsoDateString } from '../../utils/dateUtils';
import { resolveAggregatedDayAttendance } from '../../utils/monthlyAttendanceReport';
import { isLeaveActiveOnDate } from '../../utils/attendanceStatusEngine';
import { buildAggregatedCalendarDisplayMetrics, CALENDAR_STATUS_STYLES } from '../../utils/employeeCalendarData';
import { RegularizationModal } from './RegularizationModal';

export const AttendanceCalendar: React.FC = () => {
  const {
    attendanceHistory,
    leaveRequests,
    regularizationRequests,
    compOffCredits,
    attendanceCalendarPolicy,
    effectiveLeavePolicy,
    isCheckedIn,
    isCheckedOut,
    checkInTime,
    checkOutTime,
  } = useAttendance();
  const { user } = useAuth();
  const [selectedRecord, setSelectedRecord] = useState<DailyAttendanceRecord | null>(null);
  const [isRegModalOpen, setIsRegModalOpen] = useState(false);

  // Dynamic company-timezone-anchored Current Month & Year
  const companyTz = attendanceCalendarPolicy?.timezone || 'Asia/Kolkata';
  const today = getCompanyNow(companyTz);
  const todayParts = getCompanyNowParts(companyTz);
  const todayIso = todayParts.dateStr;
  const [currentYear, setCurrentYear] = useState(() => today.getFullYear());
  const [currentMonth, setCurrentMonth] = useState(() => today.getMonth()); // 0-indexed
  const [regTargetDate, setRegTargetDate] = useState<string>(() => todayIso);

  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];

  // Dynamic calculation of days in the selected month & starting weekday (timezone-safe)
  const daysInMonth = getDaysInMonthUtc(currentYear, currentMonth);
  const firstDayOfWeek = getWeekdayFromIso(formatIsoDate(currentYear, currentMonth, 1));

  const handlePrevMonth = () => {
    if (currentMonth === 0) {
      setCurrentMonth(11);
      setCurrentYear((prev) => prev - 1);
    } else {
      setCurrentMonth((prev) => prev - 1);
    }
  };

  const handleNextMonth = () => {
    if (currentMonth === 11) {
      setCurrentMonth(0);
      setCurrentYear((prev) => prev + 1);
    } else {
      setCurrentMonth((prev) => prev + 1);
    }
  };

  // Map known statuses from shared Attendance Status Engine (single source of truth)
  const getDayStatus = (day: number): { status: AttendanceStatus; record?: DailyAttendanceRecord } => {
    const formattedDate = formatIsoDate(currentYear, currentMonth, day);
    const dayOfWeek = getWeekdayFromIso(formattedDate);
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const empIdLower = (user?.employeeId || '').trim().toLowerCase();

    const recordsForDate = attendanceHistory.filter(
      (item) =>
        normalizeToIsoDateString(item.date) === formattedDate &&
        (!empIdLower || (item.employeeId && item.employeeId.trim().toLowerCase() === empIdLower))
    );
    const leavesForDate = leaveRequests.filter(
      (l) =>
        (!empIdLower || (l.employeeId && l.employeeId.trim().toLowerCase() === empIdLower)) &&
        isLeaveActiveOnDate(l, formattedDate)
    );
    const regsForDate = regularizationRequests.filter(
      (r) =>
        (!empIdLower || (r.employeeId && r.employeeId.trim().toLowerCase() === empIdLower)) &&
        normalizeToIsoDateString(r.date) === formattedDate
    );
    const compOffCreditsForDate = compOffCredits.filter(
      (c) =>
        (!empIdLower || (c.employeeId && c.employeeId.trim().toLowerCase() === empIdLower)) &&
        normalizeToIsoDateString(c.earnedDate) === formattedDate
    );

    const dayAgg = resolveAggregatedDayAttendance({
      recordsForDate,
      employee: {
        employeeId: user?.employeeId || '',
        joiningDate: user?.joiningDate,
        relievingDate: (user as any)?.relievingDate,
        todayDate: formattedDate === todayIso && isCheckedIn ? todayIso : undefined,
        todayStatus: formattedDate === todayIso && isCheckedIn ? 'Present' : undefined,
        todayCheckIn: formattedDate === todayIso && isCheckedIn ? checkInTime || 'Active Session' : undefined,
        todayCheckOut: formattedDate === todayIso && isCheckedOut ? checkOutTime : undefined,
      } as any,
      dateStr: formattedDate,
      nowIst: { dateStr: todayParts.dateStr, minutesSinceMidnight: todayParts.hour * 60 + todayParts.minute },
      policy: {
        ...attendanceCalendarPolicy,
        holidays: attendanceCalendarPolicy?.holidays ?? [],
        weeklyOffDays: attendanceCalendarPolicy?.weeklyOffDays ?? [0, 6],
      },
      leavePolicy: effectiveLeavePolicy,
      leavesForDate,
      regularizationsForDate: regsForDate,
      compOffCreditsForDate,
    });
    const resolved = dayAgg.resolved;
    const metrics = buildAggregatedCalendarDisplayMetrics(dayAgg);

    const mappedStatus: AttendanceStatus =
      resolved.status === 'Weekly Off'
        ? 'Weekend'
        : resolved.status === 'Holiday'
          ? 'Holiday'
          : resolved.status === 'Half Day'
            ? 'Half Day Leave'
            : resolved.status === 'Incomplete'
              ? 'Incomplete'
              : resolved.status === 'Upcoming' ||
                  resolved.status === 'Not Applicable' ||
                  resolved.status === 'Not Marked' ||
                  resolved.status === 'Regularization Pending'
                ? 'Upcoming'
                : (resolved.status as AttendanceStatus);

    if (dayAgg.canonicalRecord && resolved.status !== 'Not Applicable') {
      return {
        status: mappedStatus,
        record: {
          ...dayAgg.canonicalRecord,
          dayName: dayAgg.canonicalRecord.dayName?.trim() || dayNames[dayOfWeek],
          checkIn: resolved.checkIn,
          checkOut: resolved.checkOut,
          ...metrics,
          status: mappedStatus,
          note: resolved.notes,
        },
      };
    }

    return {
      status: mappedStatus,
      record: {
        id: `ATT-${formattedDate}`,
        date: formattedDate,
        dayName: dayNames[dayOfWeek],
        checkIn: resolved.checkIn,
        checkOut: resolved.checkOut,
        ...metrics,
        status: mappedStatus,
        note: resolved.notes,
      },
    };
  };

  // Color mapping (shared with CALENDAR_STATUS_STYLES):
  // Present = Blue (#3D78C5)
  // Incomplete = Amber (#D97706)
  // Late & Half Day Leave = Orange (#F97316)
  // Leave = Yellow (#F5C542)
  // Absent = Red (#EF4444)
  // Holiday = Neutral Gray (#E5E7EB + #9CA3AF border)
  // Weekend = Light Blue-Grey (#DCE8F5 + #B8CEE6 border)
  const getStatusColorClasses = (status: AttendanceStatus) => {
    switch (status) {
      case 'Present':
        return CALENDAR_STATUS_STYLES.Present;
      case 'Incomplete':
        return CALENDAR_STATUS_STYLES.Incomplete;
      case 'Late':
      case 'Half Day':
      case 'Half Day Leave':
        return CALENDAR_STATUS_STYLES.HalfDay;
      case 'Leave':
        return CALENDAR_STATUS_STYLES.Leave;
      case 'Absent':
        return CALENDAR_STATUS_STYLES.Absent;
      case 'Holiday':
        return CALENDAR_STATUS_STYLES.Holiday;
      case 'Weekend':
        return CALENDAR_STATUS_STYLES.Weekend;
      case 'Weekly Off – Pending Approval':
        return CALENDAR_STATUS_STYLES.WeeklyOffPending;
      case 'Weekly Off – Approved':
        return CALENDAR_STATUS_STYLES.WeeklyOffApproved;
      case 'Weekly Off – Rejected':
        return CALENDAR_STATUS_STYLES.WeeklyOffRejected;
      case 'Upcoming':
      default:
        return CALENDAR_STATUS_STYLES.Upcoming;
    }
  };

  return (
    <div className="bg-white rounded-3xl p-6 sm:p-7 border border-[#E4EAF1] shadow-soft-xs">
      {/* Calendar Header with Navigation & Action */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-[#E4EAF1]/70">
        <div className="flex items-center justify-between w-full sm:w-auto gap-4">
          <div>
            <div className="flex items-center gap-3">
              <CalendarIcon className="w-5 h-5 text-[#3D78C5]" />
              <h3 className="font-extrabold text-[#172033] text-base sm:text-lg">
                {monthNames[currentMonth]} {currentYear}
              </h3>
              <div className="flex items-center gap-1 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl p-0.5">
                <button
                  type="button"
                  onClick={handlePrevMonth}
                  className="p-1 rounded-lg hover:bg-white text-[#667085] hover:text-[#172033] transition-colors"
                  title="Previous Month"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={handleNextMonth}
                  className="p-1 rounded-lg hover:bg-white text-[#667085] hover:text-[#172033] transition-colors"
                  title="Next Month"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
            <p className="text-xs text-[#667085] mt-1">
              Click on any date to inspect verified punch times or apply regularization
            </p>
          </div>

          <button
            onClick={() => {
              setRegTargetDate(selectedRecord ? selectedRecord.date : todayIso);
              setIsRegModalOpen(true);
            }}
            className="sm:hidden px-3 py-1.5 rounded-xl text-xs font-bold text-white bg-[#123B66] hover:bg-[#1b4b7d] transition-all flex items-center gap-1 shadow-soft-xs"
          >
            <Plus className="w-3.5 h-3.5 text-[#F5C542]" />
            <span>Regularize</span>
          </button>
        </div>

        {/* Legend & Action */}
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#3D78C5]" />
              <span className="text-[#172033] font-medium">Present (Blue)</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#D97706]" />
              <span className="text-[#172033] font-medium">Incomplete (Amber)</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#F97316]" />
              <span className="text-[#172033] font-medium">Late / Half Day (Orange)</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#F5C542]" />
              <span className="text-[#172033] font-medium">Leave (Yellow)</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#EF4444]" />
              <span className="text-[#172033] font-medium">Absent (Red)</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#DCFCE7] border border-[#86EFAC]" />
              <span className="text-[#172033] font-medium">Holiday (Green)</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#0D9488]" />
              <span className="text-[#172033] font-medium">WO Approved</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#FEE2E2] border border-[#FCA5A5]" />
              <span className="text-[#172033] font-medium">WO Rejected</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#DCE8F5] border border-[#B8CEE6]" />
              <span className="text-[#172033] font-medium">Weekend (Blue-Grey)</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#E5E7EB] border border-[#D1D5DB]" />
              <span className="text-[#172033] font-medium">Upcoming (Gray)</span>
            </div>
          </div>

          <button
            onClick={() => {
              setRegTargetDate(selectedRecord ? selectedRecord.date : todayIso);
              setIsRegModalOpen(true);
            }}
            className="hidden sm:flex px-3.5 py-1.5 rounded-xl text-xs font-bold text-white bg-[#123B66] hover:bg-[#1b4b7d] transition-all items-center gap-1.5 shadow-soft-xs"
          >
            <Plus className="w-3.5 h-3.5 text-[#F5C542]" />
            <span>Apply Regularization</span>
          </button>
        </div>
      </div>

      {/* Weekday Labels */}
      <div className="grid grid-cols-7 gap-1 sm:gap-2.5 text-center mt-5 mb-2">
        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => (
          <div key={d} className="text-xs font-bold uppercase tracking-wider text-[#667085] py-1">
            {d}
          </div>
        ))}
      </div>

      {/* Calendar Grid */}
      <div className="grid grid-cols-7 gap-1.5 sm:gap-2.5">
        {/* Leading blank slots */}
        {Array.from({ length: firstDayOfWeek }).map((_, idx) => (
          <div key={`empty-${idx}`} className="h-14 sm:h-20 rounded-2xl bg-[#F8FAFC]/50 border border-transparent" />
        ))}

        {/* Days of the month */}
        {Array.from({ length: daysInMonth }).map((_, idx) => {
          const day = idx + 1;
          const { status, record } = getDayStatus(day);
          const isToday =
            day === today.getDate() &&
            currentMonth === today.getMonth() &&
            currentYear === today.getFullYear();

          return (
            <button
              key={day}
              onClick={() => {
                if (record) setSelectedRecord(record);
              }}
              className={`h-14 sm:h-20 rounded-2xl p-2 sm:p-2.5 flex flex-col justify-between text-left transition-all duration-150 relative group ${
                record ? 'cursor-pointer' : 'cursor-default'
              } ${getStatusColorClasses(status)} ${
                isToday ? 'ring-3 ring-[#123B66] ring-offset-2' : ''
              }`}
            >
              <div className="flex items-center justify-between w-full">
                <span className="text-xs sm:text-sm font-bold">{day}</span>
                {isToday && (
                  <span className="hidden sm:inline-block text-[9px] font-extrabold uppercase px-1 rounded bg-[#123B66] text-white">
                    Today
                  </span>
                )}
              </div>

              <div className="hidden sm:block">
                <span className="text-[10px] truncate block opacity-90 leading-tight">
                  {record?.note?.includes('Upcoming') ? 'Upcoming' : status}
                </span>
                {record?.workingHours && record.workingHours !== '-' && (
                  <span className="text-[9px] font-mono opacity-80 block">{record.workingHours}</span>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {/* Inspection Modal/Card when date clicked */}
      {selectedRecord && (
        <ModalPortal>
        <div className="fixed inset-0 z-[70] bg-black/40 backdrop-blur-sm flex items-center justify-center p-4 pb-24 sm:pb-4 animate-fade-in">
          <div className="bg-white rounded-3xl p-6 sm:p-7 max-w-md w-full max-h-[calc(100vh-7rem)] sm:max-h-[90vh] overflow-y-auto border border-[#E4EAF1] shadow-soft-xl relative">
            <button
              onClick={() => setSelectedRecord(null)}
              className="absolute top-5 right-5 p-1.5 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB] transition-colors"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="flex items-center gap-3 pb-4 border-b border-[#E4EAF1]">
              <div className="w-12 h-12 rounded-2xl bg-[#EAF2FB] text-[#3D78C5] flex items-center justify-center font-bold text-lg">
                {selectedRecord.date.split('-')[2]}
              </div>
              <div>
                <h4 className="font-bold text-lg text-[#172033]">
                  {(() => {
                    const dow = getWeekdayFromIso(normalizeToIsoDateString(selectedRecord.date));
                    const fallbackDay =
                      dow >= 0
                        ? ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][dow]
                        : '';
                    const dayLabel = selectedRecord.dayName?.trim() || fallbackDay;
                    return dayLabel ? `${dayLabel}, ${selectedRecord.date}` : selectedRecord.date;
                  })()}
                </h4>
                <div className="flex items-center gap-2 mt-0.5">
                  <span
                    className={`text-xs font-semibold px-2.5 py-0.5 rounded-full ${
                      selectedRecord.status === 'Late' ||
                      selectedRecord.status === 'Half Day' ||
                      selectedRecord.status === 'Half Day Leave'
                        ? 'bg-orange-100 text-orange-700 border border-orange-200 font-bold'
                        : selectedRecord.status === 'Leave'
                        ? 'bg-yellow-100 text-yellow-800 border border-yellow-200 font-bold'
                        : selectedRecord.status === 'Absent'
                        ? 'bg-red-100 text-red-700 border border-red-200 font-bold'
                        : selectedRecord.status === 'Holiday'
                        ? 'bg-slate-100 text-slate-700 border border-slate-200'
                        : 'bg-[#EAF2FB] text-[#3D78C5] border border-blue-200 font-semibold'
                    }`}
                  >
                    Status: {selectedRecord.note?.includes('Upcoming') ? 'Upcoming' : selectedRecord.status}
                  </span>
                  {selectedRecord.location && (
                    <span className="text-xs text-[#667085] flex items-center gap-1">
                      <MapPin className="w-3 h-3 text-emerald-600" />
                      In: {selectedRecord.location}
                    </span>
                  )}
                  {selectedRecord.checkOutLocation && (
                    <span className="text-xs text-[#667085] flex items-center gap-1">
                      <MapPin className="w-3 h-3 text-amber-600" />
                      Out: {selectedRecord.checkOutLocation}
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 py-4">
              <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] font-medium text-[#667085] block">Check In Time</span>
                <span className="text-base font-bold font-mono text-[#172033] mt-0.5 block">
                  {selectedRecord.checkIn || '--:--'}
                </span>
              </div>

              <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] font-medium text-[#667085] block">Check Out Time</span>
                <span className="text-base font-bold font-mono text-[#172033] mt-0.5 block">
                  {selectedRecord.checkOut || '--:--'}
                </span>
              </div>

              <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] font-medium text-[#667085] block">Working Hours</span>
                <span className="text-base font-bold font-mono text-[#3D78C5] mt-0.5 block">
                  {selectedRecord.workingHours}
                </span>
              </div>

              <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                <span className="text-[11px] font-medium text-[#667085] block">Break Duration</span>
                <span className="text-base font-bold font-mono text-amber-600 mt-0.5 block">
                  {selectedRecord.breakDuration}
                </span>
              </div>
            </div>

            {selectedRecord.note && (
              <div className="p-3 rounded-2xl bg-[#FEF9C3]/50 border border-yellow-200 text-xs text-yellow-900 mb-4">
                <span className="font-bold">Log Notes:</span> {selectedRecord.note}
              </div>
            )}

            <div className="space-y-2 pt-2 border-t border-[#E4EAF1]">
              <button
                onClick={() => {
                  setRegTargetDate(selectedRecord.date);
                  setIsRegModalOpen(true);
                }}
                className="w-full py-2.5 px-4 rounded-xl bg-[#123B66] hover:bg-[#1b4b7d] text-white font-bold text-xs transition-colors flex items-center justify-center gap-2 shadow-soft-xs"
              >
                <FileCheck className="w-4 h-4 text-[#F5C542]" />
                <span>Apply Regularization for {selectedRecord.date}</span>
              </button>

              <button
                onClick={() => setSelectedRecord(null)}
                className="w-full py-2 rounded-xl border border-[#E4EAF1] bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB] hover:text-[#172033] font-semibold text-xs transition-colors"
              >
                Close Details
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Regularization Modal for Calendar Dates */}
      <RegularizationModal
        isOpen={isRegModalOpen}
        onClose={() => setIsRegModalOpen(false)}
        defaultDate={regTargetDate}
      />
    </div>
  );
};
