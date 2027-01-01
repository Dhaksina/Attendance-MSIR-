import test from 'node:test';
import assert from 'node:assert/strict';
import createJiti from 'jiti';

const jiti = createJiti(import.meta.url, { interopDefault: true });

const {
  formatLateCutoffLabel,
  getAbsenceCutoffMinutes,
  getGraceCutoffMinutes,
  resolveDailyAttendanceStatus,
} = jiti('../src/utils/attendanceStatusEngine.ts');
const { computeEmployeeMonthCalendar } = jiti('../src/utils/employeeCalendarData.ts');
const { calculateEmployeeMonthlyAttendance } = jiti('../src/utils/monthlyAttendanceReport.ts');

const baseEmp = {
  id: 'E1',
  employeeId: 'E1',
  fullName: 'Test Engineer',
  department: 'Field',
  designation: 'Engineer',
  joiningDate: '2026-12-01',
  relievingDate: '2026-12-28',
  status: 'Active',
};

const customPolicy = {
  shiftStart: '08:00',
  shiftEnd: '16:30',
  gracePeriodMinutes: 15,
  absenceProcessingDelayMinutes: 45, // Cutoff = 16:30 + 45m = 17:15 (1035 mins)
  weeklyOffDays: [0], // Sunday only
  holidays: [{ date: '2026-12-25', name: 'Christmas Day', type: 'National' }],
};

