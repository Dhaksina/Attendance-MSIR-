import test from 'node:test';
import assert from 'node:assert/strict';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const {
  resolvePolicyForDate,
  resolveDailyAttendanceStatus,
} = jiti('../src/utils/attendanceStatusEngine.ts');
const { computeEmployeeMonthCalendar } = jiti('../src/utils/employeeCalendarData.ts');
const {
  calculateEmployeeMonthlyAttendance,
  generateDailyAttendanceCSV,
  buildMonthlyWorkbookSheets,
} = jiti('../src/utils/monthlyAttendanceReport.ts');

const { getAdminDb, getCompanyNowParts } = jiti('../api/_lib/firebaseAdmin.ts');
const punchHandler = jiti('../api/attendance/punch.ts').default;
const approvalsHandler = jiti('../api/approvals/action.ts').default;
const {
  publishAttendancePolicyVersion,
  resolveTenantAuthoritativeTimezone,
} = jiti('../api/admin/_attendanceFoundation.ts');
const { processCompanyAbsences } = jiti('../api/attendance/_absenceProcessor.ts');

const hasIsolatedEmulator =
  process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:38080' &&
  process.env.FIREBASE_AUTH_EMULATOR_HOST === '127.0.0.1:39099';

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(payload) {
      this.body = typeof payload === 'string' ? JSON.parse(payload) : payload;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

async function getIdTokenForUid(uid) {
  const auth = getAdminAuth();
  const customToken = await auth.createCustomToken(uid);
  const res = await fetch(
    'http://127.0.0.1:39099/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-api-key',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const data = await res.json();
  if (!data.idToken) {
    throw new Error(`Failed to exchange custom token for ${uid}: ${JSON.stringify(data)}`);
  }
  return data.idToken;
}

function createReq({ method = 'POST', url = '/api/attendance/punch', token, body = {}, query = {} }) {
  return {
    method,
    url,
    query,
    body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'x-forwarded-for': '127.0.0.1',
    },
    socket: { remoteAddress: '127.0.0.1' },
  };
}

const BASE_POLICY_V1 = {
  versionId: 'v1',
  sequenceNumber: 1,
  effectiveFrom: '2027-01-01',
  timezone: 'Asia/Kolkata',
  attendanceCycleStartDay: 1,
  weeklyOffDays: [0], // Sunday only
  holidays: [{ date: '2027-01-26', name: 'Republic Day', type: 'National' }],
  defaultShiftId: 'DAY',
  shifts: [
    {
      shiftId: 'DAY',
      name: 'General Shift',
      startTime: '09:00',
      endTime: '18:00',
      gracePeriodMinutes: 15,
      workingHourThresholds: {
        enabled: true,
        fullDayMinMinutes: 480,
        halfDayMinMinutes: 240,
      },
    },
  ],
  absenceProcessingDelayMinutes: 30,
  earlyDeparturePolicy: { enabled: true, mode: 'flag_only', toleranceMinutes: 15 },
  latePolicy: { countTowardsReporting: true },
};

const NOW_END_OF_JAN = { dateStr: '2027-01-31', minutesSinceMidnight: 23 * 60 };
const EMP = { employeeId: 'EMP_C1', joiningDate: '2026-01-01' };

test('Phase C Unit 1: working-hour thresholds and late arrival reporting flag', () => {
  // Full day (480m) even when arriving late at 09:30 AM -> Present + isLate: true + payableDays: 1
  const fullLate = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-04',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    attendanceRecord: { checkIn: '09:30 AM', checkOut: '05:30 PM', workingMinutes: 480, status: 'Present' },
  });
  assert.equal(fullLate.status, 'Present');
  assert.equal(fullLate.isLate, true);
  assert.equal(fullLate.lateMinutes, 15); // 09:30 - (09:00 + 15m grace)
  assert.equal(fullLate.payableDays, 1);
  assert.equal(fullLate.lossOfPayDays, 0);

  // Half day (300m >= 240 && < 480) -> Half Day + payableDays: 0.5 + lossOfPayDays: 0.5
  const half = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-05',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    attendanceRecord: { checkIn: '09:00 AM', checkOut: '02:00 PM', workingMinutes: 300, status: 'Present' },
  });
  assert.equal(half.status, 'Half Day');
  assert.equal(half.payableDays, 0.5);
  assert.equal(half.lossOfPayDays, 0.5);

  // Below half-day threshold (180m < 240) -> Absent + payableDays: 0 + lossOfPayDays: 1
  const belowHalf = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-06',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    attendanceRecord: { checkIn: '09:00 AM', checkOut: '12:00 PM', workingMinutes: 180, status: 'Present' },
  });
  assert.equal(belowHalf.status, 'Absent');
  assert.equal(belowHalf.payableDays, 0);
  assert.equal(belowHalf.lossOfPayDays, 1);

  // Thresholds disabled -> Present regardless of short hours
  const disabledThresholdsPolicy = {
    ...BASE_POLICY_V1,
    shifts: [
      {
        ...BASE_POLICY_V1.shifts[0],
        workingHourThresholds: { enabled: false, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
      },
    ],
  };
  const noThreshold = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-06',
    nowIst: NOW_END_OF_JAN,
    policy: disabledThresholdsPolicy,
    attendanceRecord: { checkIn: '09:00 AM', checkOut: '12:00 PM', workingMinutes: 180, status: 'Present' },
  });
  assert.equal(noThreshold.status, 'Present');
  assert.equal(noThreshold.payableDays, 1);
});

