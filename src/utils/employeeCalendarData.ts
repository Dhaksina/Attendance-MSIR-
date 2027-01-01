import {
  CompOffCredit,
  DailyAttendanceRecord,
  EmployeeDirectoryItem,
  LeavePolicyConfig,
  LeaveRequest,
  RegularizationRequest,
} from '../types';
import {
  formatIsoDate,
  getCompanyNowParts,
  getDaysInMonthUtc,
  getIstNow,
  getWeekdayFromIso,
  normalizeToIsoDateString,
} from './dateUtils';
import {
  AttendanceCalendarPolicyConfig,
  extractRecordMinuteBreakdown,
  formatMinutesToHoursText,
  resolveAggregatedDayAttendance,
} from './monthlyAttendanceReport';
import { isLeaveActiveOnDate } from './attendanceStatusEngine';

export type CalendarDisplayStatus =
  | 'Present'
  | 'Incomplete'
  | 'Absent'
  | 'Not Marked'
  | 'Regularization Pending'
  | 'Half Day Leave'
  | 'Leave'
  | 'Weekend'
  | 'Weekly Off – Pending Approval'
  | 'Weekly Off – Approved'
  | 'Weekly Off – Rejected'
  | 'Holiday'
  | 'Upcoming'
  | 'Not Applicable';

export const CALENDAR_STATUS_STYLES = {
  Present: 'bg-[#3D78C5] text-white hover:bg-[#285da6] shadow-soft-xs',
  Incomplete: 'bg-[#D97706] text-white hover:bg-[#B45309] shadow-soft-xs font-bold',
  HalfDay: 'bg-[#F97316] text-white hover:bg-[#ea580c] shadow-soft-xs font-bold',
  Leave: 'bg-[#F5C542] text-[#172033] hover:bg-[#e0b236] shadow-soft-xs font-bold',
  Absent: 'bg-[#EF4444] text-white hover:bg-red-600 shadow-soft-xs',
  Holiday: 'bg-[#DCFCE7] text-[#166534] border border-[#86EFAC] hover:bg-[#BBF7D0]',
  Weekend: 'bg-[#DCE8F5] text-[#1E3A5F] border border-[#B8CEE6] hover:bg-[#CFE0F2]',
  WeeklyOffPending: 'bg-[#D97706] text-white hover:bg-[#B45309] shadow-soft-xs font-bold',
  WeeklyOffApproved: 'bg-[#0D9488] text-white hover:bg-[#0F766E] shadow-soft-xs font-bold',
  WeeklyOffRejected: 'bg-[#FEE2E2] text-[#991B1B] border border-[#FCA5A5] hover:bg-[#FECACA] font-semibold',
  Upcoming: 'bg-[#E5E7EB] text-[#374151] border border-[#D1D5DB] hover:bg-[#D1D5DB]',
} as const;

export interface CalendarShiftDetail {
  id: string;
  shiftId?: string;
  checkIn: string | null;
  checkOut: string | null;
  grossHours: string;
  netHours: string;
  breakDuration: string;
  status: string;
}

export interface CalendarDayCell {
  day: number;
  dateStr: string;
  dayName: string;
  isToday: boolean;
  status: CalendarDisplayStatus;
  subLabel?: string;
  checkIn?: string | null;
  checkOut?: string | null;
  workingHours?: string;
  grossWorkingHours?: string;
  breakDuration?: string;
  shiftDetails?: CalendarShiftDetail[];
  location?: string;
  mapsUrl?: string;
  note?: string;
  workedOnOffDay?: boolean;
  payableDays?: number;
  lossOfPayDays?: number;
}

