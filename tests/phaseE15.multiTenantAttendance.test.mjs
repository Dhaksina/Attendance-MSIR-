import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url, { interopDefault: true });
const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

const dateUtils = jiti('../src/utils/dateUtils.ts');
const statusEngine = jiti('../src/utils/attendanceStatusEngine.ts');
const monthlyReport = jiti('../src/utils/monthlyAttendanceReport.ts');
const calendarData = jiti('../src/utils/employeeCalendarData.ts');

const settingsHandler = unwrapDefault(jiti('../api/admin/settings.ts'));
const punchHandler = unwrapDefault(jiti('../api/attendance/punch.ts'));
const compOffHandler = unwrapDefault(jiti('../api/attendance/comp-off.ts'));

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function makeEmp(overrides = {}) {
  return {
    id: overrides.employeeId || 'EMP100',
    employeeId: overrides.employeeId || 'EMP100',
    fullName: overrides.fullName || 'Test Employee',
    role: 'employee',
    department: 'Operations',
    designation: 'Engineer',
    status: 'Active',
    joiningDate: '2026-01-01',
    avatarUrl: '',
    ...overrides,
  };
}

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      if (typeof payload === 'string') {
        try {
          this.body = JSON.parse(payload);
        } catch {
          this.body = payload;
        }
      } else {
        this.body = payload;
      }
      return this;
    },
  };
  return res;
}

async function callApi(handler, { method = 'POST', token = '', body = {} } = {}) {
  const req = {
    method,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body,
    socket: { remoteAddress: '127.0.0.1' },
  };
  const res = createMockRes();
  await handler(req, res);
  return res;
}

test('Phase E1.5 Unit 1: Attendance Go-Live Date marks prior dates Not Applicable without erasing historical records', () => {
  const emp = makeEmp({ employeeId: 'EMP_GL_1', joiningDate: '2026-10-01' });
  const policy = {
    shiftStart: '09:00',
    shiftEnd: '17:30',
    gracePeriodMinutes: 10,
    absenceProcessingDelayMinutes: 30,
    attendanceGoLiveDate: '2026-12-10',
    weeklyOffDays: [0, 6],
    holidays: [],
  };
  const systemDate = new Date('2026-12-15T19:00:00+05:30');
  const historicalRecords = [
    {
      id: 'H_OLD',
      employeeId: 'EMP_GL_1',
      date: '2026-12-07',
      dayName: 'Mon',
      checkIn: '09:00 AM',
      checkOut: '05:30 PM',
      workingMinutes: 510,
      workingHours: '8h 30m',
      breakDuration: '0m',
      status: 'Present',
    },
    {
      id: 'H_NEW',
      employeeId: 'EMP_GL_1',
      date: '2026-12-10',
      dayName: 'Thu',
      checkIn: '09:02 AM',
      checkOut: '05:35 PM',
      workingMinutes: 513,
      workingHours: '8h 33m',
      breakDuration: '0m',
      status: 'Present',
    },
  ];

  const preGoLive = statusEngine.resolveDailyAttendanceStatus({
    employee: emp,
    dateStr: '2026-12-08',
    nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 19 * 60 },
    policy,
    attendanceRecord: null,
  });
  assert.equal(preGoLive.status, 'Not Applicable');

  const onGoLive = statusEngine.resolveDailyAttendanceStatus({
    employee: emp,
    dateStr: '2026-12-10',
    nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 19 * 60 },
    policy,
    attendanceRecord: historicalRecords[1],
  });
  assert.equal(onGoLive.status, 'Present');

  const summary = monthlyReport.calculateEmployeeMonthlyAttendance(
    emp,
    2026,
    11, // Dec
    [],
    [],
    historicalRecords,
    systemDate,
    policy
  );
  // Dec 1..9 are Not Applicable; Dec 10 Present, Dec 11 & 14 Absent (2), Dec 15 (today) Not Marked
  assert.equal(summary.totalWorkingDays, 4);
  assert.equal(summary.daysPresent, 1);
  assert.equal(summary.daysAbsent, 2);
  assert.equal(summary.dailyRecords.find((d) => d.date === '2026-12-15')?.status, 'Not Marked');
  assert.equal(summary.dailyRecords.find((d) => d.date === '2026-12-08')?.status, 'Not Applicable');
  // Original historical array was never mutated/deleted
  assert.equal(historicalRecords.length, 2);

  const cal = calendarData.computeEmployeeMonthCalendar(
    emp,
    2026,
    11,
    historicalRecords,
    [],
    [],
    systemDate,
    policy
  );
  assert.equal(cal.cells.find((c) => c.dateStr === '2026-12-08')?.status, 'Not Applicable');
  assert.equal(cal.presentDays, 1);
  assert.equal(cal.absentDays, 3);
});