test('Phase C Unit 2: early departure flag_only vs half_day mode', () => {
  // Check out at 05:00 PM (60m early vs 18:00 end, 480m worked)
  const flagOnly = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-07',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    attendanceRecord: { checkIn: '09:00 AM', checkOut: '05:00 PM', workingMinutes: 480, status: 'Present' },
  });
  assert.equal(flagOnly.status, 'Present');
  assert.equal(flagOnly.isEarlyDeparture, true);
  assert.equal(flagOnly.earlyDepartureMinutes, 60);
  assert.equal(flagOnly.payableDays, 1);

  const halfDayEarlyPolicy = {
    ...BASE_POLICY_V1,
    earlyDeparturePolicy: { enabled: true, mode: 'half_day', toleranceMinutes: 15 },
  };
  const downgraded = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-07',
    nowIst: NOW_END_OF_JAN,
    policy: halfDayEarlyPolicy,
    attendanceRecord: { checkIn: '09:00 AM', checkOut: '05:00 PM', workingMinutes: 480, status: 'Present' },
  });
  assert.equal(downgraded.status, 'Half Day');
  assert.equal(downgraded.isEarlyDeparture, true);
  assert.equal(downgraded.payableDays, 0.5);
  assert.equal(downgraded.lossOfPayDays, 0.5);
});

test('Phase C Unit 3: leave interactions prevent double payment and enforce payable+LOP <= 1', () => {
  const paidFull = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-08',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    leavesForDate: [{ id: 'L1', employeeId: 'EMP_C1', fromDate: '2027-01-08', toDate: '2027-01-08', leaveType: 'Casual Leave', status: 'Approved', days: 1 }],
  });
  assert.equal(paidFull.status, 'Leave');
  assert.equal(paidFull.payableDays, 1);
  assert.equal(paidFull.lossOfPayDays, 0);

  const unpaidFull = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-09',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    leavesForDate: [{ id: 'L2', employeeId: 'EMP_C1', fromDate: '2027-01-09', toDate: '2027-01-09', leaveType: 'Unpaid Leave (LOP)', status: 'Approved', days: 1 }],
  });
  assert.equal(unpaidFull.status, 'Leave');
  assert.equal(unpaidFull.payableDays, 0);
  assert.equal(unpaidFull.lossOfPayDays, 1);

  // Paid half-day leave + Present full day -> capped at 1 payable day
  const paidHalfPlusPresent = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-11',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    attendanceRecord: { checkIn: '09:00 AM', checkOut: '06:00 PM', workingMinutes: 540, status: 'Present' },
    leavesForDate: [{ id: 'L3', employeeId: 'EMP_C1', fromDate: '2027-01-11', toDate: '2027-01-11', leaveType: 'Half Day Leave (CL)', status: 'Approved', days: 0.5 }],
  });
  assert.equal(paidHalfPlusPresent.payableDays, 1);
  assert.equal(paidHalfPlusPresent.lossOfPayDays, 0);

  // Paid half-day leave + Half day worked -> 1 payable, 0 LOP
  const paidHalfPlusHalf = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-12',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    attendanceRecord: { checkIn: '09:00 AM', checkOut: '01:30 PM', workingMinutes: 270, status: 'Present' },
    leavesForDate: [{ id: 'L4', employeeId: 'EMP_C1', fromDate: '2027-01-12', toDate: '2027-01-12', leaveType: 'Half Day Leave (CL)', status: 'Approved', days: 0.5 }],
  });
  assert.equal(paidHalfPlusHalf.payableDays, 1);
  assert.equal(paidHalfPlusHalf.lossOfPayDays, 0);

  // Paid half-day leave + no attendance -> 0.5 payable, 0.5 LOP
  const paidHalfPlusAbsent = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-13',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    leavesForDate: [{ id: 'L5', employeeId: 'EMP_C1', fromDate: '2027-01-13', toDate: '2027-01-13', leaveType: 'Half Day Leave (CL)', status: 'Approved', days: 0.5 }],
  });
  assert.equal(paidHalfPlusAbsent.payableDays, 0.5);
  assert.equal(paidHalfPlusAbsent.lossOfPayDays, 0.5);
});

