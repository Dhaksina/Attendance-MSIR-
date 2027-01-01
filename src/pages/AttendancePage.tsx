import React, { useState, useEffect, useMemo } from 'react';
import {
  Clock,
  Calendar,
  ShieldCheck,
  CheckCircle2,
  AlertCircle,
  Coffee,
  MapPin,
  CalendarCheck,
  SlidersHorizontal,
  ChevronRight,
  Plus,
  FileCheck,
} from 'lucide-react';
import { useAttendance } from '../context/AttendanceContext';
import { useAuth } from '../context/AuthContext';
import { getCompanyDateString, IST_TIMEZONE, normalizeToIsoDateString } from '../utils/dateUtils';
import { resolvePolicyForDate } from '../utils/attendanceStatusEngine';
import { formatMinutesToHoursText } from '../utils/monthlyAttendanceReport';
import { AttendanceCard } from '../components/attendance/AttendanceCard';
import { AttendanceCalendar } from '../components/attendance/AttendanceCalendar';
import { RegularizationModal } from '../components/attendance/RegularizationModal';
import { PageHeader, StatusBadge } from '../components/ui';

export const AttendancePage: React.FC = () => {
  const { user } = useAuth();
  const {
    isCheckedIn,
    isCheckedOut,
    checkInTime,
    checkOutTime,
    workingDuration,
    todayStatus,
    attendanceHistory = [],
    regularizationRequests = [],
    employees = [],
    getEmployeeTodayStatus,
    checkInLocation,
    checkOutLocation,
    attendanceCalendarPolicy,
    applicableShifts = [],
    hasNoValidShiftAssignment,
    selectedShiftId,
    setSelectedShiftId,
    todayShiftRecords = [],
    selectedShiftRecord,
    shiftAssignmentsError,
    totalBreakMinutes,
  } = useAttendance();

  const companyTz = attendanceCalendarPolicy?.timezone || IST_TIMEZONE;
  const todayCompanyIso = getCompanyDateString(companyTz);
  const effectiveShiftPolicy = useMemo(
    () => resolvePolicyForDate(attendanceCalendarPolicy, todayCompanyIso),
    [attendanceCalendarPolicy, todayCompanyIso]
  );
  const selectedShift = useMemo(
    () =>
      (Array.isArray(applicableShifts)
        ? applicableShifts.find((s) => s.shiftId === selectedShiftId)
        : undefined) ||
      (Array.isArray(applicableShifts) && applicableShifts.length === 1 ? applicableShifts[0] : null),
    [applicableShifts, selectedShiftId]
  );
  const formatHhmm12 = (hhmm: string) => {
    const [hStr, mStr] = String(hhmm || '').split(':');
    const h = Number(hStr);
    const m = Number(mStr ?? 0);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
    const suffix = h >= 12 ? 'PM' : 'AM';
    const hour12 = h % 12 === 0 ? 12 : h % 12;
    return `${String(hour12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${suffix}`;
  };
  const shiftStartLabel = formatHhmm12(selectedShift?.startTime || effectiveShiftPolicy.shiftStart);
  const shiftEndLabel = formatHhmm12(selectedShift?.endTime || effectiveShiftPolicy.shiftEnd);

  const empIdLower = (user?.employeeId || '').trim().toLowerCase();
  const todayRecord =
    selectedShiftRecord ||
    (applicableShifts.length <= 1
      ? attendanceHistory.find(
        (r) =>
          normalizeToIsoDateString(r.date) === todayCompanyIso &&
          r.recordKind !== 'multi_shift_rollup' &&
          (!empIdLower || (r.employeeId && r.employeeId.trim().toLowerCase() === empIdLower))
      )
      : undefined);
  const myRegularizations = regularizationRequests.filter(
    (r) => !empIdLower || (r.employeeId && r.employeeId.trim().toLowerCase() === empIdLower)
  );
  const myEmpRecord = employees.find(
    (e) => !empIdLower || (e.employeeId && e.employeeId.trim().toLowerCase() === empIdLower)
  );
  const effectiveTodayStatus =
    todayRecord?.status ||
    (isCheckedIn ? todayStatus : myEmpRecord ? getEmployeeTodayStatus(myEmpRecord).status : 'Not Marked');

  const [currentTime, setCurrentTime] = useState<string>('');
  const [currentDateFormatted, setCurrentDateFormatted] = useState<string>('');
  const [isRegModalOpen, setIsRegModalOpen] = useState(false);

  useEffect(() => {
    const updateTime = () => {
      const now = new Date();
      setCurrentTime(
        now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true })
      );
      setCurrentDateFormatted(
        now.toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
      );
    };
    updateTime();
    const interval = setInterval(updateTime, 1000);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="space-y-5 animate-fade-in pb-12">
      {/* Compact PageHeader */}
      <PageHeader
        title="Attendance"
        subtitle={`${currentDateFormatted}${currentTime ? ` · ${currentTime}` : ''} · ${checkInLocation?.city || user?.assignedGeofence || user?.workLocation || 'Assigned Work Location'
          }${isCheckedOut && checkOutLocation
            ? ` · Checked Out: ${checkOutLocation.city || 'Assigned Work Location'}`
            : ''
          }`}
        actions={
          <div className="flex items-center gap-2.5 flex-wrap">
            <StatusBadge
              label={todayStatus}
              tone={
                isCheckedOut
                  ? 'success'
                  : isCheckedIn
                    ? 'info'
                    : 'warning'
              }
            />
            <button
              type="button"
              onClick={() => setIsRegModalOpen(true)}
              className="min-h-[44px] px-4 py-2 rounded-[8px] font-semibold text-xs text-[#0F172A] bg-white hover:bg-[#F1F5F9] border border-[#CBD5E1] transition-colors inline-flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4 text-[#0F2D52]" />
              <span>Apply Regularization</span>
            </button>
          </div>
        }
      />

      {/* Primary Check In / Check Out Card */}
      <AttendanceCard />

      {/* Assigned Shifts Strip (Company Timezone) */}
      {(applicableShifts.length > 0 || hasNoValidShiftAssignment || shiftAssignmentsError) && (
        <div className="bg-white rounded-[12px] p-4 border border-[#E2E8F0] space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-bold uppercase tracking-wider text-[#0F172A]">
              Today&apos;s Assigned Shifts ({todayCompanyIso} · {companyTz})
            </span>
            {applicableShifts.length > 1 && !selectedShiftId && (
              <span className="text-[11px] font-bold text-[#B45309]">
                Select a shift to check in, take a break, or check out
              </span>
            )}
          </div>
          {shiftAssignmentsError && (
            <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              {shiftAssignmentsError}
            </p>
          )}
          {hasNoValidShiftAssignment ? (
            <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              No valid shift is assigned for today. Please contact your Company Admin.
            </p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {applicableShifts.map((s) => {
                const rec = todayShiftRecords.find((r) => r.shiftId === s.shiftId);
                const isSel = selectedShiftId === s.shiftId;
                return (
                  <button
                    key={s.shiftId}
                    type="button"
                    onClick={() => setSelectedShiftId(s.shiftId)}
                    className={`text-left p-3 rounded-xl border transition-colors ${isSel
                      ? 'bg-[#EFF6FF] border-[#1D4ED8]'
                      : 'bg-[#F8FAFC] border-[#E2E8F0] hover:bg-[#F1F5F9]'
                      }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-[#0F172A]">
                        {s.name} ({s.code})
                      </span>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-white border border-[#CBD5E1] text-[#334155]">
                        {rec?.checkOut ? 'Completed' : rec?.checkIn ? 'Checked In' : 'Pending'}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-[#475569] mt-1">
                      {s.startTime} – {s.endTime}{s.isOvernight ? ' (Overnight)' : ''} · Break: {s.breakPolicy.mode}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Detailed Status Breakdown Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <div className="bg-white p-4 rounded-[12px] border border-[#E2E8F0]">
          <span className="text-xs text-[#5B6B7F] font-medium block">Check In Time</span>
          <span className="text-lg font-bold tabular-nums text-[#0F172A] mt-1 block">
            {checkInTime || '--:--'}
          </span>
          <span className={`text-[11px] font-semibold mt-0.5 block ${!isCheckedIn
            ? 'text-[#5B6B7F]'
            : effectiveTodayStatus === 'Half Day Leave' || effectiveTodayStatus === 'Half Day' || effectiveTodayStatus === 'Late'
              ? 'text-[#92400E]'
              : 'text-[#047857]'
            }`}>
            {!isCheckedIn
              ? 'Not checked in'
              : effectiveTodayStatus === 'Half Day Leave' || effectiveTodayStatus === 'Half Day'
                ? 'Half Day (After grace cutoff)'
                : effectiveTodayStatus === 'Late'
                  ? 'Late Arrival'
                  : 'On Time'}
          </span>
        </div>

        <div className="bg-white p-4 rounded-[12px] border border-[#E2E8F0]">
          <span className="text-xs text-[#5B6B7F] font-medium block">Check Out Time</span>
          <span className="text-lg font-bold tabular-nums text-[#0F172A] mt-1 block">
            {checkOutTime || '--:--'}
          </span>
          <span className="text-[11px] text-[#5B6B7F] font-medium mt-0.5 block">
            Expected: {shiftEndLabel}
          </span>
        </div>

        <div className="bg-white p-4 rounded-[12px] border border-[#E2E8F0]">
          <span className="text-xs text-[#5B6B7F] font-medium block">Working Hours (Net / Gross)</span>
          <span className="text-lg font-bold tabular-nums text-[#0F2D52] mt-1 block">
            {isCheckedIn
              ? todayRecord?.netWorkedMinutes && todayRecord.netWorkedMinutes > 0
                ? formatMinutesToHoursText(todayRecord.netWorkedMinutes)
                : workingDuration
              : '0h 0m'}
          </span>
          <span className="text-[11px] text-[#5B6B7F] font-medium mt-0.5 block">
            {typeof todayRecord?.grossWorkedMinutes === 'number' && todayRecord.grossWorkedMinutes > 0
              ? `Gross: ${formatMinutesToHoursText(todayRecord.grossWorkedMinutes)}`
              : 'Minimum 8.0h requirement'}
          </span>
        </div>

        <div className="bg-white p-4 rounded-[12px] border border-[#E2E8F0]">
          <span className="text-xs text-[#5B6B7F] font-medium block">Break Duration</span>
          <span className="text-lg font-bold tabular-nums text-[#92400E] mt-1 block">
            {typeof todayRecord?.deductedBreakMinutes === 'number' && todayRecord.deductedBreakMinutes > 0
              ? `${todayRecord.deductedBreakMinutes}m deducted`
              : totalBreakMinutes > 0
                ? `${totalBreakMinutes}m`
                : todayRecord?.breakDuration && todayRecord.breakDuration !== '-'
                  ? todayRecord.breakDuration
                  : '0m'}
          </span>
          <span className="text-[11px] text-[#5B6B7F] font-medium mt-0.5 block">
            Shift: {shiftStartLabel} – {shiftEndLabel}
          </span>
        </div>

        <div className="bg-white p-4 rounded-[12px] border border-[#E2E8F0] col-span-2 sm:col-span-1">
          <span className="text-xs text-[#667085] font-medium block">Attendance Status</span>
          <span
            className={`text-lg font-extrabold mt-1 flex items-center gap-1.5 ${effectiveTodayStatus === 'Absent'
              ? 'text-red-600'
              : effectiveTodayStatus === 'Half Day Leave' || effectiveTodayStatus === 'Half Day' || effectiveTodayStatus === 'Late'
                ? 'text-orange-600'
                : isCheckedIn
                  ? 'text-emerald-600'
                  : 'text-[#667085]'
              }`}
          >
            <CheckCircle2 className="w-5 h-5" />
            <span>
              {isCheckedIn
                ? effectiveTodayStatus === 'Absent'
                  ? 'Absent'
                  : effectiveTodayStatus === 'Half Day Leave' || effectiveTodayStatus === 'Half Day'
                    ? 'Half Day Leave'
                    : effectiveTodayStatus === 'Late'
                      ? 'Late'
                      : 'Present'
                : 'Pending'}
            </span>
          </span>
          <span className="text-[11px] text-[#667085] font-medium mt-0.5 block">
            {checkInLocation ? 'GPS verified punch' : 'Awaiting punch'}
          </span>
        </div>
      </div>

      {/* Monthly Attendance Calendar */}
      <div>
        <AttendanceCalendar />
      </div>

      {/* Missed Attendance Regularization Requests Section */}
      <div className="bg-white rounded-3xl p-6 sm:p-7 border border-[#E4EAF1] shadow-soft-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#E4EAF1]/70">
          <div>
            <div className="flex items-center gap-2">
              <FileCheck className="w-5 h-5 text-[#3D78C5]" />
              <h3 className="font-bold text-[#172033] text-base sm:text-lg">
                My Attendance Regularization Requests
              </h3>
            </div>
            <p className="text-xs text-[#667085] mt-0.5">
              Attendance correction claims. <strong>Attendance is marked as Present only upon HR Admin approval.</strong>
            </p>
          </div>

          <button
            onClick={() => setIsRegModalOpen(true)}
            className="px-4 py-2 rounded-xl text-xs font-bold text-white bg-[#123B66] hover:bg-[#1b4b7d] transition-colors flex items-center gap-1.5 shadow-soft-xs self-start sm:self-auto"
          >
            <Plus className="w-4 h-4 text-[#F5C542]" />
            <span>Apply Regularization</span>
          </button>
        </div>

        <div className="space-y-3">
          {myRegularizations.length === 0 ? (
            <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs text-[#667085] text-center">
              No regularization requests submitted yet.
            </div>
          ) : (
            myRegularizations.slice(0, 3).map((item) => (
              <div
                key={item.id}
                className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex flex-col md:flex-row md:items-center justify-between gap-4"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-extrabold text-[#172033] flex items-center gap-1">
                      <Calendar className="w-3.5 h-3.5 text-[#3D78C5]" />
                      Missed Date: {item.date}
                    </span>
                    <span className="text-xs text-[#667085] font-mono">({item.punchType})</span>
                    <span className="text-[10px] font-bold px-2 py-0.2 rounded-md bg-[#EAF2FB] text-[#3D78C5]">
                      {item.category}
                    </span>
                  </div>
                  <p className="text-xs text-[#667085] line-clamp-1">{item.reason}</p>
                  <div className="flex items-center gap-3 text-[11px] text-[#667085] pt-1">
                    <span>Requested: <strong className="font-mono text-[#172033]">{item.requestedCheckIn} - {item.requestedCheckOut}</strong></span>
                    <span>•</span>
                    <span>Applied: {item.appliedDate}</span>
                  </div>
                </div>

                <div className="flex items-center gap-2 flex-shrink-0">
                  <span
                    className={`text-xs font-bold px-3 py-1 rounded-full flex items-center gap-1.5 ${item.status === 'Approved'
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      : item.status === 'Pending'
                        ? 'bg-amber-50 text-amber-700 border border-amber-200'
                        : 'bg-red-50 text-red-600 border border-red-200'
                      }`}
                  >
                    {item.status === 'Approved' ? (
                      <CheckCircle2 className="w-3.5 h-3.5" />
                    ) : item.status === 'Pending' ? (
                      <Clock className="w-3.5 h-3.5" />
                    ) : (
                      <AlertCircle className="w-3.5 h-3.5" />
                    )}
                    <span>{item.status === 'Pending' ? 'Pending Admin Approval' : item.status}</span>
                  </span>
                </div>
              </div>
            )))}
        </div>
      </div>

      {/* Regularization Modal */}
      <RegularizationModal
        isOpen={isRegModalOpen}
        onClose={() => setIsRegModalOpen(false)}
        defaultDate={todayCompanyIso}
      />
    </div>
  );
};
