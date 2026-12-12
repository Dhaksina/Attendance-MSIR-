import {
  DailyAttendanceRecord,
  EmployeeDirectoryItem,
  LeaveRequest,
  RegularizationRequest,
} from '../types';
import { COMPANY_HOLIDAYS_2026 } from './monthlyAttendanceReport';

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
}

export interface EmployeeMonthCalendarSummary {
  year: number;
  month: number; // 0-indexed (0=Jan..11=Dec)
  daysInMonth: number;
  firstDayOfWeek: number;
  cells: CalendarDayCell[];
  totalWorkingDays: number;
  presentDays: number;
  absentDays: number;
  halfDayLeaves: number;
  holidaysAndWeekends: number;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const computeEmployeeMonthCalendar = (
  employee: EmployeeDirectoryItem,
  year: number,
  month: number, // 0-indexed
  attendanceHistory: DailyAttendanceRecord[],
  leaveRequests: LeaveRequest[],
  regularizationRequests: RegularizationRequest[],
  today: Date = new Date()
): EmployeeMonthCalendarSummary => {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const firstDayOfWeek = new Date(year, month, 1).getDay();
  const empIdLower = (employee.employeeId || '').toLowerCase();
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());

  const empHistory = attendanceHistory.filter(
    (h) => !h.employeeId || h.employeeId.toLowerCase() === empIdLower
  );
  const empLeaves = leaveRequests.filter(
    (l) => l.employeeId && l.employeeId.toLowerCase() === empIdLower && l.status !== 'Rejected'
  );
  const empApprovedRegs = regularizationRequests.filter(
    (r) => r.employeeId && r.employeeId.toLowerCase() === empIdLower && r.status === 'Approved'
  );

  const cells: CalendarDayCell[] = [];
  let totalWorkingDays = 0;
  let presentDays = 0;
  let absentDays = 0;
  let halfDayLeaves = 0;
  let holidaysAndWeekends = 0;

  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const dateObj = new Date(year, month, day);
    const dayOfWeek = dateObj.getDay();
    const dayName = DAY_NAMES[dayOfWeek];
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    const holidayMatch = COMPANY_HOLIDAYS_2026.find((h) => h.date === dateStr);
    const isToday =
      day === today.getDate() && month === today.getMonth() && year === today.getFullYear();

    if (!isWeekend && !holidayMatch) {
      totalWorkingDays++;
    }

    const hist = empHistory.find((h) => h.date === dateStr && h.employeeId?.toLowerCase() === empIdLower);
    const reg = empApprovedRegs.find((r) => r.date === dateStr);
    const leave = empLeaves.find((l) => l.fromDate <= dateStr && dateStr <= l.toDate);

    let status: CalendarDisplayStatus;
    let subLabel: string | undefined;
    let checkIn: string | null = null;
    let checkOut: string | null = null;
    let workingHours = '-';
    let location: string | undefined;
    let mapsUrl: string | undefined;
    let note: string | undefined;

    if (hist) {
      if (hist.status === 'Half Day Leave' || hist.status === 'Half Day' || hist.status === 'Late') {
        status = 'Half Day Leave';
        halfDayLeaves++;
      } else if (hist.status === 'Leave') {
        status = 'Leave';
      } else if (hist.status === 'Absent') {
        status = 'Absent';
        absentDays++;
      } else {
        status = 'Present';
        presentDays++;
      }
      checkIn = hist.checkIn;
      checkOut = hist.checkOut;
      workingHours = hist.workingHours || (hist.checkIn && !hist.checkOut ? 'In Progress' : '-');
      subLabel = workingHours !== '-' ? workingHours : undefined;
      location = hist.location;
      mapsUrl = hist.mapsUrl;
      note = hist.note;
    } else if (reg) {
      status = 'Present';
      presentDays++;
      checkIn = reg.requestedCheckIn;
      checkOut = reg.requestedCheckOut;
      workingHours = '8h 30m';
      subLabel = 'Regularized';
      note = `Approved Regularization (${reg.category}): ${reg.adminRemarks || reg.reason}`;
    } else if (leave) {
      const isPerm =
        leave.category === 'Permission' || leave.leaveType.toLowerCase().includes('permission');
      if (isPerm) {
        status = 'Half Day Leave';
        halfDayLeaves++;
        subLabel = leave.permissionTime || 'Permission';
      } else {
        status = 'Leave';
        subLabel = leave.status;
      }
      note = `${leave.status} ${leave.leaveType}: ${leave.reason}`;
    } else if (isToday) {
      const tStatus = employee.todayStatus;
      if (tStatus === 'Present' && employee.todayCheckIn) {
        status = 'Present';
        presentDays++;
        checkIn = employee.todayCheckIn;
        checkOut = employee.todayCheckOut || null;
        workingHours = employee.todayCheckOut ? 'Completed' : 'In Progress';
        subLabel = workingHours;
        location = employee.todayLocation;
        mapsUrl = employee.todayMapsUrl;
        note = 'Live active shift punch';
      } else if (
        (tStatus === 'Half Day Leave' || tStatus === 'Half Day' || tStatus === 'Late') &&
        employee.todayCheckIn
      ) {
        status = 'Half Day Leave';
        halfDayLeaves++;
        checkIn = employee.todayCheckIn;
        checkOut = employee.todayCheckOut || null;
        workingHours = employee.todayCheckOut ? 'Completed' : 'In Progress';
        subLabel = workingHours;
        location = employee.todayLocation;
        mapsUrl = employee.todayMapsUrl;
        note = 'Checked in after 09:10 AM grace cutoff • Marked as Half Day Leave';
      } else if (holidayMatch) {
        status = 'Holiday';
        holidaysAndWeekends++;
        note = `Official Holiday: ${holidayMatch.name}`;
      } else if (isWeekend) {
        status = 'Weekend';
        holidaysAndWeekends++;
        note = 'Scheduled weekly rest day';
      } else {
        status = 'Absent';
        absentDays++;
        note = 'Not checked in yet today';
      }
    } else if (holidayMatch) {
      status = 'Holiday';
      holidaysAndWeekends++;
      note = `Official Holiday: ${holidayMatch.name}`;
    } else if (isWeekend) {
      status = 'Weekend';
      holidaysAndWeekends++;
      note = 'Scheduled weekly rest day';
    } else if (dateObj < startOfToday) {
      status = 'Absent';
      absentDays++;
      note = 'No verified check-in recorded for this working day.';
    } else {
      status = 'Upcoming';
      note = 'Upcoming scheduled working day';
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
    absentDays,
    halfDayLeaves,
    holidaysAndWeekends,
  };
};
