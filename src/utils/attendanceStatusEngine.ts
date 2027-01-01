import {
  AttendanceEarlyDeparturePolicy,
  AttendanceLatePolicy,
  AttendancePolicyVersionConfig,
  AttendanceShiftDefinition,
  AttendanceShiftWorkingHourThresholds,
  CompOffCredit,
  LeavePolicyConfig,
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
  sequenceNumber?: number;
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
  workingHourThresholds?: AttendanceShiftWorkingHourThresholds | null;
  earlyDeparturePolicy?: AttendanceEarlyDeparturePolicy | null;
  latePolicy?: AttendanceLatePolicy | null;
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
  workingHourThresholds?: AttendanceShiftWorkingHourThresholds | null;
  earlyDeparturePolicy?: AttendanceEarlyDeparturePolicy | null;
  latePolicy?: AttendanceLatePolicy | null;
  shifts?: AttendanceShiftDefinition[];
  dayWorkingHourThresholds?: AttendancePolicyVersionConfig['dayWorkingHourThresholds'];
  resolvedShiftId?: string | null;
  unmatchedShiftId?: string | null;
  policyVersions?: Array<AttendancePolicyVersion | AttendancePolicyVersionConfig>;
}

function normalizeVersionToShiftPolicy(
  v: Partial<AttendancePolicyVersion> | Partial<AttendancePolicyVersionConfig> | null | undefined,
  shiftId?: string | null
): Partial<AttendanceShiftPolicy> {
  if (!v) return {};
  const maybeConfig = v as Partial<AttendancePolicyVersionConfig>;
  if (Array.isArray(maybeConfig.shifts) && maybeConfig.shifts.length > 0) {
    const cleanShiftId = typeof shiftId === 'string' ? shiftId.trim() : '';
    const matchedShift = cleanShiftId
      ? maybeConfig.shifts.find((s) => s.shiftId === cleanShiftId)
      : undefined;
    const defShift =
      matchedShift ||
      maybeConfig.shifts.find((s) => s.shiftId === maybeConfig.defaultShiftId) ||
      maybeConfig.shifts[0];
    return {
      shiftStart: defShift.startTime,
      shiftEnd: defShift.endTime,
      gracePeriodMinutes: defShift.gracePeriodMinutes,
      absenceProcessingDelayMinutes: maybeConfig.absenceProcessingDelayMinutes,
      attendanceGoLiveDate: maybeConfig.attendanceGoLiveDate ?? null,
      attendanceCycleStartDay: maybeConfig.attendanceCycleStartDay,
      timezone: maybeConfig.timezone,
      weeklyOffDays: maybeConfig.weeklyOffDays,
      holidays: maybeConfig.holidays,
      workingHourThresholds: defShift.workingHourThresholds ?? null,
      earlyDeparturePolicy: maybeConfig.earlyDeparturePolicy ?? null,
      latePolicy: maybeConfig.latePolicy ?? null,
      shifts: maybeConfig.shifts,
      dayWorkingHourThresholds: maybeConfig.dayWorkingHourThresholds ?? null,
      resolvedShiftId: defShift.shiftId,
      unmatchedShiftId: cleanShiftId && !matchedShift ? cleanShiftId : null,
    };
  }
  return v as Partial<AttendanceShiftPolicy>;
}

