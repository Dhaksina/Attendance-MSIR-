import {
  CompOffCredit,
  LeaveRequest,
  RegularizationRequest,
} from '../types/index.js';
import {
  getCompanyNowParts,
  normalizeToIsoDateString,
  parseIsoDateParts,
} from './dateUtils.js';

export type CanonicalAttendanceStatus =
  | 'Present'
  | 'Half Day'
  | 'Incomplete'
  | 'Absent'
  | 'Not Marked'
  | 'Leave'
  | 'Weekly Off'
  | 'Weekly Off – Pending Approval'
  | 'Weekly Off – Approved'
  | 'Weekly Off – Rejected'
  | 'Holiday'
  | 'Regularization Pending'
  | 'Upcoming'
  | 'Not Applicable';

export interface AttendancePolicyVersion {
  versionId: string;
  effectiveFrom: string; // YYYY-MM-DD
  shiftStart: string;
  shiftEnd: string;
  gracePeriodMinutes: number;
  absenceProcessingDelayMinutes: number;
  attendanceGoLiveDate?: string | null;
  attendanceCycleStartDay?: number;
  timezone?: string;
  weeklyOffDays: number[];
  holidays: Array<{ date: string; name: string; type?: string }>;
  isRetroactive?: boolean;
  retroactiveConfirmed?: boolean;
  changeReason?: string;
  createdAt?: string;
  createdBy?: string;
}

export interface AttendanceShiftPolicy {
  shiftStart: string;
  shiftEnd: string;
  gracePeriodMinutes: number;
  absenceProcessingDelayMinutes: number;
  attendanceGoLiveDate?: string | null;
  attendanceCycleStartDay?: number;
  timezone?: string;
  weeklyOffDays: number[];
  holidays: Array<{ date: string; name: string; type?: string }>;
  policyVersions?: AttendancePolicyVersion[];
}

export function resolvePolicyForDate(
  basePolicy: Partial<AttendanceShiftPolicy> | null | undefined,
  dateStr: string
): AttendanceShiftPolicy {
  const versions = Array.isArray(basePolicy?.policyVersions) ? basePolicy!.policyVersions : [];
  let matched: AttendancePolicyVersion | null = null;
  if (versions.length > 0 && dateStr) {
    const sorted = [...versions].sort(
      (a, b) =>
        String(a.effectiveFrom || '').localeCompare(String(b.effectiveFrom || '')) ||
        String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
    );
    for (const v of sorted) {
      if (v.effectiveFrom && v.effectiveFrom <= dateStr) {
        matched = v;
      }
    }
  }

  return {
    shiftStart: matched?.shiftStart ?? basePolicy?.shiftStart ?? DEFAULT_ATTENDANCE_SHIFT_POLICY.shiftStart,
    shiftEnd: matched?.shiftEnd ?? basePolicy?.shiftEnd ?? DEFAULT_ATTENDANCE_SHIFT_POLICY.shiftEnd,
    gracePeriodMinutes:
      matched?.gracePeriodMinutes ??
      basePolicy?.gracePeriodMinutes ??
      DEFAULT_ATTENDANCE_SHIFT_POLICY.gracePeriodMinutes,
    absenceProcessingDelayMinutes:
      matched?.absenceProcessingDelayMinutes ??
      basePolicy?.absenceProcessingDelayMinutes ??
      DEFAULT_ATTENDANCE_SHIFT_POLICY.absenceProcessingDelayMinutes,
    attendanceGoLiveDate:
      matched !== null
        ? (matched.attendanceGoLiveDate ?? null)
        : (basePolicy?.attendanceGoLiveDate ?? null),
    attendanceCycleStartDay:
      matched?.attendanceCycleStartDay ??
      basePolicy?.attendanceCycleStartDay ??
      1,
    timezone: matched?.timezone ?? basePolicy?.timezone ?? DEFAULT_ATTENDANCE_SHIFT_POLICY.timezone,
    weeklyOffDays:
      matched?.weeklyOffDays ?? basePolicy?.weeklyOffDays ?? DEFAULT_ATTENDANCE_SHIFT_POLICY.weeklyOffDays,
    holidays: matched?.holidays ?? basePolicy?.holidays ?? DEFAULT_ATTENDANCE_SHIFT_POLICY.holidays,
  };
}