test('Phase C Unit 4: worked holiday, weekly-off Comp Off states, and regularization with short hours', () => {
  const workedHoliday = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-26',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    attendanceRecord: { checkIn: '09:00 AM', checkOut: '06:00 PM', workingMinutes: 540, status: 'Present' },
  });
  assert.equal(workedHoliday.status, 'Holiday');
  assert.equal(workedHoliday.isWorkedOffDay, true);
  assert.equal(workedHoliday.payableDays, 1);
  assert.equal(workedHoliday.lossOfPayDays, 0);

  // Weekly off (Sunday 2027-01-10)
  const woPending = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-10',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    attendanceRecord: { checkIn: '09:00 AM', checkOut: '06:00 PM', workingMinutes: 540, status: 'Present' },
  });
  assert.equal(woPending.status, 'Weekly Off – Pending Approval');

  const woApproved = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-10',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    attendanceRecord: { checkIn: '09:00 AM', checkOut: '06:00 PM', workingMinutes: 540, status: 'Present' },
    compOffCreditsForDate: [{ employeeId: 'EMP_C1', earnedDate: '2027-01-10', status: 'Available' }],
  });
  assert.equal(woApproved.status, 'Weekly Off – Approved');

  // Regularization of missed checkout with short hours (09:00 AM - 01:00 PM = 240m) -> Half Day, NOT Present!
  const shortReg = resolveDailyAttendanceStatus({
    employee: EMP,
    dateStr: '2027-01-14',
    nowIst: NOW_END_OF_JAN,
    policy: BASE_POLICY_V1,
    attendanceRecord: { checkIn: '09:00 AM', checkOut: null, workingMinutes: 0, status: 'Incomplete' },
    regularizationsForDate: [
      {
        id: 'R1',
        employeeId: 'EMP_C1',
        date: '2027-01-14',
        punchType: 'Missed Check Out',
        requestedCheckIn: '09:00 AM',
        requestedCheckOut: '01:00 PM',
        status: 'Approved',
      },
    ],
  });
  assert.equal(shortReg.status, 'Half Day');
  assert.equal(shortReg.isRegularized, true);
  assert.equal(shortReg.workingMinutes, 240);
  assert.equal(shortReg.payableDays, 0.5);
  assert.equal(shortReg.lossOfPayDays, 0.5);
});

