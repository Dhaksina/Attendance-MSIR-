import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);

const { resolveDailyAttendanceStatus } = jiti('../src/utils/attendanceStatusEngine.ts');
const { computeEmployeeMonthCalendar } = jiti('../src/utils/employeeCalendarData.ts');
const { calculateEmployeeMonthlyAttendance } = jiti('../src/utils/monthlyAttendanceReport.ts');

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function parseHostPort(raw, defaultHost, defaultPort) {
  if (!raw) return { host: defaultHost, port: defaultPort };
  const [host, port] = raw.split(':');
  return { host: host || defaultHost, port: Number(port || defaultPort) };
}

const baseEmp = {
  id: 'EMP_TEST',
  employeeId: 'EMP_TEST',
  fullName: 'Consistency Tester',
  department: 'Operations',
  designation: 'Engineer',
  joiningDate: '2026-01-01',
  status: 'Active',
  email: 'test@example.com',
  phone: '9999999999',
  avatarUrl: '',
  manager: 'Mgr',
};

const policy = {
  shiftStart: '09:00',
  shiftEnd: '17:30',
  gracePeriodMinutes: 10,
  absenceProcessingDelayMinutes: 30,
  weeklyOffDays: [0, 6],
  holidays: [{ date: '2026-12-25', name: 'Christmas Day', type: 'National' }],
  timezone: 'Asia/Kolkata',
};

const nowDec18 = { dateStr: '2026-12-18', minutesSinceMidnight: 15 * 60 };
const todayDateDec18 = new Date('2026-12-18T15:00:00+05:30');

