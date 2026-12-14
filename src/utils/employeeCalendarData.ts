import {
  DailyAttendanceRecord,
  EmployeeDirectoryItem,
  LeaveRequest,
  RegularizationRequest,
} from '../types';
import {
  formatIsoDate,
  getDaysInMonthUtc,
  getIstDateString,
  getIstNow,
  getWeekdayFromIso,
  isWeekendIso,
  normalizeToIsoDateString,
} from './dateUtils';
import {
  AttendanceCalendarPolicyConfig,
  computeWorkedMinutes,
  DEFAULT_COMPANY_HOLIDAYS,
  formatMinutesToHoursText,
} from './monthlyAttendanceReport';

export type CalendarDisplayStatus =
  | 'Present'
  | 'Absent'
  | 'Half Day Leave'
  | 'Leave'
  | 'Weekend'
  | 'Holiday'
  | 'Upcoming';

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
  const todayIso = getIstDateString(today);
  const joiningIso = normalizeToIsoDateString(employee.joiningDate);
  const relievingIso = normalizeToIsoDateString(employee.relievingDate);
  const empTodayIso = normalizeToIsoDateString(employee.todayDate);
  const configuredHolidays = calendarPolicy?.holidays ?? DEFAULT_COMPANY_HOLIDAYS;
  const configuredWeeklyOffs = calendarPolicy?.weeklyOffDays ?? [0, 6];

  const empHistory = attendanceHistory.filter(
    (h) => Boolean(h.employeeId) && h.employeeId!.trim().toLowerCase() === empIdLower
  );

  // Only Approved leaves affect attendance status (Pending leaves never override holidays/weekends/working status)
  const empApprovedLeaves = leaveRequests.filter(
    (l) =>
      Boolean(l.employeeId) &&
      l.employeeId!.trim().toLowerCase() === empIdLower &&
      l.status === 'Approved'
  );
  const empPendingLeaves = leaveRequests.filter(
    (l) =>
      Boolean(l.employeeId) &&
      l.employeeId!.trim().toLowerCase() === empIdLower &&
      l.status === 'Pending'
  );
  const empApprovedRegs = regularizationRequests.filter(
    (r) =>
      Boolean(r.employeeId) &&
      r.employeeId!.trim().toLowerCase() === empIdLower &&
      r.status === 'Approved'
  );

  const cells: CalendarDayCell[] = [];
  let totalWorkingDays = 0;
  let presentDays = 0;
  let workedOffDays = 0;
  let absentDays = 0;
  let halfDayLeaves = 0;
  let holidaysAndWeekends = 0;
  let totalWorkingMinutes = 0;

  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = formatIsoDate(year, month, day);
    const weekday = getWeekdayFromIso(dateStr);
    const dayName = DAY_NAMES[weekday] || 'Day';
    const isWeekend = isWeekendIso(dateStr, configuredWeeklyOffs);
    const holidayMatch = configuredHolidays.find((h) => h.date === dateStr);
    const isToday = dateStr === todayIso;
    const isFuture = dateStr > todayIso;
    const isPreJoining = Boolean(joiningIso && dateStr < joiningIso);
    const isPostRelieving = Boolean(relievingIso && dateStr > relievingIso);

    const hist = empHistory.find((h) => normalizeToIsoDateString(h.date) === dateStr);
    const approvedReg = empApprovedRegs.find(
      (r) => normalizeToIsoDateString(r.date) === dateStr
    );
    const approvedLeave = empApprovedLeaves.find((l) => {
      const f = normalizeToIsoDateString(l.fromDate);
      const t = normalizeToIsoDateString(l.toDate) || f;
      return Boolean(f && dateStr >= f && dateStr <= t);
    });
    const pendingLeave = empPendingLeaves.find((l) => {
      const f = normalizeToIsoDateString(l.fromDate);
      const t = normalizeToIsoDateString(l.toDate) || f;
      return Boolean(f && dateStr >= f && dateStr <= t);
    });

    let status: CalendarDisplayStatus = 'Upcoming';
    let subLabel: string | undefined;
    let checkIn: string | null = hist?.checkIn || null;
    let checkOut: string | null = hist?.checkOut || null;
    let workingHours: string | undefined =
      hist?.workingHours && hist.workingHours !== '-' ? hist.workingHours : undefined;
    let location: string | undefined = hist?.location;
    let mapsUrl: string | undefined = hist?.mapsUrl;
    let note: string | undefined = hist?.note;
    let workedOnOffDay = false;

    const applyOffDayPunch = (offLabel: string) => {
      if (hist && hist.status !== 'Absent' && hist.status !== 'Leave') {
        const workedMin = computeWorkedMinutes(hist.checkIn, hist.checkOut, hist.workingMinutes);
        if (hist.checkIn || hist.checkOut || workedMin > 0) {
          workedOnOffDay = true;
          const hrsText = workedMin > 0 ? formatMinutesToHoursText(workedMin) : undefined;
          workingHours = hrsText;
          subLabel = hrsText ? `Worked • ${hrsText}` : 'Worked (Open)';
          note = `${offLabel} (Worked: ${hist.checkIn || '-'} - ${hist.checkOut || 'Open'})`;
          if (!isFuture) {
            workedOffDays += 1;
            totalWorkingMinutes += workedMin;
          }
        }
      }
    };

    // 1. Pre-joining & Post-relieving dates are never counted in working/holiday/weekend/absent KPIs
    if (isPreJoining) {
      status = 'Upcoming';
      subLabel = 'Pre-Joining';
      note = `Joined on ${joiningIso}`;
    } else if (isPostRelieving) {
      status = 'Upcoming';
      subLabel = 'Post-Relieving';
      note = `Relieved on ${relievingIso}`;
    } else if (holidayMatch) {
      // 2. Official Holidays always take precedence over leave spans (while surfacing worked punches)
      status = 'Holiday';
      subLabel = holidayMatch.name;
      note = `Official Holiday: ${holidayMatch.name}`;
      applyOffDayPunch(`Official Holiday: ${holidayMatch.name}`);
      if (!isFuture) holidaysAndWeekends += 1;
    } else if (isWeekend) {
      // 3. Weekly Offs always take precedence over leave spans (while surfacing worked punches)
      status = 'Weekend';
      subLabel = 'Weekend';
      note = 'Weekly Off';
      applyOffDayPunch('Weekly Off');
      if (!isFuture) holidaysAndWeekends += 1;
    } else if (isFuture) {
      // 4. Future scheduled working days (exclude from past absent/working totals)
      if (approvedLeave && approvedLeave.category !== 'Permission') {
        const isHalf =
          approvedLeave.leaveType.toLowerCase().includes('half day') || approvedLeave.days === 0.5;
        status = isHalf ? 'Half Day Leave' : 'Leave';
        subLabel = approvedLeave.leaveType;
        note = `Approved Leave: ${approvedLeave.reason}`;
      } else {
        status = 'Upcoming';
        note = pendingLeave
          ? `Upcoming (Pending Leave: ${pendingLeave.leaveType})`
          : 'Upcoming scheduled working day';
      }
    } else {
      // 5. Elapsed working day (past or today)
      totalWorkingDays += 1;

      const hasVerifiedToday =
        isToday &&
        empTodayIso === todayIso &&
        Boolean(employee.todayStatus) &&
        (employee.todayStatus as string) !== 'Not Checked In';

      if (hist) {
        const workedMin = computeWorkedMinutes(hist.checkIn, hist.checkOut, hist.workingMinutes);
        if (workedMin > 0 && hist.status !== 'Absent' && hist.status !== 'Leave') {
          totalWorkingMinutes += workedMin;
          workingHours = formatMinutesToHoursText(workedMin);
        }
        if (
          hist.status === 'Half Day Leave' ||
          hist.status === 'Half Day' ||
          hist.status === 'Late'
        ) {
          status = 'Half Day Leave';
          halfDayLeaves += 1;
          subLabel = hist.checkOut ? workingHours : 'In Progress';
        } else if (hist.status === 'Absent' && !approvedReg) {
          status = 'Absent';
          absentDays += 1;
        } else if (hist.status === 'Leave') {
          status = 'Leave';
          subLabel = 'Approved Leave';
        } else {
          status = 'Present';
          presentDays += 1;
          subLabel = workingHours;
        }
      } else if (approvedReg) {
        const regWorkedMin = computeWorkedMinutes(
          approvedReg.requestedCheckIn,
          approvedReg.requestedCheckOut
        );
        if (regWorkedMin > 0) totalWorkingMinutes += regWorkedMin;
        status = 'Present';
        presentDays += 1;
        checkIn = approvedReg.requestedCheckIn;
        checkOut = approvedReg.requestedCheckOut;
        subLabel = 'Regularized';
        note = `Approved Regularization: ${approvedReg.reason}`;
      } else if (hasVerifiedToday) {
        const tStatus = employee.todayStatus;
        checkIn = employee.todayCheckIn || null;
        checkOut = employee.todayCheckOut || null;
        location = employee.todayLocation;
        mapsUrl = employee.todayMapsUrl;
        const todayWorkedMin = computeWorkedMinutes(checkIn, checkOut);
        if (todayWorkedMin > 0 && tStatus !== 'Leave') {
          totalWorkingMinutes += todayWorkedMin;
          workingHours = formatMinutesToHoursText(todayWorkedMin);
        }

        if (tStatus === 'Half Day Leave' || tStatus === 'Half Day' || tStatus === 'Late') {
          status = 'Half Day Leave';
          halfDayLeaves += 1;
          subLabel = checkOut ? checkOut : 'In Progress';
          note = 'Checked in after 09:10 AM grace cutoff • Marked as Half Day Leave';
        } else if (tStatus === 'Leave') {
          status = 'Leave';
          subLabel = 'On Leave';
        } else {
          status = 'Present';
          presentDays += 1;
          subLabel = checkOut ? checkOut : 'In Progress';
        }
      } else if (approvedLeave) {
        if (approvedLeave.category === 'Permission') {
          status = 'Absent';
          absentDays += 1;
          subLabel = 'Permission (No punch)';
          note = `Approved permission (${approvedLeave.permissionTime || ''}) without attendance punch`;
        } else if (
          approvedLeave.leaveType.toLowerCase().includes('half day') ||
          approvedLeave.days === 0.5
        ) {
          status = 'Half Day Leave';
          halfDayLeaves += 1;
          subLabel = approvedLeave.leaveType;
          note = `Approved Half Day Leave: ${approvedLeave.reason}`;
        } else {
          status = 'Leave';
          subLabel = approvedLeave.leaveType;
          note = `Approved Leave: ${approvedLeave.reason}`;
        }
      } else {
        status = 'Absent';
        absentDays += 1;
        note = pendingLeave
          ? `Pending Leave (${pendingLeave.leaveType}) — Pending approval`
          : isToday
          ? 'Not Checked In Yet'
          : 'No attendance record';
      }
    }

    cells.push({
      day,
      dateStr,
      dayName,
      isToday,
      status,
      subLabel,
      checkIn,
      checkOut,
      workingHours,
      location,
      mapsUrl,
      note,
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
    halfDayLeaves,
    holidaysAndWeekends,
    totalWorkingMinutes,
    totalWorkingHours: formatMinutesToHoursText(totalWorkingMinutes),
  };
};
