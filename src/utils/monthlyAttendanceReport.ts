import {
  DailyAttendanceRecord,
  EmployeeDirectoryItem,
  LeavePolicyConfig,
  LeaveRequest,
  RegularizationRequest,
} from '../types';
import {
  formatIsoDate,
  getAttendanceCycleRange,
  getCompanyNowParts,
  getIstDateString,
  getIstNow,
  getWeekdayFromIso,
  isWeekendIso,
  normalizeToIsoDateString,
} from './dateUtils';
import {
  AttendancePolicyVersion,
  formatLateCutoffLabel,
  isLeaveActiveOnDate,
  resolveDailyAttendanceStatus,
  resolveMultiShiftDailyAttendance,
  resolvePolicyForDate,
} from './attendanceStatusEngine';
import {
  escapeXml,
  generateWorkbookXlsxBlob,
  generateWorkbookXlsxBytes,
  sanitizeCsvCell,
  XlsxSheetInput,
} from './xlsxBuilder';

export interface CompanyHoliday {
  date: string; // YYYY-MM-DD
  name: string;
  type: 'National' | 'Regional' | 'Company';
}

export const COMPANY_HOLIDAYS_2026: CompanyHoliday[] = [
  { date: '2026-01-01', name: "New Year's Day", type: 'Company' },
  { date: '2026-01-15', name: 'Pongal / Makar Sankranti', type: 'Regional' },
  { date: '2026-01-26', name: 'Republic Day', type: 'National' },
  { date: '2026-03-04', name: 'Holi', type: 'Regional' },
  { date: '2026-04-03', name: 'Good Friday', type: 'Regional' },
  { date: '2026-04-14', name: 'Tamil New Year / Ambedkar Jayanti', type: 'Regional' },
  { date: '2026-05-01', name: 'Labour Day / May Day', type: 'National' },
  { date: '2026-08-15', name: 'Independence Day', type: 'National' },
  { date: '2026-09-17', name: 'Ganesh Chaturthi', type: 'Regional' },
  { date: '2026-10-02', name: 'Gandhi Jayanti', type: 'National' },
  { date: '2026-10-20', name: 'Dussehra / Vijayadashami', type: 'Regional' },
  { date: '2026-11-08', name: 'Diwali / Deepavali', type: 'National' },
  { date: '2026-12-25', name: 'Christmas Day', type: 'National' },
];

export const COMPANY_HOLIDAYS_2027: CompanyHoliday[] = [
  { date: '2027-01-01', name: "New Year's Day", type: 'Company' },
  { date: '2027-01-15', name: 'Pongal / Makar Sankranti', type: 'Regional' },
  { date: '2027-01-26', name: 'Republic Day', type: 'National' },
  { date: '2027-03-22', name: 'Holi', type: 'Regional' },
  { date: '2027-03-26', name: 'Good Friday', type: 'Regional' },
  { date: '2027-04-14', name: 'Tamil New Year / Ambedkar Jayanti', type: 'Regional' },
  { date: '2027-05-01', name: 'Labour Day / May Day', type: 'National' },
  { date: '2027-08-15', name: 'Independence Day', type: 'National' },
  { date: '2027-10-02', name: 'Gandhi Jayanti', type: 'National' },
  { date: '2027-10-10', name: 'Dussehra / Vijayadashami', type: 'Regional' },
  { date: '2027-10-29', name: 'Diwali / Deepavali', type: 'National' },
  { date: '2027-12-25', name: 'Christmas Day', type: 'National' },
];

export const DEFAULT_COMPANY_HOLIDAYS: CompanyHoliday[] = [
  ...COMPANY_HOLIDAYS_2026,
  ...COMPANY_HOLIDAYS_2027,
];

export interface AttendanceCalendarPolicyConfig {
  holidays?: CompanyHoliday[];
  weeklyOffDays?: number[];
  shiftStart?: string;
  shiftEnd?: string;
  gracePeriodMinutes?: number;
  absenceProcessingDelayMinutes?: number;
  attendanceGoLiveDate?: string | null;
  attendanceCycleStartDay?: number;
  timezone?: string;
  policyVersions?: AttendancePolicyVersion[];
}

export const MONTH_NAMES = [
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

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export interface EmployeeDailyDetail {
  date: string;
  dayName: string;
  status:
  | 'Present'
  | 'Incomplete'
  | 'Absent'
  | 'Not Marked'
  | 'Regularization Pending'
  | 'Leave'
  | 'Half Day'
  | 'Half Day Leave'
  | 'Holiday'
  | 'Weekly Off'
  | 'Weekend'
  | 'Weekly Off – Pending Approval'
  | 'Weekly Off – Approved'
  | 'Weekly Off – Rejected'
  | 'Late'
  | 'Upcoming'
  | 'Future'
  | 'Pre-Joining'
  | 'Post-Relieving'
  | 'Not Applicable';
  checkIn: string | null;
  checkOut: string | null;
  workingMinutes: number;
  workingHours: string;
  grossWorkedMinutes: number;
  netWorkedMinutes: number;
  deductedBreakMinutes: number;
  approvedOvertimeMinutes: number;
  isLate: boolean;
  isHalfDay: boolean;
  isWeekend: boolean;
  isHoliday: boolean;
  holidayName?: string;
  leaveType?: string;
  hasPermission: boolean;
  isRegularized: boolean;
  payableDays: number;
  lossOfPayDays: number;
  isPaidDay: boolean;
  notes?: string;
}

export interface EmployeeMonthlySummary {
  employeeId: string;
  employeeName: string;
  department: string;
  designation: string;
  joiningDate: string;
  month: number; // 0-11
  year: number;
  periodStartDate?: string;
  periodEndDate?: string;
  totalDaysInMonth: number;
  totalCalendarDays: number;
  totalWorkingDays: number;
  daysPresent: number;
  workedOffDays: number;
  halfDays: number;
  daysAbsent: number;
  notMarkedDays: number;
  regularizationPendingDays: number;
  approvedPaidLeaveDays: number;
  approvedUnpaidLeaveDays: number;
  pendingLeaveDays: number;
  weeklyOffDays: number;
  holidays: number;
  lateArrivals: number;
  permissionRecords: number;
  approvedRegularizations: number;
  totalCheckIns: number;
  totalCheckOuts: number;
  missingAttendanceRecords: number;
  totalWorkingHours: string;
  totalWorkingMinutes: number;
  totalGrossWorkedMinutes: number;
  totalNetWorkedMinutes: number;
  totalDeductedBreakMinutes: number;
  totalApprovedOvertimeMinutes: number;
  avgDailyWorkingHours: string;
  attendancePercentage: number;
  totalPayableDays: number;
  lossOfPayDays: number;
  dailyRecords: EmployeeDailyDetail[];
}

export const formatMinutesToHoursText = (totalMinutes: number): string => {
  if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) return '0h 00m';
  const rounded = Math.round(totalMinutes);
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  return `${h}h ${String(m).padStart(2, '0')}m`;
};

