import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const { resolveDailyAttendanceStatus } = jiti('../src/utils/attendanceStatusEngine.ts');
const { computeEmployeeMonthCalendar, CALENDAR_STATUS_STYLES } = jiti('../src/utils/employeeCalendarData.ts');
const {
  calculateEmployeeMonthlyAttendance,
  generateMonthlyAttendanceCSV,
} = jiti('../src/utils/monthlyAttendanceReport.ts');
const { parseIsoDateLocal } = jiti('../src/utils/dateUtils.ts');

const baseEmployee = {
  employeeId: 'EMP_WO_1',
  fullName: 'Weekly Off Tester',
  department: 'Engineering',
  designation: 'Engineer',
  joiningDate: '2026-01-01',
  status: 'Active',
};

const policy = {
  shiftStart: '09:00',
  shiftEnd: '17:30',
  gracePeriodMinutes: 10,
  absenceProcessingDelayMinutes: 30,
  weeklyOffDays: [0], // Sunday only
  holidays: [],
  timezone: 'Asia/Kolkata',
};

const sundayPunch = {
  id: 'EMP_WO_1_2026-12-13',
  employeeId: 'EMP_WO_1',
  date: '2026-12-13',
  dayName: 'Sunday',
  checkIn: '09:00 AM',
  checkOut: '05:30 PM',
  workingMinutes: 510,
  workingHours: '8h 30m',
  status: 'Present',
};

const mondayPunch = {
  id: 'EMP_WO_1_2026-12-14',
  employeeId: 'EMP_WO_1',
  date: '2026-12-14',
  dayName: 'Monday',
  checkIn: '09:00 AM',
  checkOut: '05:30 PM',
  workingMinutes: 510,
  workingHours: '8h 30m',
  status: 'Present',
};

test('B4.11 Weekly-off attendance remains Pending Approval until Manager decision', () => {
  const nowIst = { dateStr: '2026-12-15', minutesSinceMidnight: 12 * 60 };
  const sysDate = parseIsoDateLocal('2026-12-15');

  // 1. Before Manager approval -> Weekly Off - Pending Approval (never Present)
  const pendingResolved = resolveDailyAttendanceStatus({
    employee: baseEmployee,
    dateStr: '2026-12-13',
    nowIst,
    policy,
    attendanceRecord: sundayPunch,
    compOffCreditsForDate: [],
  });
  assert.equal(pendingResolved.status, 'Weekly Off – Pending Approval');
  assert.equal(pendingResolved.weeklyOffApprovalStatus, 'Pending');
  assert.equal(pendingResolved.isWorkedOffDay, false);

  const pendingCal = computeEmployeeMonthCalendar(
    baseEmployee,
    2026,
    11,
    [sundayPunch, mondayPunch],
    [],
    [],
    sysDate,
    policy,
    []
  );
  const pendingCell = pendingCal.cells.find((c) => c.dateStr === '2026-12-13');
  assert.equal(pendingCell.status, 'Weekly Off – Pending Approval');
  assert.equal(pendingCell.workedOnOffDay, false);
  assert.equal(pendingCal.presentDays, 1); // Monday only
  assert.equal(pendingCal.workedOffDays, 0);
  assert.ok(CALENDAR_STATUS_STYLES.WeeklyOffPending.includes('#D97706'));

  const pendingReport = calculateEmployeeMonthlyAttendance(
    baseEmployee,
    2026,
    11,
    [],
    [],
    [sundayPunch, mondayPunch],
    sysDate,
    policy,
    []
  );
  const pendingRow = pendingReport.dailyRecords.find((r) => r.date === '2026-12-13');
  assert.equal(pendingRow.status, 'Weekly Off – Pending Approval');
  assert.equal(pendingReport.daysPresent, 1); // Monday only
  assert.equal(pendingReport.workedOffDays, 0);
  // 4 Sundays in Dec 2026 (Dec 6, 13, 20, 27) + 1 Present Monday (Dec 14) = 5 payable days (no extra Sunday pay)
  assert.equal(pendingReport.totalPayableDays, 5);

  // 2. After Manager approval -> Weekly Off - Approved + 1 workedOffDay
  const approvedCredit = [
    {
      id: 'COMP_EARN_EMP_WO_1_2026-12-13',
      employeeId: 'EMP_WO_1',
      earnedDate: '2026-12-13',
      status: 'Available',
    },
  ];
  const approvedResolved = resolveDailyAttendanceStatus({
    employee: baseEmployee,
    dateStr: '2026-12-13',
    nowIst,
    policy,
    attendanceRecord: sundayPunch,
    compOffCreditsForDate: approvedCredit,
  });
  assert.equal(approvedResolved.status, 'Weekly Off – Approved');
  assert.equal(approvedResolved.weeklyOffApprovalStatus, 'Approved');
  assert.equal(approvedResolved.isWorkedOffDay, true);

  const approvedCal = computeEmployeeMonthCalendar(
    baseEmployee,
    2026,
    11,
    [sundayPunch, mondayPunch],
    [],
    [],
    sysDate,
    policy,
    approvedCredit
  );
  const approvedCell = approvedCal.cells.find((c) => c.dateStr === '2026-12-13');
  assert.equal(approvedCell.status, 'Weekly Off – Approved');
  assert.equal(approvedCell.workedOnOffDay, true);
  assert.equal(approvedCal.presentDays, 1);
  assert.equal(approvedCal.workedOffDays, 1);

  const approvedReport = calculateEmployeeMonthlyAttendance(
    baseEmployee,
    2026,
    11,
    [],
    [],
    [sundayPunch, mondayPunch],
    sysDate,
    policy,
    approvedCredit
  );
  const approvedRow = approvedReport.dailyRecords.find((r) => r.date === '2026-12-13');
  assert.equal(approvedRow.status, 'Weekly Off – Approved');
  assert.equal(approvedReport.daysPresent, 1);
  assert.equal(approvedReport.workedOffDays, 1);
  assert.equal(approvedReport.totalPayableDays, 5); // Comp Off credit handles leave or month-end payout

  const csv = generateMonthlyAttendanceCSV([approvedReport], 11, 2026);
  assert.ok(csv.includes('EMP_WO_1'));

  // 3. After Manager rejection -> Weekly Off - Rejected, 0 credit, 0 workedOffDays, 0 extra pay
  const rejectedCredit = [
    {
      id: 'COMP_EARN_EMP_WO_1_2026-12-13',
      employeeId: 'EMP_WO_1',
      earnedDate: '2026-12-13',
      status: 'Rejected',
    },
  ];
  const rejectedResolved = resolveDailyAttendanceStatus({
    employee: baseEmployee,
    dateStr: '2026-12-13',
    nowIst,
    policy,
    attendanceRecord: sundayPunch,
    compOffCreditsForDate: rejectedCredit,
  });
  assert.equal(rejectedResolved.status, 'Weekly Off – Rejected');
  assert.equal(rejectedResolved.weeklyOffApprovalStatus, 'Rejected');
  assert.equal(rejectedResolved.isWorkedOffDay, false);

  const rejectedReport = calculateEmployeeMonthlyAttendance(
    baseEmployee,
    2026,
    11,
    [],
    [],
    [sundayPunch, mondayPunch],
    sysDate,
    policy,
    rejectedCredit
  );
  const rejectedRow = rejectedReport.dailyRecords.find((r) => r.date === '2026-12-13');
  assert.equal(rejectedRow.status, 'Weekly Off – Rejected');
  assert.equal(rejectedReport.daysPresent, 1);
  assert.equal(rejectedReport.workedOffDays, 0);
  assert.equal(rejectedReport.totalPayableDays, 5);

  // 4. Ordinary Sunday with no punch remains Weekly Off / Weekend
  const ordinarySunday = resolveDailyAttendanceStatus({
    employee: baseEmployee,
    dateStr: '2026-12-06',
    nowIst,
    policy,
    attendanceRecord: null,
    compOffCreditsForDate: [],
  });
  assert.equal(ordinarySunday.status, 'Weekly Off');

  // 5. Normal weekday remains Present
  const normalMonday = resolveDailyAttendanceStatus({
    employee: baseEmployee,
    dateStr: '2026-12-14',
    nowIst,
    policy,
    attendanceRecord: mondayPunch,
    compOffCreditsForDate: [],
  });
  assert.equal(normalMonday.status, 'Present');
});

