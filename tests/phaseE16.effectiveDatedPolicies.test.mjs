import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url, { interopDefault: true });
const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

const statusEngine = jiti('../src/utils/attendanceStatusEngine.ts');
const monthlyReport = jiti('../src/utils/monthlyAttendanceReport.ts');
const calendarData = jiti('../src/utils/employeeCalendarData.ts');

const settingsHandler = unwrapDefault(jiti('../api/admin/settings.ts'));
const compOffHandler = unwrapDefault(jiti('../api/attendance/comp-off.ts'));

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function makeEmp(overrides = {}) {
  return {
    id: overrides.employeeId || 'EMP200',
    employeeId: overrides.employeeId || 'EMP200',
    fullName: overrides.fullName || 'Policy Test Employee',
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
  return {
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

test('Phase E1.6 Unit 1: Mid-month effective-dated policy change preserves historical rules across engine, calendar & reports', () => {
  const emp = makeEmp({ employeeId: 'EMP_HIST_1', joiningDate: '2026-10-01' });
  const policyWithVersions = {
    shiftStart: '10:00',
    shiftEnd: '18:30',
    gracePeriodMinutes: 15,
    absenceProcessingDelayMinutes: 30,
    weeklyOffDays: [0],
    holidays: [],
    policyVersions: [
      {
        versionId: 'v1_2026-12-01',
        effectiveFrom: '2026-12-01',
        shiftStart: '09:00',
        shiftEnd: '17:30',
        gracePeriodMinutes: 10, // cutoff 09:10 AM
        absenceProcessingDelayMinutes: 30,
        attendanceGoLiveDate: '2026-12-01',
        attendanceCycleStartDay: 1,
        timezone: 'Asia/Kolkata',
        weeklyOffDays: [0, 6],
        holidays: [],
      },
      {
        versionId: 'v2_2026-12-10',
        effectiveFrom: '2026-12-10',
        shiftStart: '10:00',
        shiftEnd: '18:30',
        gracePeriodMinutes: 15, // cutoff 10:15 AM
        absenceProcessingDelayMinutes: 30,
        attendanceGoLiveDate: '2026-12-01',
        attendanceCycleStartDay: 1,
        timezone: 'Asia/Kolkata',
        weeklyOffDays: [0], // Saturdays become working days from Dec 10
        holidays: [{ date: '2026-12-12', name: 'Company Day', type: 'Company' }],
      },
    ],
  };

  const history = [
    {
      id: 'H_DEC07',
      employeeId: 'EMP_HIST_1',
      date: '2026-12-07', // Mon under v1 (09:10 cutoff) -> 09:20 AM is Half Day
      dayName: 'Mon',
      checkIn: '09:20 AM',
      checkOut: '05:40 PM',
      workingMinutes: 500,
      workingHours: '8h 20m',
      breakDuration: '0m',
      status: 'Half Day',
    },
    {
      id: 'H_DEC14',
      employeeId: 'EMP_HIST_1',
      date: '2026-12-14', // Mon under v2 (10:15 cutoff) -> 09:20 AM is Present
      dayName: 'Mon',
      checkIn: '09:20 AM',
      checkOut: '06:30 PM',
      workingMinutes: 550,
      workingHours: '9h 10m',
      breakDuration: '0m',
      status: 'Present',
    },
  ];

  const dec07 = statusEngine.resolveDailyAttendanceStatus({
    employee: emp,
    dateStr: '2026-12-07',
    nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 19 * 60 },
    policy: policyWithVersions,
    attendanceRecord: history[0],
  });
  const dec14 = statusEngine.resolveDailyAttendanceStatus({
    employee: emp,
    dateStr: '2026-12-14',
    nowIst: { dateStr: '2026-12-15', minutesSinceMidnight: 19 * 60 },
    policy: policyWithVersions,
    attendanceRecord: history[1],
  });
  assert.equal(dec07.status, 'Half Day');
  assert.equal(dec14.status, 'Present');

  const systemDate = new Date('2026-12-15T19:00:00+05:30');
  const report = monthlyReport.calculateEmployeeMonthlyAttendance(
    emp,
    2026,
    11,
    [],
    [],
    history,
    systemDate,
    policyWithVersions
  );
  const cal = calendarData.computeEmployeeMonthCalendar(
    emp,
    2026,
    11,
    history,
    [],
    [],
    systemDate,
    policyWithVersions
  );

  // Under v1 (Dec 1-9): Dec 5 & 6 are Weekly Offs; under v2 (Dec 10-31): Dec 12 is Holiday, Dec 13, 20, 27 are Weekly Offs (5 total)
  assert.equal(report.daysPresent, 1);
  assert.equal(report.halfDays, 1);
  assert.equal(report.holidays, 1);
  assert.equal(report.weeklyOffDays, 5);
  assert.equal(cal.presentDays, report.daysPresent);
  assert.equal(cal.halfDayLeaves, report.halfDays);
  assert.equal(cal.cells.find((c) => c.dateStr === '2026-12-12')?.status, 'Holiday');
});

test(
  'Phase E1.6 Emulator Integration: Retroactive confirmation, future scheduling, tenant isolation & payroll invariance',
  { skip: !hasEmulator && 'Firebase Emulators not active' },
  async () => {
    const adminMod = jiti('../api/_lib/firebaseAdmin.ts');
    const db = adminMod.getAdminDb();
    const auth = adminMod.getAdminAuth();

    const suffix = Date.now();
    const companyA = `E16_COMP_A_${suffix}`;
    const companyB = `E16_COMP_B_${suffix}`;

    async function createAdminAndEmp(companyId) {
      const uid = `${companyId}_admin`;
      await auth.createUser({ uid, email: `${uid.toLowerCase()}@test.local`, password: 'TestPass#2026' });
      await auth.setCustomUserClaims(uid, { companyId, employeeId: 'admin', role: 'admin', authVersion: 1 });
      await db.doc(`companies/${companyId}/employees/admin`).set({
        companyId,
        employeeId: 'admin',
        fullName: 'Company Admin',
        role: 'admin',
        status: 'Active',
        authUid: uid,
        authVersion: 1,
      });
      await db.doc(`companies/${companyId}/employees/EMP_P1`).set({
        companyId,
        employeeId: 'EMP_P1',
        fullName: 'Payroll Employee',
        role: 'employee',
        status: 'Active',
        grossSalary: 30000,
        grossSalaryPaise: 3000000,
        joiningDate: '2026-01-01',
      });
      const customToken = await auth.createCustomToken(uid, { companyId, employeeId: 'admin', role: 'admin', authVersion: 1 });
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

    const tokenA = await createAdminAndEmp(companyA);
    const tokenB = await createAdminAndEmp(companyB);

    // Seed legacy settings doc without policyVersions for Company A to test backward compatibility
    await db.doc(`companies/${companyA}/settings/attendance`).set({
      companyId: companyA,
      shiftStart: '09:00',
      shiftEnd: '17:30',
      gracePeriodMinutes: 10,
      absenceProcessingDelayMinutes: 30,
      attendanceCycleStartDay: 1,
      timezone: 'Asia/Kolkata',
      weeklyOffDays: [0, 6],
      holidays: [],
    });

    // Finalize a Comp Off payout for completed month 2026-11 before policy changes
    await db.doc(`companies/${companyA}/attendance/EMP_P1_2026-11-08`).set({
      companyId: companyA,
      employeeId: 'EMP_P1',
      date: '2026-11-08',
      checkIn: '09:00 AM',
      checkOut: '05:30 PM',
      status: 'Present',
      workingMinutes: 510,
    });
    const earnRes = await callApi(compOffHandler, {
      token: tokenA,
      body: { action: 'earn_sunday', employeeId: 'EMP_P1', date: '2026-11-08' },
    });
    assert.equal(earnRes.statusCode, 200);
    const payoutRes = await callApi(compOffHandler, {
      token: tokenA,
      body: { action: 'generate_payout', employeeId: 'EMP_P1', monthKey: '2026-11' },
    });
    assert.equal(payoutRes.statusCode, 200);
    const payoutId = payoutRes.body.payout.id;

    // 1. Retroactive change WITHOUT confirmation must fail (400)
    const unconfirmedRetro = await callApi(settingsHandler, {
      token: tokenA,
      body: {
        shiftStart: '08:30',
        shiftEnd: '17:00',
        gracePeriodMinutes: 5,
        geofenceRadiusMeters: 2000,
        autoCheckout: true,
        effectiveFrom: '2026-11-01',
      },
    });
    assert.equal(unconfirmedRetro.statusCode, 400);

    // 2. Retroactive change WITH confirmation & reason succeeds & synthesizes baseline v0
    const confirmedRetro = await callApi(settingsHandler, {
      token: tokenA,
      body: {
        shiftStart: '08:30',
        shiftEnd: '17:00',
        gracePeriodMinutes: 5,
        absenceProcessingDelayMinutes: 20,
        attendanceGoLiveDate: '2026-11-01',
        attendanceCycleStartDay: 26,
        timezone: 'Asia/Dubai',
        geofenceRadiusMeters: 2000,
        autoCheckout: true,
        effectiveFrom: '2026-11-01',
        confirmRetroactive: true,
        changeReason: 'Approved retroactive shift alignment for Nov',
      },
    });
    assert.equal(confirmedRetro.statusCode, 200);
    assert.equal(confirmedRetro.body.settings.policyVersions.length, 2); // v0 baseline + 2026-11-01
    assert.equal(confirmedRetro.body.settings.shiftStart, '08:30');

    // 3. Future-dated change schedules v3 without overwriting today's active shiftStart
    const futureSave = await callApi(settingsHandler, {
      token: tokenA,
      body: {
        shiftStart: '11:00',
        shiftEnd: '20:00',
        gracePeriodMinutes: 15,
        geofenceRadiusMeters: 2000,
        autoCheckout: true,
        effectiveFrom: '2099-01-01',
        changeReason: 'Scheduled future shift',
      },
    });
    assert.equal(futureSave.statusCode, 200);
    assert.equal(futureSave.body.settings.policyVersions.length, 3);
    assert.equal(futureSave.body.settings.shiftStart, '08:30'); // Today's active policy preserved

    // 4. Company B remains completely isolated
    const saveB = await callApi(settingsHandler, {
      token: tokenB,
      body: {
        shiftStart: '10:00',
        shiftEnd: '19:00',
        gracePeriodMinutes: 10,
        geofenceRadiusMeters: 1000,
        autoCheckout: false,
        timezone: 'America/New_York',
      },
    });
    assert.equal(saveB.statusCode, 200);
    assert.equal(saveB.body.settings.policyVersions.length, 1);

    // 5. Verify finalized Comp Off payout & audit log
    const payoutDoc = await db.doc(`companies/${companyA}/comp_off_payouts/${payoutId}`).get();
    assert.equal(payoutDoc.data().totalPayoutPaise, 100000);

    const auditSnap = await db
      .collection(`companies/${companyA}/audit_logs`)
      .where('action', '==', 'RETROACTIVE_ATTENDANCE_POLICY_UPDATED')
      .get();
    assert.equal(auditSnap.size, 1);

    // 6. Archival of >100 policy versions: never silently drop older versions
    // First save 2025-01-01 with shiftStart 08:00 (cutoff 08:10 AM)
    const first2025 = await callApi(settingsHandler, {
      token: tokenA,
      body: {
        shiftStart: '08:00',
        shiftEnd: '16:30',
        gracePeriodMinutes: 10,
        attendanceGoLiveDate: '2025-01-01',
        attendanceCycleStartDay: 1,
        timezone: 'Asia/Kolkata',
        weeklyOffDays: [0, 6],
        geofenceRadiusMeters: 2000,
        autoCheckout: true,
        effectiveFrom: '2025-01-01',
        confirmRetroactive: true,
        changeReason: 'Jan 2025 baseline',
      },
    });
    assert.equal(first2025.statusCode, 200);

    // Create 102 subsequent versions (2025-02-01 .. 2025-05-13) with shiftStart 10:00
    const baseUtc = Date.UTC(2025, 1, 1);
    for (let i = 0; i < 102; i++) {
      const d = new Date(baseUtc + i * 86_400_000);
      const eff = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
      const res = await callApi(settingsHandler, {
        token: tokenA,
        body: {
          shiftStart: '10:00',
          shiftEnd: '18:30',
          gracePeriodMinutes: 15,
          attendanceGoLiveDate: '2025-01-01',
          attendanceCycleStartDay: 1,
          timezone: 'Asia/Kolkata',
          weeklyOffDays: [0, 6],
          geofenceRadiusMeters: 2000,
          autoCheckout: true,
          effectiveFrom: eff,
          confirmRetroactive: true,
          changeReason: `Policy change #${i + 1}`,
        },
      });
      assert.equal(res.statusCode, 200);
    }

    const latestSettingsSnap = await db.doc(`companies/${companyA}/settings/attendance`).get();
    const latestSettings = latestSettingsSnap.data();
    assert.equal(latestSettings.policyVersions.length, 100);
    assert.equal(latestSettings.hasArchivedPolicyVersions, true);
    assert.ok(latestSettings.archivedPolicyVersionsCount >= 4);

    const archive2025Snap = await db.doc(`companies/${companyA}/settings/attendance_policy_archive_2025`).get();
    assert.equal(archive2025Snap.exists, true);
    const archived2025 = archive2025Snap.data().versions;
    const jan2025Archived = archived2025.find((v) => v.effectiveFrom === '2025-01-01');
    assert.ok(jan2025Archived, '2025-01-01 version must be archived, never deleted');
    assert.equal(jan2025Archived.shiftStart, '08:00');

    // Merge archived + inline versions (as AttendanceContext/SettingsPage do) and verify Jan 2025 historical report uses 08:00
    const mergedAllVersions = [...archived2025, ...latestSettings.policyVersions];
    const empHist = makeEmp({ employeeId: 'EMP_P1', joiningDate: '2025-01-01' });
    const janReport = monthlyReport.calculateEmployeeMonthlyAttendance(
      empHist,
      2025,
      0, // Jan 2025
      [],
      [],
      [
        {
          id: 'H_JAN06',
          employeeId: 'EMP_P1',
          date: '2025-01-06', // Mon under archived 2025-01-01 (08:10 cutoff)
          dayName: 'Mon',
          checkIn: '08:30 AM',
          checkOut: '05:00 PM',
          workingMinutes: 510,
          workingHours: '8h 30m',
          breakDuration: '0m',
          status: 'Half Day',
        },
      ],
      new Date('2025-01-31T19:00:00+05:30'),
      { ...latestSettings, policyVersions: mergedAllVersions }
    );
    const jan06 = janReport.dailyRecords.find((r) => r.date === '2026-01-06') || janReport.dailyRecords.find((r) => r.date === '2025-01-06');
    assert.equal(jan06.status, 'Half Day');
    assert.equal(jan06.isLate, true); // 08:30 AM is late under archived 2025 08:10 AM cutoff (would not be late under 2026 09:10 AM)

    // Verify Firestore rules deny direct client writes and cross-company reads on archive doc
    const projectId = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
    const [host, portStr] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
    const { initializeTestEnvironment, assertFails, assertSucceeds } = await import('@firebase/rules-unit-testing');
    const fsMod = await import('node:fs');
    const testEnv = await initializeTestEnvironment({
      projectId,
      firestore: {
        host,
        port: Number(portStr),
        rules: fsMod.readFileSync('firestore.rules', 'utf8'),
      },
    });
    const compAAdminDb = testEnv.authenticatedContext(`${companyA}_admin`, { companyId: companyA, employeeId: 'admin', role: 'admin', authVersion: 1 }).firestore();
    const compBAdminDb = testEnv.authenticatedContext(`${companyB}_admin`, { companyId: companyB, employeeId: 'admin', role: 'admin', authVersion: 1 }).firestore();
    await assertSucceeds(compAAdminDb.doc(`companies/${companyA}/settings/attendance_policy_archive_2025`).get());
    await assertFails(compBAdminDb.doc(`companies/${companyA}/settings/attendance_policy_archive_2025`).get());
    await assertFails(compAAdminDb.doc(`companies/${companyA}/settings/attendance_policy_archive_2025`).set({ tampered: true }));
    await testEnv.cleanup();
  }
);