export interface EmployeeMonthCalendarSummary {
  year: number;
  month: number; // 0-indexed (0=Jan..11=Dec)
  daysInMonth: number;
  firstDayOfWeek: number;
  cells: CalendarDayCell[];
  totalWorkingDays: number;
  presentDays: number;
  workedOffDays: number;
  absentDays: number;
  notMarkedDays: number;
  regularizationPendingDays: number;
  halfDayLeaves: number;
  holidaysAndWeekends: number;
  totalWorkingMinutes: number;
  totalWorkingHours: string;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const computeEmployeeMonthCalendar = (
  employee: EmployeeDirectoryItem,
  year: number,
  month: number, // 0-indexed
  attendanceHistory: DailyAttendanceRecord[],
  leaveRequests: LeaveRequest[],
  regularizationRequests: RegularizationRequest[],
  today: Date = getIstNow(),
  calendarPolicy?: AttendanceCalendarPolicyConfig,
  compOffCredits: CompOffCredit[] = [],
  leavePolicy?: LeavePolicyConfig | null
): EmployeeMonthCalendarSummary => {
  const daysInMonth = getDaysInMonthUtc(year, month);
  const firstDayOfWeek = getWeekdayFromIso(formatIsoDate(year, month, 1));
  const empIdLower = (employee.employeeId || '').trim().toLowerCase();
  const nowParts = getCompanyNowParts(calendarPolicy?.timezone, today);
  const todayIso = nowParts.dateStr;
  const configuredHolidays = calendarPolicy?.holidays ?? [];
  const configuredWeeklyOffs = calendarPolicy?.weeklyOffDays ?? [0, 6];

  const policy = {
    shiftStart: calendarPolicy?.shiftStart || '',
    shiftEnd: calendarPolicy?.shiftEnd || '',
    gracePeriodMinutes: calendarPolicy?.gracePeriodMinutes ?? 10,
    absenceProcessingDelayMinutes: calendarPolicy?.absenceProcessingDelayMinutes ?? 30,
    attendanceGoLiveDate: calendarPolicy?.attendanceGoLiveDate ?? null,
    attendanceCycleStartDay: calendarPolicy?.attendanceCycleStartDay ?? 1,
    timezone: calendarPolicy?.timezone || 'UTC',
    weeklyOffDays: configuredWeeklyOffs,
    holidays: configuredHolidays,
    workingHourThresholds: (calendarPolicy as any)?.workingHourThresholds ?? null,
    earlyDeparturePolicy: (calendarPolicy as any)?.earlyDeparturePolicy ?? null,
    latePolicy: (calendarPolicy as any)?.latePolicy ?? null,
    policyVersions: calendarPolicy?.policyVersions,
  };

  const empHistoryByDate = new Map<string, DailyAttendanceRecord[]>();
  for (const h of attendanceHistory) {
    if (!h.employeeId || h.employeeId.trim().toLowerCase() !== empIdLower) continue;
    const norm = normalizeToIsoDateString(h.date);
    if (!norm) continue;
    const bucket = empHistoryByDate.get(norm) || [];
    bucket.push(h);
    empHistoryByDate.set(norm, bucket);
  }
  const empLeaves = leaveRequests.filter(
    (l) => Boolean(l.employeeId) && l.employeeId!.trim().toLowerCase() === empIdLower
  );
  const empRegs = regularizationRequests.filter(
    (r) => Boolean(r.employeeId) && r.employeeId!.trim().toLowerCase() === empIdLower
  );

  const cells: CalendarDayCell[] = [];
  let totalWorkingDays = 0;
  let presentDays = 0;
  let workedOffDays = 0;
  let absentDays = 0;
  let notMarkedDays = 0;
  let regularizationPendingDays = 0;
  let halfDayLeaves = 0;
  let holidaysAndWeekends = 0;
  let totalWorkingMinutes = 0;

  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = formatIsoDate(year, month, day);
    const weekday = getWeekdayFromIso(dateStr);
    const dayName = DAY_NAMES[weekday] || 'Day';
    const isToday = dateStr === todayIso;

    const recordsForDate = empHistoryByDate.get(dateStr) || [];
    const leavesForDate = empLeaves.filter((l) => isLeaveActiveOnDate(l, dateStr));
    const regsForDate = empRegs.filter((r) => normalizeToIsoDateString(r.date) === dateStr);
    const compOffCreditsForDate = compOffCredits.filter(
      (c) =>
        (c.employeeId || '').trim().toLowerCase() === empIdLower &&
        normalizeToIsoDateString(c.earnedDate) === dateStr
    );

    const dayAgg = resolveAggregatedDayAttendance({
      recordsForDate,
      employee,
      dateStr,
      nowIst: { dateStr: nowParts.dateStr, minutesSinceMidnight: nowParts.hour * 60 + nowParts.minute },
      policy,
      leavePolicy,
      leavesForDate,
      regularizationsForDate: regsForDate,
      compOffCreditsForDate,
    });
    const resolved = dayAgg.resolved;
    const hist = dayAgg.canonicalRecord;

    let status: CalendarDisplayStatus = 'Upcoming';
    let subLabel: string | undefined;
    let workingHours: string | undefined =
      dayAgg.netWorkedMinutes > 0 ? formatMinutesToHoursText(dayAgg.netWorkedMinutes) : undefined;
    let location: string | undefined = hist?.location || (isToday ? employee.todayLocation : undefined);
    let mapsUrl: string | undefined = hist?.mapsUrl || (isToday ? employee.todayMapsUrl : undefined);
    const workedOnOffDay = resolved.isWorkedOffDay;

    if (resolved.status === 'Not Applicable') {
      status = 'Not Applicable';
      subLabel = resolved.notes.includes('Go-Live')
        ? 'Pre-Go-Live'
        : resolved.notes.includes('joining')
          ? 'Pre-Joining'
          : 'Post-Relieving';
    } else if (resolved.isFuture) {
      if (resolved.status === 'Leave') {
        status = 'Leave';
        subLabel = resolved.leaveType;
      } else if (resolved.status === 'Holiday') {
        status = 'Holiday';
        subLabel = resolved.holidayName || 'Holiday';
      } else if (resolved.status === 'Weekly Off') {
        status = 'Weekend';
        subLabel = 'Weekend';
      } else {
        status = 'Upcoming';
      }
    } else if (resolved.isHoliday || resolved.isWeekend) {
      holidaysAndWeekends += 1;
      if (resolved.isHoliday) {
        status = 'Holiday';
        subLabel = resolved.holidayName || 'Holiday';
        if (resolved.isWorkedOffDay) {
          workedOffDays += 1;
          subLabel = workingHours ? `Worked • ${workingHours}` : 'Worked (Open)';
        }
      } else if (resolved.status === 'Weekly Off – Approved') {
        status = 'Weekly Off – Approved';
        workedOffDays += 1;
        subLabel = workingHours ? `WO Approved • ${workingHours}` : 'WO Approved';
      } else if (resolved.status === 'Weekly Off – Rejected') {
        status = 'Weekly Off – Rejected';
        subLabel = 'WO Rejected';
      } else if (resolved.status === 'Weekly Off – Pending Approval') {
        status = 'Weekly Off – Pending Approval';
        subLabel = 'WO Pending';
      } else {
        status = 'Weekend';
        subLabel = 'Weekend';
      }
    } else {
      totalWorkingDays += 1;
      if (resolved.status === 'Present') {
        status = 'Present';
        presentDays += 1;
        subLabel = resolved.isRegularized
          ? 'Regularized'
          : workingHours || (resolved.checkOut ? resolved.checkOut : 'In Progress');
      } else if (resolved.status === 'Half Day') {
        status = 'Half Day Leave';
        halfDayLeaves += 1;
        subLabel = resolved.leaveType || (resolved.checkOut ? workingHours : 'In Progress');
      } else if (resolved.status === 'Incomplete') {
        status = 'Incomplete';
        subLabel = resolved.isRegularizationPending
          ? 'Reg. Pending'
          : !resolved.checkIn
            ? 'Missed In'
            : resolved.checkOut
              ? 'Shift Pending'
              : 'Missed Out';
      } else if (resolved.status === 'Leave') {
        status = 'Leave';
        subLabel = resolved.leaveType || 'Approved Leave';
      } else if (resolved.status === 'Regularization Pending') {
        status = 'Regularization Pending';
        regularizationPendingDays += 1;
        subLabel = 'Reg. Pending';
      } else if (resolved.status === 'Not Marked') {
        status = 'Not Marked';
        notMarkedDays += 1;
        subLabel = 'Not Marked';
      } else {
        status = 'Absent';
        absentDays += 1;
      }
    }

    if (!resolved.isFuture && resolved.status !== 'Not Applicable' && dayAgg.netWorkedMinutes > 0) {
      totalWorkingMinutes += dayAgg.netWorkedMinutes;
    }

    const hasPunches = Boolean(resolved.checkIn || resolved.checkOut || dayAgg.netWorkedMinutes > 0);
    const breakDuration: string | undefined =
      dayAgg.deductedBreakMinutes > 0
        ? `${dayAgg.deductedBreakMinutes}m`
        : hasPunches
          ? '0m'
          : undefined;
    const grossWorkingHours: string | undefined =
      dayAgg.grossWorkedMinutes > 0 && dayAgg.grossWorkedMinutes !== dayAgg.netWorkedMinutes
        ? formatMinutesToHoursText(dayAgg.grossWorkedMinutes)
        : undefined;

    const rawShiftMap = new Map<string, DailyAttendanceRecord>();
    for (const r of recordsForDate) {
      if (r.recordKind === 'multi_shift_rollup') continue;
      const key = String(r.id || r.shiftId || rawShiftMap.size);
      if (!rawShiftMap.has(key)) rawShiftMap.set(key, r);
    }
    const sortedShifts = Array.from(rawShiftMap.values()).sort((a, b) => {
      const tA = Number(a.checkInTimestampMs || 0);
      const tB = Number(b.checkInTimestampMs || 0);
      if (tA !== tB) return tA - tB;
      return String(a.shiftId || a.id).localeCompare(String(b.shiftId || b.id));
    });
    const shiftDetails: CalendarShiftDetail[] = sortedShifts.map((s) => {
      const b = extractRecordMinuteBreakdown(s);
      return {
        id: String(s.id || s.shiftId || `${dateStr}_shift`),
        ...(s.shiftId ? { shiftId: String(s.shiftId) } : {}),
        checkIn: s.checkIn || null,
        checkOut: s.checkOut || null,
        grossHours: b.grossWorkedMinutes > 0 ? formatMinutesToHoursText(b.grossWorkedMinutes) : '-',
        netHours: b.netWorkedMinutes > 0 ? formatMinutesToHoursText(b.netWorkedMinutes) : '-',
        breakDuration: b.deductedBreakMinutes > 0 ? `${b.deductedBreakMinutes}m` : '0m',
        status: String(s.status || (s.checkIn && !s.checkOut ? 'Incomplete' : resolved.status)),
      };
    });

    cells.push({
      day,
      dateStr,
      dayName,
      isToday,
      status,
      subLabel,
      checkIn: resolved.checkIn,
      checkOut: resolved.checkOut,
      workingHours,
      grossWorkingHours,
      breakDuration,
      ...(shiftDetails.length > 0 ? { shiftDetails } : {}),
      location,
      mapsUrl,
      note: resolved.notes,
      workedOnOffDay,
      payableDays: resolved.payableDays,
      lossOfPayDays: resolved.lossOfPayDays,
    });
  }

