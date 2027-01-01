import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url, { interopDefault: true });

const dateUtils = jiti('../src/utils/dateUtils.ts');
const monthlyReport = jiti('../src/utils/monthlyAttendanceReport.ts');
const { resolvePolicyForDate } = jiti('../src/utils/attendanceStatusEngine.ts');
const { dbService } = jiti('../src/services/dbService.ts');

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

test('Phase S2.1 Unit: Company timezone date sync, cycle=26 & stale-sequence / logout / company-switch guard', async () => {
  // 1. Non-IST timezone date sync
  const instant = new Date('2026-12-16T03:00:00Z');
  assert.equal(dateUtils.getCompanyDateString('Asia/Dubai', instant), '2026-12-16');
  assert.equal(dateUtils.getCompanyDateString('America/New_York', instant), '2026-12-15');

  const mergedPolicy = {
    shiftStart: '10:00',
    shiftEnd: '18:30',
    gracePeriodMinutes: 15,
    absenceProcessingDelayMinutes: 45,
    attendanceGoLiveDate: '2025-01-01',
    attendanceCycleStartDay: 26,
    timezone: 'America/New_York',
    weeklyOffDays: [0, 6],
    holidays: [],
    policyVersions: [
      {
        versionId: 'v_arch_2025',
        effectiveFrom: '2025-01-01',
        shiftStart: '08:00',
        shiftEnd: '16:30',
        gracePeriodMinutes: 10,
        absenceProcessingDelayMinutes: 30,
        attendanceGoLiveDate: '2025-01-01',
        attendanceCycleStartDay: 26,
        timezone: 'America/New_York',
        weeklyOffDays: [0, 6],
        holidays: [],
      },
      {
        versionId: 'v_inline_2026',
        effectiveFrom: '2026-11-26',
        shiftStart: '10:00',
        shiftEnd: '18:30',
        gracePeriodMinutes: 15,
        absenceProcessingDelayMinutes: 45,
        attendanceGoLiveDate: '2025-01-01',
        attendanceCycleStartDay: 26,
        timezone: 'America/New_York',
        weeklyOffDays: [0],
        holidays: [],
      },
    ],
  };

  assert.equal(resolvePolicyForDate(mergedPolicy, '2025-02-10').shiftStart, '08:00');
  assert.equal(resolvePolicyForDate(mergedPolicy, '2026-12-10').shiftStart, '10:00');
  assert.equal(resolvePolicyForDate(mergedPolicy, '2026-12-10').attendanceCycleStartDay, 26);

  const emp = {
    id: 'EMP_NY',
    employeeId: 'EMP_NY',
    fullName: 'NY Employee',
    role: 'employee',
    department: 'Ops',
    designation: 'Engineer',
    status: 'Active',
    joiningDate: '2025-01-01',
    avatarUrl: '',
  };

  const decSummary = monthlyReport.calculateEmployeeMonthlyAttendance(
    emp,
    2026,
    11,
    [],
    [],
    [
      {
        id: 'NY_NOV27',
        employeeId: 'EMP_NY',
        date: '2026-11-27',
        dayName: 'Fri',
        checkIn: '10:12 AM',
        checkOut: '06:35 PM',
        workingMinutes: 503,
        workingHours: '8h 23m',
        breakDuration: '0m',
        status: 'Present',
      },
    ],
    dateUtils.getCompanyNow('America/New_York', instant),
    mergedPolicy
  );
  assert.equal(decSummary.periodStartDate, '2026-11-26');
  assert.equal(decSummary.periodEndDate, '2026-12-25');
  assert.equal(decSummary.daysPresent, 1);

  // 2. Stale async response protection, logout reset & company switching coordinator check
  let seq = 0;
  let activePolicy = null;
  let isPolicyReady = false;
  let policyLoadError = null;

  const startLoad = async (loaderFn) => {
    const mySeq = ++seq;
    isPolicyReady = false;
    policyLoadError = null;
    try {
      const res = await loaderFn();
      if (mySeq === seq) {
        activePolicy = res;
        isPolicyReady = true;
        policyLoadError = null;
      }
    } catch (err) {
      if (mySeq === seq) {
        isPolicyReady = false;
        policyLoadError = err.message;
      }
    }
  };

  const logout = () => {
    seq += 1;
    activePolicy = null;
    isPolicyReady = false;
    policyLoadError = null;
  };

  // Slow Company A request vs fast Company B switch
  let resolveA;
  const pA = startLoad(() => new Promise((r) => { resolveA = r; }));
  await startLoad(async () => ({ timezone: 'Asia/Dubai', attendanceCycleStartDay: 15 }));
  resolveA({ timezone: 'America/New_York', attendanceCycleStartDay: 26 });
  await pA;

  assert.equal(isPolicyReady, true);
  assert.equal(activePolicy.timezone, 'Asia/Dubai'); // Stale Company A response ignored

  // Logout invalidates in-flight load & resets policy state
  let resolveSlow;
  const pSlow = startLoad(() => new Promise((r) => { resolveSlow = r; }));
  logout();
  resolveSlow({ timezone: 'Europe/London', attendanceCycleStartDay: 1 });
  await pSlow;
  assert.equal(isPolicyReady, false);
  assert.equal(activePolicy, null);

  // Failed policy load surfaces explicit error without marking ready
  await startLoad(async () => {
    throw new Error('Firestore unavailable');
  });
  assert.equal(isPolicyReady, false);
  assert.equal(policyLoadError, 'Firestore unavailable');
});