test('Phase E1.5 Unit 2: Attendance Cycle Start Day handles 1st, 26th, and short-month 31st without gaps or overlaps', () => {
  const c1 = dateUtils.getAttendanceCycleRange(2026, 1, 1); // Feb 2026, start 1
  assert.equal(c1.startDate, '2026-02-01');
  assert.equal(c1.endDate, '2026-02-28');
  assert.equal(c1.daysInCycle, 28);

  const c26Feb = dateUtils.getAttendanceCycleRange(2026, 1, 26); // Feb 2026, start 26
  assert.equal(c26Feb.startDate, '2026-01-26');
  assert.equal(c26Feb.endDate, '2026-02-25');
  assert.equal(c26Feb.daysInCycle, 31);

  const c31Feb = dateUtils.getAttendanceCycleRange(2026, 1, 31); // Feb 2026, start 31
  const c31Mar = dateUtils.getAttendanceCycleRange(2026, 2, 31); // Mar 2026, start 31
  assert.equal(c31Feb.startDate, '2026-01-31');
  assert.equal(c31Feb.endDate, '2026-02-27');
  assert.equal(c31Mar.startDate, '2026-02-28');
  assert.equal(c31Mar.endDate, '2026-03-30');
  assert.equal(dateUtils.addDaysIso(c31Feb.endDate, 1), c31Mar.startDate);

  const emp = makeEmp({ employeeId: 'EMP_CYC', joiningDate: '2026-01-01' });
  const summary = monthlyReport.calculateEmployeeMonthlyAttendance(
    emp,
    2026,
    1, // Feb 2026
    [],
    [],
    [
      {
        id: 'H_JAN27',
        employeeId: 'EMP_CYC',
        date: '2026-01-27',
        dayName: 'Tue',
        checkIn: '09:00 AM',
        checkOut: '05:30 PM',
        workingMinutes: 510,
        workingHours: '8h 30m',
        breakDuration: '0m',
        status: 'Present',
      },
    ],
    new Date('2026-02-25T19:00:00+05:30'),
    { attendanceCycleStartDay: 26, weeklyOffDays: [0, 6], holidays: [] }
  );
  assert.equal(summary.periodStartDate, '2026-01-26');
  assert.equal(summary.periodEndDate, '2026-02-25');
  assert.equal(summary.totalDaysInMonth, 31);
  assert.equal(summary.daysPresent, 1);
});