test('Phase C Unit 5: historical policy versions, multi-tenant isolation, and cross-module parity', () => {
  const versionedPolicy = {
    ...BASE_POLICY_V1,
    policyVersions: [
      BASE_POLICY_V1,
      {
        ...BASE_POLICY_V1,
        versionId: 'v2',
        sequenceNumber: 2,
        effectiveFrom: '2027-01-16',
        weeklyOffDays: [0, 6], // Saturday + Sunday from Jan 16
        shifts: [
          {
            shiftId: 'DAY',
            name: 'Updated Shift',
            startTime: '10:00',
            endTime: '19:00',
            gracePeriodMinutes: 10,
            workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
          },
        ],
      },
    ],
  };

  // Saturday 2027-01-09 uses v1 (working day) vs Saturday 2027-01-23 uses v2 (weekly off)
  assert.deepEqual(resolvePolicyForDate(versionedPolicy, '2027-01-09').weeklyOffDays, [0]);
  assert.deepEqual(resolvePolicyForDate(versionedPolicy, '2027-01-23').weeklyOffDays, [0, 6]);

  // Multi-tenant isolation: Tenant B has Dubai timezone & Fri/Sat weekend, zero MSIR leakage
  const tenantB = resolvePolicyForDate(
    {
      timezone: 'Asia/Dubai',
      weeklyOffDays: [5, 6],
      holidays: [{ date: '2027-01-01', name: 'UAE New Year', type: 'National' }],
      shifts: [{ shiftId: 'DXB', name: 'Dubai Shift', startTime: '08:30', endTime: '17:30', gracePeriodMinutes: 20 }],
    },
    '2027-01-15'
  );
  assert.equal(tenantB.timezone, 'Asia/Dubai');
  assert.deepEqual(tenantB.weeklyOffDays, [5, 6]);
  assert.equal(tenantB.shiftStart, '08:30');
  assert.equal(tenantB.holidays.length, 1);

  // Cross-module parity: calendar vs monthly report vs CSV vs XLSX
  const historical = [
    { id: 'A1', employeeId: 'EMP_C1', date: '2027-01-04', checkIn: '09:30 AM', checkOut: '05:30 PM', workingMinutes: 480, status: 'Present' },
    { id: 'A2', employeeId: 'EMP_C1', date: '2027-01-05', checkIn: '09:00 AM', checkOut: '02:00 PM', workingMinutes: 300, status: 'Present' },
    { id: 'A3', employeeId: 'EMP_C1', date: '2027-01-26', checkIn: '09:00 AM', checkOut: '06:00 PM', workingMinutes: 540, status: 'Present' },
  ];
  const leaves = [
    { id: 'L1', employeeId: 'EMP_C1', fromDate: '2027-01-08', toDate: '2027-01-08', leaveType: 'Unpaid Leave', status: 'Approved', days: 1 },
  ];
  const fixedNow = new Date('2027-01-10T18:00:00Z');
  const employeeDir = { employeeId: 'EMP_C1', fullName: 'Test User', joiningDate: '2026-01-01', department: 'Eng', role: 'Employee' };

  const cal = computeEmployeeMonthCalendar(employeeDir, 2027, 0, historical, leaves, [], fixedNow, versionedPolicy, []);
  const rep = calculateEmployeeMonthlyAttendance(employeeDir, 2027, 0, leaves, [], historical, fixedNow, versionedPolicy, []);

  assert.equal(cal.cells.length, rep.dailyRecords.length);
  for (let i = 0; i < cal.cells.length; i += 1) {
    const calStatus =
      cal.cells[i].status === 'Weekend'
        ? 'Weekly Off'
        : cal.cells[i].status === 'Half Day Leave'
          ? 'Half Day'
          : cal.cells[i].status;
    assert.equal(calStatus, rep.dailyRecords[i].status, `Status mismatch on ${cal.cells[i].dateStr}`);
    assert.equal(cal.cells[i].payableDays, rep.dailyRecords[i].payableDays, `Payable mismatch on ${cal.cells[i].dateStr}`);
    assert.equal(cal.cells[i].lossOfPayDays, rep.dailyRecords[i].lossOfPayDays, `LOP mismatch on ${cal.cells[i].dateStr}`);
  }

  const csv = generateDailyAttendanceCSV([rep]);
  assert.ok(csv.includes('Payable Days,LOP Days'));
  const sheets = buildMonthlyWorkbookSheets([rep], 0, 2027, true);
  const auditRows = sheets.find((s) => s.name === 'Daily Audit Log')?.rows || [];
  const hasHeader = (label) =>
    auditRows.some((r) => r.some((cell) => (typeof cell === 'object' && cell !== null ? cell.value : cell) === label));
  assert.ok(hasHeader('Payable Days'));
  assert.ok(hasHeader('LOP Days'));
});