test(
  'Phase S2.1 Emulator Integration: actual dbService.loadMergedAttendancePolicy() — merge, duplicate precedence, archive flag & failure',
  { skip: !hasEmulator && 'Firebase Emulators not active' },
  async () => {
    const adminMod = jiti('../api/_lib/firebaseAdmin.ts');
    const adminDb = adminMod.getAdminDb();
    const adminAuth = adminMod.getAdminAuth();
    const { initializeApp, deleteApp } = jiti('firebase/app');
    const { getAuth, connectAuthEmulator, signInWithCustomToken } = jiti('firebase/auth');
    const { getFirestore, connectFirestoreEmulator } = jiti('firebase/firestore');

    const [fsHost, fsPortStr] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
    const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
    const projectId = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
    const createdApps = [];

    const createModularClientDb = async (uid, claims) => {
      const app = initializeApp(
        { apiKey: 'demo-api-key', projectId },
        `s21-test-${uid || 'unauth'}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      );
      createdApps.push(app);
      const clientAuth = getAuth(app);
      connectAuthEmulator(clientAuth, `http://${authHost}`, { disableWarnings: true });
      if (uid) {
        try {
          await adminAuth.createUser({ uid });
        } catch {
          // ignore if exists
        }
        const token = await adminAuth.createCustomToken(uid, claims);
        await signInWithCustomToken(clientAuth, token);
      }
      const clientDb = getFirestore(app);
      connectFirestoreEmulator(clientDb, fsHost, Number(fsPortStr));
      return clientDb;
    };

    const suffix = Date.now();
    const companyA = `S21_A_${suffix}`;
    const companyB = `S21_B_${suffix}`;
    const companyEmpty = `S21_EMPTY_${suffix}`;

    try {
      // Seed parent company docs required by current isActiveMember/companyNotSuspended rules
      await Promise.all([
        adminDb.doc(`companies/${companyA}`).set({ companyId: companyA, status: 'Active' }),
        adminDb.doc(`companies/${companyB}`).set({ companyId: companyB, status: 'Active' }),
        adminDb.doc(`companies/${companyEmpty}`).set({ companyId: companyEmpty, status: 'Active' }),
      ]);

      // Seed active member records so firestore.rules allows company-scoped reads
      await adminDb.doc(`companies/${companyA}/employees/EMP_A1`).set({
        companyId: companyA,
        employeeId: 'EMP_A1',
        authUid: `${companyA}_EMP_A1`,
        status: 'Active',
        role: 'employee',
        authVersion: 1,
      });
      await adminDb.doc(`companies/${companyB}/employees/EMP_B1`).set({
        companyId: companyB,
        employeeId: 'EMP_B1',
        authUid: `${companyB}_EMP_B1`,
        status: 'Active',
        role: 'employee',
        authVersion: 1,
      });
      await adminDb.doc(`companies/${companyEmpty}/employees/EMP_E1`).set({
        companyId: companyEmpty,
        employeeId: 'EMP_E1',
        authUid: `${companyEmpty}_EMP_E1`,
        status: 'Active',
        role: 'employee',
        authVersion: 1,
      });

      // Company A: archived 2025 + duplicate effectiveFrom 2026-11-26 (inline must take precedence!)
      await adminDb.doc(`companies/${companyA}/settings/attendance_policy_archive_2025`).set({
        companyId: companyA,
        archiveYear: '2025',
        versions: [
          {
            versionId: 'v1_arch_2025',
            effectiveFrom: '2025-01-01',
            shiftStart: '08:00',
            shiftEnd: '16:30',
            gracePeriodMinutes: 5,
            absenceProcessingDelayMinutes: 15,
            attendanceGoLiveDate: '2025-01-01',
            attendanceCycleStartDay: 26,
            timezone: 'America/New_York',
            weeklyOffDays: [0, 6],
            holidays: [],
          },
          {
            versionId: 'v_dup_arch',
            effectiveFrom: '2026-11-26',
            shiftStart: '07:00', // Stale archive copy; inline must win
            shiftEnd: '15:30',
            gracePeriodMinutes: 0,
            absenceProcessingDelayMinutes: 10,
            attendanceGoLiveDate: '2025-01-01',
            attendanceCycleStartDay: 26,
            timezone: 'America/New_York',
            weeklyOffDays: [0, 6],
            holidays: [],
          },
        ],
      });

      await adminDb.doc(`companies/${companyA}/settings/attendance`).set({
        companyId: companyA,
        shiftStart: '10:00',
        shiftEnd: '18:30',
        gracePeriodMinutes: 15,
        absenceProcessingDelayMinutes: 45,
        attendanceGoLiveDate: '2025-01-01',
        attendanceCycleStartDay: 26,
        timezone: 'America/New_York',
        weeklyOffDays: [0],
        holidays: [{ date: '2026-12-25', name: 'Christmas', type: 'National' }],
        hasArchivedPolicyVersions: true,
        archivedPolicyVersionsCount: 2,
        policyVersions: [
          {
            versionId: 'v2_inline_2026',
            effectiveFrom: '2026-11-26',
            shiftStart: '10:00',
            shiftEnd: '18:30',
            gracePeriodMinutes: 15,
            absenceProcessingDelayMinutes: 45,
            attendanceGoLiveDate: '2025-01-01',
            attendanceCycleStartDay: 26,
            timezone: 'America/New_York',
            weeklyOffDays: [0],
            holidays: [{ date: '2026-12-25', name: 'Christmas', type: 'National' }],
          },
        ],
      });

      // Company B: hasArchivedPolicyVersions = false (must NOT load archive doc even if one exists)
      await adminDb.doc(`companies/${companyB}/settings/attendance_policy_archive_2025`).set({
        companyId: companyB,
        archiveYear: '2025',
        versions: [
          {
            versionId: 'should_not_load',
            effectiveFrom: '2025-01-01',
            shiftStart: '06:00',
            shiftEnd: '14:00',
            gracePeriodMinutes: 0,
            absenceProcessingDelayMinutes: 10,
            weeklyOffDays: [0],
            holidays: [],
          },
        ],
      });
      await adminDb.doc(`companies/${companyB}/settings/attendance`).set({
        companyId: companyB,
        shiftStart: '09:30',
        shiftEnd: '18:00',
        gracePeriodMinutes: 10,
        absenceProcessingDelayMinutes: 30,
        attendanceCycleStartDay: 1,
        timezone: 'Asia/Dubai',
        weeklyOffDays: [5, 6],
        hasArchivedPolicyVersions: false,
        policyVersions: [
          {
            versionId: 'v1_b',
            effectiveFrom: '2026-01-01',
            shiftStart: '09:30',
            shiftEnd: '18:00',
            gracePeriodMinutes: 10,
            absenceProcessingDelayMinutes: 30,
            attendanceCycleStartDay: 1,
            timezone: 'Asia/Dubai',
            weeklyOffDays: [5, 6],
            holidays: [],
          },
        ],
      });

      const empAClientDb = await createModularClientDb(`${companyA}_EMP_A1`, {
        companyId: companyA,
        employeeId: 'EMP_A1',
        role: 'employee',
        authVersion: 1,
      });
      const empBClientDb = await createModularClientDb(`${companyB}_EMP_B1`, {
        companyId: companyB,
        employeeId: 'EMP_B1',
        role: 'employee',
        authVersion: 1,
      });
      const empEmptyClientDb = await createModularClientDb(`${companyEmpty}_EMP_E1`, {
        companyId: companyEmpty,
        employeeId: 'EMP_E1',
        role: 'employee',
        authVersion: 1,
      });
      const unauthClientDb = await createModularClientDb(null, null);

      // 1. Actual dbService.loadMergedAttendancePolicy(companyA) merges archive + inline with inline precedence
      const loadedA = await dbService.loadMergedAttendancePolicy(companyA, empAClientDb);
      assert.equal(loadedA.shiftStart, '10:00');
      assert.equal(loadedA.shiftEnd, '18:30');
      assert.equal(loadedA.gracePeriodMinutes, 15);
      assert.equal(loadedA.absenceProcessingDelayMinutes, 45);
      assert.equal(loadedA.attendanceGoLiveDate, '2025-01-01');
      assert.equal(loadedA.attendanceCycleStartDay, 26);
      assert.equal(loadedA.timezone, 'America/New_York');
      assert.equal(loadedA.policyVersions.length, 2); // Deduplicated 2026-11-26!
      assert.equal(loadedA.policyVersions[0].effectiveFrom, '2025-01-01');
      assert.equal(loadedA.policyVersions[0].shiftStart, '08:00');
      assert.equal(loadedA.policyVersions[1].effectiveFrom, '2026-11-26');
      assert.equal(loadedA.policyVersions[1].shiftStart, '10:00'); // Inline overrides stale archive

      // 2. Company B skips archive when hasArchivedPolicyVersions === false
      const loadedB = await dbService.loadMergedAttendancePolicy(companyB, empBClientDb);
      assert.equal(loadedB.timezone, 'Asia/Dubai');
      assert.equal(loadedB.attendanceCycleStartDay, 1);
      assert.equal(loadedB.policyVersions.length, 1);
      assert.equal(loadedB.policyVersions[0].versionId, 'v1_b');

      // 3. Brand-new tenant with missing settings doc returns documented safe defaults
      const loadedEmpty = await dbService.loadMergedAttendancePolicy(companyEmpty, empEmptyClientDb);
      assert.equal(loadedEmpty.timezone, 'Asia/Kolkata');
      assert.equal(loadedEmpty.attendanceCycleStartDay, 1);
      assert.equal(loadedEmpty.absenceProcessingDelayMinutes, 30);

      // 4. Failed policy read (permission denied / unauthenticated / cross-company) throws instead of returning silent defaults
      await assert.rejects(() => dbService.loadMergedAttendancePolicy(companyA, unauthClientDb));
      await assert.rejects(() => dbService.loadMergedAttendancePolicy(companyA, empBClientDb));
    } finally {
      await Promise.allSettled(createdApps.map((a) => deleteApp(a)));
    }
  }
);