test('Phase E1.5 Unit 3: Two isolated companies with different timezones, weekly offs, holidays & joining/relieving dates', () => {
  const empDubai = makeEmp({
    employeeId: 'DUB_01',
    joiningDate: '2026-12-03',
    relievingDate: '2026-12-12',
  });
  const policyDubai = {
    shiftStart: '08:00',
    shiftEnd: '16:30',
    gracePeriodMinutes: 15,
    absenceProcessingDelayMinutes: 30,
    attendanceGoLiveDate: '2026-12-01',
    timezone: 'Asia/Dubai',
    weeklyOffDays: [5, 6], // Fri-Sat
    holidays: [{ date: '2026-12-02', name: 'UAE National Day', type: 'National' }],
  };

  const empNY = makeEmp({
    employeeId: 'NY_01',
    joiningDate: '2026-12-01',
  });
  const policyNY = {
    shiftStart: '10:00',
    shiftEnd: '19:00',
    gracePeriodMinutes: 10,
    absenceProcessingDelayMinutes: 45,
    attendanceGoLiveDate: '2026-12-05',
    timezone: 'America/New_York',
    weeklyOffDays: [0], // Sun only
    holidays: [],
  };

  // Same UTC instant: 2026-12-10T22:00:00Z
  // In Asia/Dubai (UTC+4): 2026-12-11 02:00 AM (Friday = Weekly Off!)
  // In America/New_York (UTC-5): 2026-12-10 17:00 (Thursday = working day, before 19:45 cutoff -> Not Marked!)
  const instant = new Date('2026-12-10T22:00:00Z');
  const dubaiNow = dateUtils.getCompanyNowParts(policyDubai.timezone, instant);
  const nyNow = dateUtils.getCompanyNowParts(policyNY.timezone, instant);

  assert.equal(dubaiNow.dateStr, '2026-12-11');
  assert.equal(nyNow.dateStr, '2026-12-10');

  const dubaiStatus = statusEngine.resolveDailyAttendanceStatus({
    employee: empDubai,
    dateStr: dubaiNow.dateStr,
    policy: policyDubai,
    nowIst: { dateStr: dubaiNow.dateStr, minutesSinceMidnight: dubaiNow.hour * 60 + dubaiNow.minute },
  });
  assert.equal(dubaiStatus.status, 'Weekly Off');

  const nyStatus = statusEngine.resolveDailyAttendanceStatus({
    employee: empNY,
    dateStr: nyNow.dateStr,
    policy: policyNY,
    nowIst: { dateStr: nyNow.dateStr, minutesSinceMidnight: nyNow.hour * 60 + nyNow.minute },
  });
  assert.equal(nyStatus.status, 'Not Marked');

  // Relieving date boundary still yields Not Applicable
  const dubaiPostRelieve = statusEngine.resolveDailyAttendanceStatus({
    employee: empDubai,
    dateStr: '2026-12-14',
    policy: policyDubai,
    nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 19 * 60 },
  });
  assert.equal(dubaiPostRelieve.status, 'Not Applicable');
});

