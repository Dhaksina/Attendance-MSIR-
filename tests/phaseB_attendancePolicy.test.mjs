import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const { getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
const settingsHandler = jiti('../api/admin/settings.ts').default;
const punchHandler = jiti('../api/attendance/punch.ts').default;
const {
  MAX_SHIFTS_PER_EMPLOYEE_PER_DAY,
  MAX_SHIFT_DURATION_MINUTES,
  loadEffectiveAttendancePolicyVersion,
  migrateMsirAttendancePolicy,
  publishAttendancePolicyVersion,
  resolveAuthorizedLocationPolicy,
  rollbackMsirAttendancePolicy,
  validateAttendancePolicyInput,
} = jiti('../api/admin/_attendanceFoundation.ts');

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

async function mintCustomToken(uid, claims) {
  const auth = getAdminAuth();
  try {
    await auth.getUser(uid);
  } catch {
    await auth.createUser({ uid });
  }
  await auth.setCustomUserClaims(uid, claims);
  const customToken = await auth.createCustomToken(uid, claims);
  const apiKey = 'fake-api-key';
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:39099';
  const resp = await fetch(
    `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const data = await resp.json();
  if (!data?.idToken) throw new Error(`Failed to mint ID token: ${JSON.stringify(data)}`);
  return data.idToken;
}

function buildValidPolicyPayload(overrides = {}) {
  return {
    effectiveFrom: '2027-03-01',
    changeReason: 'Phase B test policy publication',
    timezone: 'Asia/Kolkata',
    attendanceGoLiveDate: '2027-01-01',
    attendanceCycleStartDay: 1,
    allowMultipleShiftsPerDay: false,
    maxShiftsPerEmployeePerDay: 1,
    defaultShiftId: 'DAY',
    shifts: [
      {
        shiftId: 'DAY',
        code: 'DAY',
        name: 'Day Shift',
        startTime: '09:30',
        endTime: '18:00',
        isOvernight: false,
        maxShiftDurationMinutes: 720,
        gracePeriodMinutes: 15,
        workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
        breakPolicy: {
          mode: 'auto_deduct',
          unpaidBreakMinutes: 30,
          minShiftMinutesForBreak: 300,
          maxBreaksPerShift: null,
          requireLocationOnBreak: false,
        },
        overtimePolicy: {
          enabled: false,
          minOvertimeMinutes: 30,
          roundingMinutes: 15,
          maxDailyOvertimeMinutes: null,
          requiresApproval: true,
        },
      },
    ],
    weeklyOffDays: [0],
    absenceProcessingDelayMinutes: 30,
    autoCheckout: false,
    geofencePolicy: {
      officeLatitude: 13.0827,
      officeLongitude: 80.2707,
      officeAddress: 'Tenant HQ',
      geofenceRadiusMeters: 250,
      maxGpsAccuracyMeters: 500,
      enforceOfficeGeofence: true,
      allowRestrictedFieldWork: false,
      defaultAllowedLocationModes: ['Office'],
    },
    latePolicy: { countTowardsReporting: true },
    earlyDeparturePolicy: { enabled: false, mode: 'flag_only', toleranceMinutes: 0 },
    ...overrides,
  };
}

test('Phase B Unit 1: New tenant defaults (empty holidays), validation bounds & zero MSIR hardcoding', () => {
  const validated = validateAttendancePolicyInput(buildValidPolicyPayload(), {
    companyTodayStr: '2027-02-15',
  });
  assert.deepEqual(validated.holidays, []);
  assert.equal(validated.earlyDeparturePolicy.mode, 'flag_only');
  assert.equal(validated.latePolicy.countTowardsReporting, true);
  assert.equal(MAX_SHIFT_DURATION_MINUTES, 960);
  assert.equal(MAX_SHIFTS_PER_EMPLOYEE_PER_DAY, 3);

  // Missing office coordinates when enforceOfficeGeofence is true must fail (no Chromepet fallback)
  assert.throws(
    () =>
      validateAttendancePolicyInput(
        buildValidPolicyPayload({
          geofencePolicy: {
            geofenceRadiusMeters: 200,
            maxGpsAccuracyMeters: 500,
            enforceOfficeGeofence: true,
            allowRestrictedFieldWork: false,
            defaultAllowedLocationModes: ['Office'],
          },
        }),
        { companyTodayStr: '2027-02-15' }
      ),
    /officeLatitude and officeLongitude are required/i
  );

  // Shift > 960 min rejected
  assert.throws(
    () =>
      validateAttendancePolicyInput(
        buildValidPolicyPayload({
          shifts: [
            {
              ...buildValidPolicyPayload().shifts[0],
              maxShiftDurationMinutes: 961,
            },
          ],
        }),
        { companyTodayStr: '2027-02-15' }
      ),
    /maxShiftDurationMinutes/i
  );
});

test('Phase B Unit 2: Server-side location authorization separates Office geofence from field-work', () => {
  const policy = {
    geofencePolicy: {
      officeLatitude: 13.0827,
      officeLongitude: 80.2707,
      geofenceRadiusMeters: 250,
      maxGpsAccuracyMeters: 500,
      enforceOfficeGeofence: true,
      allowRestrictedFieldWork: false,
      defaultAllowedLocationModes: ['Office'],
    },
  };

  // Field-work-authorized employee still has officeGeofenceEnforced: true
  const fieldEmp = resolveAuthorizedLocationPolicy({
    policy,
    empData: { fieldWorkAuthorized: true, geofenceEnabled: true },
  });
  assert.equal(fieldEmp.officeGeofenceEnforced, true);
  assert.equal(fieldEmp.allowedLocationModes.has('Client On-Site'), true);
  assert.equal(fieldEmp.allowedLocationModes.has('Office'), true);

  // Granular employee mode: Client On-Site only (WFH disallowed)
  const granularEmp = resolveAuthorizedLocationPolicy({
    policy,
    empData: { allowedLocationModes: ['Office', 'Client On-Site'], geofenceEnabled: true },
  });
  assert.equal(granularEmp.allowedLocationModes.has('Client On-Site'), true);
  assert.equal(granularEmp.allowedLocationModes.has('Work From Home'), false);
  assert.equal(granularEmp.officeGeofenceEnforced, true);
});

test('Phase B Emulator: Versioning, immutability, concurrency, stale check, MSIR migration/rollback, API & Rules', {
  skip: !hasIsolatedEmulator,
}, async () => {
  const db = getAdminDb();
  const projectId = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
  const [fsHost, fsPort] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:38080').split(':');

  // Seed Tenant A (NEWCO), Tenant B (OTHERCO), and MSIR
  const seedEmployee = async (companyId, employeeId, role, uid, managerEmployeeId = null) => {
    await db.doc(`companies/${companyId}/employees/${employeeId}`).set({
      companyId,
      employeeId,
      fullName: `${companyId} ${employeeId}`,
      role,
      status: 'Active',
      authUid: uid,
      authVersion: 1,
      ...(managerEmployeeId ? { managerEmployeeId } : {}),
    });
  };

  await db.doc('companies/NEWCO').set({ companyId: 'NEWCO', status: 'Active' });
  await db.doc('companies/OTHERCO').set({ companyId: 'OTHERCO', status: 'Active' });
  await db.doc('companies/MSIR').set({ companyId: 'MSIR', status: 'Active' });

  await seedEmployee('NEWCO', 'ADM_N1', 'admin', 'uid-adm-n1');
  await seedEmployee('NEWCO', 'EMP_N1', 'employee', 'uid-emp-n1', 'MGR_N1');
  await seedEmployee('NEWCO', 'EMP_N2', 'employee', 'uid-emp-n2', 'MGR_N1');
  await seedEmployee('NEWCO', 'MGR_N1', 'manager', 'uid-mgr-n1');
  await seedEmployee('OTHERCO', 'ADM_O1', 'admin', 'uid-adm-o1');
  await seedEmployee('MSIR', 'ADM_M1', 'admin', 'uid-adm-m1');

  const admNewToken = await mintCustomToken('uid-adm-n1', {
    companyId: 'NEWCO',
    employeeId: 'ADM_N1',
    role: 'admin',
    authVersion: 1,
  });
  const empNewToken = await mintCustomToken('uid-emp-n1', {
    companyId: 'NEWCO',
    employeeId: 'EMP_N1',
    role: 'employee',
    authVersion: 1,
  });
  const admOtherToken = await mintCustomToken('uid-adm-o1', {
    companyId: 'OTHERCO',
    employeeId: 'ADM_O1',
    role: 'admin',
    authVersion: 1,
  });
  const admMsirToken = await mintCustomToken('uid-adm-m1', {
    companyId: 'MSIR',
    employeeId: 'ADM_M1',
    role: 'admin',
    authVersion: 1,
  });

  // 1. Unauthorized role & cross-tenant rejection on API
  const empRes = createMockRes();
  await settingsHandler(
    {
      method: 'POST',
      query: { op: 'attendance-policy' },
      headers: { authorization: `Bearer ${empNewToken}` },
      body: { policy: buildValidPolicyPayload() },
    },
    empRes
  );
  assert.equal(empRes.statusCode, 403);

  const crossTenantRes = createMockRes();
  await settingsHandler(
    {
      method: 'POST',
      query: { op: 'attendance-policy' },
      headers: { authorization: `Bearer ${admOtherToken}` },
      body: { companyId: 'NEWCO', policy: buildValidPolicyPayload() },
    },
    crossTenantRes
  );
  assert.equal(crossTenantRes.statusCode, 403);

  // 1b. GET /api/admin/settings?op=attendance-policy: Admin 200, Employee 403, cross-tenant 403
  const getEmpRes = createMockRes();
  await settingsHandler(
    {
      method: 'GET',
      query: { op: 'attendance-policy' },
      headers: { authorization: `Bearer ${empNewToken}` },
    },
    getEmpRes
  );
  assert.equal(getEmpRes.statusCode, 403);

  const getCrossRes = createMockRes();
  await settingsHandler(
    {
      method: 'GET',
      query: { op: 'attendance-policy', companyId: 'NEWCO' },
      headers: { authorization: `Bearer ${admOtherToken}` },
    },
    getCrossRes
  );
  assert.equal(getCrossRes.statusCode, 403);

  const getAdmRes = createMockRes();
  await settingsHandler(
    {
      method: 'GET',
      query: { op: 'attendance-policy' },
      headers: { authorization: `Bearer ${admNewToken}` },
    },
    getAdmRes
  );
  assert.equal(getAdmRes.statusCode, 200);
  assert.equal(getAdmRes.body.companyId, 'NEWCO');

  // 1c. Punch location authorization integration (TOCTOU-safe inside tx)
  await db.doc('companies/NEWCO/settings/attendance').set({
    companyId: 'NEWCO',
    officeLatitude: 13.0827,
    officeLongitude: 80.2707,
    geofenceRadiusMeters: 250,
    maxGpsAccuracyMeters: 500,
    graceCutoffMinutes: 600,
    attendanceGoLiveDate: '2026-01-01',
    timezone: 'Asia/Kolkata',
  });
  await db.doc('companies/NEWCO/employees/EMP_N1').set(
    {
      fieldWorkAuthorized: true,
      allowedLocationModes: ['Office', 'Client On-Site'],
      geofenceEnabled: true,
    },
    { merge: true }
  );

  // Field-work-authorized employee submitting Office OUTSIDE geofence -> 403
  const punchOutsideOffice = createMockRes();
  await punchHandler(
    {
      method: 'POST',
      headers: { authorization: `Bearer ${empNewToken}` },
      body: {
        action: 'check-in',
        location: { latitude: 13.2, longitude: 80.4, accuracy: 20, locationType: 'Office', source: 'GPS (High Accuracy)' },
      },
    },
    punchOutsideOffice
  );
  assert.equal(punchOutsideOffice.statusCode, 403);

  // Employee authorized for Client On-Site only submitting Work From Home -> 403
  const punchWfhDenied = createMockRes();
  await punchHandler(
    {
      method: 'POST',
      headers: { authorization: `Bearer ${empNewToken}` },
      body: {
        action: 'check-in',
        location: { latitude: 13.2, longitude: 80.4, accuracy: 20, locationType: 'Work From Home', source: 'GPS (High Accuracy)' },
      },
    },
    punchWfhDenied
  );
  assert.equal(punchWfhDenied.statusCode, 403);

  // Valid Office inside geofence -> 200
  const punchValidOffice = createMockRes();
  await punchHandler(
    {
      method: 'POST',
      headers: { authorization: `Bearer ${empNewToken}` },
      body: {
        action: 'check-in',
        location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Office', source: 'GPS (High Accuracy)' },
      },
    },
    punchValidOffice
  );
  assert.equal(punchValidOffice.statusCode, 200);

  // 2. Concurrent policy publishing on same effectiveFrom -> atomic _001 and _002
  const input1 = validateAttendancePolicyInput(buildValidPolicyPayload({ changeReason: 'Concurrent publish A' }), {
    companyTodayStr: '2027-02-15',
  });
  const input2 = validateAttendancePolicyInput(buildValidPolicyPayload({ changeReason: 'Concurrent publish B' }), {
    companyTodayStr: '2027-02-15',
  });
  const [pubA, pubB] = await Promise.all([
    publishAttendancePolicyVersion(db, { companyId: 'NEWCO', actorEmployeeId: 'ADM_N1', actorRole: 'admin', input: input1 }),
    publishAttendancePolicyVersion(db, { companyId: 'NEWCO', actorEmployeeId: 'ADM_N1', actorRole: 'admin', input: input2 }),
  ]);
  const ids = [pubA.version.versionId, pubB.version.versionId].sort();
  assert.deepEqual(ids, ['APV_2027-03-01_001', 'APV_2027-03-01_002']);

  const counterSnap = await db.doc('companies/NEWCO/settings/attendance_policy/counters/2027-03-01').get();
  assert.equal(counterSnap.data().lastSeq, 2);

  // Verify _001 remains immutable and untouched
  const v1Snap = await db.doc('companies/NEWCO/settings/attendance_policy/versions/APV_2027-03-01_001').get();
  assert.equal(v1Snap.exists, true);
  assert.deepEqual(v1Snap.data().holidays, []);

  // 3. Stale expectedActiveVersionId rejection (409)
  const pointerSnap = await db.doc('companies/NEWCO/settings/attendance_policy').get();
  const currentActive = pointerSnap.data().activeVersionId;
  const staleRes = createMockRes();
  await settingsHandler(
    {
      method: 'POST',
      query: { op: 'attendance-policy' },
      headers: { authorization: `Bearer ${admNewToken}` },
      body: {
        expectedActiveVersionId: 'APV_2027-01-01_999',
        policy: buildValidPolicyPayload({ effectiveFrom: '2027-04-01', changeReason: 'Should fail stale check' }),
      },
    },
    staleRes
  );
  assert.equal(staleRes.statusCode, 409);

  // Valid expectedActiveVersionId succeeds and resolves for effective date
  const okRes = createMockRes();
  await settingsHandler(
    {
      method: 'POST',
      query: { op: 'attendance-policy' },
      headers: { authorization: `Bearer ${admNewToken}` },
      body: {
        expectedActiveVersionId: currentActive,
        policy: buildValidPolicyPayload({ effectiveFrom: '2027-04-01', changeReason: 'Valid active pointer publish' }),
      },
    },
    okRes
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.version.versionId, 'APV_2027-04-01_001');

  const resolvedMarch = await loadEffectiveAttendancePolicyVersion(db, 'NEWCO', '2027-03-15');
  assert.equal(resolvedMarch.effectiveFrom, '2027-03-01');
  const resolvedApril = await loadEffectiveAttendancePolicyVersion(db, 'NEWCO', '2027-04-15');
  assert.equal(resolvedApril.versionId, 'APV_2027-04-01_001');

  // 4. MSIR Migration Idempotency, Historical Attendance Preservation & Rollback
  await db.doc('companies/MSIR/settings/attendance').set({
    companyId: 'MSIR',
    shiftStart: '09:00',
    shiftEnd: '17:30',
    gracePeriodMinutes: 10,
    absenceProcessingDelayMinutes: 30,
    geofenceRadiusMeters: 2000,
    maxGpsAccuracyMeters: 2000,
    officeLatitude: 12.9516,
    officeLongitude: 80.141,
    officeAddress: 'MSIR Chromepet HQ',
    attendanceGoLiveDate: '2026-12-01',
    attendanceCycleStartDay: 1,
    timezone: 'Asia/Kolkata',
    weeklyOffDays: [0],
    holidays: [{ date: '2026-12-25', name: 'Christmas', type: 'National' }],
  });
  await db.doc('companies/MSIR/attendance/EMP41011_2026-12-10').set({
    employeeId: 'EMP41011',
    date: '2026-12-10',
    status: 'Present',
    checkIn: '09:02 AM',
    checkOut: '05:35 PM',
  });

  const migRes1 = createMockRes();
  await settingsHandler(
    {
      method: 'POST',
      query: { op: 'attendance-policy' },
      headers: { authorization: `Bearer ${admMsirToken}` },
      body: { action: 'migrate_msir' },
    },
    migRes1
  );
  assert.equal(migRes1.statusCode, 200);
  assert.equal(migRes1.body.migrated, true);
  assert.equal(migRes1.body.versionId, 'APV_2026-12-01_001');

  const msirVer = await db.doc('companies/MSIR/settings/attendance_policy/versions/APV_2026-12-01_001').get();
  assert.equal(msirVer.data().geofencePolicy.officeLatitude, 12.9516);
  assert.equal(msirVer.data().holidays.length, 1);

  // Second migration call is idempotent
  const mig2 = await migrateMsirAttendancePolicy(db, {
    companyId: 'MSIR',
    actorEmployeeId: 'ADM_M1',
    actorRole: 'admin',
  });
  assert.equal(mig2.skipped, true);

  // Rollback restores prior state without modifying historical attendance
  const rb = await rollbackMsirAttendancePolicy(db, {
    actorEmployeeId: 'ADM_M1',
    actorRole: 'admin',
    reason: 'Phase B rollback test',
  });
  assert.equal(rb.rolledBack, true);
  assert.equal(rb.migrationState.status, 'RolledBack');
  assert.equal((await db.doc('companies/MSIR/settings/attendance_policy').get()).exists, false);

  const histAtt = await db.doc('companies/MSIR/attendance/EMP41011_2026-12-10').get();
  assert.equal(histAtt.data().status, 'Present');
  assert.equal(histAtt.data().checkIn, '09:02 AM');

  // Re-migration after rollback (including concurrent calls) safely reuses immutable _001
  const [remig1, remig2] = await Promise.all([
    migrateMsirAttendancePolicy(db, {
      companyId: 'MSIR',
      actorEmployeeId: 'ADM_M1',
      actorRole: 'admin',
    }),
    migrateMsirAttendancePolicy(db, {
      companyId: 'MSIR',
      actorEmployeeId: 'ADM_M1',
      actorRole: 'admin',
    }),
  ]);
  assert.equal(remig1.versionId, 'APV_2026-12-01_001');
  assert.equal(remig2.versionId, 'APV_2026-12-01_001');
  assert.equal(remig1.migrated || remig2.migrated, true);
  assert.equal((await db.doc('companies/MSIR/settings/attendance_policy').get()).exists, true);

  // 5. Firestore Security Rules Verification
  await db.doc('companies/NEWCO/attendance/EMP_N1_2027-03-02').set({
    employeeId: 'EMP_N1',
    date: '2027-03-02',
    status: 'Present',
  });
  await db.doc('companies/NEWCO/attendance/EMP_N1_2027-03-02/break_requests/idem-key-1234').set({
    companyId: 'NEWCO',
    employeeId: 'EMP_N1',
    idempotencyKey: 'idem-key-1234',
    action: 'break_start',
  });
  await db.doc('companies/NEWCO/employees/EMP_N1/shift_assignments/ASSIGN_1').set({
    employeeId: 'EMP_N1',
    shiftId: 'DAY',
    effectiveFrom: '2027-03-01',
    effectiveTo: null,
    effectiveToSortKey: '9999-12-31',
  });
  await db.doc('companies/NEWCO/overtime_requests/OT_N1_2027-03-02').set({
    companyId: 'NEWCO',
    employeeId: 'EMP_N1',
    date: '2027-03-02',
    overtimeMinutes: 60,
    status: 'Pending',
  });

  const testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: fs.readFileSync('firestore.rules', 'utf8'),
      host: fsHost,
      port: Number(fsPort),
    },
  });

  try {
    const emp1Db = testEnv.authenticatedContext('uid-emp-n1', {
      companyId: 'NEWCO',
      employeeId: 'EMP_N1',
      role: 'employee',
      authVersion: 1,
    }).firestore();

    const emp2Db = testEnv.authenticatedContext('uid-emp-n2', {
      companyId: 'NEWCO',
      employeeId: 'EMP_N2',
      role: 'employee',
      authVersion: 1,
    }).firestore();

    const admDb = testEnv.authenticatedContext('uid-adm-n1', {
      companyId: 'NEWCO',
      employeeId: 'ADM_N1',
      role: 'admin',
      authVersion: 1,
    }).firestore();

    const otherAdmDb = testEnv.authenticatedContext('uid-adm-o1', {
      companyId: 'OTHERCO',
      employeeId: 'ADM_O1',
      role: 'admin',
      authVersion: 1,
    }).firestore();

    const msirAdmDb = testEnv.authenticatedContext('uid-adm-m1', {
      companyId: 'MSIR',
      employeeId: 'ADM_M1',
      role: 'admin',
      authVersion: 1,
    }).firestore();

    const mgrDb = testEnv.authenticatedContext('uid-mgr-n1', {
      companyId: 'NEWCO',
      employeeId: 'MGR_N1',
      role: 'manager',
      authVersion: 1,
    }).firestore();

    // Employees & Admins cannot write protected policy/counter/migration/break/assignment/overtime docs
    await assertFails(setDoc(doc(emp1Db, 'companies/NEWCO/settings/attendance_policy'), { fake: true }));
    await assertFails(setDoc(doc(admDb, 'companies/NEWCO/settings/attendance_policy/versions/APV_FAKE'), { fake: true }));
    await assertFails(setDoc(doc(admDb, 'companies/NEWCO/settings/attendance_policy/counters/2027-03-01'), { lastSeq: 99 }));
    await assertFails(setDoc(doc(emp1Db, 'companies/NEWCO/attendance/EMP_N1_2027-03-02/break_requests/idem-hack-9999'), { fake: true }));
    await assertFails(setDoc(doc(emp1Db, 'companies/NEWCO/employees/EMP_N1/shift_assignments/HACK'), { fake: true }));
    await assertFails(setDoc(doc(emp1Db, 'companies/NEWCO/overtime_requests/OT_HACK'), { fake: true }));

    // break_requests: EMP_N1 can read own, EMP_N2 cannot read EMP_N1's, OTHERCO Admin cannot read NEWCO's, NEWCO Admin can read
    await assertSucceeds(getDoc(doc(emp1Db, 'companies/NEWCO/attendance/EMP_N1_2027-03-02/break_requests/idem-key-1234')));
    await assertFails(getDoc(doc(emp2Db, 'companies/NEWCO/attendance/EMP_N1_2027-03-02/break_requests/idem-key-1234')));
    await assertFails(getDoc(doc(otherAdmDb, 'companies/NEWCO/attendance/EMP_N1_2027-03-02/break_requests/idem-key-1234')));
    await assertSucceeds(getDoc(doc(admDb, 'companies/NEWCO/attendance/EMP_N1_2027-03-02/break_requests/idem-key-1234')));

    // overtime_requests: Admin, Self, Assigned Manager allowed; Unrelated Employee & Cross-tenant denied
    await assertSucceeds(getDoc(doc(emp1Db, 'companies/NEWCO/overtime_requests/OT_N1_2027-03-02')));
    await assertSucceeds(getDoc(doc(mgrDb, 'companies/NEWCO/overtime_requests/OT_N1_2027-03-02')));
    await assertSucceeds(getDoc(doc(admDb, 'companies/NEWCO/overtime_requests/OT_N1_2027-03-02')));
    await assertFails(getDoc(doc(emp2Db, 'companies/NEWCO/overtime_requests/OT_N1_2027-03-02')));
    await assertFails(getDoc(doc(otherAdmDb, 'companies/NEWCO/overtime_requests/OT_N1_2027-03-02')));

    // counters & attendance_migrations: own Admin read allowed, cross-tenant & Employee read denied
    await assertSucceeds(getDoc(doc(admDb, 'companies/NEWCO/settings/attendance_policy/counters/2027-03-01')));
    await assertFails(getDoc(doc(emp1Db, 'companies/NEWCO/settings/attendance_policy/counters/2027-03-01')));
    await assertSucceeds(getDoc(doc(msirAdmDb, 'companies/MSIR/attendance_migrations/state')));
    await assertFails(getDoc(doc(admDb, 'companies/MSIR/attendance_migrations/state')));
    await assertFails(getDoc(doc(emp1Db, 'companies/NEWCO/attendance_migrations/state')));
  } finally {
    await testEnv.cleanup();
  }
});