test(
  'Phase C Emulator: punch check-in/out, regularization short-hours, and absence processor use effective v2.1 policy',
  { skip: !hasIsolatedEmulator },
  async () => {
    const db = getAdminDb();
    const auth = getAdminAuth();
    const companyId = `PHC_CO_${Date.now()}`;
    const empId = 'EMP_PHC_1';
    const mgrId = 'MGR_PHC_1';
    const empUid = `uid_${companyId}_${empId}`;
    const mgrUid = `uid_${companyId}_${mgrId}`;

    await Promise.all([
      auth.createUser({ uid: empUid, email: `${empUid}@example.com`, password: 'Password123!' }),
      auth.createUser({ uid: mgrUid, email: `${mgrUid}@example.com`, password: 'Password123!' }),
    ]);
    await Promise.all([
      auth.setCustomUserClaims(empUid, { companyId, employeeId: empId, role: 'employee' }),
      auth.setCustomUserClaims(mgrUid, { companyId, employeeId: mgrId, role: 'manager' }),
    ]);

    await db.doc(`companies/${companyId}`).set({ companyId, name: 'Phase C Test Co', status: 'Active' });
    await db.doc(`companies/${companyId}/employees/${mgrId}`).set({
      employeeId: mgrId,
      fullName: 'Manager One',
      role: 'manager',
      status: 'Active',
      authUid: mgrUid,
      companyId,
    });
    await db.doc(`companies/${companyId}/employees/${empId}`).set({
      employeeId: empId,
      fullName: 'Employee One',
      role: 'employee',
      status: 'Active',
      managerEmployeeId: mgrId,
      authUid: empUid,
      companyId,
      joiningDate: '2026-01-01',
      allowedLocationModes: ['Work From Home'],
    });
    await db.doc(`users/${empUid}`).set({
      uid: empUid,
      companyId,
      employeeId: empId,
      role: 'employee',
      email: `${empUid}@example.com`,
    });
    await db.doc(`users/${mgrUid}`).set({
      uid: mgrUid,
      companyId,
      employeeId: mgrId,
      role: 'manager',
      email: `${mgrUid}@example.com`,
    });

    await publishAttendancePolicyVersion(db, {
      companyId,
      actorEmployeeId: mgrId,
      actorRole: 'Company Admin',
      input: {
        effectiveFrom: '2026-01-01',
        timezone: 'Asia/Kolkata',
        attendanceCycleStartDay: 1,
        weeklyOffDays: [0, 6],
        holidays: [],
        defaultShiftId: 'DAY',
        shifts: [
          {
            shiftId: 'DAY',
            name: 'Day Shift',
            startTime: '00:00',
            endTime: '16:00',
            gracePeriodMinutes: 0,
            workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
          },
        ],
        absenceProcessingDelayMinutes: 30,
        geofencePolicy: {
          officeCoordinates: { lat: 13.0827, lng: 80.2707 },
          geofenceRadiusMeters: 500,
          maxGpsAccuracyMeters: 2000,
          allowWfhWithoutGeofence: true,
          allowFieldWorkWithoutGeofence: true,
        },
        earlyDeparturePolicy: { enabled: true, mode: 'flag_only', toleranceMinutes: 15 },
        latePolicy: { countTowardsReporting: true },
        changeReason: 'Phase C test baseline',
      },
    });

    const empToken = await getIdTokenForUid(empUid);
    const mgrToken = await getIdTokenForUid(mgrUid);

    // 1. Check-in (late vs 00:00 grace 0) must still store status: 'Present' and isLate: true (NOT 'Half Day Leave')
    const checkInRes = createMockRes();
    await punchHandler(
      createReq({
        token: empToken,
        body: {
          action: 'check-in',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Work From Home', address: 'Home' },
        },
      }),
      checkInRes
    );
    assert.equal(checkInRes.statusCode, 200, JSON.stringify(checkInRes.body));
    assert.equal(checkInRes.body.record.status, 'Present');
    assert.equal(checkInRes.body.record.isLate, true);

    // 2. Regularization approval for a past weekday with short hours (09:00 AM - 01:00 PM = 240m) -> Half Day
    const regDate = '2026-12-16'; // Wednesday
    const regId = `REG_${empId}_${regDate}`;
    await db.doc(`companies/${companyId}/regularization_requests/${regId}`).set({
      id: regId,
      companyId,
      employeeId: empId,
      employeeName: 'Employee One',
      managerEmployeeId: mgrId,
      date: regDate,
      punchType: 'Missed Check Out',
      requestedCheckIn: '09:00 AM',
      requestedCheckOut: '01:00 PM',
      reason: 'Forgot checkout',
      status: 'Pending',
    });

    const regRes = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: mgrToken,
        body: { entity: 'regularization', requestId: regId, decision: 'Approved' },
      }),
      regRes
    );
    assert.equal(regRes.statusCode, 200, JSON.stringify(regRes.body));
    const regAtt = (await db.doc(`companies/${companyId}/attendance/${empId}_${regDate}`).get()).data();
    assert.equal(regAtt.status, 'Half Day');
    assert.equal(regAtt.payableDays, 0.5);
    assert.equal(regAtt.lossOfPayDays, 0.5);

    // 3. Absence processor on past weekday 2026-12-15 marks Absent with payableDays: 0, lossOfPayDays: 1 and is idempotent
    const abs1 = await processCompanyAbsences({
      companyId,
      targetDate: '2026-12-15',
      executedBy: mgrId,
      actorRole: 'manager',
    });
    assert.equal(abs1.markedAbsentCount, 2);
    const absAtt = (await db.doc(`companies/${companyId}/attendance/${empId}_2026-12-15`).get()).data();
    assert.equal(absAtt.status, 'Absent');
    assert.equal(absAtt.payableDays, 0);
    assert.equal(absAtt.lossOfPayDays, 1);

    const abs2 = await processCompanyAbsences({
      companyId,
      targetDate: '2026-12-15',
      executedBy: mgrId,
      actorRole: 'manager',
    });
    assert.equal(abs2.markedAbsentCount, 0);
    assert.equal(abs2.alreadyRecordedCount, 2);
  }
);