test('B4.9 Global Status Consistency: Partial punches, regularization states, precedence & cross-view parity', () => {
  // 1. Check-in only on past day -> Incomplete; on today active -> Present (In Progress)
  const pastCheckInOnly = resolveDailyAttendanceStatus({
    employee: baseEmp,
    dateStr: '2026-12-14',
    nowIst: nowDec18,
    policy,
    attendanceRecord: {
      id: 'EMP_TEST_2026-12-14',
      employeeId: 'EMP_TEST',
      date: '2026-12-14',
      checkIn: '09:05 AM',
      checkOut: null,
      status: 'Present',
    },
  });
  assert.equal(pastCheckInOnly.status, 'Incomplete');
  assert.equal(pastCheckInOnly.isPaidDay, false);

  const todayInProgress = resolveDailyAttendanceStatus({
    employee: baseEmp,
    dateStr: '2026-12-18',
    nowIst: nowDec18,
    policy,
    attendanceRecord: {
      id: 'EMP_TEST_2026-12-18',
      employeeId: 'EMP_TEST',
      date: '2026-12-18',
      checkIn: '09:05 AM',
      checkOut: null,
      status: 'Present',
    },
  });
  assert.equal(todayInProgress.status, 'Present');

  // 2. Check-out only (e.g. EMP41009 scenario) -> Incomplete (never Present)
  const checkOutOnlyRec = {
    id: 'EMP_TEST_2026-12-16',
    companyId: 'COMP_A',
    employeeId: 'EMP_TEST',
    employeeName: 'Consistency Tester',
    date: '2026-12-16',
    dayName: 'Wednesday',
    checkIn: null,
    checkOut: '05:30 PM',
    workingMinutes: 0,
    workingHours: '0h 0m',
    breakDuration: '-',
    status: 'Incomplete',
  };
  const checkOutOnly = resolveDailyAttendanceStatus({
    employee: baseEmp,
    dateStr: '2026-12-16',
    nowIst: nowDec18,
    policy,
    attendanceRecord: checkOutOnlyRec,
  });
  assert.equal(checkOutOnly.status, 'Incomplete');
  assert.equal(checkOutOnly.checkIn, null);
  assert.equal(checkOutOnly.checkOut, '05:30 PM');

  // 3. Both punches missing even with an attendance doc -> Absent (never Present)
  const bothMissing = resolveDailyAttendanceStatus({
    employee: baseEmp,
    dateStr: '2026-12-11',
    nowIst: nowDec18,
    policy,
    attendanceRecord: {
      id: 'EMP_TEST_2026-12-11',
      employeeId: 'EMP_TEST',
      date: '2026-12-11',
      checkIn: null,
      checkOut: null,
      status: 'Incomplete',
    },
  });
  assert.equal(bothMissing.status, 'Absent');
  assert.equal(bothMissing.isPaidDay, false);

  // 4. Both punches valid -> Present (or Half Day if late)
  const bothValid = resolveDailyAttendanceStatus({
    employee: baseEmp,
    dateStr: '2026-12-10',
    nowIst: nowDec18,
    policy,
    attendanceRecord: {
      id: 'EMP_TEST_2026-12-10',
      employeeId: 'EMP_TEST',
      date: '2026-12-10',
      checkIn: '09:00 AM',
      checkOut: '05:30 PM',
      workingMinutes: 510,
      status: 'Present',
    },
  });
  assert.equal(bothValid.status, 'Present');
  assert.equal(bothValid.isPaidDay, true);

  // 5. Pending regularization on Incomplete -> remains Incomplete
  const pendingOnIncomplete = resolveDailyAttendanceStatus({
    employee: baseEmp,
    dateStr: '2026-12-16',
    nowIst: nowDec18,
    policy,
    attendanceRecord: checkOutOnlyRec,
    regularizationsForDate: [
      {
        id: 'REG_P',
        employeeId: 'EMP_TEST',
        employeeName: 'Consistency Tester',
        department: 'Operations',
        avatarUrl: '',
        date: '2026-12-16',
        punchType: 'Missed Check In',
        requestedCheckIn: '09:00 AM',
        requestedCheckOut: '05:30 PM',
        reason: 'Forgot check-in',
        category: 'Forgot Punch',
        status: 'Pending',
        appliedDate: '2026-12-18',
      },
    ],
  });
  assert.equal(pendingOnIncomplete.status, 'Incomplete');
  assert.equal(pendingOnIncomplete.isRegularizationPending, true);

  // 6. Approved partial regularization -> recalculates using both valid punches -> Present
  const approvedOnIncomplete = resolveDailyAttendanceStatus({
    employee: baseEmp,
    dateStr: '2026-12-16',
    nowIst: nowDec18,
    policy,
    attendanceRecord: checkOutOnlyRec,
    regularizationsForDate: [
      {
        id: 'REG_A',
        employeeId: 'EMP_TEST',
        employeeName: 'Consistency Tester',
        department: 'Operations',
        avatarUrl: '',
        date: '2026-12-16',
        punchType: 'Missed Check In',
        requestedCheckIn: '09:00 AM',
        requestedCheckOut: '05:30 PM',
        reason: 'Verified',
        category: 'Forgot Punch',
        status: 'Approved',
        appliedDate: '2026-12-18',
      },
    ],
  });
  assert.equal(approvedOnIncomplete.status, 'Present');
  assert.equal(approvedOnIncomplete.workingMinutes, 510);

  // 7. Rejected regularization -> retains original Incomplete status
  const rejectedOnIncomplete = resolveDailyAttendanceStatus({
    employee: baseEmp,
    dateStr: '2026-12-16',
    nowIst: nowDec18,
    policy,
    attendanceRecord: checkOutOnlyRec,
    regularizationsForDate: [
      {
        id: 'REG_R',
        employeeId: 'EMP_TEST',
        employeeName: 'Consistency Tester',
        department: 'Operations',
        avatarUrl: '',
        date: '2026-12-16',
        punchType: 'Missed Check In',
        requestedCheckIn: '09:00 AM',
        requestedCheckOut: '05:30 PM',
        reason: 'Not verified',
        category: 'Forgot Punch',
        status: 'Rejected',
        appliedDate: '2026-12-18',
      },
    ],
  });
  assert.equal(rejectedOnIncomplete.status, 'Incomplete');

  // 8. Leave, Holiday, Weekly Off precedence
  const leaveRes = resolveDailyAttendanceStatus({
    employee: baseEmp,
    dateStr: '2026-12-09',
    nowIst: nowDec18,
    policy,
    leavesForDate: [
      {
        id: 'LV_1',
        employeeId: 'EMP_TEST',
        leaveType: 'Casual Leave',
        fromDate: '2026-12-09',
        toDate: '2026-12-09',
        days: 1,
        reason: 'Personal',
        status: 'Approved',
        appliedDate: '2026-12-01',
      },
    ],
  });
  assert.equal(leaveRes.status, 'Leave');

  const holidayRes = resolveDailyAttendanceStatus({
    employee: baseEmp,
    dateStr: '2026-12-25',
    nowIst: nowDec18,
    policy,
  });
  assert.equal(holidayRes.status, 'Holiday');

  const weekendRes = resolveDailyAttendanceStatus({
    employee: baseEmp,
    dateStr: '2026-12-12',
    nowIst: nowDec18,
    policy,
  });
  assert.equal(weekendRes.status, 'Weekly Off');

  // 9. Cross-view parity: Calendar (Manager/Admin) & Monthly Report agree Dec 16 is Incomplete, not Present
  const cal = computeEmployeeMonthCalendar(
    baseEmp,
    2026,
    11,
    [checkOutOnlyRec],
    [],
    [],
    todayDateDec18,
    policy
  );
  const calDec16 = cal.cells.find((c) => c.dateStr === '2026-12-16');
  assert.equal(calDec16?.status, 'Incomplete');
  assert.equal(cal.presentDays, 0);

  const report = calculateEmployeeMonthlyAttendance(
    baseEmp,
    2026,
    11,
    [],
    [],
    [checkOutOnlyRec],
    todayDateDec18,
    policy
  );
  const repDec16 = report.dailyRecords.find((d) => d.date === '2026-12-16');
  assert.equal(repDec16?.status, 'Incomplete');
  assert.equal(report.daysPresent, 0);
});

