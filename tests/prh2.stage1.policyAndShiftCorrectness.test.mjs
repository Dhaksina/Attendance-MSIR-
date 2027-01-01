import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const {
  resolvePolicyForDate,
  resolveDailyAttendanceStatus,
} = jiti('../src/utils/attendanceStatusEngine.ts');
const {
  resolveAggregatedDayAttendance,
  calculateEmployeeMonthlyAttendance,
} = jiti('../src/utils/monthlyAttendanceReport.ts');
const settingsHandler = jiti('../api/admin/settings.ts').default;
const employeesHandler = jiti('../api/admin/employees.ts').default;
const punchHandler = jiti('../api/attendance/punch.ts').default;
const compOffHandler = jiti('../api/attendance/comp-off.ts').default;
const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');

const EMULATOR_READY =
  Boolean(process.env.FIRESTORE_EMULATOR_HOST) && Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST);

async function createToken(auth, email, claims) {
  const u = await auth.createUser({ email, password: 'Password@123' });
  await auth.setCustomUserClaims(u.uid, claims);
  const customToken = await auth.createCustomToken(u.uid, claims);
  const signInRes = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const json = await signInRes.json();
  return { uid: u.uid, idToken: json.idToken };
}

function createReq({ method = 'POST', url = '/', token = null, query = {}, body = {} }) {
  return {
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    query,
    body,
  };
}

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
    send(b) {
      this.body = typeof b === 'string' ? JSON.parse(b) : b;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
  };
}