test(
  'Phase C Audit Fixes Emulator: weekly-off notification uses resolved policy & non-IST tenant timezone works across punch, absence & regularization',
  { skip: !hasIsolatedEmulator },
  async () => {
    const db = getAdminDb();
    const auth = getAdminAuth();
    const suffix = Date.now();

    const addDaysIso = (iso, delta) => {
      const [y, m, d] = iso.split('-').map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d + delta));
      return dt.toISOString().slice(0, 10);
    };

    const seedTenant = async (coId, tz, legacySettings, v21WeeklyOffs) => {
      const eId = `E_${coId}`;
      const mId = `M_${coId}`;
      const eUid = `u_${eId}`;
      const mUid = `u_${mId}`;
      await Promise.all([
        auth.createUser({ uid: eUid, email: `${eUid}@example.com`, password: 'Password123!' }),
        auth.createUser({ uid: mUid, email: `${mUid}@example.com`, password: 'Password123!' }),
      ]);
      await Promise.all([
        auth.setCustomUserClaims(eUid, { companyId: coId, employeeId: eId, role: 'employee' }),
        auth.setCustomUserClaims(mUid, { companyId: coId, employeeId: mId, role: 'manager' }),
      ]);
      await db.doc(`companies/${coId}`).set({ companyId: coId, name: coId, status: 'Active' });
      await db.doc(`companies/${coId}/employees/${mId}`).set({
        employeeId: mId,
        fullName: 'Mgr',
        role: 'manager',
        status: 'Active',
        authUid: mUid,
        companyId: coId,
      });
      await db.doc(`companies/${coId}/employees/${eId}`).set({
        employeeId: eId,
        fullName: 'Emp',
        role: 'employee',
        status: 'Active',
        managerEmployeeId: mId,
        authUid: eUid,
        companyId: coId,
        joiningDate: '2026-01-01',
        allowedLocationModes: ['Work From Home'],
      });
      if (legacySettings) {
        await db.doc(`companies/${coId}/settings/attendance`).set(legacySettings);
      }
      if (v21WeeklyOffs !== null) {
        await publishAttendancePolicyVersion(db, {
          companyId: coId,
          actorEmployeeId: mId,
          actorRole: 'Company Admin',
          input: {
            effectiveFrom: '2026-01-01',
            timezone: tz,
            attendanceCycleStartDay: 1,
            weeklyOffDays: v21WeeklyOffs,
            holidays: [],
            defaultShiftId: 'DAY',
            shifts: [
              {
                shiftId: 'DAY',
                name: 'Shift',
                startTime: '00:00',
                endTime: '16:00',
                gracePeriodMinutes: 0,
                workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
              },
            ],
            absenceProcessingDelayMinutes: 30,
            geofencePolicy: {
              officeCoordinates: { lat: 13.0827, lng: 80.2707 },
              geofenceRadiusMeters: 500,
              maxGpsAccuracyMeters: 2000,
              allowWfhWithoutGeofence: true,
              allowFieldWorkWithoutGeofence: true,
            },
            earlyDeparturePolicy: { enabled: true, mode: 'flag_only', toleranceMinutes: 15 },
            latePolicy: { countTowardsReporting: true },
            changeReason: 'Audit fix test',
          },
        });
      }
      return { eId, mId, eToken: await getIdTokenForUid(eUid), mToken: await getIdTokenForUid(mUid) };
    };

    // 1. Weekly-off notification must follow v2.1 resolved policy (all days off) even when legacy settings/attendance says weeklyOffDays: []
    const coWo = `PHC_WO_${suffix}`;
    const woTenant = await seedTenant(
      coWo,
      'Pacific/Auckland',
      { timezone: 'Asia/Kolkata', weeklyOffDays: [], holidays: [] }, // conflicting legacy settings
      [0, 1, 2, 3, 4, 5, 6]
    );
    const aklToday = getCompanyNowParts('Pacific/Auckland').dateStr;

    const woIn = createMockRes();
    await punchHandler(
      createReq({
        token: woTenant.eToken,
        body: {
          action: 'check-in',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Work From Home', address: 'Home' },
        },
      }),
      woIn
    );
    assert.equal(woIn.statusCode, 200, JSON.stringify(woIn.body));
    // Punch record must use Pacific/Auckland date, NOT legacy Asia/Kolkata
    assert.equal(woIn.body.record.date, aklToday);

    const woOut = createMockRes();
    await punchHandler(
      createReq({
        token: woTenant.eToken,
        body: {
          action: 'check-out',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Work From Home', address: 'Home' },
        },
      }),
      woOut
    );
    assert.equal(woOut.statusCode, 200, JSON.stringify(woOut.body));
    const notifsSnap = await db.collection(`companies/${coWo}/notifications`).get();
    assert.ok(notifsSnap.size >= 1, 'Expected weekly-off checkout notification from v2.1 resolved policy');

    // 2. Absence targetDate validation & Regularization date validation for Pacific/Auckland vs America/Los_Angeles
    const aklTomorrow = addDaysIso(aklToday, 1);
    await assert.rejects(
      () =>
        processCompanyAbsences({
          companyId: coWo,
          targetDate: aklTomorrow,
          executedBy: woTenant.mId,
          actorRole: 'manager',
        }),
      (err) => err?.statusCode === 400
    );

    const regValid = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: woTenant.eToken,
        body: {
          action: 'submit_regularization',
          date: addDaysIso(aklToday, -1),
          punchType: 'Both (Full Day)',
          requestedCheckIn: '09:00 AM',
          requestedCheckOut: '06:00 PM',
          reason: 'Valid non-IST regularization',
        },
      }),
      regValid
    );
    assert.equal(regValid.statusCode, 200, JSON.stringify(regValid.body));

    const regFuture = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: woTenant.eToken,
        body: {
          action: 'submit_regularization',
          date: aklTomorrow,
          punchType: 'Both (Full Day)',
          requestedCheckIn: '09:00 AM',
          requestedCheckOut: '06:00 PM',
          reason: 'Should reject future tenant date',
        },
      }),
      regFuture
    );
    assert.equal(regFuture.statusCode, 400);

    // 3. Invalid timezone in tenant settings fails safely (400), never silently falls back to Asia/Kolkata
    const coBadTz = `PHC_BADTZ_${suffix}`;
    const badTzTenant = await seedTenant(coBadTz, 'Asia/Kolkata', { timezone: 'Invalid/Timezone' }, null);
    const badPunch = createMockRes();
    await punchHandler(
      createReq({
        token: badTzTenant.eToken,
        body: {
          action: 'check-in',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Work From Home', address: 'Home' },
        },
      }),
      badPunch
    );
    assert.equal(badPunch.statusCode, 400);

    // 4. Legacy MSIR IST compatibility without v2.1 policy
    const coMsir = `PHC_MSIR_${suffix}`;
    const msirTenant = await seedTenant(coMsir, 'Asia/Kolkata', { timezone: 'Asia/Kolkata', weeklyOffDays: [0], holidays: [] }, null);
    const msirPunch = createMockRes();
    await punchHandler(
      createReq({
        token: msirTenant.eToken,
        body: {
          action: 'check-in',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Work From Home', address: 'Home' },
        },
      }),
      msirPunch
    );
    assert.equal(msirPunch.statusCode, 200);
    assert.equal(msirPunch.body.record.date, getCompanyNowParts('Asia/Kolkata').dateStr);
  }
);