test(
  'B4.9 Emulator: Cross-tenant isolation for Incomplete attendance records',
  { skip: !hasEmulator },
  async () => {
    const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
    const { host: fsHost, port: fsPort } = parseHostPort(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1', 8080);
    const { host: authHost, port: authPort } = parseHostPort(process.env.FIREBASE_AUTH_EMULATOR_HOST, '127.0.0.1', 9099);

    const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
    const adminDb = getAdminDb();
    const adminAuth = getAdminAuth();
    const { initializeApp, deleteApp } = jiti('firebase/app');
    const { getAuth, connectAuthEmulator, signInWithCustomToken } = jiti('firebase/auth');
    const { getFirestore, connectFirestoreEmulator, doc, getDoc } = jiti('firebase/firestore');

    const suffix = `B49_${Date.now()}`;
    const compA = `COMP_A_${suffix}`;
    const compB = `COMP_B_${suffix}`;
    const uidA = `uid_a_${suffix}`;
    const apps = [];

    try {
      await adminDb.doc(`companies/${compA}`).set({ companyId: compA, companyName: 'B49 A', status: 'Active' });
      await adminDb.doc(`companies/${compA}/employees/EMP_A`).set({
        companyId: compA,
        employeeId: 'EMP_A',
        status: 'Active',
        role: 'employee',
        authUid: uidA,
      });
      await adminDb.doc(`companies/${compB}`).set({ companyId: compB, companyName: 'B49 B', status: 'Active' });
      await adminDb.doc(`companies/${compB}/attendance/EMP_B_2026-12-16`).set({
        id: 'EMP_B_2026-12-16',
        companyId: compB,
        employeeId: 'EMP_B',
        date: '2026-12-16',
        checkIn: null,
        checkOut: '05:30 PM',
        status: 'Incomplete',
      });

      const claims = { companyId: compA, employeeId: 'EMP_A', role: 'employee' };
      await adminAuth.createUser({ uid: uidA }).catch(() => {});
      await adminAuth.setCustomUserClaims(uidA, claims);
      const token = await adminAuth.createCustomToken(uidA, claims);
      const app = initializeApp({ apiKey: 'emulator-key', projectId: PROJECT_ID }, `b49_${suffix}`);
      apps.push(app);
      const auth = getAuth(app);
      connectAuthEmulator(auth, `http://${authHost}:${authPort}`, { disableWarnings: true });
      await signInWithCustomToken(auth, token);
      const db = getFirestore(app);
      connectFirestoreEmulator(db, fsHost, fsPort);

      await assert.rejects(
        () => getDoc(doc(db, 'companies', compB, 'attendance', 'EMP_B_2026-12-16')),
        /permission|PERMISSION_DENIED/i
      );
    } finally {
      for (const app of apps) {
        await deleteApp(app).catch(() => {});
      }
    }
  }
);