test('PRH-2 Stage 1 Unit: Per-shift attendance evaluation, unmatched shiftId diagnostics, and monthly report preservation', () => {
  const multiShiftPolicy = {
    effectiveFrom: '2026-12-01',
    timezone: 'Asia/Kolkata',
    attendanceGoLiveDate: '2026-01-01',
    allowMultipleShiftsPerDay: true,
    maxShiftsPerEmployeePerDay: 2,
    defaultShiftId: 'DAY',
    weeklyOffDays: [0],
    holidays: [],
    dayWorkingHourThresholds: {
      enabled: true,
      fullDayMinMinutes: 480,
      halfDayMinMinutes: 240,
    },
    shifts: [
      {
        shiftId: 'DAY',
        name: 'Day Shift',
        code: 'DAY',
        startTime: '09:00',
        endTime: '18:00',
        gracePeriodMinutes: 5,
        workingHourThresholds: {
          enabled: true,
          fullDayMinMinutes: 480,
          halfDayMinMinutes: 240,
        },
      },
      {
        shiftId: 'EVE',
        name: 'Evening Shift',
        code: 'EVE',
        startTime: '14:00',
        endTime: '22:00',
        gracePeriodMinutes: 15,
        workingHourThresholds: {
          enabled: true,
          fullDayMinMinutes: 360,
          halfDayMinMinutes: 180,
        },
      },
    ],
  };

  // 1. EVE check-in at 14:10 with 15-minute grace must NOT be marked Late
  const eveRes = resolveDailyAttendanceStatus({
    employee: { employeeId: 'E1', joiningDate: '2026-01-01' },
    dateStr: '2026-12-10',
    nowIst: { dateStr: '2026-12-11', minutesSinceMidnight: 600 },
    policy: multiShiftPolicy,
    attendanceRecord: {
      id: 'E1_2026-12-10__EVE',
      employeeId: 'E1',
      date: '2026-12-10',
      shiftId: 'EVE',
      checkIn: '02:10 PM',
      checkOut: '08:30 PM',
      workingMinutes: 380,
      status: 'Present',
    },
  });
  assert.equal(eveRes.isLate, false, 'EVE check-in at 14:10 (within 15m grace) must not be Late');
  assert.equal(eveRes.status, 'Present', '380m >= EVE fullDayMinMinutes (360m) => Present');
  assert.equal(eveRes.resolvedShiftId, 'EVE');
  assert.equal(eveRes.unmatchedShiftId, undefined);

  // 2. DAY check-in at 09:10 with 5-minute grace IS marked Late
  const dayRes = resolveDailyAttendanceStatus({
    employee: { employeeId: 'E1', joiningDate: '2026-01-01' },
    dateStr: '2026-12-10',
    nowIst: { dateStr: '2026-12-11', minutesSinceMidnight: 600 },
    policy: multiShiftPolicy,
    attendanceRecord: {
      id: 'E1_2026-12-10__DAY',
      employeeId: 'E1',
      date: '2026-12-10',
      shiftId: 'DAY',
      checkIn: '09:10 AM',
      checkOut: '06:00 PM',
      workingMinutes: 500,
      status: 'Present',
    },
  });
  assert.equal(dayRes.isLate, true, 'DAY check-in at 09:10 (beyond 5m grace) must be Late');
  assert.equal(dayRes.resolvedShiftId, 'DAY');

  // 3. Unmatched supplied shiftId falls back to defaultShiftId and exposes diagnostic
  const unmatchedRes = resolveDailyAttendanceStatus({
    employee: { employeeId: 'E1', joiningDate: '2026-01-01' },
    dateStr: '2026-12-10',
    nowIst: { dateStr: '2026-12-11', minutesSinceMidnight: 600 },
    policy: multiShiftPolicy,
    attendanceRecord: {
      id: 'E1_2026-12-10__UNKNOWN',
      employeeId: 'E1',
      date: '2026-12-10',
      shiftId: 'GHOST_SHIFT',
      checkIn: '09:10 AM',
      checkOut: '06:00 PM',
      workingMinutes: 500,
      status: 'Present',
    },
  });
  assert.equal(unmatchedRes.resolvedShiftId, 'DAY');
  assert.equal(unmatchedRes.unmatchedShiftId, 'GHOST_SHIFT');

  // 4. Backward compatibility: omitting shiftId uses defaultShiftId with no unmatchedShiftId
  const omittedShiftPolicy = resolvePolicyForDate(multiShiftPolicy, '2026-12-10');
  assert.equal(omittedShiftPolicy.resolvedShiftId, 'DAY');
  assert.equal(omittedShiftPolicy.unmatchedShiftId, null);

  // 5. Multi-shift records use their individual shift thresholds & dayWorkingHourThresholds is preserved in monthly reports
  const report = calculateEmployeeMonthlyAttendance(
    {
      employeeId: 'E1',
      fullName: 'Emp One',
      joiningDate: '2026-01-01',
    },
    2026,
    11, // December 2026
    [],
    [],
    [
      {
        id: 'E1_2026-12-10__EVE',
        employeeId: 'E1',
        employeeName: 'Emp One',
        date: '2026-12-10',
        dayName: 'Thu',
        shiftId: 'EVE',
        checkIn: '02:10 PM',
        checkOut: '08:30 PM',
        workingMinutes: 380,
        netWorkedMinutes: 380,
        status: 'Present',
      },
      {
        id: 'E1_2026-12-11__DAY',
        employeeId: 'E1',
        employeeName: 'Emp One',
        date: '2026-12-11',
        dayName: 'Fri',
        shiftId: 'DAY',
        checkIn: '09:02 AM',
        checkOut: '02:02 PM',
        workingMinutes: 300,
        netWorkedMinutes: 300,
        status: 'Present',
      },
      {
        id: 'E1_2026-12-11__EVE',
        employeeId: 'E1',
        employeeName: 'Emp One',
        date: '2026-12-11',
        dayName: 'Fri',
        shiftId: 'EVE',
        checkIn: '02:10 PM',
        checkOut: '08:10 PM',
        workingMinutes: 360,
        netWorkedMinutes: 360,
        status: 'Present',
      },
      {
        id: 'E1_2026-12-13__DAY',
        employeeId: 'E1',
        employeeName: 'Emp One',
        date: '2026-12-13',
        dayName: 'Sun',
        shiftId: 'DAY',
        checkIn: '09:02 AM',
        checkOut: '05:02 PM',
        workingMinutes: 480,
        netWorkedMinutes: 480,
        status: 'Present',
      },
      {
        id: 'E1_2026-12-13__EVE',
        employeeId: 'E1',
        employeeName: 'Emp One',
        date: '2026-12-13',
        dayName: 'Sun',
        shiftId: 'EVE',
        checkIn: '02:10 PM',
        checkOut: '08:10 PM',
        workingMinutes: 360,
        netWorkedMinutes: 360,
        status: 'Present',
      },
    ],
    new Date('2026-12-31T12:00:00Z'),
    {
      ...multiShiftPolicy,
      policyVersions: [multiShiftPolicy],
    }
  );

  const dec10 = report.dailyRecords.find((d) => d.date === '2026-12-10');
  assert.equal(dec10.isLate, false, 'Monthly report single-shift EVE at 14:10 must not be Late');
  assert.equal(dec10.status, 'Present');

  const dec11 = report.dailyRecords.find((d) => d.date === '2026-12-11');
  assert.equal(dec11.isLate, false, 'Monthly report multi-shift DAY (09:02) + EVE (14:10) must not be Late');
  assert.equal(dec11.status, 'Half Day', 'DAY (300m -> Half Day) + EVE (360m -> Present) stays Half Day per resolveMultiShiftDailyAttendance');

  // Verify resolveAggregatedDayAttendance directly preserves dayWorkingHourThresholds (e.g. 660m < 700m => Half Day even when both shifts are Present)
  const highDayThreshPolicy = {
    ...multiShiftPolicy,
    dayWorkingHourThresholds: { enabled: true, fullDayMinMinutes: 700, halfDayMinMinutes: 300 },
  };
  const aggDec11 = resolveAggregatedDayAttendance({
    recordsForDate: [
      {
        id: 'E1_2026-12-11__DAY',
        employeeId: 'E1',
        date: '2026-12-11',
        shiftId: 'DAY',
        checkIn: '09:02 AM',
        checkOut: '05:02 PM',
        workingMinutes: 480,
        status: 'Present',
      },
      {
        id: 'E1_2026-12-11__EVE',
        employeeId: 'E1',
        date: '2026-12-11',
        shiftId: 'EVE',
        checkIn: '02:10 PM',
        checkOut: '05:30 PM',
        workingMinutes: 200, // EVE halfDay=180, fullDay=360 => Half Day; combined 680 < 700 => Half Day
        status: 'Present',
      },
    ],
    employee: { employeeId: 'E1', joiningDate: '2026-01-01' },
    dateStr: '2026-12-11',
    nowIst: { dateStr: '2026-12-31', minutesSinceMidnight: 600 },
    policy: { ...highDayThreshPolicy, policyVersions: [highDayThreshPolicy] },
    leavesForDate: [],
    regularizationsForDate: [],
    compOffCreditsForDate: [],
  });
  assert.equal(aggDec11.resolved.isLate, false);
  assert.equal(aggDec11.resolved.status, 'Half Day');

  // Verify multi-shift aggregation preserves Half Day & per-shift isLate even when dayWorkingHourThresholds is disabled
  const noDayThreshPolicy = {
    ...multiShiftPolicy,
    dayWorkingHourThresholds: { enabled: false, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
  };
  const aggHalfDay = resolveAggregatedDayAttendance({
    recordsForDate: [
      {
        id: 'E1_2026-12-12__DAY',
        employeeId: 'E1',
        date: '2026-12-12',
        shiftId: 'DAY',
        checkIn: '09:02 AM',
        checkOut: '02:02 PM',
        workingMinutes: 300, // DAY fullDayMinMinutes=480 => Half Day
        status: 'Present',
      },
      {
        id: 'E1_2026-12-12__EVE',
        employeeId: 'E1',
        date: '2026-12-12',
        shiftId: 'EVE',
        checkIn: '02:10 PM', // within EVE 15m grace => not late
        checkOut: '06:10 PM',
        workingMinutes: 240, // EVE fullDayMinMinutes=360 => Half Day
        status: 'Present',
      },
    ],
    employee: { employeeId: 'E1', joiningDate: '2026-01-01' },
    dateStr: '2026-12-12',
    nowIst: { dateStr: '2026-12-31', minutesSinceMidnight: 600 },
    policy: { ...noDayThreshPolicy, policyVersions: [noDayThreshPolicy] },
    leavesForDate: [],
    regularizationsForDate: [],
    compOffCreditsForDate: [],
  });
  assert.equal(aggHalfDay.resolved.isLate, false, 'EVE 14:10 must not be marked Late against DAY defaultShiftId');
  assert.equal(aggHalfDay.resolved.status, 'Half Day', 'Both shifts Half Day without dayWorkingHourThresholds must stay Half Day, not be upgraded by summed 540m against DAY');
  assert.equal(aggHalfDay.resolved.payableDays, 0.5);

  // 6. Approved half-day leave + leavePolicy forwarding during multi-shift aggregation
  const paidHalfLeave = {
    id: 'L_HALF_PAID',
    employeeId: 'E1',
    leaveType: 'Casual Leave (Half Day)',
    fromDate: '2026-12-12',
    toDate: '2026-12-12',
    days: 0.5,
    isHalfDay: true,
    status: 'Approved',
  };
  const customLeavePolicy = {
    categories: [
      { code: 'CL', name: 'Casual Leave', isPaid: true },
      { code: 'SPECIAL_UNPAID', name: 'Special Unpaid', isPaid: false },
    ],
  };
  const aggHalfPaid = resolveAggregatedDayAttendance({
    recordsForDate: [
      {
        id: 'E1_2026-12-12__DAY',
        employeeId: 'E1',
        date: '2026-12-12',
        shiftId: 'DAY',
        checkIn: '09:02 AM',
        checkOut: '02:02 PM',
        workingMinutes: 300,
        status: 'Present',
      },
      {
        id: 'E1_2026-12-12__EVE',
        employeeId: 'E1',
        date: '2026-12-12',
        shiftId: 'EVE',
        checkIn: '02:10 PM',
        checkOut: '06:10 PM',
        workingMinutes: 240,
        status: 'Present',
      },
    ],
    employee: { employeeId: 'E1', joiningDate: '2026-01-01' },
    dateStr: '2026-12-12',
    nowIst: { dateStr: '2026-12-31', minutesSinceMidnight: 600 },
    policy: { ...noDayThreshPolicy, policyVersions: [noDayThreshPolicy] },
    leavePolicy: customLeavePolicy,
    leavesForDate: [paidHalfLeave],
    regularizationsForDate: [],
    compOffCreditsForDate: [],
  });
  assert.equal(aggHalfPaid.resolved.status, 'Half Day');
  assert.equal(aggHalfPaid.resolved.payableDays, 1, 'Paid approved half-day leave + Half Day work => 1 payable day');
  assert.equal(aggHalfPaid.resolved.lossOfPayDays, 0);

  const unpaidHalfLeave = {
    id: 'L_HALF_UNPAID',
    employeeId: 'E1',
    leaveType: 'Special Unpaid',
    fromDate: '2026-12-12',
    toDate: '2026-12-12',
    days: 0.5,
    isHalfDay: true,
    status: 'Approved',
  };
  const aggHalfUnpaid = resolveAggregatedDayAttendance({
    recordsForDate: [
      {
        id: 'E1_2026-12-12__DAY',
        employeeId: 'E1',
        date: '2026-12-12',
        shiftId: 'DAY',
        checkIn: '09:02 AM',
        checkOut: '02:02 PM',
        workingMinutes: 300,
        status: 'Present',
      },
      {
        id: 'E1_2026-12-12__EVE',
        employeeId: 'E1',
        date: '2026-12-12',
        shiftId: 'EVE',
        checkIn: '02:10 PM',
        checkOut: '06:10 PM',
        workingMinutes: 240,
        status: 'Present',
      },
    ],
    employee: { employeeId: 'E1', joiningDate: '2026-01-01' },
    dateStr: '2026-12-12',
    nowIst: { dateStr: '2026-12-31', minutesSinceMidnight: 600 },
    policy: { ...noDayThreshPolicy, policyVersions: [noDayThreshPolicy] },
    leavePolicy: customLeavePolicy,
    leavesForDate: [unpaidHalfLeave],
    regularizationsForDate: [],
    compOffCreditsForDate: [],
  });
  assert.equal(aggHalfUnpaid.resolved.status, 'Half Day');
  assert.equal(aggHalfUnpaid.resolved.payableDays, 0.5, 'Unpaid leavePolicy category half-day leave + Half Day work => 0.5 payable');
  assert.equal(aggHalfUnpaid.resolved.lossOfPayDays, 0.5, 'Unpaid leavePolicy category half-day leave + Half Day work => 0.5 LOP');
});

test(
  'PRH-2 Stage 1 Emulator: Comp-Off v2.1 policy integration (custom holiday, empty holidays, custom weekly off, legacy fallback)',
  { skip: !EMULATOR_READY },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();

    // Tenant A: v2.1 policy with empty holidays & Sunday weekly off, plus custom holiday 2026-12-20
    const compA = `PRH2_CO_V21_${Date.now()}`;
    await db.doc(`companies/${compA}`).set({ name: 'PRH2 CompOff v21', status: 'Active' });
    const admA = await createToken(auth, `adma_${Date.now()}@test.local`, {
      role: 'admin',
      companyId: compA,
      employeeId: 'ADM_A',
    });
    await db.doc(`companies/${compA}/employees/ADM_A`).set({
      employeeId: 'ADM_A',
      fullName: 'Admin A',
      role: 'admin',
      status: 'Active',
      authUid: admA.uid,
    });
    await db.doc(`companies/${compA}/employees/EMP_A`).set({
      employeeId: 'EMP_A',
      fullName: 'Emp A',
      role: 'employee',
      status: 'Active',
    });

    const pubA = createMockRes();
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        token: admA.idToken,
        query: { op: 'attendance-policy' },
        body: {
          action: 'publish',
          effectiveFrom: '2026-01-01',
          changeReason: 'PRH-2 Comp-Off v2.1 test',
          confirmRetroactive: true,
          timezone: 'Asia/Kolkata',
          attendanceGoLiveDate: '2026-01-01',
          defaultShiftId: 'DAY',
          weeklyOffDays: [0],
          holidays: [{ date: '2026-12-20', name: 'Custom Sunday Holiday' }],
          geofencePolicy: { enforceOfficeGeofence: false },
          shifts: [
            {
              shiftId: 'DAY',
              name: 'Day',
              code: 'DAY',
              startTime: '09:00',
              endTime: '18:00',
              gracePeriodMinutes: 10,
            },
          ],
        },
      }),
      pubA
    );
    assert.equal(pubA.statusCode, 200);

    // 1. Custom v2.1 holiday (2026-12-20, Sunday) blocks Comp-Off approval
    await db.doc(`companies/${compA}/attendance/EMP_A_2026-12-20`).set({
      employeeId: 'EMP_A',
      date: '2026-12-20',
      checkIn: '09:00 AM',
      checkOut: '06:00 PM',
      workingMinutes: 480,
      status: 'Present',
    });
    const rHolidayBlock = createMockRes();
    await compOffHandler(
      createReq({
        url: '/api/attendance/comp-off',
        token: admA.idToken,
        body: { action: 'earn_sunday', employeeId: 'EMP_A', date: '2026-12-20' },
      }),
      rHolidayBlock
    );
    assert.equal(rHolidayBlock.statusCode, 400);
    assert.match(String(rHolidayBlock.body?.error || ''), /declared holiday/i);

    // 2. Date in legacy DEFAULT_HOLIDAYS_SET (2026-11-08, Sunday) is NOT blocked when v2.1 holidays does not include it
    await db.doc(`companies/${compA}/attendance/EMP_A_2026-11-08`).set({
      employeeId: 'EMP_A',
      date: '2026-11-08',
      checkIn: '09:00 AM',
      checkOut: '06:00 PM',
      workingMinutes: 480,
      status: 'Present',
    });
    const rEmptyHolidayAllow = createMockRes();
    await compOffHandler(
      createReq({
        url: '/api/attendance/comp-off',
        token: admA.idToken,
        body: { action: 'earn_weekly_off', employeeId: 'EMP_A', date: '2026-11-08' },
      }),
      rEmptyHolidayAllow
    );
    assert.equal(rEmptyHolidayAllow.statusCode, 200);

    // 3. Custom Friday weekly off (weeklyOffDays: [5]) effective 2026-12-01
    const pubFri = createMockRes();
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        token: admA.idToken,
        query: { op: 'attendance-policy' },
        body: {
          action: 'publish',
          effectiveFrom: '2026-12-01',
          changeReason: 'Friday weekly off',
          confirmRetroactive: true,
          timezone: 'Asia/Kolkata',
          attendanceGoLiveDate: '2026-01-01',
          defaultShiftId: 'DAY',
          weeklyOffDays: [5],
          holidays: [],
          geofencePolicy: { enforceOfficeGeofence: false },
          shifts: [
            {
              shiftId: 'DAY',
              name: 'Day',
              code: 'DAY',
              startTime: '09:00',
              endTime: '18:00',
              gracePeriodMinutes: 10,
            },
          ],
        },
      }),
      pubFri
    );
    assert.equal(pubFri.statusCode, 200);

    // Friday 2026-12-18 succeeds; Sunday 2026-12-13 is rejected
    await db.doc(`companies/${compA}/attendance/EMP_A_2026-12-18`).set({
      employeeId: 'EMP_A',
      date: '2026-12-18',
      checkIn: '09:00 AM',
      checkOut: '06:00 PM',
      workingMinutes: 480,
      status: 'Present',
    });
    const rFriOk = createMockRes();
    await compOffHandler(
      createReq({
        url: '/api/attendance/comp-off',
        token: admA.idToken,
        body: { action: 'earn_weekly_off', employeeId: 'EMP_A', date: '2026-12-18' },
      }),
      rFriOk
    );
    assert.equal(rFriOk.statusCode, 200);

    const rSunReject = createMockRes();
    await compOffHandler(
      createReq({
        url: '/api/attendance/comp-off',
        token: admA.idToken,
        body: { action: 'earn_weekly_off', employeeId: 'EMP_A', date: '2026-12-13' },
      }),
      rSunReject
    );
    assert.equal(rSunReject.statusCode, 400);
    assert.match(String(rSunReject.body?.error || ''), /not a configured weekly off/i);

    // 4. Legacy unmigrated tenant uses settings/attendance
    const compLegacy = `PRH2_CO_LEG_${Date.now()}`;
    await db.doc(`companies/${compLegacy}`).set({ name: 'PRH2 Legacy', status: 'Active' });
    const admL = await createToken(auth, `adml_${Date.now()}@test.local`, {
      role: 'admin',
      companyId: compLegacy,
      employeeId: 'ADM_L',
    });
    await db.doc(`companies/${compLegacy}/employees/ADM_L`).set({
      employeeId: 'ADM_L',
      fullName: 'Admin L',
      role: 'admin',
      status: 'Active',
      authUid: admL.uid,
    });
    await db.doc(`companies/${compLegacy}/employees/EMP_L`).set({
      employeeId: 'EMP_L',
      fullName: 'Emp L',
      role: 'employee',
      status: 'Active',
    });
    await db.doc(`companies/${compLegacy}/settings/attendance`).set({
      weeklyOffDays: [0],
      holidays: ['2026-12-06'],
    });
    await db.doc(`companies/${compLegacy}/attendance/EMP_L_2026-12-06`).set({
      employeeId: 'EMP_L',
      date: '2026-12-06',
      checkIn: '09:00 AM',
      checkOut: '06:00 PM',
      workingMinutes: 480,
      status: 'Present',
    });
    await db.doc(`companies/${compLegacy}/attendance/EMP_L_2026-12-13`).set({
      employeeId: 'EMP_L',
      date: '2026-12-13',
      checkIn: '09:00 AM',
      checkOut: '06:00 PM',
      workingMinutes: 480,
      status: 'Present',
    });

    const rLegHol = createMockRes();
    await compOffHandler(
      createReq({
        url: '/api/attendance/comp-off',
        token: admL.idToken,
        body: { action: 'earn_weekly_off', employeeId: 'EMP_L', date: '2026-12-06' },
      }),
      rLegHol
    );
    assert.equal(rLegHol.statusCode, 400);

    const rLegSun = createMockRes();
    await compOffHandler(
      createReq({
        url: '/api/attendance/comp-off',
        token: admL.idToken,
        body: { action: 'earn_weekly_off', employeeId: 'EMP_L', date: '2026-12-13' },
      }),
      rLegSun
    );
    assert.equal(rLegSun.statusCode, 200);

    await db.recursiveDelete(db.doc(`companies/${compA}`)).catch(() => {});
    await db.recursiveDelete(db.doc(`companies/${compLegacy}`)).catch(() => {});
  }
);