test('Phase E1: Shared Attendance Status Engine & Dashboard/Calendar/Report Consistency', async (t) => {
  await t.test('1. Before cutoff with no punch = Not Marked; after cutoff = Absent', () => {
    assert.equal(getGraceCutoffMinutes(customPolicy), 8 * 60 + 15);
    assert.equal(getAbsenceCutoffMinutes(customPolicy), 17 * 60 + 15);
    assert.equal(formatLateCutoffLabel(customPolicy), '08:15 AM');

    // Before cutoff (17:14 IST)
    const before = resolveDailyAttendanceStatus({
      employee: baseEmp,
      dateStr: '2026-12-15',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 17 * 60 + 14 },
      policy: customPolicy,
    });
    assert.equal(before.status, 'Not Marked');
    assert.equal(before.isBeforeCutoff, true);

    // At cutoff (17:15 IST) -> Absent
    const atCutoff = resolveDailyAttendanceStatus({
      employee: baseEmp,
      dateStr: '2026-12-15',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 17 * 60 + 15 },
      policy: customPolicy,
    });
    assert.equal(atCutoff.status, 'Absent');
    assert.equal(atCutoff.isBeforeCutoff, false);
  });

  await t.test('2. Present and Half Day classifications use configured shift & grace (never hardcoded 09:10 AM)', () => {
    const onTime = resolveDailyAttendanceStatus({
      employee: baseEmp,
      dateStr: '2026-12-15',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 10 * 60 },
      policy: customPolicy,
      attendanceRecord: {
        id: 'E1_2026-12-15',
        employeeId: 'E1',
        date: '2026-12-15',
        dayName: 'Tuesday',
        checkIn: '08:15 AM',
        checkOut: '04:35 PM',
        status: 'Present',
        workingMinutes: 500,
        workingHours: '8h 20m',
        breakDuration: '-',
      },
    });
    assert.equal(onTime.status, 'Present');
    assert.equal(onTime.isHalfDay, false);

    const lateCheckIn = resolveDailyAttendanceStatus({
      employee: baseEmp,
      dateStr: '2026-12-15',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 10 * 60 },
      policy: customPolicy,
      attendanceRecord: {
        id: 'E1_2026-12-15',
        employeeId: 'E1',
        date: '2026-12-15',
        dayName: 'Tuesday',
        checkIn: '08:20 AM',
        checkOut: null,
        status: 'Present',
        workingMinutes: 0,
        workingHours: 'In Progress',
        breakDuration: '-',
      },
    });
    // Phase C: Late arrival is a reporting flag, not an automatic Half Day
    assert.equal(lateCheckIn.status, 'Present');
    assert.equal(lateCheckIn.isLate, true);
    assert.equal(lateCheckIn.isHalfDay, false);
    assert.ok(lateCheckIn.notes.includes('08:15 AM'), `Expected 08:15 AM in "${lateCheckIn.notes}"`);
    assert.equal(lateCheckIn.notes.includes('09:10 AM'), false);
  });

  await t.test('3. Approved leave, Pending leave, Weekly Offs & Holidays', () => {
    const approvedLeave = resolveDailyAttendanceStatus({
      employee: baseEmp,
      dateStr: '2026-12-15',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 20 * 60 }, // post-cutoff
      policy: customPolicy,
      leavesForDate: [
        {
          id: 'L1',
          employeeId: 'E1',
          employeeName: 'Test Engineer',
          leaveType: 'Casual Leave',
          fromDate: '2026-12-15',
          toDate: '2026-12-15',
          days: 1,
          reason: 'Family',
          status: 'Approved',
          appliedDate: '2026-12-10',
        },
      ],
    });
    assert.equal(approvedLeave.status, 'Leave');

    // Pending leave before cutoff -> Not Marked; after cutoff -> Absent
    const pendingBefore = resolveDailyAttendanceStatus({
      employee: baseEmp,
      dateStr: '2026-12-15',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 12 * 60 },
      policy: customPolicy,
      leavesForDate: [
        {
          id: 'L2',
          employeeId: 'E1',
          employeeName: 'Test Engineer',
          leaveType: 'Casual Leave',
          fromDate: '2026-12-15',
          toDate: '2026-12-15',
          days: 1,
          reason: 'Pending',
          status: 'Pending',
          appliedDate: '2026-12-10',
        },
      ],
    });
    assert.equal(pendingBefore.status, 'Not Marked');

    // Weekly Off (Sunday 2026-12-13) & Holiday (2026-12-25) never become Absent
    const sunday = resolveDailyAttendanceStatus({
      employee: baseEmp,
      dateStr: '2026-12-13',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 20 * 60 },
      policy: customPolicy,
    });
    assert.equal(sunday.status, 'Weekly Off');

    const holiday = resolveDailyAttendanceStatus({
      employee: baseEmp,
      dateStr: '2026-12-25',
      nowIst: { dateStr: '2026-12-26', minutesSinceMidnight: 10 * 60 },
      policy: customPolicy,
    });
    assert.equal(holiday.status, 'Holiday');
  });

  await t.test('4. Regularization Pending vs Approved, Joining/Relieving & IST Midnight boundaries', () => {
    const regPending = resolveDailyAttendanceStatus({
      employee: baseEmp,
      dateStr: '2026-12-14',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 1 * 60 }, // post-midnight next day
      policy: customPolicy,
      regularizationsForDate: [
        {
          id: 'R1',
          employeeId: 'E1',
          employeeName: 'Test Engineer',
          date: '2026-12-14',
          requestedCheckIn: '08:00 AM',
          requestedCheckOut: '04:30 PM',
          reason: 'Forgot punch',
          status: 'Pending',
          appliedDate: '2026-12-14',
        },
      ],
    });
    assert.equal(regPending.status, 'Regularization Pending');
    assert.equal(regPending.isRegularizationPending, true);

    const regApproved = resolveDailyAttendanceStatus({
      employee: baseEmp,
      dateStr: '2026-12-14',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 1 * 60 },
      policy: customPolicy,
      regularizationsForDate: [
        {
          id: 'R2',
          employeeId: 'E1',
          employeeName: 'Test Engineer',
          date: '2026-12-14',
          requestedCheckIn: '08:00 AM',
          requestedCheckOut: '04:30 PM',
          reason: 'Client visit',
          status: 'Approved',
          appliedDate: '2026-12-14',
        },
      ],
    });
    assert.equal(regApproved.status, 'Present');
    assert.equal(regApproved.isRegularized, true);
    assert.equal(regApproved.workingMinutes, 510);

    // Pre-joining & Post-relieving
    const preJoin = resolveDailyAttendanceStatus({
      employee: { ...baseEmp, joiningDate: '2026-12-10' },
      dateStr: '2026-12-09',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 10 * 60 },
      policy: customPolicy,
    });
    assert.equal(preJoin.status, 'Not Applicable');

    const postRelieve = resolveDailyAttendanceStatus({
      employee: { ...baseEmp, relievingDate: '2026-12-12' },
      dateStr: '2026-12-13',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 10 * 60 },
      policy: customPolicy,
    });
    assert.equal(postRelieve.status, 'Not Applicable');

    // IST midnight boundary: 2026-12-14 is Absent at 2026-12-15 00:01 IST, while 2026-12-15 is Not Marked
    const yesterdayAfterMidnight = resolveDailyAttendanceStatus({
      employee: baseEmp,
      dateStr: '2026-12-14',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 1 },
      policy: customPolicy,
    });
    assert.equal(yesterdayAfterMidnight.status, 'Absent');

    const todayAfterMidnight = resolveDailyAttendanceStatus({
      employee: baseEmp,
      dateStr: '2026-12-15',
      nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 1 },
      policy: customPolicy,
    });
    assert.equal(todayAfterMidnight.status, 'Not Marked');
  });

  await t.test('5. Calendar and Monthly Report produce consistent counts for Not Marked, Regularization Pending & Absent', () => {
    // Simulated IST timestamp: 2026-12-15 10:00 AM IST (= 04:30 UTC) -> before 17:15 cutoff!
    const nowBeforeCutoff = new Date('2026-12-15T04:30:00.000Z');
    const regs = [
      {
        id: 'REG_PEND',
        employeeId: 'E1',
        employeeName: 'Test Engineer',
        date: '2026-12-14',
        requestedCheckIn: '08:00 AM',
        requestedCheckOut: '04:30 PM',
        reason: 'Field visit',
        status: 'Pending',
        appliedDate: '2026-12-14',
      },
    ];
    const history = [
      {
        id: 'E1_2026-12-12',
        employeeId: 'E1',
        date: '2026-12-12',
        dayName: 'Saturday',
        checkIn: '08:05 AM',
        checkOut: '04:35 PM',
        status: 'Present',
        workingMinutes: 510,
        workingHours: '8h 30m',
        breakDuration: '-',
      },
    ];

    const cal = computeEmployeeMonthCalendar(
      baseEmp,
      2026,
      11, // December
      history,
      [],
      regs,
      nowBeforeCutoff,
      customPolicy
    );
    const rep = calculateEmployeeMonthlyAttendance(
      baseEmp,
      2026,
      11,
      [],
      regs,
      history,
      nowBeforeCutoff,
      customPolicy
    );

    assert.equal(cal.presentDays, rep.daysPresent);
    assert.equal(cal.absentDays, rep.daysAbsent);
    assert.equal(cal.notMarkedDays, 1);
    assert.equal(rep.notMarkedDays, 1);
    assert.equal(cal.regularizationPendingDays, 1);
    assert.equal(rep.regularizationPendingDays, 1);

    const dec15Cal = cal.cells.find((c) => c.dateStr === '2026-12-15');
    const dec15Rep = rep.dailyRecords.find((d) => d.date === '2026-12-15');
    assert.equal(dec15Cal.status, 'Not Marked');
    assert.equal(dec15Rep.status, 'Not Marked');

    const dec14Cal = cal.cells.find((c) => c.dateStr === '2026-12-14');
    const dec14Rep = rep.dailyRecords.find((d) => d.date === '2026-12-14');
    assert.equal(dec14Cal.status, 'Regularization Pending');
    assert.equal(dec14Rep.status, 'Regularization Pending');
  });
});