test(
  'Phase C Critical Timezone Fix Emulator: future-dated policy versions do not affect current timezone, punch, absence, regularization, or concurrent publishes',
  { skip: !hasIsolatedEmulator },
  async () => {
    const db = getAdminDb();
    const auth = getAdminAuth();
    const coId = `PHC_FUT_${Date.now()}`;
    const eId = `E_${coId}`;
    const mId = `M_${coId}`;
    const eUid = `u_${eId}`;
    const mUid = `u_${mId}`;

    await Promise.all([
      auth.createUser({ uid: eUid, email: `${eUid}@example.com`, password: 'Password123!' }),
      auth.createUser({ uid: mUid, email: `${mUid}@example.com`, password: 'Password123!' }),
    ]);
    await Promise.all([
      auth.setCustomUserClaims(eUid, { companyId: coId, employeeId: eId, role: 'employee' }),
      auth.setCustomUserClaims(mUid, { companyId: coId, employeeId: mId, role: 'manager' }),
    ]);
    await db.doc(`companies/${coId}`).set({ companyId: coId, name: coId, status: 'Active' });
    await db.doc(`companies/${coId}/employees/${mId}`).set({
      employeeId: mId,
      fullName: 'Mgr',
      role: 'manager',
      status: 'Active',
      authUid: mUid,
      companyId: coId,
    });
    await db.doc(`companies/${coId}/employees/${eId}`).set({
      employeeId: eId,
      fullName: 'Emp',
      role: 'employee',
      status: 'Active',
      managerEmployeeId: mId,
      authUid: eUid,
      companyId: coId,
      joiningDate: '2026-01-01',
      allowedLocationModes: ['Work From Home'],
    });

    const baseInput = {
      attendanceCycleStartDay: 1,
      weeklyOffDays: [0, 6],
      holidays: [],
      defaultShiftId: 'DAY',
      shifts: [
        {
          shiftId: 'DAY',
          name: 'Shift',
          startTime: '00:00',
          endTime: '16:00',
          gracePeriodMinutes: 0,
          workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
        },
      ],
      absenceProcessingDelayMinutes: 30,
      geofencePolicy: {
        officeCoordinates: { lat: 13.0827, lng: 80.2707 },
        geofenceRadiusMeters: 500,
        maxGpsAccuracyMeters: 2000,
        allowWfhWithoutGeofence: true,
        allowFieldWorkWithoutGeofence: true,
      },
      earlyDeparturePolicy: { enabled: true, mode: 'flag_only', toleranceMinutes: 15 },
      latePolicy: { countTowardsReporting: true },
    };

    // v1: effective 2026-01-01 (Asia/Kolkata)
    const v1 = await publishAttendancePolicyVersion(db, {
      companyId: coId,
      actorEmployeeId: mId,
      actorRole: 'Company Admin',
      input: { ...baseInput, effectiveFrom: '2026-01-01', timezone: 'Asia/Kolkata', changeReason: 'v1 IST' },
    });

    // v2: future-dated 2027-02-01 (America/New_York)
    const v2 = await publishAttendancePolicyVersion(db, {
      companyId: coId,
      actorEmployeeId: mId,
      actorRole: 'Company Admin',
      input: { ...baseInput, effectiveFrom: '2027-02-01', timezone: 'America/New_York', changeReason: 'v2 NY' },
    });

    // v3: second future-dated 2027-03-01 (Europe/London)
    await publishAttendancePolicyVersion(db, {
      companyId: coId,
      actorEmployeeId: mId,
      actorRole: 'Company Admin',
      input: { ...baseInput, effectiveFrom: '2027-03-01', timezone: 'Europe/London', changeReason: 'v3 LDN' },
    });

    // Concurrent publication with stale expectedActiveVersionId (v1) must conflict cleanly
    const [c1, c2] = await Promise.allSettled([
      publishAttendancePolicyVersion(db, {
        companyId: coId,
        actorEmployeeId: mId,
        actorRole: 'Company Admin',
        expectedActiveVersionId: v2.version.versionId,
        input: { ...baseInput, effectiveFrom: '2027-04-01', timezone: 'Asia/Tokyo', changeReason: 'c1' },
      }),
      publishAttendancePolicyVersion(db, {
        companyId: coId,
        actorEmployeeId: mId,
        actorRole: 'Company Admin',
        expectedActiveVersionId: v1.version.versionId, // stale
        input: { ...baseInput, effectiveFrom: '2027-04-02', timezone: 'Asia/Dubai', changeReason: 'c2' },
      }),
    ]);
    assert.equal(c1.status, 'rejected');
    assert.equal(c2.status, 'rejected');
    assert.equal(c2.reason?.statusCode, 409);

    // Before 2027-02-01: authoritative timezone MUST remain Asia/Kolkata
    assert.equal(await resolveTenantAuthoritativeTimezone(db, coId), 'Asia/Kolkata');

    // On/after 2027-02-01 and 2027-03-01: new timezones are selected
    assert.equal(
      await resolveTenantAuthoritativeTimezone(db, coId, Date.parse('2027-02-01T12:00:00Z')),
      'America/New_York'
    );
    assert.equal(
      await resolveTenantAuthoritativeTimezone(db, coId, Date.parse('2027-03-01T12:00:00Z')),
      'Europe/London'
    );

    const eToken = await getIdTokenForUid(eUid);

    // Punch before 2027-02-01 succeeds with Asia/Kolkata date (no 409 mismatch)
    const punchRes = createMockRes();
    await punchHandler(
      createReq({
        token: eToken,
        body: {
          action: 'check-in',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Work From Home', address: 'Home' },
        },
      }),
      punchRes
    );
    assert.equal(punchRes.statusCode, 200, JSON.stringify(punchRes.body));
    assert.equal(punchRes.body.record.date, getCompanyNowParts('Asia/Kolkata').dateStr);

    // Absence processing before 2027-02-01 uses Asia/Kolkata
    const absRes = await processCompanyAbsences({
      companyId: coId,
      targetDate: '2026-12-18',
      executedBy: mId,
      actorRole: 'manager',
    });
    assert.equal(absRes.timezone, 'Asia/Kolkata');

    // Regularization submission before 2027-02-01 uses Asia/Kolkata
    const regRes = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: eToken,
        body: {
          action: 'submit_regularization',
          date: '2026-12-17',
          punchType: 'Both (Full Day)',
          requestedCheckIn: '09:00 AM',
          requestedCheckOut: '06:00 PM',
          reason: 'IST baseline regularization',
        },
      }),
      regRes
    );
    assert.equal(regRes.statusCode, 200, JSON.stringify(regRes.body));
    assert.equal(regRes.body.request.appliedDate, getCompanyNowParts('Asia/Kolkata').dateStr);
  }
);