export function resolvePolicyForDate(
  basePolicy: Partial<AttendanceShiftPolicy> | Partial<AttendancePolicyVersionConfig> | null | undefined,
  dateStr: string,
  shiftId?: string | null
): AttendanceShiftPolicy {
  const normalizedBase = normalizeVersionToShiftPolicy(basePolicy, shiftId);
  const maybePolicyWithVersions = basePolicy as Partial<AttendanceShiftPolicy> | null | undefined;
  const versions = Array.isArray(maybePolicyWithVersions?.policyVersions)
    ? maybePolicyWithVersions!.policyVersions
    : [];
  let matchedRaw: (AttendancePolicyVersion | AttendancePolicyVersionConfig) | null = null;
  if (versions.length > 0 && dateStr) {
    const sorted = [...versions].sort(
      (a, b) =>
        String(a.effectiveFrom || '').localeCompare(String(b.effectiveFrom || '')) ||
        Number((a as any).sequenceNumber || 0) - Number((b as any).sequenceNumber || 0) ||
        String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
    );
    for (const v of sorted) {
      if (v.effectiveFrom && v.effectiveFrom <= dateStr) {
        matchedRaw = v;
      }
    }
  }
  const matched = normalizeVersionToShiftPolicy(matchedRaw, shiftId);

  return {
    shiftStart: matched?.shiftStart ?? normalizedBase?.shiftStart ?? DEFAULT_ATTENDANCE_SHIFT_POLICY.shiftStart,
    shiftEnd: matched?.shiftEnd ?? normalizedBase?.shiftEnd ?? DEFAULT_ATTENDANCE_SHIFT_POLICY.shiftEnd,
    gracePeriodMinutes:
      matched?.gracePeriodMinutes ??
      normalizedBase?.gracePeriodMinutes ??
      DEFAULT_ATTENDANCE_SHIFT_POLICY.gracePeriodMinutes,
    absenceProcessingDelayMinutes:
      matched?.absenceProcessingDelayMinutes ??
      normalizedBase?.absenceProcessingDelayMinutes ??
      DEFAULT_ATTENDANCE_SHIFT_POLICY.absenceProcessingDelayMinutes,
    attendanceGoLiveDate:
      matchedRaw !== null
        ? (matched.attendanceGoLiveDate ?? null)
        : (normalizedBase?.attendanceGoLiveDate ?? null),
    attendanceCycleStartDay:
      matched?.attendanceCycleStartDay ??
      normalizedBase?.attendanceCycleStartDay ??
      1,
    timezone: matched?.timezone ?? normalizedBase?.timezone ?? DEFAULT_ATTENDANCE_SHIFT_POLICY.timezone,
    weeklyOffDays:
      matched?.weeklyOffDays ?? normalizedBase?.weeklyOffDays ?? DEFAULT_ATTENDANCE_SHIFT_POLICY.weeklyOffDays,
    holidays: matched?.holidays ?? normalizedBase?.holidays ?? DEFAULT_ATTENDANCE_SHIFT_POLICY.holidays,
    workingHourThresholds:
      matched?.workingHourThresholds ?? normalizedBase?.workingHourThresholds ?? null,
    earlyDeparturePolicy:
      matched?.earlyDeparturePolicy ?? normalizedBase?.earlyDeparturePolicy ?? null,
    latePolicy:
      matched?.latePolicy ?? normalizedBase?.latePolicy ?? null,
    ...(matched?.shifts || normalizedBase?.shifts
      ? { shifts: matched?.shifts ?? normalizedBase?.shifts }
      : {}),
    ...(matched?.dayWorkingHourThresholds !== undefined || normalizedBase?.dayWorkingHourThresholds !== undefined
      ? {
          dayWorkingHourThresholds:
            matched?.dayWorkingHourThresholds ?? normalizedBase?.dayWorkingHourThresholds ?? null,
        }
      : {}),
    ...(matched?.resolvedShiftId !== undefined || normalizedBase?.resolvedShiftId !== undefined
      ? { resolvedShiftId: matched?.resolvedShiftId ?? normalizedBase?.resolvedShiftId ?? null }
      : {}),
    ...(matched?.unmatchedShiftId !== undefined || normalizedBase?.unmatchedShiftId !== undefined
      ? { unmatchedShiftId: matched?.unmatchedShiftId ?? normalizedBase?.unmatchedShiftId ?? null }
      : {}),
  };
}

export const DEFAULT_ATTENDANCE_SHIFT_POLICY: AttendanceShiftPolicy = {
  shiftStart: '',
  shiftEnd: '',
  gracePeriodMinutes: 10,
  absenceProcessingDelayMinutes: 30,
  attendanceGoLiveDate: null,
  timezone: 'UTC',
  weeklyOffDays: [0, 6],
  holidays: [],
  workingHourThresholds: null,
  earlyDeparturePolicy: { enabled: false, mode: 'flag_only', toleranceMinutes: 0 },
  latePolicy: { countTowardsReporting: true },
};

