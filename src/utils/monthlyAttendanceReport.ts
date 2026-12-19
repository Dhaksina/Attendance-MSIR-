import {
  DailyAttendanceRecord,
  EmployeeDirectoryItem,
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
  resolveDailyAttendanceStatus,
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
  | 'Weekend'
  | 'Weekly Off – Pending Approval'
  | 'Weekly Off – Approved'
  | 'Weekly Off – Rejected'
  | 'Late'
  | 'Future'
  | 'Pre-Joining'
  | 'Post-Relieving'
  | 'Not Applicable';
  checkIn: string | null;
  checkOut: string | null;
  workingMinutes: number;
  workingHours: string;
  isLate: boolean;
  isHalfDay: boolean;
  isWeekend: boolean;
  isHoliday: boolean;
  holidayName?: string;
  leaveType?: string;
  hasPermission: boolean;
  isRegularized: boolean;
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
  storedMinutes?: number
): number {
  if (typeof storedMinutes === 'number' && Number.isFinite(storedMinutes) && storedMinutes > 0) {
    return Math.round(storedMinutes);
  }
  const inMin = parseTime12Or24ToMinutes(checkIn);
  const outMin = parseTime12Or24ToMinutes(checkOut);
  if (inMin !== null && outMin !== null && outMin >= inMin) {
    return outMin - inMin;
  }
  return 0;
}