test('B4.11 Regression: workedOffDays parity across Pending, Approved, Rejected & duplicate credit guard', () => {
  const { getPendingSundayAttendanceApprovals } = jiti('../src/utils/compOffHelpers.ts');
  const sysDate = parseIsoDateLocal('2026-12-15');

  // Pending -> calendar & monthly report agree on workedOffDays = 0; pending queue lists candidate
  const pendingQueue = getPendingSundayAttendanceApprovals({
    attendanceHistory: [sundayPunch, mondayPunch],
    compOffCredits: [],
    weeklyOffDays: [0],
    holidays: [],
    todayIso: '2026-12-15',
  });
  assert.equal(pendingQueue.length, 1);
  assert.equal(pendingQueue[0].date, '2026-12-13');

  // Duplicate credit records on the same Sunday still count as 1 workedOffDay and exclude from pending queue
  const duplicateCredits = [
    { id: 'C1', employeeId: 'EMP_WO_1', earnedDate: '2026-12-13', status: 'Available' },
    { id: 'C2', employeeId: 'EMP_WO_1', earnedDate: '2026-12-13', status: 'Available' },
  ];
  const afterApprovalQueue = getPendingSundayAttendanceApprovals({
    attendanceHistory: [sundayPunch, mondayPunch],
    compOffCredits: duplicateCredits,
    weeklyOffDays: [0],
    holidays: [],
    todayIso: '2026-12-15',
  });
  assert.equal(afterApprovalQueue.length, 0);

  const dupApprovedReport = calculateEmployeeMonthlyAttendance(
    baseEmployee,
    2026,
    11,
    [],
    [],
    [sundayPunch, mondayPunch],
    sysDate,
    policy,
    duplicateCredits
  );
  assert.equal(dupApprovedReport.workedOffDays, 1);

  // Rejected -> excluded from pending queue and workedOffDays remains 0
  const rejectedCredits = [
    { id: 'C1', employeeId: 'EMP_WO_1', earnedDate: '2026-12-13', status: 'Rejected' },
  ];
  const afterRejectQueue = getPendingSundayAttendanceApprovals({
    attendanceHistory: [sundayPunch, mondayPunch],
    compOffCredits: rejectedCredits,
    weeklyOffDays: [0],
    holidays: [],
    todayIso: '2026-12-15',
  });
  assert.equal(afterRejectQueue.length, 0);

  const rejectedReport = calculateEmployeeMonthlyAttendance(
    baseEmployee,
    2026,
    11,
    [],
    [],
    [sundayPunch, mondayPunch],
    sysDate,
    policy,
    rejectedCredits
  );
  assert.equal(rejectedReport.workedOffDays, 0);
});