test(
  'Phase E1.5 Emulator Integration: Multi-tenant settings isolation, punch Go-Live guard & payroll Comp Off independence',
  { skip: !hasEmulator && 'Firebase Emulators not active' },
  async () => {
    const adminMod = jiti('../api/_lib/firebaseAdmin.ts');
    const db = adminMod.getAdminDb();
    const auth = adminMod.getAdminAuth();

    const suffix = Date.now();
    const companyA = `E15_COMP_A_${suffix}`;
    const companyB = `E15_COMP_B_${suffix}`;

    async function createCustomTokenUser(companyId, employeeId, role) {
      const uid = `${companyId}_${employeeId}`;
      await auth.createUser({ uid, email: `${uid.toLowerCase()}@test.local`, password: 'TestPass#2026' });
      await auth.setCustomUserClaims(uid, { companyId, employeeId, role, authVersion: 1 });
      await db.doc(`companies/${companyId}/employees/${employeeId}`).set({
        companyId,
        employeeId,
        fullName: `${employeeId} Name`,
        role,
        status: 'Active',
        authUid: uid,
        authVersion: 1,
        grossSalary: 30000,
        grossSalaryPaise: 3000000,
        joiningDate: '2026-01-01',
      });
      const customToken = await auth.createCustomToken(uid, { companyId, employeeId, role, authVersion: 1 });
      const res = await fetch(
        `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: customToken, returnSecureToken: true }),
        }
      );
      const data = await res.json();
      return data.idToken;
    }

    const adminAToken = await createCustomTokenUser(companyA, 'admin', 'admin');
    const adminBToken = await createCustomTokenUser(companyB, 'admin', 'admin');
    const empAToken = await createCustomTokenUser(companyA, 'EMP_A1', 'employee');

    // Invalid inputs rejected cleanly
    const badCycle = await callApi(settingsHandler, {
      token: adminAToken,
      body: {
        shiftStart: '09:00',
        shiftEnd: '17:30',
        gracePeriodMinutes: 10,
        geofenceRadiusMeters: 2000,
        autoCheckout: true,
        attendanceCycleStartDay: 32,
      },
    });
    assert.equal(badCycle.statusCode, 400);

    const badTz = await callApi(settingsHandler, {
      token: adminAToken,
      body: {
        shiftStart: '09:00',
        shiftEnd: '17:30',
        gracePeriodMinutes: 10,
        geofenceRadiusMeters: 2000,
        autoCheckout: true,
        timezone: 'Invalid/Zone',
      },
    });
    assert.equal(badTz.statusCode, 400);

    // Cross-tenant update blocked
    const crossTenant = await callApi(settingsHandler, {
      token: adminAToken,
      body: {
        companyId: companyB,
        shiftStart: '09:00',
        shiftEnd: '17:30',
        gracePeriodMinutes: 10,
        geofenceRadiusMeters: 2000,
        autoCheckout: true,
      },
    });
    assert.equal(crossTenant.statusCode, 403);

    // Save distinct policies for Company A and Company B
    const saveA = await callApi(settingsHandler, {
      token: adminAToken,
      body: {
        shiftStart: '08:00',
        shiftEnd: '16:30',
        gracePeriodMinutes: 15,
        absenceProcessingDelayMinutes: 20,
        attendanceGoLiveDate: '2099-01-01', // Future Go-Live for punch block verification
        attendanceCycleStartDay: 26,
        timezone: 'Asia/Dubai',
        weeklyOffDays: [5, 6],
        geofenceRadiusMeters: 2000,
        autoCheckout: true,
      },
    });
    assert.equal(saveA.statusCode, 200);
    assert.equal(saveA.body.settings.attendanceCycleStartDay, 26);
    assert.equal(saveA.body.settings.timezone, 'Asia/Dubai');

    const saveB = await callApi(settingsHandler, {
      token: adminBToken,
      body: {
        shiftStart: '10:00',
        shiftEnd: '19:00',
        gracePeriodMinutes: 5,
        absenceProcessingDelayMinutes: 45,
        attendanceGoLiveDate: '2026-01-01',
        attendanceCycleStartDay: 1,
        timezone: 'America/New_York',
        weeklyOffDays: [0],
        geofenceRadiusMeters: 500,
        autoCheckout: false,
      },
    });
    assert.equal(saveB.statusCode, 200);

    // Verify Company A and Company B settings remain completely isolated in Firestore
    const [docA, docB] = await Promise.all([
      db.doc(`companies/${companyA}/settings/attendance`).get(),
      db.doc(`companies/${companyB}/settings/attendance`).get(),
    ]);
    assert.equal(docA.data().attendanceCycleStartDay, 26);
    assert.equal(docA.data().timezone, 'Asia/Dubai');
    assert.equal(docB.data().attendanceCycleStartDay, 1);
    assert.equal(docB.data().timezone, 'America/New_York');

    // Punch before Go-Live Date is rejected for Company A
    const blockedPunch = await callApi(punchHandler, {
      token: empAToken,
      body: {
        action: 'check-in',
        location: { latitude: 12.9516, longitude: 80.141, locationType: 'Office' },
      },
    });
    assert.equal(blockedPunch.statusCode, 400);
    assert.match(blockedPunch.body.error, /Go-Live Date/i);

    // Payroll / Comp Off payout remains independent of attendanceCycleStartDay=26 (use completed month 2026-11)
    await db.doc(`companies/${companyA}/attendance/EMP_A1_2026-11-13`).set({
      companyId: companyA,
      employeeId: 'EMP_A1',
      date: '2026-11-13', // Friday (Company A weekly off)
      checkIn: '08:00 AM',
      checkOut: '04:30 PM',
      status: 'Present',
      workingMinutes: 510,
    });
    const earnRes = await callApi(compOffHandler, {
      token: adminAToken,
      body: { action: 'earn_sunday', employeeId: 'EMP_A1', date: '2026-11-13' },
    });
    assert.equal(earnRes.statusCode, 200);

    const payoutRes = await callApi(compOffHandler, {
      token: adminAToken,
      body: { action: 'generate_payout', employeeId: 'EMP_A1', monthKey: '2026-11' },
    });
    assert.equal(payoutRes.statusCode, 200);
    assert.equal(payoutRes.body.payout.totalPayoutPaise, 100000); // 30000 / 30 = ₹1,000 unchanged
  }
);
