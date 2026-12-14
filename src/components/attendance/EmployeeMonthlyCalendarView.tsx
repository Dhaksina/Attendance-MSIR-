import React, { useMemo, useState } from 'react';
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
} from 'lucide-react';
import { EmployeeDirectoryItem } from '../../types';
import { useAttendance } from '../../context/AttendanceContext';
import {
  CalendarDayCell,
  CalendarDisplayStatus,
  computeEmployeeMonthCalendar,
} from '../../utils/employeeCalendarData';
import { getIstNow } from '../../utils/dateUtils';

interface EmployeeMonthlyCalendarViewProps {
  employee: EmployeeDirectoryItem;
  onBack: () => void;
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

const getCardStyle = (status: CalendarDisplayStatus): string => {
  switch (status) {
    case 'Present':
      return 'bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100/80';
    case 'Absent':
      return 'bg-[#F43F3F] text-white hover:bg-red-600 shadow-soft-xs';
    case 'Half Day Leave':
      return 'bg-[#F97316] text-white hover:bg-orange-600 shadow-soft-xs';
    case 'Leave':
      return 'bg-[#F5C542] text-[#172033] hover:bg-[#e5b532] shadow-soft-xs';
    case 'Weekend':
      return 'bg-[#EAF2FB] text-[#3D78C5] border border-[#CBE0F7] hover:bg-blue-100/70';
    case 'Holiday':
    case 'Upcoming':
    default:
      return 'bg-[#E2E8F0]/75 text-[#334155] border border-slate-300/60 hover:bg-[#E2E8F0]';
  }
};

export const EmployeeMonthlyCalendarView: React.FC<EmployeeMonthlyCalendarViewProps> = ({
  employee,
  onBack,
}) => {
  const { attendanceHistory, leaveRequests, regularizationRequests, attendanceCalendarPolicy } = useAttendance();

  const [today] = useState(() => getIstNow());
  const [selectedYear, setSelectedYear] = useState(() => today.getFullYear());
  const [selectedMonth, setSelectedMonth] = useState(() => today.getMonth());
  const [inspectedDay, setInspectedDay] = useState<CalendarDayCell | null>(null);

  const summary = useMemo(
    () =>
      computeEmployeeMonthCalendar(
        employee,
        selectedYear,
        selectedMonth,
        attendanceHistory,
        leaveRequests,
        regularizationRequests,
        today,
        attendanceCalendarPolicy
      ),
    [employee, selectedYear, selectedMonth, attendanceHistory, leaveRequests, regularizationRequests, today, attendanceCalendarPolicy]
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

  const years = [today.getFullYear() - 1, today.getFullYear(), today.getFullYear() + 1, today.getFullYear() + 2];

  return (
    <div className="space-y-5 animate-fade-in">
      {/* Header Bar with Employee Details, Back Button & Month/Year Controls */}
      <div className="bg-white rounded-3xl p-5 sm:p-6 border border-[#E4EAF1] shadow-soft-xs flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start sm:items-center gap-3.5">
          <button
            type="button"
            onClick={onBack}
            className="px-3.5 py-2.5 rounded-xl bg-[#F8FAFC] hover:bg-[#EAF2FB] border border-[#E4EAF1] text-xs font-extrabold text-[#123B66] flex items-center gap-1.5 transition-colors shrink-0"
          >
            <ArrowLeft className="w-4 h-4 text-[#3D78C5]" />
            <span>Back to Team List</span>
          </button>

          <img
            src={employee.avatarUrl}
            alt={employee.fullName}
            className="w-11 h-11 rounded-2xl object-cover border border-[#E4EAF1] shrink-0"
          />

          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-lg sm:text-xl font-black text-[#172033] truncate">
                {employee.fullName}
              </h3>
              <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded-full bg-[#EAF2FB] text-[#123B66] border border-[#CBE0F7]">
                {employee.employeeId}
              </span>
            </div>
            <p className="text-xs text-[#667085] truncate">
              {employee.designation} • {employee.department}
            </p>
          </div>
        </div>

        {/* Month/Year Selector & Arrows */}
        <div className="flex flex-wrap items-center gap-2 self-start lg:self-auto">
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
        </div>
      </div>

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
          <span className="text-[11px] text-[#667085]">Scheduled Mon–Fri</span>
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
          <span className="text-[11px] text-orange-700">Late &gt; 09:10 AM / Perm</span>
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

      {/* Calendar Card Container (Matching Reference Layout) */}
      <div className="bg-white rounded-3xl p-5 sm:p-7 border border-[#E4EAF1] shadow-soft-xs space-y-5">
        {/* Title & Legend */}
        <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[#E4EAF1]/70">
          <div className="flex items-center gap-2.5">
            <CalendarIcon className="w-5 h-5 text-[#3D78C5]" />
            <h4 className="font-extrabold text-[#172033] text-base sm:text-lg">
              {MONTH_NAMES[selectedMonth]} {selectedYear}
            </h4>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-[11px] font-semibold text-[#172033]">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-emerald-50 border border-emerald-400" />
              Present
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#F43F3F]" />
              Absent
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#F97316]" />
              Half Day Leave
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#EAF2FB] border border-[#3D78C5]" />
              Weekend
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full bg-[#E2E8F0] border border-slate-400" />
              Holiday / Upcoming
            </span>
          </div>
        </div>

        {/* 7-Column Weekday Headers */}
        <div className="grid grid-cols-7 gap-2 sm:gap-3 text-center">
          {WEEKDAYS.map((day) => (
            <div
              key={day}
              className="text-[11px] sm:text-xs font-bold text-[#667085] uppercase tracking-wider pb-1"
            >
              {day}
            </div>
          ))}
        </div>

        {/* 7-Column Date Card Grid */}
        <div className="grid grid-cols-7 gap-2 sm:gap-3">
          {Array.from({ length: summary.firstDayOfWeek }).map((_, idx) => (
            <div
              key={`blank-${idx}`}
              className="h-16 sm:h-24 rounded-2xl bg-[#F8FAFC]/60 border border-transparent"
            />
          ))}

          {summary.cells.map((cell) => (
            <button
              key={cell.day}
              type="button"
              onClick={() => setInspectedDay(cell)}
              style={{ borderRadius: '16px' }}
              className={`h-16 sm:h-24 p-2 sm:p-3 flex flex-col justify-between text-left transition-all duration-150 cursor-pointer relative ${getCardStyle(
                cell.status
              )} ${cell.isToday ? 'ring-2 ring-[#123B66] ring-offset-2' : ''}`}
            >
              {/* Top Row: Date number top-left + TODAY pill top-right */}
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

              {/* Bottom-Left Status & Optional Sub-label */}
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

      {/* Day Detail Modal on Click */}
      {inspectedDay && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white rounded-3xl p-6 max-w-md w-full border border-[#E4EAF1] shadow-soft-xl relative space-y-4">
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
      )}
    </div>
  );
};