export function addCalendarDaysIso(dateStr: string, deltaDays: number): string {
  const parts = parseIsoDateParts(dateStr);
  if (!parts) return dateStr;
  const dt = new Date(Date.UTC(parts.year, parts.month0, parts.day + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function getZonedDateTimeParts(epochMs: number, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dateStr: string;
} {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const map: Record<string, string> = {};
  for (const p of fmt.formatToParts(new Date(epochMs))) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const hour = Number(map.hour) === 24 ? 0 : Number(map.hour);
  const minute = Number(map.minute);
  return {
    year,
    month,
    day,
    hour,
    minute,
    dateStr: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  };
}

/**
 * Resolves a local calendar date (`YYYY-MM-DD`) and clock (`HH:mm`) in an IANA timezone
 * to UTC epoch milliseconds, handling DST spring-forward gaps ('later') and fall-back folds.
 */
export function resolveZonedDateTimeToEpochMs(
  dateStr: string,
  hhmm: string,
  timeZone: string,
  disambiguation: 'earlier' | 'later' = 'earlier'
): number {
  const parts = parseIsoDateParts(dateStr);
  const mins = parseHhMmToMinutes(hhmm);
  if (!parts || mins === null) {
    throw new Error(`Invalid zoned date/time input: ${dateStr} ${hhmm}`);
  }
  const targetHour = Math.floor(mins / 60);
  const targetMinute = mins % 60;
  const targetUtcGuess = Date.UTC(parts.year, parts.month0, parts.day, targetHour, targetMinute, 0, 0);

  // Compute offset around guess - 2h and guess + 2h to detect folds & gaps deterministically
  const offsetAt = (probeMs: number): number => {
    const zp = getZonedDateTimeParts(probeMs, timeZone);
    const localAsUtc = Date.UTC(zp.year, zp.month - 1, zp.day, zp.hour, zp.minute, 0, 0);
    return localAsUtc - probeMs;
  };

  const offEarlier = offsetAt(targetUtcGuess - 3 * 3600_000);
  const offLater = offsetAt(targetUtcGuess + 3 * 3600_000);
  const cand1 = targetUtcGuess - offEarlier;
  const cand2 = targetUtcGuess - offLater;

  const matchesTarget = (utcMs: number): boolean => {
    const zp = getZonedDateTimeParts(utcMs, timeZone);
    return zp.dateStr === dateStr && zp.hour === targetHour && zp.minute === targetMinute;
  };

  const m1 = matchesTarget(cand1);
  const m2 = matchesTarget(cand2);

  if (m1 && m2) {
    return disambiguation === 'later' ? Math.max(cand1, cand2) : Math.min(cand1, cand2);
  }
  if (m1) return cand1;
  if (m2) return cand2;

  // Spring-forward nonexistent local time: step forward minute-by-minute across the gap (max 180m)
  for (let delta = 1; delta <= 180; delta += 1) {
    const probe = cand1 + delta * 60_000;
    const zp = getZonedDateTimeParts(probe, timeZone);
    if (zp.dateStr > dateStr || (zp.dateStr === dateStr && zp.hour * 60 + zp.minute >= mins)) {
      return probe;
    }
  }
  return cand1;
}

export function computeShiftWindowUtcMs(
  dateStr: string,
  shift: {
    startTime: string;
    endTime: string;
    isOvernight?: boolean;
    maxShiftDurationMinutes?: number;
  },
  timeZone: string
): {
  startUtcMs: number;
  endUtcMs: number;
  durationMinutes: number;
  isOvernight: boolean;
} {
  const startMin = parseHhMmToMinutes(shift.startTime);
  const endMin = parseHhMmToMinutes(shift.endTime);
  if (startMin === null || endMin === null) {
    throw new Error(`Invalid shift times: ${shift.startTime} - ${shift.endTime}`);
  }
  const isOvernight = Boolean(shift.isOvernight) || endMin <= startMin;
  const endDateStr = isOvernight ? addCalendarDaysIso(dateStr, 1) : dateStr;
  const startUtcMs = resolveZonedDateTimeToEpochMs(dateStr, shift.startTime, timeZone, 'earlier');
  const endUtcMs = resolveZonedDateTimeToEpochMs(endDateStr, shift.endTime, timeZone, 'later');
  const durationMinutes = Math.round((endUtcMs - startUtcMs) / 60_000);
  if (endUtcMs <= startUtcMs || durationMinutes <= 0) {
    throw new Error(`Invalid shift window: end (${endDateStr} ${shift.endTime}) must follow start (${dateStr} ${shift.startTime}).`);
  }
  const cap = Math.min(960, Number(shift.maxShiftDurationMinutes || 960));
  if (durationMinutes > cap) {
    throw new Error(`Shift duration (${durationMinutes}m) exceeds maximum cap (${cap}m).`);
  }
  return { startUtcMs, endUtcMs, durationMinutes, isOvernight };
}

export function computeBreakDeductionMinutes(
  grossWorkedMinutes: number,
  breaks: Array<{ durationMinutes?: number; isPaid?: boolean; breakInAtMs?: number | null }> | undefined,
  breakPolicy?: {
    mode?: 'none' | 'auto_deduct' | 'punch_tracked';
    unpaidBreakMinutes?: number;
    minShiftMinutesForBreak?: number;
  } | null
): number {
  const gross = Math.max(0, Math.round(grossWorkedMinutes));
  if (gross <= 0 || !breakPolicy || breakPolicy.mode === 'none') return 0;
  if (breakPolicy.mode === 'auto_deduct') {
    const minForBreak = Math.max(0, Math.round(breakPolicy.minShiftMinutesForBreak ?? 0));
    if (gross < minForBreak) return 0;
    return Math.min(gross, Math.max(0, Math.round(breakPolicy.unpaidBreakMinutes ?? 0)));
  }
  if (breakPolicy.mode === 'punch_tracked') {
    const list = Array.isArray(breaks) ? breaks : [];
    const unpaidSum = list.reduce((sum, b) => {
      if (b.breakInAtMs === null || b.breakInAtMs === undefined) return sum;
      if (b.isPaid) return sum;
      return sum + Math.max(0, Math.round(Number(b.durationMinutes || 0)));
    }, 0);
    return Math.min(gross, unpaidSum);
  }
  return 0;
}

export function computeOvertimeMinutes(params: {
  netWorkedMinutes: number;
  shift?: {
    startTime?: string;
    endTime?: string;
    isOvernight?: boolean;
    workingHourThresholds?: { enabled: boolean; fullDayMinMinutes: number; halfDayMinMinutes: number } | null;
    overtimePolicy?: {
      enabled: boolean;
      minOvertimeMinutes: number;
      roundingMinutes: number;
      maxDailyOvertimeMinutes: number | null;
      requiresApproval: boolean;
    } | null;
  } | null;
  isWeeklyOff: boolean;
  isHoliday: boolean;
}): { overtimeMinutes: number; blockedReason?: string } {
  // No double benefit: Weekly-off work earns Comp Off, never Overtime
  if (params.isWeeklyOff && !params.isHoliday) {
    return { overtimeMinutes: 0, blockedReason: 'COMP_OFF_ELIGIBLE_NO_DOUBLE_BENEFIT' };
  }
  const ot = params.shift?.overtimePolicy;
  if (!ot || !ot.enabled) {
    return { overtimeMinutes: 0 };
  }
  const net = Math.max(0, Math.round(params.netWorkedMinutes));
  let baseThreshold = 480;
  if (params.shift?.workingHourThresholds?.enabled) {
    baseThreshold = Math.max(0, Math.round(params.shift.workingHourThresholds.fullDayMinMinutes));
  } else {
    const sMin = parseHhMmToMinutes(params.shift?.startTime);
    const eMin = parseHhMmToMinutes(params.shift?.endTime);
    if (sMin !== null && eMin !== null) {
      baseThreshold = eMin > sMin ? eMin - sMin : 1440 - sMin + eMin;
    }
  }
  const rawOt = Math.max(0, net - baseThreshold);
  const minOt = Math.max(0, Math.round(ot.minOvertimeMinutes || 0));
  if (rawOt <= 0 || rawOt < minOt) {
    return { overtimeMinutes: 0 };
  }
  const roundStep = Math.max(1, Math.round(ot.roundingMinutes || 1));
  let finalOt = roundStep > 1 ? Math.floor(rawOt / roundStep) * roundStep : rawOt;
  if (typeof ot.maxDailyOvertimeMinutes === 'number' && Number.isFinite(ot.maxDailyOvertimeMinutes)) {
    finalOt = Math.min(finalOt, Math.max(0, Math.round(ot.maxDailyOvertimeMinutes)));
  }
  return { overtimeMinutes: Math.max(0, finalOt) };
}

export function resolveMultiShiftDailyAttendance(params: {
  shiftResults: ResolvedDailyStatusResult[];
  dayWorkingHourThresholds?: { enabled: boolean; fullDayMinMinutes: number; halfDayMinMinutes: number } | null;
  shiftsThresholdsAllEnabled: boolean;
  approvedHalfLeave?: LeaveRequest | null;
  leavePolicy?: LeavePolicyConfig | null;
  earlyDeparturePolicy?: AttendanceEarlyDeparturePolicy | null;
}): {
  status: CanonicalAttendanceStatus;
  payableDays: number;
  lossOfPayDays: number;
  isPaidDay: boolean;
  isDayFinalized: boolean;
  totalNetWorkedMinutes: number;
} {
  const {
    shiftResults,
    dayWorkingHourThresholds,
    shiftsThresholdsAllEnabled,
    approvedHalfLeave,
    leavePolicy,
    earlyDeparturePolicy,
  } = params;
  if (shiftResults.length === 0) {
    return {
      status: 'Not Marked',
      payableDays: 0,
      lossOfPayDays: 0,
      isPaidDay: false,
      isDayFinalized: false,
      totalNetWorkedMinutes: 0,
    };
  }
  if (shiftResults.some((r) => r.status === 'Incomplete')) {
    return { status: 'Incomplete', payableDays: 0, lossOfPayDays: 0, isPaidDay: false, isDayFinalized: false, totalNetWorkedMinutes: 0 };
  }
  if (shiftResults.some((r) => r.status === 'Regularization Pending')) {
    return { status: 'Regularization Pending', payableDays: 0, lossOfPayDays: 0, isPaidDay: false, isDayFinalized: false, totalNetWorkedMinutes: 0 };
  }
  if (shiftResults.some((r) => r.status === 'Not Marked')) {
    return { status: 'Not Marked', payableDays: 0, lossOfPayDays: 0, isPaidDay: false, isDayFinalized: false, totalNetWorkedMinutes: 0 };
  }

  const totalNetWorkedMinutes = shiftResults.reduce((s, r) => s + Math.max(0, r.workingMinutes || 0), 0);
  const anyAbsent = shiftResults.some((r) => r.status === 'Absent');
  const allAbsent = shiftResults.every((r) => r.status === 'Absent');
  const anyHalfDay = shiftResults.some((r) => r.status === 'Half Day');
  const anyEarlyHalf =
    Boolean(earlyDeparturePolicy?.enabled) &&
    earlyDeparturePolicy?.mode === 'half_day' &&
    shiftResults.some((r) => r.isEarlyDeparture);

  let baseStatus: 'Present' | 'Half Day' | 'Absent' = 'Present';
  const dayThresholdsActive = Boolean(dayWorkingHourThresholds?.enabled) || shiftsThresholdsAllEnabled;
  if (dayThresholdsActive && dayWorkingHourThresholds?.enabled) {
    if (totalNetWorkedMinutes >= dayWorkingHourThresholds.fullDayMinMinutes) {
      baseStatus = anyAbsent || anyHalfDay || anyEarlyHalf ? 'Half Day' : 'Present';
    } else if (totalNetWorkedMinutes >= dayWorkingHourThresholds.halfDayMinMinutes) {
      baseStatus = 'Half Day';
    } else {
      baseStatus = 'Absent';
    }
    if (allAbsent) baseStatus = 'Absent';
  } else {
    if (allAbsent) baseStatus = 'Absent';
    else if (anyAbsent || anyHalfDay || anyEarlyHalf) baseStatus = 'Half Day';
    else baseStatus = 'Present';
  }

  let payable = baseStatus === 'Present' ? 1 : baseStatus === 'Half Day' ? 0.5 : 0;
  let lop = baseStatus === 'Present' ? 0 : baseStatus === 'Half Day' ? 0.5 : 1;

  if (approvedHalfLeave) {
    const isUnpaid = isUnpaidLeaveRecord(approvedHalfLeave, leavePolicy);
    if (!isUnpaid) {
      if (baseStatus === 'Present' || baseStatus === 'Half Day') {
        payable = 1;
        lop = 0;
      } else {
        payable = 0.5;
        lop = 0.5;
      }
    }
  }

  return {
    status: baseStatus,
    payableDays: payable,
    lossOfPayDays: lop,
    isPaidDay: payable > 0,
    isDayFinalized: true,
    totalNetWorkedMinutes,
  };
}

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
  const startMins = parseHhMmToMinutes(policy?.shiftStart);
  if (startMins === null) return 24 * 60 - 1;
  const grace =
    typeof policy?.gracePeriodMinutes === 'number' && Number.isFinite(policy.gracePeriodMinutes)
      ? Math.max(0, Math.round(policy.gracePeriodMinutes))
      : 10;
  return startMins + grace;
}

export function getAbsenceCutoffMinutes(policy?: Partial<AttendanceShiftPolicy> | null): number {
  const startMins = parseHhMmToMinutes(policy?.shiftStart);
  const endMins = parseHhMmToMinutes(policy?.shiftEnd);
  if (endMins === null) return 24 * 60 - 1;
  const isOvernightPolicy = Boolean(
    (policy as any)?.isOvernight || (startMins !== null && endMins < startMins)
  );
  if (isOvernightPolicy) {
    // Overnight shifts end on the next calendar day; cutoff does not elapse on shiftDate itself.
    return 24 * 60 - 1;
  }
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
  storedWorkingMinutes?: number,
  isOvernight?: boolean
): number {
  if (typeof storedWorkingMinutes === 'number' && storedWorkingMinutes > 0) {
    return storedWorkingMinutes;
  }
  const inMin = parseClockTimeToMinutes(checkIn);
  const outMin = parseClockTimeToMinutes(checkOut);
  if (inMin !== null && outMin !== null) {
    if (outMin > inMin) return outMin - inMin;
    if (isOvernight && outMin < inMin) return 1440 - inMin + outMin;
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

/**
 * Authoritative paid/unpaid leave classification:
 * 1. Persisted immutable `leave.isPaid` boolean on the leave request (server-authoritative).
 * 2. Policy category lookup by `categoryCode` or normalized `leaveType` name (historical fallback).
 * 3. Legacy type-name substring fallback (`isUnpaidLeaveTypeName`).
 */
export function isUnpaidLeaveRecord(
  leave?: LeaveRequest | null,
  leavePolicy?: LeavePolicyConfig | null
): boolean {
  if (!leave) return false;
  if (typeof leave.isPaid === 'boolean') {
    return !leave.isPaid;
  }

  const categories = Array.isArray(leavePolicy?.categories) ? leavePolicy!.categories : [];
  if (categories.length > 0) {
    const code = String(leave.categoryCode || '').trim().toUpperCase();
    if (code) {
      const byCode = categories.find((c) => String(c.code || '').trim().toUpperCase() === code);
      if (byCode && typeof byCode.isPaid === 'boolean') {
        return !byCode.isPaid;
      }
    }

    const cleanedType = String(leave.leaveType || '')
      .toLowerCase()
      .replace(/\(\s*half\s*day\s*\)/gi, '')
      .replace(/^half\s*day\s*[-–:]?\s*/gi, '')
      .trim();
    if (cleanedType) {
      const byNameOrCode = categories.find(
        (c) =>
          String(c.code || '').trim().toLowerCase() === cleanedType ||
          String(c.name || '').trim().toLowerCase() === cleanedType
      );
      if (byNameOrCode && typeof byNameOrCode.isPaid === 'boolean') {
        return !byNameOrCode.isPaid;
      }
    }
  }

  return isUnpaidLeaveTypeName(leave.leaveType);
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
  shiftId?: string | null;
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
  policy?: Partial<AttendanceShiftPolicy> | Partial<AttendancePolicyVersionConfig> | null;
  leavePolicy?: LeavePolicyConfig | null;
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
  lateMinutes: number;
  isEarlyDeparture: boolean;
  earlyDepartureMinutes: number;
  isHalfDay: boolean;
  isWorkedOffDay: boolean;
  isWeekend: boolean;
  isHoliday: boolean;
  isRegularized: boolean;
  isRegularizationPending: boolean;
  payableDays: number; // 0 | 0.5 | 1
  lossOfPayDays: number; // 0 | 0.5 | 1
  isPaidDay: boolean; // derived: payableDays > 0
  isBeforeCutoff: boolean;
  isOutOfEmployment: boolean;
  isFuture: boolean;
  leaveType?: string;
  holidayName?: string;
  hasPermission: boolean;
  notes: string;
  resolvedShiftId?: string | null;
  unmatchedShiftId?: string | null;
}

function finalizeResolvedResult(
  res: Omit<
    ResolvedDailyStatusResult,
    'payableDays' | 'lossOfPayDays' | 'isPaidDay' | 'lateMinutes' | 'isEarlyDeparture' | 'earlyDepartureMinutes'
  > & {
    payableDays?: number;
    lossOfPayDays?: number;
    isPaidDay?: boolean;
    lateMinutes?: number;
    isEarlyDeparture?: boolean;
    earlyDepartureMinutes?: number;
  }
): ResolvedDailyStatusResult {
  let payable: number;
  let lop: number;
  if (typeof res.payableDays === 'number' && typeof res.lossOfPayDays === 'number') {
    payable = res.payableDays;
    lop = res.lossOfPayDays;
  } else if (res.status === 'Absent') {
    payable = 0;
    lop = 1;
  } else if (res.status === 'Leave') {
    payable = res.isPaidDay ? 1 : 0;
    lop = res.isPaidDay ? 0 : 1;
  } else if (res.status === 'Half Day') {
    if (res.leaveType) {
      payable = res.isPaidDay ? 0.5 : 0;
      lop = res.isPaidDay ? 0.5 : 1;
    } else {
      payable = 0.5;
      lop = 0.5;
    }
  } else if (
    res.status === 'Present' ||
    res.status === 'Holiday' ||
    res.status === 'Weekly Off' ||
    res.status === 'Weekly Off – Pending Approval' ||
    res.status === 'Weekly Off – Approved' ||
    res.status === 'Weekly Off – Rejected'
  ) {
    payable = 1;
    lop = 0;
  } else {
    payable = 0;
    lop = 0;
  }

  payable = Math.max(0, Math.min(1, payable));
  lop = Math.max(0, Math.min(1, lop));
  if (payable + lop > 1) {
    lop = Math.max(0, 1 - payable);
  }

  return {
    ...res,
    lateMinutes: Math.max(0, Math.round(res.lateMinutes ?? 0)),
    isEarlyDeparture: Boolean(res.isEarlyDeparture),
    earlyDepartureMinutes: Math.max(0, Math.round(res.earlyDepartureMinutes ?? 0)),
    payableDays: payable,
    lossOfPayDays: lop,
    isPaidDay: payable > 0,
  };
}

/**
 * Single authoritative daily attendance status evaluator across dashboards, calendars, and monthly reports.
 */
export function resolveDailyAttendanceStatus(
  input: ResolveDailyStatusInput
): ResolvedDailyStatusResult {
  const policy = resolvePolicyForDate(input.policy, input.dateStr, input.attendanceRecord?.shiftId);
  const res = finalizeResolvedResult(resolveDailyAttendanceStatusInternal(input));
  return {
    ...res,
    ...(policy.resolvedShiftId ? { resolvedShiftId: policy.resolvedShiftId } : {}),
    ...(policy.unmatchedShiftId ? { unmatchedShiftId: policy.unmatchedShiftId } : {}),
  };
}

function resolveDailyAttendanceStatusInternal(
  input: ResolveDailyStatusInput
): Omit<
  ResolvedDailyStatusResult,
  'payableDays' | 'lossOfPayDays' | 'lateMinutes' | 'isEarlyDeparture' | 'earlyDepartureMinutes'
> & {
  payableDays?: number;
  lossOfPayDays?: number;
  lateMinutes?: number;
  isEarlyDeparture?: boolean;
  earlyDepartureMinutes?: number;
} {
  const {
    employee,
    dateStr,
    nowIst: providedNowIst,
    policy: rawPolicy,
    attendanceRecord,
    leavesForDate = [],
    regularizationsForDate = [],
  } = input;
  const policy = resolvePolicyForDate(rawPolicy, dateStr, attendanceRecord?.shiftId);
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
        isPaidDay: !isUnpaidLeaveRecord(approvedFullLeave, input.leavePolicy),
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
          status: 'Holiday',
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
          payableDays: 1,
          lossOfPayDays: 0,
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
    const unpaid = isUnpaidLeaveRecord(approvedFullLeave, input.leavePolicy);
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
      const unpaid = approvedFullLeave
        ? isUnpaidLeaveRecord(approvedFullLeave, input.leavePolicy)
        : false;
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
        leaveType: approvedFullLeave?.leaveType,
        hasPermission: Boolean(approvedPermission),
        notes: unpaid
          ? `Approved Unpaid Leave (${approvedFullLeave?.leaveType || 'Unpaid'})`
          : approvedFullLeave
            ? `Approved Leave (${approvedFullLeave.leaveType})`
            : 'On Approved Leave',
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
        const unpaid = isUnpaidLeaveRecord(approvedHalfLeave, input.leavePolicy);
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

    const activeBreakOpen =
      Boolean((effectiveAtt as any)?.activeBreakId) ||
      (Array.isArray((effectiveAtt as any)?.breaks) &&
        (effectiveAtt as any).breaks.some((b: any) => b && (b.breakInAtMs === null || b.breakInAtMs === undefined)));

    // Partial punch, unclosed break, or explicit Incomplete status without an approved regularization:
    // - Check-out only (missing check-in) is always Incomplete (even on today)
    // - Check-in only on a past day (not today's active in-progress shift) is Incomplete
    // - Explicit rawStatus === 'Incomplete' without both valid punches is Incomplete
    // - Unclosed break on past day or check-out attempt is Incomplete
    const isPartialOrIncomplete =
      !approvedReg &&
      ((rawStatus === 'Incomplete' && !(hasCheckIn && hasCheckOut)) ||
        (!hasCheckIn && hasCheckOut) ||
        (!isToday && hasCheckIn && !hasCheckOut) ||
        (!isToday && activeBreakOpen));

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

    const shiftStartMin = parseHhMmToMinutes(policy.shiftStart);
    const shiftEndMin = parseHhMmToMinutes(policy.shiftEnd);
    const hasShiftStart = shiftStartMin !== null;
    const hasShiftEnd = shiftEndMin !== null;
    const isOvernightShift = Boolean(
      (effectiveAtt as any)?.isOvernight ||
      (policy as any)?.isOvernight ||
      (hasShiftStart && hasShiftEnd && shiftEndMin! < shiftStartMin!)
    );

    const hasExplicitNetMinutes =
      typeof (effectiveAtt as any)?.netWorkedMinutes === 'number' &&
      Number.isFinite((effectiveAtt as any).netWorkedMinutes);
    const storedNetMinutes = hasExplicitNetMinutes
      ? Math.max(0, Math.round((effectiveAtt as any).netWorkedMinutes))
      : effectiveAtt?.workingMinutes ?? undefined;
    const workingMinutes = hasExplicitNetMinutes
      ? storedNetMinutes!
      : computeWorkedMinutesFromPunches(
        checkIn,
        checkOut,
        storedNetMinutes,
        isOvernightShift
      );

    const inMin = parseClockTimeToMinutes(checkIn);
    const outMin = parseClockTimeToMinutes(checkOut);

    // Normalize post-midnight check-in/out on overnight shifts relative to shiftStartMin
    const effectiveInMin =
      isOvernightShift &&
        hasShiftStart &&
        inMin !== null &&
        inMin < (shiftEndMin !== null ? shiftEndMin : shiftStartMin!)
        ? inMin + 1440
        : inMin;

    const lateMinutes =
      hasShiftStart && effectiveInMin !== null && effectiveInMin > graceCutoffMinutes
        ? effectiveInMin - graceCutoffMinutes
        : 0;
    const isLate =
      lateMinutes > 0 ||
      rawStatus === 'Late' ||
      rawStatus === 'Half Day Leave';

    const effectiveShiftEndMin =
      isOvernightShift && hasShiftStart && hasShiftEnd && shiftEndMin! < shiftStartMin!
        ? shiftEndMin! + 1440
        : shiftEndMin;
    const effectiveOutMin =
      isOvernightShift && outMin !== null && effectiveInMin !== null && outMin < effectiveInMin
        ? outMin + 1440
        : isOvernightShift && outMin !== null && hasShiftStart && outMin < shiftStartMin!
          ? outMin + 1440
          : outMin;

    const earlyRawMin =
      hasShiftEnd &&
        effectiveShiftEndMin !== null &&
        effectiveOutMin !== null &&
        effectiveOutMin < effectiveShiftEndMin
        ? effectiveShiftEndMin - effectiveOutMin
        : 0;
    const earlyTolerance = Math.max(0, Math.round(policy.earlyDeparturePolicy?.toleranceMinutes ?? 0));
    const isEarlyDeparture =
      Boolean(policy.earlyDeparturePolicy?.enabled) && earlyRawMin > earlyTolerance;
    const earlyDepartureMinutes = isEarlyDeparture ? earlyRawMin : 0;

    // Evaluate working-hour thresholds (late arrival NEVER automatically causes Half Day)
    const wt = policy.workingHourThresholds;
    let baseDayOutcome: 'Present' | 'Half Day' | 'Absent' = 'Present';
    if (hasCheckIn && hasCheckOut && wt?.enabled) {
      if (workingMinutes >= wt.fullDayMinMinutes) {
        baseDayOutcome = 'Present';
      } else if (workingMinutes >= wt.halfDayMinMinutes) {
        baseDayOutcome = 'Half Day';
      } else {
        baseDayOutcome = 'Absent';
      }
    } else if (!approvedReg && rawStatus === 'Half Day' && !wt?.enabled) {
      baseDayOutcome = 'Half Day';
    }

    // Early departure Half Day downgrade (only when enabled & mode === 'half_day')
    if (
      baseDayOutcome === 'Present' &&
      isEarlyDeparture &&
      policy.earlyDeparturePolicy?.mode === 'half_day'
    ) {
      baseDayOutcome = 'Half Day';
    }

    // Approved Half-Day Leave interaction (prevents double payment; payableDays + lossOfPayDays <= 1)
    if (approvedHalfLeave) {
      const unpaidHalf = isUnpaidLeaveRecord(approvedHalfLeave, input.leavePolicy);
      if (baseDayOutcome === 'Absent') {
        return {
          status: 'Absent',
          checkIn,
          checkOut,
          workingMinutes,
          isLate,
          lateMinutes,
          isEarlyDeparture,
          earlyDepartureMinutes,
          isHalfDay: false,
          isWorkedOffDay: false,
          isWeekend: false,
          isHoliday: false,
          isRegularized: Boolean(approvedReg),
          isRegularizationPending: false,
          payableDays: unpaidHalf ? 0 : 0.5,
          lossOfPayDays: unpaidHalf ? 1 : 0.5,
          isPaidDay: !unpaidHalf,
          isBeforeCutoff,
          isOutOfEmployment: false,
          isFuture: false,
          leaveType: approvedHalfLeave.leaveType,
          hasPermission: Boolean(approvedPermission),
          notes: `Worked hours below half-day minimum with Approved ${unpaidHalf ? 'Unpaid' : 'Paid'} Half Day Leave`,
        };
      }
      if (baseDayOutcome === 'Half Day') {
        return {
          status: 'Half Day',
          checkIn,
          checkOut,
          workingMinutes,
          isLate,
          lateMinutes,
          isEarlyDeparture,
          earlyDepartureMinutes,
          isHalfDay: true,
          isWorkedOffDay: false,
          isWeekend: false,
          isHoliday: false,
          isRegularized: Boolean(approvedReg),
          isRegularizationPending: false,
          payableDays: unpaidHalf ? 0.5 : 1,
          lossOfPayDays: unpaidHalf ? 0.5 : 0,
          isPaidDay: true,
          isBeforeCutoff,
          isOutOfEmployment: false,
          isFuture: false,
          leaveType: approvedHalfLeave.leaveType,
          hasPermission: Boolean(approvedPermission),
          notes: `Half Day (${approvedHalfLeave.leaveType})`,
        };
      }
      // baseDayOutcome === 'Present': cap at 1.0 (never 1.5)
      return {
        status: 'Present',
        checkIn,
        checkOut,
        workingMinutes,
        isLate,
        lateMinutes,
        isEarlyDeparture,
        earlyDepartureMinutes,
        isHalfDay: false,
        isWorkedOffDay: false,
        isWeekend: false,
        isHoliday: false,
        isRegularized: Boolean(approvedReg),
        isRegularizationPending: false,
        payableDays: 1,
        lossOfPayDays: 0,
        isPaidDay: true,
        isBeforeCutoff,
        isOutOfEmployment: false,
        isFuture: false,
        leaveType: approvedHalfLeave.leaveType,
        hasPermission: Boolean(approvedPermission),
        notes: approvedReg
          ? `Approved Regularization: ${approvedReg.reason}`
          : `Present (${approvedHalfLeave.leaveType})`,
      };
    }

    if (baseDayOutcome === 'Absent') {
      return {
        status: 'Absent',
        checkIn,
        checkOut,
        workingMinutes,
        isLate,
        lateMinutes,
        isEarlyDeparture,
        earlyDepartureMinutes,
        isHalfDay: false,
        isWorkedOffDay: false,
        isWeekend: false,
        isHoliday: false,
        isRegularized: Boolean(approvedReg),
        isRegularizationPending: false,
        payableDays: 0,
        lossOfPayDays: 1,
        isPaidDay: false,
        isBeforeCutoff,
        isOutOfEmployment: false,
        isFuture: false,
        hasPermission: Boolean(approvedPermission),
        notes: `Worked hours (${workingMinutes}m) below half-day minimum`,
      };
    }

    if (baseDayOutcome === 'Half Day') {
      return {
        status: 'Half Day',
        checkIn,
        checkOut,
        workingMinutes,
        isLate,
        lateMinutes,
        isEarlyDeparture,
        earlyDepartureMinutes,
        isHalfDay: true,
        isWorkedOffDay: false,
        isWeekend: false,
        isHoliday: false,
        isRegularized: Boolean(approvedReg),
        isRegularizationPending: false,
        payableDays: 0.5,
        lossOfPayDays: 0.5,
        isPaidDay: true,
        isBeforeCutoff,
        isOutOfEmployment: false,
        isFuture: false,
        hasPermission: Boolean(approvedPermission),
        notes: isEarlyDeparture && policy.earlyDeparturePolicy?.mode === 'half_day'
          ? `Half Day (Early departure by ${earlyDepartureMinutes}m)`
          : approvedReg
            ? `Half Day (Regularized hours below full-day threshold)`
            : `Half Day (Worked hours below full-day threshold)`,
      };
    }

    return {
      status: 'Present',
      checkIn,
      checkOut,
      workingMinutes,
      isLate,
      lateMinutes,
      isEarlyDeparture,
      earlyDepartureMinutes,
      isHalfDay: false,
      isWorkedOffDay: false,
      isWeekend: false,
      isHoliday: false,
      isRegularized: Boolean(approvedReg),
      isRegularizationPending: false,
      payableDays: 1,
      lossOfPayDays: 0,
      isPaidDay: true,
      isBeforeCutoff,
      isOutOfEmployment: false,
      isFuture: false,
      hasPermission: Boolean(approvedPermission),
      notes: approvedReg
        ? `Approved Regularization: ${approvedReg.reason}`
        : isEarlyDeparture
          ? `Present (Early departure by ${earlyDepartureMinutes}m)`
          : isLate
            ? `Present (Late arrival after ${lateCutoffLabel} grace)`
            : approvedPermission
              ? `Present with Approved Permission (${approvedPermission.permissionTime || ''})`
              : effectiveAtt?.note || 'Present',
    };
  }

  // 6. Approved Half-Day Leave without punch
  if (approvedHalfLeave) {
    const unpaid = isUnpaidLeaveRecord(approvedHalfLeave, input.leavePolicy);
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

/**
 * Checks whether a leave request is active on a given ISO date (`YYYY-MM-DD`),
 * respecting non-contiguous partial reversals (`approvedDates` / `reversedDates`)
 * and excluding `Rejected` / `Reversed` requests.
 */
export function isLeaveActiveOnDate(
  leave: {
    status?: string;
    fromDate?: string;
    toDate?: string;
    approvedDates?: string[];
    reversedDates?: string[];
  } | null | undefined,
  dateIso: string
): boolean {
  if (!leave || !dateIso) return false;
  if (leave.status === 'Rejected' || leave.status === 'Reversed') return false;
  if (Array.isArray(leave.approvedDates) && leave.approvedDates.length > 0) {
    return leave.approvedDates.includes(dateIso);
  }
  if (Array.isArray(leave.reversedDates) && leave.reversedDates.includes(dateIso)) {
    return false;
  }
  const f = String(leave.fromDate || '').trim();
  const t = String(leave.toDate || f).trim();
  return Boolean(f && dateIso >= f && dateIso <= t);
}