function isUnpaidLeaveType(leaveType: string | undefined): boolean {
  const normalized = (leaveType || '').toLowerCase();
  return normalized.includes('unpaid') || normalized.includes('lop');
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
  compOffCredits: Array<{ employeeId?: string; earnedDate?: string; status?: string }> = []
): EmployeeMonthlySummary => {
  const basePolicyWithDefaults: AttendanceCalendarPolicyConfig = {
    ...calendarPolicy,
    holidays: calendarPolicy?.holidays ?? DEFAULT_COMPANY_HOLIDAYS,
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

  const configuredHolidays = periodPolicy.holidays ?? DEFAULT_COMPANY_HOLIDAYS;
  const configuredWeeklyOffs = periodPolicy.weeklyOffDays ?? [0, 6];
  const nowParts = getCompanyNowParts(periodPolicy.timezone || calendarPolicy?.timezone, systemDate);
  const shiftPolicy = {
    shiftStart: periodPolicy.shiftStart || '09:00',
    shiftEnd: periodPolicy.shiftEnd || '17:30',
    gracePeriodMinutes: periodPolicy.gracePeriodMinutes ?? 10,
    absenceProcessingDelayMinutes: periodPolicy.absenceProcessingDelayMinutes ?? 30,
    attendanceGoLiveDate: normalizeToIsoDateString(periodPolicy.attendanceGoLiveDate) || null,
    attendanceCycleStartDay: periodPolicy.attendanceCycleStartDay ?? calendarPolicy?.attendanceCycleStartDay ?? 1,
    timezone: periodPolicy.timezone || calendarPolicy?.timezone || 'Asia/Kolkata',
    weeklyOffDays: configuredWeeklyOffs,
    holidays: configuredHolidays,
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

  const empHistoryByDate = new Map<string, DailyAttendanceRecord>();
  for (const h of historicalRecords) {
    if (!h.employeeId || h.employeeId.trim().toLowerCase() !== empIdLower) continue;
    const normDate = normalizeToIsoDateString(h.date);
    if (normDate && !empHistoryByDate.has(normDate)) {
      empHistoryByDate.set(normDate, h);
    }
  }

  const recordOffDayAttendance = (offDayHist: DailyAttendanceRecord | undefined) => {
    if (!offDayHist || offDayHist.status === 'Absent' || offDayHist.status === 'Leave') {
      return {
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        workingHours: '-',
        worked: false,
      };
    }
    const hasIn = Boolean(offDayHist.checkIn);
    const hasOut = Boolean(offDayHist.checkOut);
    const workedMin = computeWorkedMinutes(
      offDayHist.checkIn,
      offDayHist.checkOut,
      offDayHist.workingMinutes
    );
    const worked = hasIn || hasOut || workedMin > 0;
    if (worked) {
      if (hasIn) totalCheckIns += 1;
      if (hasOut) totalCheckOuts += 1;
      if ((hasIn && !hasOut) || (!hasIn && workedMin <= 0)) {
        missingAttendanceRecords += 1;
      }
      totalWorkingMinutes += workedMin;
      if (workedMin > 0) {
        daysWithLoggedHours += 1;
      }
      workedOffDays += 1;
    }
    return {
      checkIn: offDayHist.checkIn || null,
      checkOut: offDayHist.checkOut || null,
      workingMinutes: workedMin,
      workingHours: workedMin > 0 ? formatMinutesToHoursText(workedMin) : '-',
      worked,
    };
  };

  for (const dateFormatted of cycleRange.dates) {
    const dayPolicy = resolvePolicyForDate(shiftPolicy, dateFormatted);
    const dayHolidays = dayPolicy.holidays ?? configuredHolidays;
    const dayWeeklyOffs = dayPolicy.weeklyOffDays ?? configuredWeeklyOffs;
    const dayGoLiveIso = normalizeToIsoDateString(dayPolicy.attendanceGoLiveDate);
    const weekday = getWeekdayFromIso(dateFormatted);
    const dayName = WEEKDAY_SHORT[weekday] || 'Day';
    const isWeekend = isWeekendIso(dateFormatted, dayWeeklyOffs);
    const holidayMatch = dayHolidays.find((h) => h.date === dateFormatted);
    const offDayHist = empHistoryByDate.get(dateFormatted);

    // 0. Company Attendance Go-Live Date Check (dates prior to Go-Live are Not Applicable, never Absent)
    if (dayGoLiveIso && dateFormatted < dayGoLiveIso) {
      dailyRecords.push({
        date: dateFormatted,
        dayName,
        status: 'Not Applicable',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        workingHours: '-',
        isLate: false,
        isHalfDay: false,
        isWeekend,
        isHoliday: Boolean(holidayMatch),
        holidayName: holidayMatch?.name,
        hasPermission: false,
        isRegularized: false,
        isPaidDay: false,
        notes: `Before company Attendance Go-Live Date (${dayGoLiveIso})`,
      });
      continue;
    }

    // 1. Pre-Joining & Post-Relieving Checks (string comparison avoids timezone shifts)
    if (employeeJoiningIso && dateFormatted < employeeJoiningIso) {
      dailyRecords.push({
        date: dateFormatted,
        dayName,
        status: 'Pre-Joining',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        workingHours: '-',
        isLate: false,
        isHalfDay: false,
        isWeekend,
        isHoliday: Boolean(holidayMatch),
        holidayName: holidayMatch?.name,
        hasPermission: false,
        isRegularized: false,
        isPaidDay: false,
        notes: 'Date prior to employee joining date',
      });
      continue;
    }

    if (employeeRelievingIso && dateFormatted > employeeRelievingIso) {
      dailyRecords.push({
        date: dateFormatted,
        dayName,
        status: 'Post-Relieving',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        workingHours: '-',
        isLate: false,
        isHalfDay: false,
        isWeekend,
        isHoliday: Boolean(holidayMatch),
        holidayName: holidayMatch?.name,
        hasPermission: false,
        isRegularized: false,
        isPaidDay: false,
        notes: `Date after employee relieving date (${employeeRelievingIso})`,
      });
      continue;
    }

    // 2. Future Date Check — never include future dates in working/payable/off totals
    if (dateFormatted > todayIso) {
      dailyRecords.push({
        date: dateFormatted,
        dayName,
        status: 'Future',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        workingHours: '-',
        isLate: false,
        isHalfDay: false,
        isWeekend,
        isHoliday: Boolean(holidayMatch),
        holidayName: holidayMatch?.name,
        hasPermission: false,
        isRegularized: false,
        isPaidDay: false,
        notes: holidayMatch ? `Upcoming Holiday: ${holidayMatch.name}` : 'Upcoming calendar date',
      });
      continue;
    }

    // 3. Holiday Check (precedence over leaves & pending requests; preserves historical attendance punches & hours)
    if (holidayMatch) {
      holidays += 1;
      totalPayableDays += 1;
      const offSummary = recordOffDayAttendance(offDayHist);
      dailyRecords.push({
        date: dateFormatted,
        dayName,
        status: 'Holiday',
        checkIn: offSummary.checkIn,
        checkOut: offSummary.checkOut,
        workingMinutes: offSummary.workingMinutes,
        workingHours: offSummary.workingHours,
        isLate: false,
        isHalfDay: false,
        isWeekend,
        isHoliday: true,
        holidayName: holidayMatch.name,
        hasPermission: false,
        isRegularized: false,
        isPaidDay: true,
        notes: offSummary.worked
          ? `${holidayMatch.name} (Worked: ${offSummary.checkIn || '-'} - ${offSummary.checkOut || 'Open'})`
          : holidayMatch.name,
      });
      continue;
    }

    // 4. Weekend / Weekly Off Check (uses configured weeklyOffDays; weekly-off work requires Manager approval)
    if (isWeekend) {
      weeklyOffDays += 1;
      totalPayableDays += 1;
      const workedOnWeeklyOff =
        offDayHist &&
        offDayHist.status !== 'Absent' &&
        offDayHist.status !== 'Leave' &&
        (Boolean(offDayHist.checkIn) ||
          Boolean(offDayHist.checkOut) ||
          computeWorkedMinutes(offDayHist.checkIn, offDayHist.checkOut, offDayHist.workingMinutes) > 0);

      if (workedOnWeeklyOff && offDayHist) {
        const matchingCredits = compOffCredits.filter(
          (c) =>
            (c.employeeId || '').trim().toLowerCase() === empIdLower &&
            normalizeToIsoDateString(c.earnedDate) === dateFormatted
        );
        const approvalState: 'Approved' | 'Rejected' | 'Pending' = matchingCredits.some(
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

        if (approvalState === 'Approved') {
          const offSummary = recordOffDayAttendance(offDayHist);
          dailyRecords.push({
            date: dateFormatted,
            dayName,
            status: 'Weekly Off – Approved',
            checkIn: offSummary.checkIn,
            checkOut: offSummary.checkOut,
            workingMinutes: offSummary.workingMinutes,
            workingHours: offSummary.workingHours,
            isLate: false,
            isHalfDay: false,
            isWeekend: true,
            isHoliday: false,
            hasPermission: false,
            isRegularized: false,
            isPaidDay: true,
            notes: `Weekly Off – Approved (Worked: ${offSummary.checkIn || '-'} - ${offSummary.checkOut || 'Open'})`,
          });
        } else {
          const workedMin = computeWorkedMinutes(
            offDayHist.checkIn,
            offDayHist.checkOut,
            offDayHist.workingMinutes
          );
          const pendingOrRejectedStatus =
            approvalState === 'Rejected'
              ? 'Weekly Off – Rejected'
              : 'Weekly Off – Pending Approval';
          dailyRecords.push({
            date: dateFormatted,
            dayName,
            status: pendingOrRejectedStatus,
            checkIn: offDayHist.checkIn || null,
            checkOut: offDayHist.checkOut || null,
            workingMinutes: workedMin,
            workingHours: workedMin > 0 ? formatMinutesToHoursText(workedMin) : '-',
            isLate: false,
            isHalfDay: false,
            isWeekend: true,
            isHoliday: false,
            hasPermission: false,
            isRegularized: false,
            isPaidDay: true,
            notes: `${pendingOrRejectedStatus} (Worked: ${offDayHist.checkIn || '-'} - ${offDayHist.checkOut || 'Open'})`,
          });
        }
        continue;
      }

      dailyRecords.push({
        date: dateFormatted,
        dayName,
        status: 'Weekend',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        workingHours: '-',
        isLate: false,
        isHalfDay: false,
        isWeekend: true,
        isHoliday: false,
        hasPermission: false,
        isRegularized: false,
        isPaidDay: true,
        notes: 'Weekly Off',
      });
      continue;
    }

    // Elapsed working day in the month
    totalWorkingDays += 1;

    // Collect leaves matching this date (normalized YYYY-MM-DD comparison)
    const dayLeaves = empLeaves.filter((l) => {
      const fromIso = normalizeToIsoDateString(l.fromDate);
      const toIso = normalizeToIsoDateString(l.toDate) || fromIso;
      if (!fromIso) return false;
      return dateFormatted >= fromIso && dateFormatted <= toIso;
    });

    const approvedFullLeave = dayLeaves.find(
      (l) =>
        l.status === 'Approved' &&
        l.category !== 'Permission' &&
        !isHalfDayLeaveRecord(l)
    );
    const approvedHalfLeave = dayLeaves.find(
      (l) =>
        l.status === 'Approved' &&
        l.category !== 'Permission' &&
        isHalfDayLeaveRecord(l)
    );
    const approvedPermission = dayLeaves.find(
      (l) => l.status === 'Approved' && l.category === 'Permission'
    );
    const pendingLeave = dayLeaves.find(
      (l) => l.status === 'Pending' && l.category !== 'Permission'
    );

    if (pendingLeave) {
      pendingLeaveDays += isHalfDayLeaveRecord(pendingLeave) ? 0.5 : 1;
    }
    if (approvedPermission) {
      permissionRecords += 1;
    }

    // Check historical attendance punch OR verified today summary when date === todayIso
    let histRec = empHistoryByDate.get(dateFormatted);
    const empTodayIso = normalizeToIsoDateString(employee.todayDate);
    if (
      !histRec &&
      dateFormatted === todayIso &&
      empTodayIso === todayIso &&
      Boolean(employee.todayStatus) &&
      (employee.todayStatus as string) !== 'Not Checked In'
    ) {
      const todayWorkedMin = computeWorkedMinutes(employee.todayCheckIn, employee.todayCheckOut);
      histRec = {
        id: `TODAY-${employee.employeeId}-${todayIso}`,
        employeeId: employee.employeeId,
        date: todayIso,
        dayName,
        checkIn: employee.todayCheckIn || null,
        checkOut: employee.todayCheckOut || null,
        status: employee.todayStatus,
        workingMinutes: todayWorkedMin,
        workingHours: todayWorkedMin > 0 ? formatMinutesToHoursText(todayWorkedMin) : '-',
        breakDuration: '-',
      };
    }

    const approvedReg = empRegs.find(
      (r) =>
        r.status === 'Approved' &&
        normalizeToIsoDateString(r.date) === dateFormatted
    );

    if (approvedReg) {
      approvedRegularizations += 1;
    }

    // 5. Approved Full-Day Leave (takes precedence unless there is also a punch/regularization overriding)
    if (approvedFullLeave && !histRec && !approvedReg) {
      const unpaid = isUnpaidLeaveType(approvedFullLeave.leaveType);
      if (unpaid) {
        approvedUnpaidLeaveDays += 1;
        lossOfPayDays += 1;
      } else {
        approvedPaidLeaveDays += 1;
        totalPayableDays += 1;
      }
      dailyRecords.push({
        date: dateFormatted,
        dayName,
        status: 'Leave',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        workingHours: '-',
        isLate: false,
        isHalfDay: false,
        isWeekend: false,
        isHoliday: false,
        leaveType: approvedFullLeave.leaveType,
        hasPermission: Boolean(approvedPermission),
        isRegularized: false,
        isPaidDay: !unpaid,
        notes: unpaid
          ? `Approved Unpaid Leave (${approvedFullLeave.leaveType})`
          : `Approved Leave (${approvedFullLeave.leaveType})`,
      });
      continue;
    }

    // 6. Actual Attendance Record (or Approved Regularization on an unpunched day)
    if (histRec || approvedReg) {
      const effectiveCheckIn =
        histRec?.checkIn || (histRec as { checkInTime?: string | null })?.checkInTime || approvedReg?.requestedCheckIn || null;
      const effectiveCheckOut =
        histRec?.checkOut || (histRec as { checkOutTime?: string | null })?.checkOutTime || approvedReg?.requestedCheckOut || null;
      const rawStatus = histRec?.status || 'Present';

      const hasCheckIn = Boolean(effectiveCheckIn);
      const hasCheckOut = Boolean(effectiveCheckOut);
      if (hasCheckIn) totalCheckIns += 1;
      if (hasCheckOut) totalCheckOuts += 1;

      const isMissingCheckout = hasCheckIn && !hasCheckOut && rawStatus !== 'Absent';
      if (isMissingCheckout || (!hasCheckIn && rawStatus !== 'Absent')) {
        missingAttendanceRecords += 1;
      }

      const workedMin = computeWorkedMinutes(
        effectiveCheckIn,
        effectiveCheckOut,
        histRec?.workingMinutes
      );

      const pendingRegForDay = empRegs.find(
        (r) =>
          r.status === 'Pending' &&
          normalizeToIsoDateString(r.date) === dateFormatted
      );
      if (rawStatus === 'Absent' && !approvedReg) {
        if (pendingRegForDay) {
          regularizationPendingDays += 1;
          dailyRecords.push({
            date: dateFormatted,
            dayName,
            status: 'Regularization Pending',
            checkIn: effectiveCheckIn,
            checkOut: effectiveCheckOut,
            workingMinutes: 0,
            workingHours: '-',
            isLate: false,
            isHalfDay: false,
            isWeekend: false,
            isHoliday: false,
            hasPermission: Boolean(approvedPermission),
            isRegularized: false,
            isPaidDay: false,
            notes: `Regularization Pending (${pendingRegForDay.reason})`,
          });
          continue;
        }
        daysAbsent += 1;
        lossOfPayDays += 1;
        dailyRecords.push({
          date: dateFormatted,
          dayName,
          status: 'Absent',
          checkIn: effectiveCheckIn,
          checkOut: effectiveCheckOut,
          workingMinutes: 0,
          workingHours: '-',
          isLate: false,
          isHalfDay: false,
          isWeekend: false,
          isHoliday: false,
          hasPermission: Boolean(approvedPermission),
          isRegularized: false,
          isPaidDay: false,
          notes: 'Marked Absent in attendance record',
        });
        continue;
      }

      const isTodayCell = dateFormatted === nowParts.dateStr;
      if (!approvedReg && !hasCheckIn && !hasCheckOut) {
        if (pendingRegForDay) {
          regularizationPendingDays += 1;
          dailyRecords.push({
            date: dateFormatted,
            dayName,
            status: 'Regularization Pending',
            checkIn: null,
            checkOut: null,
            workingMinutes: 0,
            workingHours: '-',
            isLate: false,
            isHalfDay: false,
            isWeekend: false,
            isHoliday: false,
            hasPermission: Boolean(approvedPermission),
            isRegularized: false,
            isPaidDay: false,
            notes: `Regularization Pending (${pendingRegForDay.reason})`,
          });
          continue;
        }
        daysAbsent += 1;
        lossOfPayDays += 1;
        dailyRecords.push({
          date: dateFormatted,
          dayName,
          status: 'Absent',
          checkIn: null,
          checkOut: null,
          workingMinutes: 0,
          workingHours: '-',
          isLate: false,
          isHalfDay: false,
          isWeekend: false,
          isHoliday: false,
          hasPermission: Boolean(approvedPermission),
          isRegularized: false,
          isPaidDay: false,
          notes: 'Absent - No valid punch recorded',
        });
        continue;
      }

      const isIncompletePartial =
        !approvedReg &&
        ((rawStatus === 'Incomplete' && !(hasCheckIn && hasCheckOut)) ||
          (!hasCheckIn && hasCheckOut) ||
          (!isTodayCell && hasCheckIn && !hasCheckOut));

      if (isIncompletePartial) {
        const missingLabel =
          !hasCheckIn && hasCheckOut
            ? 'Missing Check-In punch'
            : hasCheckIn && !hasCheckOut
              ? 'Missing Check-Out punch'
              : 'Incomplete attendance record';
        dailyRecords.push({
          date: dateFormatted,
          dayName,
          status: 'Incomplete',
          checkIn: hasCheckIn ? effectiveCheckIn : null,
          checkOut: hasCheckOut ? effectiveCheckOut : null,
          workingMinutes: 0,
          workingHours: '-',
          isLate: false,
          isHalfDay: false,
          isWeekend: false,
          isHoliday: false,
          hasPermission: Boolean(approvedPermission),
          isRegularized: false,
          isPaidDay: false,
          notes: pendingRegForDay
            ? `Incomplete (${missingLabel}) — Regularization Pending`
            : `Incomplete — ${missingLabel}`,
        });
        continue;
      }

      totalWorkingMinutes += workedMin;
      if (workedMin > 0) {
        daysWithLoggedHours += 1;
      }

      const isHalfDayRecord =
        rawStatus === 'Half Day Leave' ||
        rawStatus === 'Half Day' ||
        Boolean(approvedHalfLeave);

      if (isHalfDayRecord && !approvedReg) {
        halfDays += 1;
        const paidHalfLeaveCredit = approvedHalfLeave && !isUnpaidLeaveType(approvedHalfLeave.leaveType);
        if (paidHalfLeaveCredit) {
          approvedPaidLeaveDays += 0.5;
          totalPayableDays += 1;
        } else {
          lossOfPayDays += 0.5;
          totalPayableDays += 0.5;
        }

        const displayStatus: EmployeeDailyDetail['status'] =
          rawStatus === 'Half Day Leave' || approvedHalfLeave
            ? 'Half Day Leave'
            : 'Half Day';

        dailyRecords.push({
          date: dateFormatted,
          dayName,
          status: displayStatus,
          checkIn: effectiveCheckIn,
          checkOut: effectiveCheckOut,
          workingMinutes: workedMin,
          workingHours: workedMin > 0 ? formatMinutesToHoursText(workedMin) : '-',
          isLate: rawStatus === 'Late' || rawStatus === 'Half Day Leave',
          isHalfDay: true,
          isWeekend: false,
          isHoliday: false,
          leaveType: approvedHalfLeave?.leaveType,
          hasPermission: Boolean(approvedPermission),
          isRegularized: false,
          isPaidDay: Boolean(paidHalfLeaveCredit),
          notes: isMissingCheckout
            ? `${displayStatus} (Missing check-out punch)`
            : approvedHalfLeave
              ? 'Half Day Leave (Approved)'
              : `Half Day / Late check-in after ${formatLateCutoffLabel(shiftPolicy)} grace cutoff`,
        });
        continue;
      }

      const isLateRecord = rawStatus === 'Late' && !approvedReg;
      if (isLateRecord) {
        lateArrivals += 1;
      }
      daysPresent += 1;
      totalPayableDays += 1;

      dailyRecords.push({
        date: dateFormatted,
        dayName,
        status: isLateRecord ? 'Late' : 'Present',
        checkIn: effectiveCheckIn,
        checkOut: effectiveCheckOut,
        workingMinutes: workedMin,
        workingHours: workedMin > 0 ? formatMinutesToHoursText(workedMin) : '-',
        isLate: isLateRecord,
        isHalfDay: false,
        isWeekend: false,
        isHoliday: false,
        hasPermission: Boolean(approvedPermission),
        isRegularized: Boolean(approvedReg),
        isPaidDay: true,
        notes: approvedReg
          ? `Regularized: ${approvedReg.reason}`
          : isMissingCheckout
            ? 'Checked in without check-out punch'
            : isLateRecord
              ? 'Late arrival'
              : approvedPermission
                ? `Approved permission (${approvedPermission.permissionTime || '1-2 hrs'})`
                : undefined,
      });
      continue;
    }

    // 7. Approved Half-Day Leave ONLY (no punch record yet)
    if (approvedHalfLeave) {
      const unpaid = isUnpaidLeaveType(approvedHalfLeave.leaveType);
      halfDays += 1;
      if (unpaid) {
        approvedUnpaidLeaveDays += 0.5;
        lossOfPayDays += 1;
      } else {
        approvedPaidLeaveDays += 0.5;
        lossOfPayDays += 0.5;
        totalPayableDays += 0.5;
      }
      dailyRecords.push({
        date: dateFormatted,
        dayName,
        status: 'Half Day Leave',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        workingHours: '-',
        isLate: false,
        isHalfDay: true,
        isWeekend: false,
        isHoliday: false,
        leaveType: approvedHalfLeave.leaveType,
        hasPermission: Boolean(approvedPermission),
        isRegularized: false,
        isPaidDay: !unpaid,
        notes: unpaid
          ? 'Approved Unpaid Half Day Leave (No attendance punch for other half)'
          : 'Approved Paid Half Day Leave (No attendance punch for other half)',
      });
      continue;
    }

    const matchingRegs = empRegs.filter(
      (r) => normalizeToIsoDateString(r.date) === dateFormatted
    );
    const resolved = resolveDailyAttendanceStatus({
      employee,
      dateStr: dateFormatted,
      nowIst: { dateStr: nowParts.dateStr, minutesSinceMidnight: nowParts.hour * 60 + nowParts.minute },
      policy: shiftPolicy,
      attendanceRecord: histRec || null,
      leavesForDate: dayLeaves,
      regularizationsForDate: matchingRegs,
    });

    if (resolved.status === 'Regularization Pending') {
      regularizationPendingDays += 1;
      dailyRecords.push({
        date: dateFormatted,
        dayName,
        status: 'Regularization Pending',
        checkIn: resolved.checkIn,
        checkOut: resolved.checkOut,
        workingMinutes: 0,
        workingHours: '-',
        isLate: false,
        isHalfDay: false,
        isWeekend: false,
        isHoliday: false,
        hasPermission: resolved.hasPermission,
        isRegularized: false,
        isPaidDay: false,
        notes: resolved.notes,
      });
      continue;
    }

    if (resolved.status === 'Not Marked') {
      notMarkedDays += 1;
      dailyRecords.push({
        date: dateFormatted,
        dayName,
        status: 'Not Marked',
        checkIn: null,
        checkOut: null,
        workingMinutes: 0,
        workingHours: '-',
        isLate: false,
        isHalfDay: false,
        isWeekend: false,
        isHoliday: false,
        hasPermission: resolved.hasPermission,
        isRegularized: false,
        isPaidDay: false,
        notes: resolved.notes,
      });
      continue;
    }

    // 8. Unpunched Working Day -> Absent (LOP) (post-cutoff)
    daysAbsent += 1;
    lossOfPayDays += 1;
    dailyRecords.push({
      date: dateFormatted,
      dayName,
      status: 'Absent',
      checkIn: null,
      checkOut: null,
      workingMinutes: 0,
      workingHours: '-',
      isLate: false,
      isHalfDay: false,
      isWeekend: false,
      isHoliday: false,
      hasPermission: false,
      isRegularized: false,
      isPaidDay: false,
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
      compOffCredits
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
  'Notes / Holiday / Leave Type',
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
        d.notes || d.holidayName || d.leaveType || '-',
      ];
      lines.push(row.map(sanitizeCsvCell).join(','));
    }
  }

  return '\uFEFF' + lines.join('\r\n');
};

function buildMonthlyWorkbookSheets(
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
      14, 14, 16, 16, 16,
    ],
    merges: ['A1:AB1', 'A2:AB2'],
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
      ]),
    ],
  };

  if (!includeDailyDetails) {
    return [summarySheet];
  }

  const dailySheet: XlsxSheetInput = {
    name: 'Daily Audit Log',
    columns: [14, 24, 22, 13, 8, 16, 12, 12, 13, 11, 11, 11, 11, 36],
    merges: ['A1:N1'],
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
          d.notes || d.holidayName || d.leaveType || '-',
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