test(
  'PRH-2 Stage 1 Emulator: Shift-specific punch authorization enforces non-default shift location modes & geofence on check-in, break, and check-out',
  { skip: !EMULATOR_READY },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();

    const compP = `PRH2_PUNCH_${Date.now()}`;
    await db.doc(`companies/${compP}`).set({ name: 'PRH2 Punch Auth', status: 'Active' });
    const admP = await createToken(auth, `admp_${Date.now()}@test.local`, {
      role: 'admin',
      companyId: compP,
      employeeId: 'ADM_P',
    });
    const empP = await createToken(auth, `empp_${Date.now()}@test.local`, {
      role: 'employee',
      companyId: compP,
      employeeId: 'EMP_P',
    });
    await db.doc(`companies/${compP}/employees/ADM_P`).set({
      employeeId: 'ADM_P',
      fullName: 'Admin P',
      role: 'admin',
      status: 'Active',
      authUid: admP.uid,
    });
    await db.doc(`companies/${compP}/employees/EMP_P`).set({
      employeeId: 'EMP_P',
      fullName: 'Emp P',
      role: 'employee',
      status: 'Active',
      authUid: empP.uid,
    });

    // DAY (default): allows WFH and disables geofence; EVE (non-default): Office only + geofence enforced
    const pubP = createMockRes();
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        token: admP.idToken,
        query: { op: 'attendance-policy' },
        body: {
          action: 'publish',
          effectiveFrom: '2026-01-01',
          changeReason: 'Shift-specific punch auth test',
          confirmRetroactive: true,
          timezone: 'Asia/Kolkata',
          attendanceGoLiveDate: '2026-01-01',
          defaultShiftId: 'DAY',
          weeklyOffDays: [0],
          holidays: [],
          geofencePolicy: {
            officeLatitude: 12.9716,
            officeLongitude: 80.241,
            officeAddress: 'Test HQ',
            geofenceRadiusMeters: 500,
            enforceOfficeGeofence: true,
            defaultAllowedLocationModes: ['Office', 'Work From Home'],
          },
          shifts: [
            {
              shiftId: 'DAY',
              name: 'Day',
              code: 'DAY',
              startTime: '09:00',
              endTime: '18:00',
              gracePeriodMinutes: 10,
              allowedLocationModesOverride: ['Office', 'Work From Home'],
            },
            {
              shiftId: 'EVE',
              name: 'Evening',
              code: 'EVE',
              startTime: '14:00',
              endTime: '22:00',
              gracePeriodMinutes: 15,
              allowedLocationModesOverride: ['Office'],
              breakPolicy: {
                mode: 'punch_tracked',
                unpaidBreakMinutes: 30,
                minShiftMinutesForBreak: 0,
                maxBreaksPerShift: 2,
                requireLocationOnBreak: true,
              },
            },
          ],
        },
      }),
      pubP
    );
    assert.equal(pubP.statusCode, 200);

    // Assign EVE to EMP_P
    const assignP = createMockRes();
    await employeesHandler(
      createReq({
        url: '/api/admin/employees?op=shift-assignments',
        token: admP.idToken,
        query: { op: 'shift-assignments' },
        body: { action: 'create', employeeId: 'EMP_P', shiftId: 'EVE', effectiveFrom: '2026-01-01' },
      }),
      assignP
    );
    assert.equal(assignP.statusCode, 200);

    const insideLoc = { latitude: 12.9716, longitude: 80.241, accuracy: 15, locationType: 'Office' };
    const outsideLoc = { latitude: 13.1, longitude: 80.3, accuracy: 15, locationType: 'Office' };
    const wfhLoc = { latitude: 13.1, longitude: 80.3, accuracy: 15, locationType: 'Work From Home' };

    // 1. Check-in with WFH -> 403 (EVE only allows Office)
    const rInWfh = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empP.idToken,
        body: { action: 'check-in', shiftId: 'EVE', location: wfhLoc, idempotencyKey: 'idem_in_wfh_1' },
      }),
      rInWfh
    );
    assert.equal(rInWfh.statusCode, 403);

    // 2. Check-in with Office outside geofence -> 403 (EVE enforces geofence)
    const rInOut = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empP.idToken,
        body: { action: 'check-in', shiftId: 'EVE', location: outsideLoc, idempotencyKey: 'idem_in_out_1' },
      }),
      rInOut
    );
    assert.equal(rInOut.statusCode, 403);

    // 3. Check-in with Office inside geofence -> 200
    const rInOk = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empP.idToken,
        body: { action: 'check-in', shiftId: 'EVE', location: insideLoc, idempotencyKey: 'idem_in_ok_1' },
      }),
      rInOk
    );
    assert.equal(rInOk.statusCode, 200);

    // 4. Break start with WFH -> 403
    const rBrkWfh = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empP.idToken,
        body: { action: 'break_start', shiftId: 'EVE', location: wfhLoc, idempotencyKey: 'idem_brk_wfh_1' },
      }),
      rBrkWfh
    );
    assert.equal(rBrkWfh.statusCode, 403);

    // 5. Break start & end with Office inside geofence -> 200
    const rBrkStart = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empP.idToken,
        body: { action: 'break_start', shiftId: 'EVE', location: insideLoc, idempotencyKey: 'idem_brk_s_1' },
      }),
      rBrkStart
    );
    assert.equal(rBrkStart.statusCode, 200);

    const rBrkEnd = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empP.idToken,
        body: { action: 'break_end', shiftId: 'EVE', location: insideLoc, idempotencyKey: 'idem_brk_e_1' },
      }),
      rBrkEnd
    );
    assert.equal(rBrkEnd.statusCode, 200);

    // 6. Check-out with WFH -> 403
    const rOutWfh = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empP.idToken,
        body: { action: 'check-out', shiftId: 'EVE', location: wfhLoc, idempotencyKey: 'idem_out_wfh_1' },
      }),
      rOutWfh
    );
    assert.equal(rOutWfh.statusCode, 403);

    // 7. Check-out with Office outside geofence -> 403
    const rOutOutside = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empP.idToken,
        body: { action: 'check-out', shiftId: 'EVE', location: outsideLoc, idempotencyKey: 'idem_out_out_1' },
      }),
      rOutOutside
    );
    assert.equal(rOutOutside.statusCode, 403);

    // 8. Check-out with Office inside geofence -> 200
    const rOutOk = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empP.idToken,
        body: { action: 'check-out', shiftId: 'EVE', location: insideLoc, idempotencyKey: 'idem_out_ok_1' },
      }),
      rOutOk
    );
    assert.equal(rOutOk.statusCode, 200);

    await db.recursiveDelete(db.doc(`companies/${compP}`)).catch(() => {});
  }
);