function parseTime12Or24ToMinutes(timeStr: string | null | undefined): number | null {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const trimmed = timeStr.trim();
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i.exec(trimmed);
  if (!match) return null;
  let hh = Number(match[1]);
  const mm = Number(match[2]);
  const period = match[3]?.toUpperCase();
  if (period === 'PM' && hh < 12) hh += 12;
  if (period === 'AM' && hh === 12) hh = 0;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

export function computeWorkedMinutes(
  checkIn: string | null | undefined,
  checkOut: string | null | undefined,
  storedMinutes?: number,
  isOvernight = false
): number {
  if (typeof storedMinutes === 'number' && Number.isFinite(storedMinutes) && storedMinutes > 0) {
    return Math.round(storedMinutes);
  }
  const inMin = parseTime12Or24ToMinutes(checkIn);
  const outMin = parseTime12Or24ToMinutes(checkOut);
  if (inMin !== null && outMin !== null) {
    if (outMin >= inMin) {
      return outMin - inMin;
    }
    if (isOvernight) {
      const wrapped = 1440 - inMin + outMin;
      return wrapped <= 960 ? wrapped : 0;
    }
  }
  return 0;
}

export function extractRecordMinuteBreakdown(rec: DailyAttendanceRecord | null | undefined): {
  grossWorkedMinutes: number;
  netWorkedMinutes: number;
  deductedBreakMinutes: number;
  approvedOvertimeMinutes: number;
} {
  if (!rec) {
    return {
      grossWorkedMinutes: 0,
      netWorkedMinutes: 0,
      deductedBreakMinutes: 0,
      approvedOvertimeMinutes: 0,
    };
  }
  const deductedBreakMinutes = Math.max(0, Math.round(Number(rec.deductedBreakMinutes || 0)));
  const isOvernight = Boolean(rec.isOvernight);
  const rawNet =
    typeof rec.netWorkedMinutes === 'number' && Number.isFinite(rec.netWorkedMinutes)
      ? Math.round(rec.netWorkedMinutes)
      : computeWorkedMinutes(rec.checkIn, rec.checkOut, rec.workingMinutes, isOvernight);
  const netWorkedMinutes = Math.max(0, rawNet);
  const rawGross =
    typeof rec.grossWorkedMinutes === 'number' && Number.isFinite(rec.grossWorkedMinutes)
      ? Math.round(rec.grossWorkedMinutes)
      : netWorkedMinutes > 0
        ? netWorkedMinutes + deductedBreakMinutes
        : computeWorkedMinutes(rec.checkIn, rec.checkOut, undefined, isOvernight);
  const grossWorkedMinutes = Math.max(netWorkedMinutes, rawGross);
  const approvedOvertimeMinutes =
    rec.overtimeStatus === 'Approved'
      ? Math.max(0, Math.round(Number(rec.approvedOvertimeMinutes ?? rec.overtimeMinutes ?? 0)))
      : 0;
  return {
    grossWorkedMinutes,
    netWorkedMinutes,
    deductedBreakMinutes,
    approvedOvertimeMinutes,
  };
}

/**
 * Shared single-source-of-truth day-level attendance aggregator for both Monthly Reports and Employee Calendar.
 * - Uses `multi_shift_rollup` when available without double-counting sibling `shift` docs.
 * - Aggregates multiple `recordKind === 'shift'` docs via `resolveMultiShiftDailyAttendance` when no rollup exists.
 * - Preserves overnight fallback and historical single-shift records without v2.1 fields.
 */
export function resolveAggregatedDayAttendance(params: {
  recordsForDate: DailyAttendanceRecord[];
  employee: { employeeId: string; joiningDate?: string; relievingDate?: string | null };
  dateStr: string;
  nowIst: { dateStr: string; minutesSinceMidnight: number };
  policy: any;
  leavePolicy?: LeavePolicyConfig | null;
  leavesForDate: LeaveRequest[];
  regularizationsForDate: RegularizationRequest[];
  compOffCreditsForDate: Array<{ employeeId?: string; earnedDate?: string; status?: string }>;
}) {
  const {
    recordsForDate,
    employee,
    dateStr,
    nowIst,
    policy,
    leavePolicy,
    leavesForDate,
    regularizationsForDate,
    compOffCreditsForDate,
  } = params;

  const rollups = recordsForDate.filter((r) => r.recordKind === 'multi_shift_rollup');
  const rawShifts = recordsForDate.filter((r) => r.recordKind !== 'multi_shift_rollup');
  const dedupedShiftsMap = new Map<string, DailyAttendanceRecord>();
  for (const s of rawShifts) {
    const key = String(s.id || s.shiftId || dedupedShiftsMap.size);
    if (!dedupedShiftsMap.has(key)) dedupedShiftsMap.set(key, s);
  }
  const uniqueShifts = Array.from(dedupedShiftsMap.values());

  let canonicalRecord: DailyAttendanceRecord | null = null;
  let breakdown = extractRecordMinuteBreakdown(null);
  let rollupHasOpenShift = false;
  let multiShiftAggResult: {
    agg: ReturnType<typeof resolveMultiShiftDailyAttendance>;
    shiftResults: ReturnType<typeof resolveDailyAttendanceStatus>[];
  } | null = null;

  if (rollups.length > 0) {
    const rollup = rollups[0];
    let recoveredCheckOut: string | null = rollup.checkOut || null;
    let recoveredCheckOutMs: number | null =
      typeof (rollup as any).checkOutTimestampMs === 'number'
        ? (rollup as any).checkOutTimestampMs
        : null;
    if (uniqueShifts.length > 0) {
      rollupHasOpenShift = uniqueShifts.some((s) => Boolean(s.checkIn) && !s.checkOut);
      const sortedOut = [...uniqueShifts]
        .filter((d) => Boolean(d.checkOut))
        .sort((a, b) => Number(b.checkOutTimestampMs || 0) - Number(a.checkOutTimestampMs || 0));
      if (!rollupHasOpenShift && !recoveredCheckOut && sortedOut[0]?.checkOut) {
        recoveredCheckOut = sortedOut[0].checkOut;
        recoveredCheckOutMs =
          typeof sortedOut[0].checkOutTimestampMs === 'number' ? sortedOut[0].checkOutTimestampMs : null;
      }
      const shiftSum = uniqueShifts.reduce(
        (acc, s) => {
          const b = extractRecordMinuteBreakdown(s);
          return {
            grossWorkedMinutes: acc.grossWorkedMinutes + b.grossWorkedMinutes,
            netWorkedMinutes: acc.netWorkedMinutes + b.netWorkedMinutes,
            deductedBreakMinutes: acc.deductedBreakMinutes + b.deductedBreakMinutes,
            approvedOvertimeMinutes: acc.approvedOvertimeMinutes + b.approvedOvertimeMinutes,
          };
        },
        { grossWorkedMinutes: 0, netWorkedMinutes: 0, deductedBreakMinutes: 0, approvedOvertimeMinutes: 0 }
      );
      const rBreak = extractRecordMinuteBreakdown(rollup);
      const resolvedRollupNet =
        typeof rollup.netWorkedMinutes === 'number' && rollup.netWorkedMinutes > 0
          ? rollup.netWorkedMinutes
          : rollup.workingMinutes > 0
            ? rollup.workingMinutes
            : shiftSum.netWorkedMinutes;
      const resolvedRollupGross =
        typeof rollup.grossWorkedMinutes === 'number' &&
          Number.isFinite(rollup.grossWorkedMinutes) &&
          rollup.grossWorkedMinutes > 0
          ? Math.max(Math.round(rollup.grossWorkedMinutes), shiftSum.grossWorkedMinutes)
          : shiftSum.grossWorkedMinutes;
      breakdown = {
        grossWorkedMinutes: resolvedRollupGross,
        netWorkedMinutes: resolvedRollupNet,
        deductedBreakMinutes: Math.max(rBreak.deductedBreakMinutes, shiftSum.deductedBreakMinutes),
        approvedOvertimeMinutes: Math.max(rBreak.approvedOvertimeMinutes, shiftSum.approvedOvertimeMinutes),
      };
    } else {
      rollupHasOpenShift = Boolean((rollup as any).hasOpenShift ?? !rollup.checkOut);
      breakdown = extractRecordMinuteBreakdown(rollup);
    }
    canonicalRecord = {
      ...rollup,
      checkOut: recoveredCheckOut,
      ...(recoveredCheckOutMs !== null ? { checkOutTimestampMs: recoveredCheckOutMs } : {}),
      workingMinutes: rollup.workingMinutes > 0 ? rollup.workingMinutes : breakdown.netWorkedMinutes,
    };
  } else if (uniqueShifts.length > 1) {
    const shiftResults = uniqueShifts.map((doc) => {
      const b = extractRecordMinuteBreakdown(doc);
      const enrichedDoc: DailyAttendanceRecord = {
        ...doc,
        workingMinutes: doc.workingMinutes || b.netWorkedMinutes,
      };
      return resolveDailyAttendanceStatus({
        employee,
        dateStr,
        nowIst,
        policy,
        leavePolicy,
        attendanceRecord: enrichedDoc,
        leavesForDate,
        regularizationsForDate,
        compOffCreditsForDate: compOffCreditsForDate as any,
      });
    });

    const datePolicy = resolvePolicyForDate(policy, dateStr);
    const effectiveShifts = datePolicy.shifts ?? policy?.shifts;
    const shiftsThresholdsAllEnabled = Boolean(
      Array.isArray(effectiveShifts) &&
      effectiveShifts.length > 0 &&
      effectiveShifts.every((s: any) => s.workingHourThresholds?.enabled)
    );
    const approvedHalfLeave =
      leavesForDate.find(
        (l) =>
          l.status === 'Approved' &&
          l.category !== 'Permission' &&
          !String(l.leaveType || '').toLowerCase().includes('permission') &&
          isHalfDayLeaveRecord(l)
      ) || null;
    const agg = resolveMultiShiftDailyAttendance({
      shiftResults,
      dayWorkingHourThresholds:
        datePolicy.dayWorkingHourThresholds ?? policy?.dayWorkingHourThresholds ?? null,
      shiftsThresholdsAllEnabled,
      earlyDeparturePolicy: datePolicy.earlyDeparturePolicy ?? policy?.earlyDeparturePolicy ?? null,
      ...(approvedHalfLeave ? { approvedHalfLeave } : {}),
      ...(leavePolicy ? { leavePolicy } : {}),
    });
    multiShiftAggResult = { agg, shiftResults };

    breakdown = uniqueShifts.reduce(
      (acc, s) => {
        const b = extractRecordMinuteBreakdown(s);
        return {
          grossWorkedMinutes: acc.grossWorkedMinutes + b.grossWorkedMinutes,
          netWorkedMinutes: acc.netWorkedMinutes + b.netWorkedMinutes,
          deductedBreakMinutes: acc.deductedBreakMinutes + b.deductedBreakMinutes,
          approvedOvertimeMinutes: acc.approvedOvertimeMinutes + b.approvedOvertimeMinutes,
        };
      },
      { grossWorkedMinutes: 0, netWorkedMinutes: 0, deductedBreakMinutes: 0, approvedOvertimeMinutes: 0 }
    );

    const sortedIn = [...uniqueShifts]
      .filter((d) => d.checkIn)
      .sort((a, b) => Number(a.checkInTimestampMs || 0) - Number(b.checkInTimestampMs || 0));
    const sortedOut = [...uniqueShifts]
      .filter((d) => d.checkOut)
      .sort((a, b) => Number(b.checkOutTimestampMs || 0) - Number(a.checkOutTimestampMs || 0));

    canonicalRecord = {
      id: `${employee.employeeId}_${dateStr}`,
      employeeId: employee.employeeId,
      employeeName: uniqueShifts[0].employeeName,
      date: dateStr,
      dayName: uniqueShifts[0].dayName,
      checkIn: sortedIn[0]?.checkIn || null,
      checkOut: agg.isDayFinalized ? sortedOut[0]?.checkOut || null : null,
      workingMinutes: breakdown.netWorkedMinutes,
      workingHours: breakdown.netWorkedMinutes > 0 ? formatMinutesToHoursText(breakdown.netWorkedMinutes) : '-',
      breakDuration: '-',
      netWorkedMinutes: breakdown.netWorkedMinutes,
      grossWorkedMinutes: breakdown.grossWorkedMinutes,
      deductedBreakMinutes: breakdown.deductedBreakMinutes,
      approvedOvertimeMinutes: breakdown.approvedOvertimeMinutes,
      overtimeStatus: breakdown.approvedOvertimeMinutes > 0 ? 'Approved' : 'None',
      status: (agg.isDayFinalized ? agg.status : 'Incomplete') as any,
      payableDays: agg.payableDays,
      lossOfPayDays: agg.lossOfPayDays,
      recordKind: 'multi_shift_rollup',
      location: uniqueShifts[0].location,
      mapsUrl: uniqueShifts[0].mapsUrl,
    };
  } else if (uniqueShifts.length === 1) {
    const single = uniqueShifts[0];
    breakdown = extractRecordMinuteBreakdown(single);
    canonicalRecord = {
      ...single,
      workingMinutes: single.workingMinutes || breakdown.netWorkedMinutes,
    };
  }

  let resolved = resolveDailyAttendanceStatus({
    employee,
    dateStr,
    nowIst,
    policy,
    leavePolicy,
    attendanceRecord: canonicalRecord,
    leavesForDate,
    regularizationsForDate,
    compOffCreditsForDate: compOffCreditsForDate as any,
  });

  if (
    multiShiftAggResult &&
    !resolved.isRegularized &&
    !resolved.isWeekend &&
    !resolved.isHoliday &&
    resolved.status !== 'Leave' &&
    resolved.status !== 'Holiday' &&
    resolved.status !== 'Weekly Off' &&
    resolved.status !== 'Weekly Off – Pending Approval' &&
    resolved.status !== 'Weekly Off – Approved' &&
    resolved.status !== 'Weekly Off – Rejected' &&
    resolved.status !== 'Not Applicable' &&
    resolved.status !== 'Upcoming'
  ) {
    const { agg, shiftResults } = multiShiftAggResult;
    const finalizedStatus = (agg.isDayFinalized ? agg.status : 'Incomplete') as typeof resolved.status;
    resolved = {
      ...resolved,
      status: finalizedStatus,
      payableDays: agg.isDayFinalized ? agg.payableDays : 0,
      lossOfPayDays: agg.isDayFinalized ? agg.lossOfPayDays : 0,
      isPaidDay: agg.isDayFinalized ? agg.payableDays > 0 : false,
      isHalfDay: agg.isDayFinalized && agg.status === 'Half Day',
      isLate: shiftResults.some((r) => r.isLate),
      lateMinutes: shiftResults.reduce((sum, r) => sum + (r.lateMinutes || 0), 0),
    };
  }

  // Unfinalized multi-shift rollup where all recorded shifts have checked out (remaining assigned shift pending):
  // keep Incomplete status and payableDays=0, but preserve actual checkOut and avoid false Missing Check-Out wording.
  const isUnfinalizedClosedMultiShift =
    canonicalRecord?.recordKind === 'multi_shift_rollup' &&
    canonicalRecord.status === 'Incomplete' &&
    !rollupHasOpenShift &&
    Boolean(canonicalRecord.checkIn) &&
    Boolean(canonicalRecord.checkOut) &&
    !resolved.isRegularized &&
    !resolved.isWeekend &&
    !resolved.isHoliday &&
    resolved.status !== 'Leave' &&
    resolved.status !== 'Holiday' &&
    resolved.status !== 'Weekly Off' &&
    resolved.status !== 'Weekly Off – Pending Approval' &&
    resolved.status !== 'Weekly Off – Approved' &&
    resolved.status !== 'Weekly Off – Rejected' &&
    resolved.status !== 'Not Applicable';

  if (isUnfinalizedClosedMultiShift) {
    resolved = {
      ...resolved,
      status: 'Incomplete',
      checkIn: canonicalRecord!.checkIn || null,
      checkOut: canonicalRecord!.checkOut || null,
      payableDays: 0,
      lossOfPayDays: 0,
      isPaidDay: false,
      notes: resolved.isRegularizationPending
        ? 'Incomplete (Additional shift pending) — Regularization Pending'
        : 'Shift completed — remaining assigned shift pending',
    };
  }

  const effectiveNet =
    canonicalRecord?.recordKind === 'multi_shift_rollup' && breakdown.netWorkedMinutes > 0
      ? breakdown.netWorkedMinutes
      : resolved.workingMinutes > 0
        ? resolved.workingMinutes
        : breakdown.netWorkedMinutes;
  const effectiveGross = Math.max(breakdown.grossWorkedMinutes, effectiveNet + breakdown.deductedBreakMinutes);

  return {
    resolved,
    canonicalRecord,
    grossWorkedMinutes: effectiveGross,
    netWorkedMinutes: effectiveNet,
    deductedBreakMinutes: breakdown.deductedBreakMinutes,
    approvedOvertimeMinutes: breakdown.approvedOvertimeMinutes,
  };
}

function isHalfDayLeaveRecord(leave: LeaveRequest): boolean {
  const normalized = (leave.leaveType || '').toLowerCase();
  return normalized.includes('half day') || leave.days === 0.5;
}

export const calculateEmployeeMonthlyAttendance = (
  employee: EmployeeDirectoryItem,
  year: number,
  month: number, // 0-indexed (0 = Jan, 11 = Dec)
  leaves: LeaveRequest[],
  regularizations: RegularizationRequest[],
  historicalRecords: DailyAttendanceRecord[] = [],
  systemDate: Date = getIstNow(),
  calendarPolicy?: AttendanceCalendarPolicyConfig,
  compOffCredits: Array<{ employeeId?: string; earnedDate?: string; status?: string }> = [],
  leavePolicy?: LeavePolicyConfig | null
): EmployeeMonthlySummary => {
  const basePolicyWithDefaults: AttendanceCalendarPolicyConfig = {
    ...calendarPolicy,
    holidays: calendarPolicy?.holidays ?? [],
    weeklyOffDays: calendarPolicy?.weeklyOffDays ?? [0, 6],
  };
  const periodAnchorDate = formatIsoDate(year, month, 15);
  const periodPolicy = resolvePolicyForDate(basePolicyWithDefaults, periodAnchorDate);
  const cycleRange = getAttendanceCycleRange(
    year,
    month,
    periodPolicy.attendanceCycleStartDay ?? calendarPolicy?.attendanceCycleStartDay ?? 1
  );
  const totalCalendarDays = cycleRange.daysInCycle;
  const dailyRecords: EmployeeDailyDetail[] = [];

  const configuredHolidays = periodPolicy.holidays ?? [];
  const configuredWeeklyOffs = periodPolicy.weeklyOffDays ?? [0, 6];
  const nowParts = getCompanyNowParts(periodPolicy.timezone || calendarPolicy?.timezone, systemDate);
  const shiftPolicy = {
    shiftStart: periodPolicy.shiftStart || '',
    shiftEnd: periodPolicy.shiftEnd || '',
    gracePeriodMinutes: periodPolicy.gracePeriodMinutes ?? 10,
    absenceProcessingDelayMinutes: periodPolicy.absenceProcessingDelayMinutes ?? 30,
    attendanceGoLiveDate: normalizeToIsoDateString(periodPolicy.attendanceGoLiveDate) || null,
    attendanceCycleStartDay: periodPolicy.attendanceCycleStartDay ?? calendarPolicy?.attendanceCycleStartDay ?? 1,
    timezone: periodPolicy.timezone || calendarPolicy?.timezone || 'UTC',
    weeklyOffDays: configuredWeeklyOffs,
    holidays: configuredHolidays,
    workingHourThresholds: periodPolicy.workingHourThresholds ?? null,
    earlyDeparturePolicy: periodPolicy.earlyDeparturePolicy ?? null,
    latePolicy: periodPolicy.latePolicy ?? null,
    ...(periodPolicy.shifts ?? (calendarPolicy as any)?.shifts
      ? { shifts: periodPolicy.shifts ?? (calendarPolicy as any)?.shifts }
      : {}),
    dayWorkingHourThresholds:
      periodPolicy.dayWorkingHourThresholds ?? (calendarPolicy as any)?.dayWorkingHourThresholds ?? null,
    policyVersions: calendarPolicy?.policyVersions,
  };

  const todayIso = nowParts.dateStr;
  const employeeJoiningIso = normalizeToIsoDateString(employee.joiningDate);
  const employeeRelievingIso = normalizeToIsoDateString(employee.relievingDate);
  const empIdLower = (employee.employeeId || '').trim().toLowerCase();
  const empNameLower = (employee.fullName || '').trim().toLowerCase();

  let totalWorkingDays = 0;
  let daysPresent = 0;
  let workedOffDays = 0;
  let halfDays = 0;
  let daysAbsent = 0;
  let notMarkedDays = 0;
  let regularizationPendingDays = 0;
  let approvedPaidLeaveDays = 0;
  let approvedUnpaidLeaveDays = 0;
  let pendingLeaveDays = 0;
  let weeklyOffDays = 0;
  let holidays = 0;
  let lateArrivals = 0;
  let permissionRecords = 0;
  let approvedRegularizations = 0;
  let totalCheckIns = 0;
  let totalCheckOuts = 0;
  let missingAttendanceRecords = 0;
  let totalWorkingMinutes = 0;
  let totalGrossWorkedMinutes = 0;
  let totalNetWorkedMinutes = 0;
  let totalDeductedBreakMinutes = 0;
  let totalApprovedOvertimeMinutes = 0;
  let daysWithLoggedHours = 0;
  let lossOfPayDays = 0;
  let totalPayableDays = 0;

  // Scope leaves, regularizations, and historical records strictly to this employee
  const empLeaves = leaves.filter((l) => {
    if (l.employeeId) return l.employeeId.trim().toLowerCase() === empIdLower;
    return (l.employeeName || '').trim().toLowerCase() === empNameLower;
  });

  const empRegs = regularizations.filter((r) => {
    if (r.employeeId) return r.employeeId.trim().toLowerCase() === empIdLower;
    return (r.employeeName || '').trim().toLowerCase() === empNameLower;
  });

  const empHistoryByDate = new Map<string, DailyAttendanceRecord[]>();
  for (const h of historicalRecords) {
    if (!h.employeeId || h.employeeId.trim().toLowerCase() !== empIdLower) continue;
    const normDate = normalizeToIsoDateString(h.date);
    if (!normDate) continue;
    const bucket = empHistoryByDate.get(normDate) || [];
    bucket.push(h);
    empHistoryByDate.set(normDate, bucket);
  }

  for (const dateFormatted of cycleRange.dates) {
    const weekday = getWeekdayFromIso(dateFormatted);
    const dayName = WEEKDAY_SHORT[weekday] || 'Day';
    const recordsForDate = empHistoryByDate.get(dateFormatted) || [];
    const dayLeaves = empLeaves.filter((l) => isLeaveActiveOnDate(l, dateFormatted));
    const matchingRegs = empRegs.filter((r) => normalizeToIsoDateString(r.date) === dateFormatted);

    const dayAgg = resolveAggregatedDayAttendance({
      recordsForDate,
      employee: {
        employeeId: employee.employeeId,
        joiningDate: employeeJoiningIso,
        relievingDate: employeeRelievingIso,
      },
      dateStr: dateFormatted,
      nowIst: {
        dateStr: nowParts.dateStr,
        minutesSinceMidnight: nowParts.hour * 60 + nowParts.minute,
      },
      policy: shiftPolicy,
      leavePolicy,
      leavesForDate: dayLeaves,
      regularizationsForDate: matchingRegs,
      compOffCreditsForDate: compOffCredits,
    });
    const resolved = dayAgg.resolved;

    if (
      resolved.status !== 'Not Applicable' &&
      resolved.status !== 'Upcoming' &&
      !resolved.isWeekend &&
      !resolved.isHoliday
    ) {
      totalWorkingDays += 1;
    }

    if (resolved.status === 'Weekly Off') {
      weeklyOffDays += 1;
    } else if (resolved.status === 'Holiday') {
      holidays += 1;
      if (resolved.isWorkedOffDay) workedOffDays += 1;
    } else if (
      resolved.status === 'Weekly Off – Pending Approval' ||
      resolved.status === 'Weekly Off – Approved' ||
      resolved.status === 'Weekly Off – Rejected'
    ) {
      weeklyOffDays += 1;
      if (resolved.isWorkedOffDay) workedOffDays += 1;
    } else if (resolved.status === 'Present') {
      daysPresent += 1;
    } else if (resolved.status === 'Half Day') {
      halfDays += 1;
    } else if (resolved.status === 'Absent') {
      daysAbsent += 1;
    } else if (resolved.status === 'Not Marked') {
      notMarkedDays += 1;
    } else if (resolved.status === 'Regularization Pending') {
      regularizationPendingDays += 1;
    } else if (resolved.status === 'Leave') {
      if (resolved.payableDays > 0) approvedPaidLeaveDays += 1;
      else if (dayLeaves.some((l) => l.status === 'Approved')) approvedUnpaidLeaveDays += 1;
      else pendingLeaveDays += 1;
    }

    if (resolved.isLate) lateArrivals += 1;
    if (resolved.hasPermission) permissionRecords += 1;
    if (resolved.isRegularized) approvedRegularizations += 1;

    const hasIn = Boolean(resolved.checkIn);
    const hasOut = Boolean(resolved.checkOut);
    if (hasIn) totalCheckIns += 1;
    if (hasOut) totalCheckOuts += 1;
    if (
      (hasIn && !hasOut && dateFormatted < todayIso && resolved.status !== 'Not Applicable' && resolved.status !== 'Upcoming') ||
      resolved.status === 'Incomplete'
    ) {
      missingAttendanceRecords += 1;
    }
    if (dayAgg.netWorkedMinutes > 0) {
      totalWorkingMinutes += dayAgg.netWorkedMinutes;
      daysWithLoggedHours += 1;
    }
    totalGrossWorkedMinutes += dayAgg.grossWorkedMinutes;
    totalNetWorkedMinutes += dayAgg.netWorkedMinutes;
    totalDeductedBreakMinutes += dayAgg.deductedBreakMinutes;
    totalApprovedOvertimeMinutes += dayAgg.approvedOvertimeMinutes;

    totalPayableDays += resolved.payableDays;
    lossOfPayDays += resolved.lossOfPayDays;

    dailyRecords.push({
      date: dateFormatted,
      dayName,
      status: resolved.status,
      checkIn: resolved.checkIn,
      checkOut: resolved.checkOut,
      workingMinutes: dayAgg.netWorkedMinutes,
      workingHours: dayAgg.netWorkedMinutes > 0 ? formatMinutesToHoursText(dayAgg.netWorkedMinutes) : '-',
      grossWorkedMinutes: dayAgg.grossWorkedMinutes,
      netWorkedMinutes: dayAgg.netWorkedMinutes,
      deductedBreakMinutes: dayAgg.deductedBreakMinutes,
      approvedOvertimeMinutes: dayAgg.approvedOvertimeMinutes,
      isLate: resolved.isLate,
      isHalfDay: resolved.isHalfDay,
      isWeekend: resolved.isWeekend,
      isHoliday: resolved.isHoliday,
      hasPermission: resolved.hasPermission,
      isRegularized: resolved.isRegularized,
      isPaidDay: resolved.isPaidDay,
      payableDays: resolved.payableDays,
      lossOfPayDays: resolved.lossOfPayDays,
      notes: resolved.notes,
    });
  }

  const totalWorkingHours = formatMinutesToHoursText(totalWorkingMinutes);
  const avgDailyWorkingHours =
    daysWithLoggedHours > 0
      ? formatMinutesToHoursText(totalWorkingMinutes / daysWithLoggedHours)
      : '0h 00m';

  const attendancePercentage =
    totalWorkingDays > 0
      ? Math.min(
        100,
        Math.round(
          ((daysPresent + halfDays * 0.5 + approvedPaidLeaveDays) / totalWorkingDays) * 1000
        ) / 10
      )
      : 0;

  return {
    employeeId: employee.employeeId,
    employeeName: employee.fullName,
    department: employee.department,
    designation: employee.designation,
    joiningDate: employee.joiningDate || '-',
    month,
    year,
    periodStartDate: cycleRange.startDate,
    periodEndDate: cycleRange.endDate,
    totalDaysInMonth: totalCalendarDays,
    totalCalendarDays,
    totalWorkingDays,
    daysPresent,
    workedOffDays,
    halfDays,
    daysAbsent,
    notMarkedDays,
    regularizationPendingDays,
    approvedPaidLeaveDays,
    approvedUnpaidLeaveDays,
    pendingLeaveDays,
    weeklyOffDays,
    holidays,
    lateArrivals,
    permissionRecords,
    approvedRegularizations,
    totalCheckIns,
    totalCheckOuts,
    missingAttendanceRecords,
    totalWorkingHours,
    totalWorkingMinutes,
    totalGrossWorkedMinutes,
    totalNetWorkedMinutes,
    totalDeductedBreakMinutes,
    totalApprovedOvertimeMinutes,
    avgDailyWorkingHours,
    attendancePercentage,
    totalPayableDays,
    lossOfPayDays,
    dailyRecords,
  };
};

export function calculateAllEmployeesMonthlyAttendance(params: {
  employees: EmployeeDirectoryItem[];
  year: number;
  month: number;
  leaves: LeaveRequest[];
  regularizations: RegularizationRequest[];
  historicalRecords?: DailyAttendanceRecord[];
  department?: string;
  employeeId?: string;
  systemDate?: Date;
  calendarPolicy?: AttendanceCalendarPolicyConfig;
  compOffCredits?: Array<{ employeeId?: string; earnedDate?: string; status?: string }>;
  leavePolicy?: LeavePolicyConfig | null;
}): EmployeeMonthlySummary[] {
  const {
    employees,
    year,
    month,
    leaves,
    regularizations,
    historicalRecords = [],
    department,
    employeeId,
    systemDate = getIstNow(),
    calendarPolicy,
    compOffCredits = [],
    leavePolicy,
  } = params;

  let filtered = employees;
  if (department && department !== 'All') {
    filtered = filtered.filter((e) => e.department === department);
  }
  if (employeeId && employeeId !== 'All') {
    filtered = filtered.filter((e) => e.employeeId === employeeId);
  }

  return filtered.map((emp) =>
    calculateEmployeeMonthlyAttendance(
      emp,
      year,
      month,
      leaves,
      regularizations,
      historicalRecords,
      systemDate,
      calendarPolicy,
      compOffCredits,
      leavePolicy
    )
  );
}

const SUMMARY_CSV_HEADERS = [
  'Employee ID',
  'Employee Name',
  'Department',
  'Designation',
  'Joining Date',
  'Month-Year',
  'Total Calendar Days',
  'Working Days (Elapsed)',
  'Present Days',
  'Half Days',
  'Absent Days',
  'Approved Paid Leaves',
  'Approved Unpaid Leaves',
  'Pending Leaves',
  'Weekly Offs',
  'Company Holidays',
  'Late Arrivals',
  'Permission Records',
  'Approved Regularizations',
  'Total Check-Ins',
  'Total Check-Outs',
  'Missing Punches',
  'Total Working Hours',
  'Avg Daily Hours',
  'Attendance Rate (%)',
  'Total Payable Days',
  'Loss of Pay (LOP) Days',
  'Worked Off/Hol Days',
  'Gross Worked (Mins)',
  'Net Worked (Mins)',
  'Deducted Break (Mins)',
  'Approved Overtime (Mins)',
];

export const generateMonthlyAttendanceCSV = (
  summaries: EmployeeMonthlySummary[],
  month: number,
  year: number
): string => {
  const monthLabel = `${MONTH_NAMES[month] || month} ${year}`;
  const lines: string[] = [SUMMARY_CSV_HEADERS.map(sanitizeCsvCell).join(',')];

  for (const s of summaries) {
    const row = [
      s.employeeId,
      s.employeeName,
      s.department,
      s.designation,
      s.joiningDate,
      monthLabel,
      s.totalCalendarDays,
      s.totalWorkingDays,
      s.daysPresent,
      s.halfDays,
      s.daysAbsent,
      s.approvedPaidLeaveDays,
      s.approvedUnpaidLeaveDays,
      s.pendingLeaveDays,
      s.weeklyOffDays,
      s.holidays,
      s.lateArrivals,
      s.permissionRecords,
      s.approvedRegularizations,
      s.totalCheckIns,
      s.totalCheckOuts,
      s.missingAttendanceRecords,
      s.totalWorkingHours,
      s.avgDailyWorkingHours,
      `${s.attendancePercentage}%`,
      s.totalPayableDays,
      s.lossOfPayDays,
      s.workedOffDays,
      s.totalGrossWorkedMinutes,
      s.totalNetWorkedMinutes,
      s.totalDeductedBreakMinutes,
      s.totalApprovedOvertimeMinutes,
    ];
    lines.push(row.map(sanitizeCsvCell).join(','));
  }

  return '\uFEFF' + lines.join('\r\n');
};

const DAILY_CSV_HEADERS = [
  'Employee ID',
  'Employee Name',
  'Department',
  'Date',
  'Day',
  'Status',
  'Check-In',
  'Check-Out',
  'Working Hours',
  'Late Arrival',
  'Regularized',
  'Permission',
  'Payable Day',
  'Payable Days',
  'LOP Days',
  'Notes / Holiday / Leave Type',
  'Gross Worked (Mins)',
  'Net Worked (Mins)',
  'Deducted Break (Mins)',
  'Approved Overtime (Mins)',
];

export const generateDailyAttendanceCSV = (
  summaries: EmployeeMonthlySummary[],
  _month: number,
  _year: number
): string => {
  const lines: string[] = [DAILY_CSV_HEADERS.map(sanitizeCsvCell).join(',')];

  for (const s of summaries) {
    for (const d of s.dailyRecords) {
      const row = [
        s.employeeId,
        s.employeeName,
        s.department,
        d.date,
        d.dayName,
        d.status,
        d.checkIn || '-',
        d.checkOut || '-',
        d.workingHours,
        d.isLate ? 'Yes' : 'No',
        d.isRegularized ? 'Yes' : 'No',
        d.hasPermission ? 'Yes' : 'No',
        d.isPaidDay ? 'Yes' : 'No',
        d.payableDays,
        d.lossOfPayDays,
        d.notes || d.holidayName || d.leaveType || '-',
        d.grossWorkedMinutes,
        d.netWorkedMinutes,
        d.deductedBreakMinutes,
        d.approvedOvertimeMinutes,
      ];
      lines.push(row.map(sanitizeCsvCell).join(','));
    }
  }

  return '\uFEFF' + lines.join('\r\n');
};

export function buildMonthlyWorkbookSheets(
  summaries: EmployeeMonthlySummary[],
  month: number,
  year: number,
  includeDailyDetails = true
): XlsxSheetInput[] {
  const monthLabel = `${MONTH_NAMES[month] || month} ${year}`;
  const generatedLabel = `Generated: ${getIstDateString()} IST | Records reflect actual verified punches & approved leaves only`;

  const summarySheet: XlsxSheetInput = {
    name: 'Monthly Summary',
    columns: [
      14, 24, 24, 24, 14, 16, 12, 12, 12, 12, 12, 14, 14, 12, 12, 14, 12, 12, 14, 12, 12, 12, 16,
      14, 14, 16, 16, 16, 16, 16, 16, 16,
    ],
    merges: ['A1:AF1', 'A2:AF2'],
    rows: [
      [{ value: `MSIR HRMS - Monthly Attendance & Salary Audit (${monthLabel})`, style: 'title' }],
      [{ value: generatedLabel, style: 'subtitle' }],
      SUMMARY_CSV_HEADERS.map((h) => ({ value: h, style: 'header' })),
      ...summaries.map((s) => [
        { value: s.employeeId, style: 'bold' as const },
        s.employeeName,
        s.department,
        s.designation,
        s.joiningDate,
        monthLabel,
        s.totalCalendarDays,
        s.totalWorkingDays,
        s.daysPresent,
        s.halfDays,
        s.daysAbsent,
        s.approvedPaidLeaveDays,
        s.approvedUnpaidLeaveDays,
        s.pendingLeaveDays,
        s.weeklyOffDays,
        s.holidays,
        s.lateArrivals,
        s.permissionRecords,
        s.approvedRegularizations,
        s.totalCheckIns,
        s.totalCheckOuts,
        s.missingAttendanceRecords,
        s.totalWorkingHours,
        s.avgDailyWorkingHours,
        `${s.attendancePercentage}%`,
        { value: s.totalPayableDays, style: 'bold' as const },
        s.lossOfPayDays,
        s.workedOffDays,
        s.totalGrossWorkedMinutes,
        s.totalNetWorkedMinutes,
        s.totalDeductedBreakMinutes,
        s.totalApprovedOvertimeMinutes,
      ]),
    ],
  };

  if (!includeDailyDetails) {
    return [summarySheet];
  }

  const dailySheet: XlsxSheetInput = {
    name: 'Daily Audit Log',
    columns: [14, 24, 22, 13, 8, 16, 12, 12, 13, 11, 11, 11, 11, 12, 10, 36, 16, 16, 16, 16],
    merges: ['A1:T1'],
    rows: [
      [{ value: `Daily Attendance Audit Trail (${monthLabel})`, style: 'title' }],
      DAILY_CSV_HEADERS.map((h) => ({ value: h, style: 'header' })),
      ...summaries.flatMap((s) =>
        s.dailyRecords.map((d) => [
          s.employeeId,
          s.employeeName,
          s.department,
          d.date,
          d.dayName,
          d.status,
          d.checkIn || '-',
          d.checkOut || '-',
          d.workingHours,
          d.isLate ? 'Yes' : 'No',
          d.isRegularized ? 'Yes' : 'No',
          d.hasPermission ? 'Yes' : 'No',
          d.isPaidDay ? 'Yes' : 'No',
          d.payableDays,
          d.lossOfPayDays,
          d.notes || d.holidayName || d.leaveType || '-',
          d.grossWorkedMinutes,
          d.netWorkedMinutes,
          d.deductedBreakMinutes,
          d.approvedOvertimeMinutes,
        ])
      ),
    ],
  };

  return [summarySheet, dailySheet];
}

export const generateMonthlyAttendanceXlsxBytes = (
  summaries: EmployeeMonthlySummary[],
  month: number,
  year: number,
  includeDailyDetails = true
): Uint8Array => {
  return generateWorkbookXlsxBytes(
    buildMonthlyWorkbookSheets(summaries, month, year, includeDailyDetails)
  );
};

export const generateMonthlyAttendanceXlsxBlob = (
  summaries: EmployeeMonthlySummary[],
  month: number,
  year: number,
  includeDailyDetails = true
): Blob => {
  return generateWorkbookXlsxBlob(
    buildMonthlyWorkbookSheets(summaries, month, year, includeDailyDetails)
  );
};

/**
 * Legacy SpreadsheetML XML exporter retained for compatibility; XML-escaped and with accurate column span.
 */
export const generateMonthlyAttendanceExcelXML = (
  summaries: EmployeeMonthlySummary[],
  month: number,
  year: number,
  includeDailyDetails = true
): string => {
  const sheets = buildMonthlyWorkbookSheets(summaries, month, year, includeDailyDetails);
  const worksheetsXml = sheets
    .map((sheet) => {
      const colSpan = Math.max(0, (sheet.columns?.length || 1) - 1);
      const rowsXml = sheet.rows
        .map((row, idx) => {
          const isTitle = idx === 0;
          const cells = row
            .map((cell) => {
              const raw =
                cell !== null && typeof cell === 'object' && 'value' in cell
                  ? cell.value
                  : cell;
              const isNum = typeof raw === 'number' && Number.isFinite(raw);
              const val = isNum ? String(raw) : escapeXml(raw ?? '');
              const mergeAttr = isTitle && row.length === 1 ? ` ss:MergeAcross="${colSpan}"` : '';
              return `<Cell${mergeAttr}><Data ss:Type="${isNum ? 'Number' : 'String'}">${val}</Data></Cell>`;
            })
            .join('');
          return `<Row>${cells}</Row>`;
        })
        .join('');
      return `<Worksheet ss:Name="${escapeXml(sheet.name)}"><Table>${rowsXml}</Table></Worksheet>`;
    })
    .join('');

  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<?mso-application progid="Excel.Sheet"?>` +
    `<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">` +
    worksheetsXml +
    `</Workbook>`
  );
};

export const downloadFileBlob = (
  content: Blob | string,
  filename: string,
  mimeType: string
) => {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};