export const DEFAULT_ATTENDANCE_SHIFT_POLICY: AttendanceShiftPolicy = {
  shiftStart: '09:00',
  shiftEnd: '17:30',
  gracePeriodMinutes: 10,
  absenceProcessingDelayMinutes: 30,
  attendanceGoLiveDate: null,
  timezone: 'Asia/Kolkata',
  weeklyOffDays: [0],
  holidays: [],
};

export function parseHhMmToMinutes(value?: string | null): number | null {
  const m = String(value || '').trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function formatMinutesTo12hClock(totalMinutes: number): string {
  const clamped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const h24 = Math.floor(clamped / 60);
  const m = clamped % 60;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 || 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`;
}

export function getGraceCutoffMinutes(policy?: Partial<AttendanceShiftPolicy> | null): number {
  const startMins = parseHhMmToMinutes(policy?.shiftStart) ?? 9 * 60;
  const grace =
    typeof policy?.gracePeriodMinutes === 'number' && Number.isFinite(policy.gracePeriodMinutes)
      ? Math.max(0, Math.round(policy.gracePeriodMinutes))
      : 10;
  return startMins + grace;
}

export function getAbsenceCutoffMinutes(policy?: Partial<AttendanceShiftPolicy> | null): number {
  const endMins = parseHhMmToMinutes(policy?.shiftEnd) ?? 17 * 60 + 30;
  const delay =
    typeof policy?.absenceProcessingDelayMinutes === 'number' &&
    Number.isFinite(policy.absenceProcessingDelayMinutes)
      ? Math.max(0, Math.round(policy.absenceProcessingDelayMinutes))
      : 30;
  return Math.min(24 * 60 - 1, endMins + delay);
}

export function formatLateCutoffLabel(policy?: Partial<AttendanceShiftPolicy> | null): string {
  return formatMinutesTo12hClock(getGraceCutoffMinutes(policy));
}

export function parseClockTimeToMinutes(timeStr?: string | null): number | null {
  if (!timeStr) return null;
  const trimmed = timeStr.trim();
  const match = trimmed.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!match) return null;
  let hours = parseInt(match[1], 10);
  const mins = parseInt(match[2], 10);
  const meridiem = match[3]?.toUpperCase();
  if (meridiem === 'PM' && hours !== 12) hours += 12;
  if (meridiem === 'AM' && hours === 12) hours = 0;
  return hours * 60 + mins;
}

export function computeWorkedMinutesFromPunches(
  checkIn?: string | null,
  checkOut?: string | null,
  storedWorkingMinutes?: number
): number {
  if (typeof storedWorkingMinutes === 'number' && storedWorkingMinutes > 0) {
    return storedWorkingMinutes;
  }
  const inMin = parseClockTimeToMinutes(checkIn);
  const outMin = parseClockTimeToMinutes(checkOut);
  if (inMin !== null && outMin !== null && outMin > inMin) {
    return outMin - inMin;
  }
  return 0;
}

export function isUnpaidLeaveTypeName(leaveType?: string): boolean {
  const lower = (leaveType || '').toLowerCase();
  return (
    lower.includes('unpaid') ||
    lower.includes('lop') ||
    lower.includes('loss of pay')
  );
}

export function isHalfDayLeaveRecord(leave?: LeaveRequest | null): boolean {
  if (!leave) return false;
  return (
    leave.leaveType.toLowerCase().includes('half day') ||
    Number(leave.days) === 0.5
  );
}

export function isPermissionRecord(leave?: LeaveRequest | null): boolean {
  if (!leave) return false;
  return (
    leave.category === 'Permission' ||
    leave.leaveType.toLowerCase().includes('permission')
  );
}

export interface AttendanceStatusEmployeeInput {
  employeeId: string;
  joiningDate?: string | null;
  relievingDate?: string | null;
  todayDate?: string | null;
  todayStatus?: string | null;
  todayCheckIn?: string | null;
  todayCheckOut?: string | null;
  todayLocation?: string | null;
  todayMapsUrl?: string | null;
}

export interface AttendanceStatusRecordInput {
  id?: string;
  employeeId?: string;
  dayName?: string;
  date?: string | null;
  status?: string | null;
  checkIn?: string | null;
  checkOut?: string | null;
  checkInTime?: string | null;
  checkOutTime?: string | null;
  workingMinutes?: number | null;
  workingHours?: string | null;
  breakDuration?: string | null;
  location?: string | null;
  mapsUrl?: string | null;
  note?: string | null;
}

export interface ResolveDailyStatusInput {
  employee: AttendanceStatusEmployeeInput;
  dateStr: string;
  nowIst?: { dateStr: string; minutesSinceMidnight: number };
  policy?: Partial<AttendanceShiftPolicy> | null;
  attendanceRecord?: AttendanceStatusRecordInput | null;
  leavesForDate?: LeaveRequest[];
  regularizationsForDate?: RegularizationRequest[];
  compOffCredit?: CompOffCredit | null;
  compOffCreditsForDate?: CompOffCredit[];
}

export interface ResolvedDailyStatusResult {
  status: CanonicalAttendanceStatus;
  weeklyOffApprovalStatus?: 'Pending' | 'Approved' | 'Rejected';
  checkIn: string | null;
  checkOut: string | null;
  workingMinutes: number;
  isLate: boolean;
  isHalfDay: boolean;
  isWorkedOffDay: boolean;
  isWeekend: boolean;
  isHoliday: boolean;
  isRegularized: boolean;
  isRegularizationPending: boolean;
  isPaidDay: boolean;
  isBeforeCutoff: boolean;
  isOutOfEmployment: boolean;
  isFuture: boolean;
  leaveType?: string;
  holidayName?: string;
  hasPermission: boolean;
  notes: string;
}

/**
 * Single authoritative daily attendance status evaluator across dashboards, calendars, and monthly reports.
 */
export function resolveDailyAttendanceStatus(
  input: ResolveDailyStatusInput
): ResolvedDailyStatusResult {
  const {
    employee,
    dateStr,
    nowIst: providedNowIst,
    policy: rawPolicy,
    attendanceRecord,
    leavesForDate = [],
    regularizationsForDate = [],
  } = input;
  const policy = resolvePolicyForDate(rawPolicy, dateStr);
  const nowIst = providedNowIst ?? getCompanyNowParts(policy.timezone);

  const weeklyOffSet = new Set<number>(
    Array.isArray(policy?.weeklyOffDays) && policy!.weeklyOffDays.length > 0
      ? policy!.weeklyOffDays
      : DEFAULT_ATTENDANCE_SHIFT_POLICY.weeklyOffDays
  );
  const holidaysList = Array.isArray(policy?.holidays) ? policy!.holidays : [];
  const holidayObj = holidaysList.find((h) => h.date === dateStr);
  const parsedDate = parseIsoDateParts(dateStr);
  const weekday = parsedDate ? new Date(Date.UTC(parsedDate.year, parsedDate.month0, parsedDate.day)).getUTCDay() : -1;
  const isWeekend = weekday >= 0 && weeklyOffSet.has(weekday);
  const isHoliday = Boolean(holidayObj);

  const joiningIso = normalizeToIsoDateString(employee.joiningDate);
  const relievingIso = normalizeToIsoDateString(employee.relievingDate);
  const goLiveIso = normalizeToIsoDateString(policy?.attendanceGoLiveDate);

  const isBeforeJoining = Boolean(joiningIso && dateStr < joiningIso);
  const isAfterRelieving = Boolean(relievingIso && dateStr > relievingIso);
  const isBeforeGoLive = Boolean(goLiveIso && dateStr < goLiveIso);
  const isOutOfEmployment = isBeforeJoining || isAfterRelieving;
  const isFuture = dateStr > nowIst.dateStr;

  const absenceCutoffMinutes = getAbsenceCutoffMinutes(policy);
  const graceCutoffMinutes = getGraceCutoffMinutes(policy);
  const isToday = dateStr === nowIst.dateStr;
  const nowMinutes = 'minutesSinceMidnight' in nowIst
    ? nowIst.minutesSinceMidnight
    : nowIst.hour * 60 + nowIst.minute;
  const isBeforeCutoff = isToday && nowMinutes < absenceCutoffMinutes;
  const lateCutoffLabel = formatMinutesTo12hClock(graceCutoffMinutes);

  const approvedFullLeave = leavesForDate.find(
    (l) => l.status === 'Approved' && !isPermissionRecord(l) && !isHalfDayLeaveRecord(l)
  );
  const approvedHalfLeave = leavesForDate.find(
    (l) => l.status === 'Approved' && isHalfDayLeaveRecord(l)
  );
  const approvedPermission = leavesForDate.find(
    (l) => l.status === 'Approved' && isPermissionRecord(l)
  );
  const pendingLeave = leavesForDate.find(
    (l) => l.status === 'Pending' && !isPermissionRecord(l)
  );

  const approvedReg = regularizationsForDate.find((r) => r.status === 'Approved');
  const pendingReg = regularizationsForDate.find((r) => r.status === 'Pending');

  // Synthesize today's punch from employee summary only if historical record is absent and todayDate matches
  let effectiveAtt: AttendanceStatusRecordInput | null | undefined = attendanceRecord;
  if (
    !effectiveAtt &&
    isToday &&
    normalizeToIsoDateString(employee.todayDate) === nowIst.dateStr &&
    employee.todayStatus &&
    employee.todayStatus !== 'Not Checked In' &&
    employee.todayStatus !== 'Pending'
  ) {
    effectiveAtt = {
      id: `${employee.employeeId}_${nowIst.dateStr}`,
      employeeId: employee.employeeId,
      date: nowIst.dateStr,
      dayName: '',
      checkIn: employee.todayCheckIn || null,
      checkOut: employee.todayCheckOut || null,
      status: employee.todayStatus,
      workingMinutes: computeWorkedMinutesFromPunches(employee.todayCheckIn, employee.todayCheckOut),
      workingHours: '-',
      breakDuration: '-',
    };
  }

  // 1. Out-of-employment or pre-Go-Live boundaries
  if (isOutOfEmployment || isBeforeGoLive) {
    return {
      status: 'Not Applicable',
      checkIn: null,
      checkOut: null,
      workingMinutes: 0,
      isLate: false,
      isHalfDay: false,
      isWorkedOffDay: false,
      isWeekend,
      isHoliday,
      isRegularized: false,
      isRegularizationPending: false,
      isPaidDay: false,
      isBeforeCutoff: false,
      isOutOfEmployment,
      isFuture,
      hasPermission: false,
      notes: isBeforeGoLive
        ? `Before company Attendance Go-Live Date (${goLiveIso})`
        : isBeforeJoining
          ? `Before joining date (${joiningIso})`
          : `After relieving date (${relievingIso})`,
    };
  }

  // 2. Future date
  if (isFuture) {
    if (approvedFullLeave) {
      return {
        status: 'Leave',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        isLate: false,
        isHalfDay: false,
        isWorkedOffDay: false,
        isWeekend,
        isHoliday,
        isRegularized: false,
        isRegularizationPending: false,
        isPaidDay: !isUnpaidLeaveTypeName(approvedFullLeave.leaveType),
        isBeforeCutoff: false,
        isOutOfEmployment: false,
        isFuture: true,
        leaveType: approvedFullLeave.leaveType,
        holidayName: holidayObj?.name,
        hasPermission: Boolean(approvedPermission),
        notes: `Upcoming Approved Leave (${approvedFullLeave.leaveType})`,
      };
    }
    if (isHoliday) {
      return {
        status: 'Holiday',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        isLate: false,
        isHalfDay: false,
        isWorkedOffDay: false,
        isWeekend,
        isHoliday: true,
        isRegularized: false,
        isRegularizationPending: false,
        isPaidDay: true,
        isBeforeCutoff: false,
        isOutOfEmployment: false,
        isFuture: true,
        holidayName: holidayObj?.name,
        hasPermission: false,
        notes: holidayObj?.name || 'Public Holiday',
      };
    }
    if (isWeekend) {
      return {
        status: 'Weekly Off',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        isLate: false,
        isHalfDay: false,
        isWorkedOffDay: false,
        isWeekend: true,
        isHoliday: false,
        isRegularized: false,
        isRegularizationPending: false,
        isPaidDay: true,
        isBeforeCutoff: false,
        isOutOfEmployment: false,
        isFuture: true,
        hasPermission: false,
        notes: 'Weekly Off',
      };
    }
    return {
      status: 'Upcoming',
      checkIn: null,
      checkOut: null,
      workingMinutes: 0,
      isLate: false,
      isHalfDay: false,
      isWorkedOffDay: false,
      isWeekend: false,
      isHoliday: false,
      isRegularized: false,
      isRegularizationPending: false,
      isPaidDay: false,
      isBeforeCutoff: false,
      isOutOfEmployment: false,
      isFuture: true,
      hasPermission: false,
      notes: 'Upcoming working day',
    };
  }

  // 3. Holiday or Weekly Off (never Absent; weekly-off work requires Manager approval)
  if (isHoliday || isWeekend) {
    const workedOffPunch =
      effectiveAtt &&
      effectiveAtt.status !== 'Absent' &&
      effectiveAtt.status !== 'Leave' &&
      (Boolean(effectiveAtt.checkIn) || Number(effectiveAtt.workingMinutes || 0) > 0);

    if (workedOffPunch || approvedReg) {
      const checkIn = effectiveAtt?.checkIn || approvedReg?.requestedCheckIn || null;
      const checkOut = effectiveAtt?.checkOut || approvedReg?.requestedCheckOut || null;
      const workingMinutes = computeWorkedMinutesFromPunches(
        checkIn,
        checkOut,
        effectiveAtt?.workingMinutes ?? undefined
      );

      if (isHoliday) {
        return {
          status: 'Present',
          checkIn,
          checkOut,
          workingMinutes,
          isLate: false,
          isHalfDay: false,
          isWorkedOffDay: true,
          isWeekend,
          isHoliday,
          isRegularized: Boolean(approvedReg),
          isRegularizationPending: false,
          isPaidDay: true,
          isBeforeCutoff,
          isOutOfEmployment: false,
          isFuture: false,
          holidayName: holidayObj?.name,
          hasPermission: Boolean(approvedPermission),
          notes: `Worked on Holiday (${holidayObj?.name || 'Public Holiday'})`,
        };
      }

      const matchingCredits = [
        ...(input.compOffCredit ? [input.compOffCredit] : []),
        ...(input.compOffCreditsForDate || []),
      ];
      const weeklyOffApprovalStatus: 'Approved' | 'Rejected' | 'Pending' = matchingCredits.some(
        (c) =>
          c.status === 'Available' ||
          c.status === 'Used' ||
          c.status === 'Paid' ||
          c.status === 'Expired'
      )
        ? 'Approved'
        : matchingCredits.some((c) => c.status === 'Rejected')
          ? 'Rejected'
          : 'Pending';

      const status: CanonicalAttendanceStatus =
        weeklyOffApprovalStatus === 'Approved'
          ? 'Weekly Off – Approved'
          : weeklyOffApprovalStatus === 'Rejected'
            ? 'Weekly Off – Rejected'
            : 'Weekly Off – Pending Approval';

      return {
        status,
        weeklyOffApprovalStatus,
        checkIn,
        checkOut,
        workingMinutes,
        isLate: false,
        isHalfDay: false,
        isWorkedOffDay: weeklyOffApprovalStatus === 'Approved',
        isWeekend,
        isHoliday: false,
        isRegularized: Boolean(approvedReg),
        isRegularizationPending: false,
        isPaidDay: true,
        isBeforeCutoff,
        isOutOfEmployment: false,
        isFuture: false,
        holidayName: holidayObj?.name,
        hasPermission: Boolean(approvedPermission),
        notes:
          weeklyOffApprovalStatus === 'Approved'
            ? 'Weekly Off – Approved (1 Comp Off Credit)'
            : weeklyOffApprovalStatus === 'Rejected'
              ? 'Weekly Off – Rejected (No Comp Off / No Extra Pay)'
              : 'Weekly Off – Pending Approval',
      };
    }

    return {
      status: isHoliday ? 'Holiday' : 'Weekly Off',
      checkIn: null,
      checkOut: null,
      workingMinutes: 0,
      isLate: false,
      isHalfDay: false,
      isWorkedOffDay: false,
      isWeekend,
      isHoliday,
      isRegularized: false,
      isRegularizationPending: false,
      isPaidDay: true,
      isBeforeCutoff,
      isOutOfEmployment: false,
      isFuture: false,
      holidayName: holidayObj?.name,
      hasPermission: false,
      notes: isHoliday ? holidayObj?.name || 'Public Holiday' : 'Weekly Off',
    };
  }

  // 4. Approved Full-Day Leave (without punch or approved regularization)
  if (approvedFullLeave && !effectiveAtt && !approvedReg) {
    const unpaid = isUnpaidLeaveTypeName(approvedFullLeave.leaveType);
    return {
      status: 'Leave',
      checkIn: null,
      checkOut: null,
      workingMinutes: 0,
      isLate: false,
      isHalfDay: false,
      isWorkedOffDay: false,
      isWeekend: false,
      isHoliday: false,
      isRegularized: false,
      isRegularizationPending: false,
      isPaidDay: !unpaid,
      isBeforeCutoff,
      isOutOfEmployment: false,
      isFuture: false,
      leaveType: approvedFullLeave.leaveType,
      hasPermission: Boolean(approvedPermission),
      notes: unpaid
        ? `Approved Unpaid Leave (${approvedFullLeave.leaveType})`
        : `Approved Leave (${approvedFullLeave.leaveType})`,
    };
  }

  // 5. Actual Punch or Approved Regularization
  if (effectiveAtt || approvedReg) {
    const rawStatus = effectiveAtt?.status || 'Present';
    if (rawStatus === 'Absent' && !approvedReg) {
      if (pendingReg) {
        return {
          status: 'Regularization Pending',
          checkIn: effectiveAtt?.checkIn || null,
          checkOut: effectiveAtt?.checkOut || null,
          workingMinutes: 0,
          isLate: false,
          isHalfDay: false,
          isWorkedOffDay: false,
          isWeekend: false,
          isHoliday: false,
          isRegularized: false,
          isRegularizationPending: true,
          isPaidDay: false,
          isBeforeCutoff,
          isOutOfEmployment: false,
          isFuture: false,
          hasPermission: Boolean(approvedPermission),
          notes: `Regularization Pending (${pendingReg.reason})`,
        };
      }
      return {
        status: 'Absent',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        isLate: false,
        isHalfDay: false,
        isWorkedOffDay: false,
        isWeekend: false,
        isHoliday: false,
        isRegularized: false,
        isRegularizationPending: false,
        isPaidDay: false,
        isBeforeCutoff,
        isOutOfEmployment: false,
        isFuture: false,
        hasPermission: Boolean(approvedPermission),
        notes: 'Marked Absent in attendance record',
      };
    }

    if (rawStatus === 'Leave' && !approvedReg) {
      return {
        status: 'Leave',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        isLate: false,
        isHalfDay: false,
        isWorkedOffDay: false,
        isWeekend: false,
        isHoliday: false,
        isRegularized: false,
        isRegularizationPending: false,
        isPaidDay: true,
        isBeforeCutoff,
        isOutOfEmployment: false,
        isFuture: false,
        hasPermission: Boolean(approvedPermission),
        notes: 'On Approved Leave',
      };
    }

    const checkIn = effectiveAtt?.checkIn || effectiveAtt?.checkInTime || approvedReg?.requestedCheckIn || null;
    const checkOut = effectiveAtt?.checkOut || effectiveAtt?.checkOutTime || approvedReg?.requestedCheckOut || null;
    const hasCheckIn = Boolean(checkIn && String(checkIn).trim());
    const hasCheckOut = Boolean(checkOut && String(checkOut).trim());

    // Both punches missing without an approved regularization -> never Present just because a doc exists
    if (!hasCheckIn && !hasCheckOut && !approvedReg) {
      if (pendingReg) {
        return {
          status: 'Regularization Pending',
          checkIn: null,
          checkOut: null,
          workingMinutes: 0,
          isLate: false,
          isHalfDay: false,
          isWorkedOffDay: false,
          isWeekend: false,
          isHoliday: false,
          isRegularized: false,
          isRegularizationPending: true,
          isPaidDay: false,
          isBeforeCutoff,
          isOutOfEmployment: false,
          isFuture: false,
          hasPermission: Boolean(approvedPermission),
          notes: `Regularization Pending (${pendingReg.reason})`,
        };
      }
      if (approvedHalfLeave) {
        const unpaid = isUnpaidLeaveTypeName(approvedHalfLeave.leaveType);
        return {
          status: 'Half Day',
          checkIn: null,
          checkOut: null,
          workingMinutes: 0,
          isLate: false,
          isHalfDay: true,
          isWorkedOffDay: false,
          isWeekend: false,
          isHoliday: false,
          isRegularized: false,
          isRegularizationPending: false,
          isPaidDay: !unpaid,
          isBeforeCutoff,
          isOutOfEmployment: false,
          isFuture: false,
          leaveType: approvedHalfLeave.leaveType,
          hasPermission: Boolean(approvedPermission),
          notes: unpaid
            ? 'Approved Unpaid Half Day Leave (No punch for other half)'
            : 'Approved Paid Half Day Leave (No punch for other half)',
        };
      }
      if (isBeforeCutoff) {
        return {
          status: 'Not Marked',
          checkIn: null,
          checkOut: null,
          workingMinutes: 0,
          isLate: false,
          isHalfDay: false,
          isWorkedOffDay: false,
          isWeekend: false,
          isHoliday: false,
          isRegularized: false,
          isRegularizationPending: false,
          isPaidDay: false,
          isBeforeCutoff: true,
          isOutOfEmployment: false,
          isFuture: false,
          hasPermission: Boolean(approvedPermission),
          notes: pendingLeave
            ? `Not Marked (Pending Leave: ${pendingLeave.leaveType})`
            : `Not Marked (Cutoff: ${formatMinutesTo12hClock(absenceCutoffMinutes)})`,
        };
      }
      return {
        status: 'Absent',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        isLate: false,
        isHalfDay: false,
        isWorkedOffDay: false,
        isWeekend: false,
        isHoliday: false,
        isRegularized: false,
        isRegularizationPending: false,
        isPaidDay: false,
        isBeforeCutoff: false,
        isOutOfEmployment: false,
        isFuture: false,
        hasPermission: Boolean(approvedPermission),
        notes: 'Absent - No valid punch recorded',
      };
    }

    // Partial punch or explicit Incomplete status without an approved regularization:
    // - Check-out only (missing check-in) is always Incomplete (even on today)
    // - Check-in only on a past day (not today's active in-progress shift) is Incomplete
    // - Explicit rawStatus === 'Incomplete' without both valid punches is Incomplete
    const isPartialOrIncomplete =
      !approvedReg &&
      ((rawStatus === 'Incomplete' && !(hasCheckIn && hasCheckOut)) ||
        (!hasCheckIn && hasCheckOut) ||
        (!isToday && hasCheckIn && !hasCheckOut));

    if (isPartialOrIncomplete) {
      const missingLabel =
        !hasCheckIn && hasCheckOut
          ? 'Missing Check-In punch'
          : hasCheckIn && !hasCheckOut
            ? 'Missing Check-Out punch'
            : 'Incomplete attendance record';
      return {
        status: 'Incomplete',
        checkIn: hasCheckIn ? checkIn : null,
        checkOut: hasCheckOut ? checkOut : null,
        workingMinutes: 0,
        isLate: false,
        isHalfDay: false,
        isWorkedOffDay: false,
        isWeekend: false,
        isHoliday: false,
        isRegularized: false,
        isRegularizationPending: Boolean(pendingReg),
        isPaidDay: false,
        isBeforeCutoff,
        isOutOfEmployment: false,
        isFuture: false,
        hasPermission: Boolean(approvedPermission),
        notes: pendingReg
          ? `Incomplete (${missingLabel}) — Regularization Pending`
          : `Incomplete — ${missingLabel}`,
      };
    }

    const workingMinutes = computeWorkedMinutesFromPunches(
      checkIn,
      checkOut,
      effectiveAtt?.workingMinutes ?? undefined
    );

    const isLateByClock = (() => {
      const inMin = parseClockTimeToMinutes(checkIn);
      return inMin !== null && inMin > graceCutoffMinutes;
    })();

    const isHalf =
      !approvedReg &&
      (rawStatus === 'Half Day Leave' ||
        rawStatus === 'Half Day' ||
        rawStatus === 'Late' ||
        isLateByClock ||
        Boolean(approvedHalfLeave));

    if (isHalf) {
      const unpaidHalf = approvedHalfLeave ? isUnpaidLeaveTypeName(approvedHalfLeave.leaveType) : false;
      return {
        status: 'Half Day',
        checkIn,
        checkOut,
        workingMinutes,
        isLate: rawStatus === 'Half Day Leave' || rawStatus === 'Half Day' || rawStatus === 'Late' || isLateByClock,
        isHalfDay: true,
        isWorkedOffDay: false,
        isWeekend: false,
        isHoliday: false,
        isRegularized: Boolean(approvedReg),
        isRegularizationPending: false,
        isPaidDay: !unpaidHalf,
        isBeforeCutoff,
        isOutOfEmployment: false,
        isFuture: false,
        leaveType: approvedHalfLeave?.leaveType,
        hasPermission: Boolean(approvedPermission),
        notes: approvedHalfLeave
          ? `Half Day (${approvedHalfLeave.leaveType})`
          : `Checked in after ${lateCutoffLabel} grace cutoff`,
      };
    }

    return {
      status: 'Present',
      checkIn,
      checkOut,
      workingMinutes,
      isLate: false,
      isHalfDay: false,
      isWorkedOffDay: false,
      isWeekend: false,
      isHoliday: false,
      isRegularized: Boolean(approvedReg),
      isRegularizationPending: false,
      isPaidDay: true,
      isBeforeCutoff,
      isOutOfEmployment: false,
      isFuture: false,
      hasPermission: Boolean(approvedPermission),
      notes: approvedReg
        ? `Approved Regularization: ${approvedReg.reason}`
        : approvedPermission
        ? `Present with Approved Permission (${approvedPermission.permissionTime || ''})`
        : effectiveAtt?.note || 'Present',
    };
  }

  // 6. Approved Half-Day Leave without punch
  if (approvedHalfLeave) {
    const unpaid = isUnpaidLeaveTypeName(approvedHalfLeave.leaveType);
    return {
      status: 'Half Day',
      checkIn: null,
      checkOut: null,
      workingMinutes: 0,
      isLate: false,
      isHalfDay: true,
      isWorkedOffDay: false,
      isWeekend: false,
      isHoliday: false,
      isRegularized: false,
      isRegularizationPending: false,
      isPaidDay: !unpaid,
      isBeforeCutoff,
      isOutOfEmployment: false,
      isFuture: false,
      leaveType: approvedHalfLeave.leaveType,
      hasPermission: Boolean(approvedPermission),
      notes: unpaid
        ? 'Approved Unpaid Half Day Leave (No punch for other half)'
        : 'Approved Paid Half Day Leave (No punch for other half)',
    };
  }

  // 7. Pending Regularization
  if (pendingReg) {
    return {
      status: 'Regularization Pending',
      checkIn: null,
      checkOut: null,
      workingMinutes: 0,
      isLate: false,
      isHalfDay: false,
      isWorkedOffDay: false,
      isWeekend: false,
      isHoliday: false,
      isRegularized: false,
      isRegularizationPending: true,
      isPaidDay: false,
      isBeforeCutoff,
      isOutOfEmployment: false,
      isFuture: false,
      hasPermission: Boolean(approvedPermission),
      notes: `Regularization Pending: ${pendingReg.reason}`,
    };
  }

  // 8. Unpunched working day: Not Marked before cutoff, Absent after cutoff
  if (isBeforeCutoff) {
    return {
      status: 'Not Marked',
      checkIn: null,
      checkOut: null,
      workingMinutes: 0,
      isLate: false,
      isHalfDay: false,
      isWorkedOffDay: false,
      isWeekend: false,
      isHoliday: false,
      isRegularized: false,
      isRegularizationPending: false,
      isPaidDay: false,
      isBeforeCutoff: true,
      isOutOfEmployment: false,
      isFuture: false,
      hasPermission: Boolean(approvedPermission),
      notes: pendingLeave
        ? `Not Marked (Pending Leave: ${pendingLeave.leaveType})`
        : `Not Marked (Cutoff: ${formatMinutesTo12hClock(absenceCutoffMinutes)})`,
    };
  }

  return {
    status: 'Absent',
    checkIn: null,
    checkOut: null,
    workingMinutes: 0,
    isLate: false,
    isHalfDay: false,
    isWorkedOffDay: false,
    isWeekend: false,
    isHoliday: false,
    isRegularized: false,
    isRegularizationPending: false,
    isPaidDay: false,
    isBeforeCutoff: false,
    isOutOfEmployment: false,
    isFuture: false,
    hasPermission: Boolean(approvedPermission),
    notes: pendingLeave
      ? `Absent (Pending leave request: ${pendingLeave.leaveType})`
      : 'Absent - No attendance punch recorded',
  };
}
