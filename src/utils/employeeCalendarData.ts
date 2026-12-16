import {
  DailyAttendanceRecord,
  EmployeeDirectoryItem,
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
  DEFAULT_COMPANY_HOLIDAYS,
  formatMinutesToHoursText,
} from './monthlyAttendanceReport';
import { resolveDailyAttendanceStatus } from './attendanceStatusEngine';

export type CalendarDisplayStatus =
  | 'Present'
  | 'Absent'
  | 'Not Marked'
  | 'Regularization Pending'
  | 'Half Day Leave'
  | 'Leave'
  | 'Weekend'
  | 'Holiday'
  | 'Upcoming'
  | 'Not Applicable';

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
  location?: string;
  mapsUrl?: string;
  note?: string;
  workedOnOffDay?: boolean;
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
  calendarPolicy?: AttendanceCalendarPolicyConfig
): EmployeeMonthCalendarSummary => {
  const daysInMonth = getDaysInMonthUtc(year, month);
  const firstDayOfWeek = getWeekdayFromIso(formatIsoDate(year, month, 1));
  const empIdLower = (employee.employeeId || '').trim().toLowerCase();
  const nowParts = getCompanyNowParts(calendarPolicy?.timezone, today);
  const todayIso = nowParts.dateStr;
  const configuredHolidays = calendarPolicy?.holidays ?? DEFAULT_COMPANY_HOLIDAYS;
  const configuredWeeklyOffs = calendarPolicy?.weeklyOffDays ?? [0, 6];

  const policy = {
    shiftStart: calendarPolicy?.shiftStart || '09:00',
    shiftEnd: calendarPolicy?.shiftEnd || '17:30',
    gracePeriodMinutes: calendarPolicy?.gracePeriodMinutes ?? 10,
    absenceProcessingDelayMinutes: calendarPolicy?.absenceProcessingDelayMinutes ?? 30,
    attendanceGoLiveDate: calendarPolicy?.attendanceGoLiveDate ?? null,
    attendanceCycleStartDay: calendarPolicy?.attendanceCycleStartDay ?? 1,
    timezone: calendarPolicy?.timezone || 'Asia/Kolkata',
    weeklyOffDays: configuredWeeklyOffs,
    holidays: configuredHolidays,
    policyVersions: calendarPolicy?.policyVersions,
  };

  const empHistory = attendanceHistory.filter(
    (h) => Boolean(h.employeeId) && h.employeeId!.trim().toLowerCase() === empIdLower
  );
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

    const hist = empHistory.find((h) => normalizeToIsoDateString(h.date) === dateStr);
    const leavesForDate = empLeaves.filter((l) => {
      const f = normalizeToIsoDateString(l.fromDate);
      const t = normalizeToIsoDateString(l.toDate) || f;
      return Boolean(f && dateStr >= f && dateStr <= t);
    });
    const regsForDate = empRegs.filter((r) => normalizeToIsoDateString(r.date) === dateStr);

    const resolved = resolveDailyAttendanceStatus({
      employee,
      dateStr,
      nowIst: { dateStr: nowParts.dateStr, minutesSinceMidnight: nowParts.hour * 60 + nowParts.minute },
      policy,
      attendanceRecord: hist || null,
      leavesForDate,
      regularizationsForDate: regsForDate,
    });

    let status: CalendarDisplayStatus = 'Upcoming';
    let subLabel: string | undefined;
    let workingHours: string | undefined =
      resolved.workingMinutes > 0 ? formatMinutesToHoursText(resolved.workingMinutes) : undefined;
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
      status = resolved.isHoliday ? 'Holiday' : 'Weekend';
      subLabel = resolved.isHoliday ? resolved.holidayName || 'Holiday' : 'Weekend';
      holidaysAndWeekends += 1;
      if (resolved.isWorkedOffDay) {
        workedOffDays += 1;
        totalWorkingMinutes += resolved.workingMinutes;
        subLabel = workingHours ? `Worked • ${workingHours}` : 'Worked (Open)';
      }
    } else {
      totalWorkingDays += 1;
      if (resolved.status === 'Present') {
        status = 'Present';
        presentDays += 1;
        totalWorkingMinutes += resolved.workingMinutes;
        subLabel = resolved.isRegularized
          ? 'Regularized'
          : workingHours || (resolved.checkOut ? resolved.checkOut : 'In Progress');
      } else if (resolved.status === 'Half Day') {
        status = 'Half Day Leave';
        halfDayLeaves += 1;
        totalWorkingMinutes += resolved.workingMinutes;
        subLabel = resolved.leaveType || (resolved.checkOut ? workingHours : 'In Progress');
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
      location,
      mapsUrl,
      note: resolved.notes,
      workedOnOffDay,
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