  return {
    year,
    month,
    daysInMonth,
    firstDayOfWeek,
    cells,
    totalWorkingDays,
    presentDays,
    workedOffDays,
    absentDays,
    notMarkedDays,
    regularizationPendingDays,
    halfDayLeaves,
    holidaysAndWeekends,
    totalWorkingMinutes,
    totalWorkingHours: formatMinutesToHoursText(totalWorkingMinutes),
  };
};

export interface AttendanceHistoryDisplayRow extends DailyAttendanceRecord {
  shiftDetails: DailyAttendanceRecord[];
}

/**
 * Groups raw attendanceHistory records by normalized date so a `multi_shift_rollup`
 * and its sibling `shift` records never render as duplicate daily entries, while
 * preserving individual shift records in `shiftDetails` for expandable detail views.
 */
export function groupAttendanceHistoryForDisplay(
  records: DailyAttendanceRecord[]
): AttendanceHistoryDisplayRow[] {
  const byDate = new Map<string, DailyAttendanceRecord[]>();
  const passthrough: AttendanceHistoryDisplayRow[] = [];

  for (const item of records) {
    const normDate = normalizeToIsoDateString(item.date);
    if (!normDate) {
      passthrough.push({ ...item, shiftDetails: [] });
      continue;
    }
    const bucket = byDate.get(normDate) || [];
    bucket.push(item);
    byDate.set(normDate, bucket);
  }

  const result: AttendanceHistoryDisplayRow[] = [];
  for (const [normDate, dayRecords] of byDate.entries()) {
    const rollups = dayRecords.filter((r) => r.recordKind === 'multi_shift_rollup');
    const rawShifts = dayRecords.filter((r) => r.recordKind !== 'multi_shift_rollup');
    const dedupedShiftsMap = new Map<string, DailyAttendanceRecord>();
    for (const s of rawShifts) {
      const key = String(s.id || s.shiftId || dedupedShiftsMap.size);
      if (!dedupedShiftsMap.has(key)) dedupedShiftsMap.set(key, s);
    }
    const shifts = Array.from(dedupedShiftsMap.values()).sort((a, b) => {
      const tA = Number(a.checkInTimestampMs || 0);
      const tB = Number(b.checkInTimestampMs || 0);
      if (tA !== tB) return tA - tB;
      return String(a.shiftId || a.id).localeCompare(String(b.shiftId || b.id));
    });

    if (rollups.length > 0) {
      const rollup = rollups[0];
      const shiftBreakdowns = shifts.map((s) => extractRecordMinuteBreakdown(s));
      const shiftGross = shiftBreakdowns.reduce((sum, b) => sum + b.grossWorkedMinutes, 0);
      const shiftNet = shiftBreakdowns.reduce((sum, b) => sum + b.netWorkedMinutes, 0);
      const shiftBreak = shiftBreakdowns.reduce((sum, b) => sum + b.deductedBreakMinutes, 0);
      const shiftOt = shiftBreakdowns.reduce((sum, b) => sum + b.approvedOvertimeMinutes, 0);
      const effectiveNet =
        typeof rollup.netWorkedMinutes === 'number' && rollup.netWorkedMinutes > 0
          ? rollup.netWorkedMinutes
          : rollup.workingMinutes > 0
            ? rollup.workingMinutes
            : shiftNet;
      const effectiveGross =
        typeof rollup.grossWorkedMinutes === 'number' && rollup.grossWorkedMinutes > 0
          ? rollup.grossWorkedMinutes
          : shiftGross > 0
            ? shiftGross
            : effectiveNet;
      const effectiveBreak =
        typeof rollup.deductedBreakMinutes === 'number' && rollup.deductedBreakMinutes > 0
          ? rollup.deductedBreakMinutes
          : shiftBreak;
      const effectiveOt =
        typeof rollup.approvedOvertimeMinutes === 'number' && rollup.approvedOvertimeMinutes > 0
          ? rollup.approvedOvertimeMinutes
          : shiftOt;
      const workingHours =
        effectiveNet > 0
          ? formatMinutesToHoursText(effectiveNet)
          : rollup.workingHours && rollup.workingHours !== '-'
            ? rollup.workingHours
            : '-';
      const breakDuration =
        effectiveBreak > 0
          ? `${effectiveBreak}m`
          : rollup.breakDuration && rollup.breakDuration !== '-'
            ? rollup.breakDuration
            : '-';
      result.push({
        ...rollup,
        workingMinutes: effectiveNet,
        grossWorkedMinutes: effectiveGross,
        netWorkedMinutes: effectiveNet,
        deductedBreakMinutes: effectiveBreak,
        approvedOvertimeMinutes: effectiveOt,
        workingHours,
        breakDuration,
        shiftDetails: shifts,
      });
    } else if (shifts.length > 1) {
      const shiftBreakdowns = shifts.map((s) => extractRecordMinuteBreakdown(s));
      const totalGross = shiftBreakdowns.reduce((sum, b) => sum + b.grossWorkedMinutes, 0);
      const totalNet = shiftBreakdowns.reduce((sum, b) => sum + b.netWorkedMinutes, 0);
      const totalBreak = shiftBreakdowns.reduce((sum, b) => sum + b.deductedBreakMinutes, 0);
      const totalOt = shiftBreakdowns.reduce((sum, b) => sum + b.approvedOvertimeMinutes, 0);
      const firstIn = shifts.find((s) => s.checkIn)?.checkIn || null;
      const lastOut = [...shifts].reverse().find((s) => s.checkOut)?.checkOut || null;
      const primary = shifts[0];
      result.push({
        ...primary,
        id: `${primary.employeeId || 'EMP'}_${normDate}_AGG`,
        checkIn: firstIn,
        checkOut: lastOut,
        workingMinutes: totalNet,
        grossWorkedMinutes: totalGross,
        netWorkedMinutes: totalNet,
        deductedBreakMinutes: totalBreak,
        approvedOvertimeMinutes: totalOt,
        workingHours: totalNet > 0 ? formatMinutesToHoursText(totalNet) : '-',
        breakDuration: totalBreak > 0 ? `${totalBreak}m` : '-',
        recordKind: 'multi_shift_rollup',
        shiftDetails: shifts,
      });
    } else if (shifts.length === 1) {
      const single = shifts[0];
      const b = extractRecordMinuteBreakdown(single);
      const workingHours =
        single.workingHours && single.workingHours !== '-'
          ? single.workingHours
          : b.netWorkedMinutes > 0
            ? formatMinutesToHoursText(b.netWorkedMinutes)
            : '-';
      result.push({
        ...single,
        workingMinutes: b.netWorkedMinutes,
        workingHours,
        shiftDetails: [],
      });
    }
  }

  return [...result, ...passthrough].sort((a, b) =>
    normalizeToIsoDateString(b.date).localeCompare(normalizeToIsoDateString(a.date))
  );
}

/**
 * Formats aggregated day metrics from `resolveAggregatedDayAttendance` for the
 * Employee Calendar day-detail modal so Working Hours and Break Duration match
 * Monthly Attendance Report.
 */
export function buildAggregatedCalendarDisplayMetrics(dayAgg: {
  netWorkedMinutes: number;
  grossWorkedMinutes: number;
  deductedBreakMinutes: number;
  approvedOvertimeMinutes: number;
  canonicalRecord: DailyAttendanceRecord | null;
  resolved: { checkIn: string | null; checkOut: string | null };
}) {
  const workingHours =
    dayAgg.netWorkedMinutes > 0 ? formatMinutesToHoursText(dayAgg.netWorkedMinutes) : '-';
  const breakDuration =
    dayAgg.deductedBreakMinutes > 0
      ? `${dayAgg.deductedBreakMinutes}m`
      : dayAgg.canonicalRecord?.breakDuration && dayAgg.canonicalRecord.breakDuration !== '-'
        ? dayAgg.canonicalRecord.breakDuration
        : dayAgg.netWorkedMinutes > 0 || dayAgg.resolved.checkIn
          ? '0m'
          : '-';
  return {
    workingHours,
    breakDuration,
    workingMinutes: dayAgg.netWorkedMinutes,
    netWorkedMinutes: dayAgg.netWorkedMinutes,
    grossWorkedMinutes: dayAgg.grossWorkedMinutes,
    deductedBreakMinutes: dayAgg.deductedBreakMinutes,
    approvedOvertimeMinutes: dayAgg.approvedOvertimeMinutes,
  };
}
