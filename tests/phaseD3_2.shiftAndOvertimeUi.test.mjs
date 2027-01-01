import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const {
  classifyAssignmentStatus,
  resolveEmployeeApplicableShifts,
  resolveShiftSelectionRequirement,
  resolveOvertimeControlState,
  selectLatestOvertimeRequestMap,
  resolveAttendanceCardStatus,
} = jiti('../src/utils/attendanceShiftHelpers.ts');
const { isLeaveActiveOnDate, resolveDailyAttendanceStatus } = jiti('../src/utils/attendanceStatusEngine.ts');
const { hydratePolicyDraftFromVersionOrLegacy } = jiti('../src/utils/attendancePolicyV2.ts');
const { groupAttendanceHistoryForDisplay } = jiti('../src/utils/employeeCalendarData.ts');
const employeesHandler = jiti('../api/admin/employees.ts').default;
const settingsHandler = jiti('../api/admin/settings.ts').default;
const punchHandler = jiti('../api/attendance/punch.ts').default;
const approvalsHandler = jiti('../api/approvals/action.ts').default;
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
    setHeader() {},
  };
}

test('Phase D.3.2 Unit: Shift assignment classification, explicit shift selection, and OT state resolution', () => {
  // 1. Assignment lifecycle classification
  assert.equal(classifyAssignmentStatus({ effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' }, '2026-12-29'), 'Active');
  assert.equal(classifyAssignmentStatus({ effectiveFrom: '2027-01-01', effectiveTo: null }, '2026-12-29'), 'Upcoming');
  assert.equal(classifyAssignmentStatus({ effectiveFrom: '2026-11-01', effectiveTo: '2026-11-30' }, '2026-12-29'), 'Expired');

  const shifts = [
    { shiftId: 'S1', code: 'S1', name: 'Morning', startTime: '09:00', endTime: '13:00' },
    { shiftId: 'S2', code: 'S2', name: 'Afternoon', startTime: '14:00', endTime: '18:00' },
  ];

  // 2. Multiple active assignments -> explicit selection required
  const multi = resolveEmployeeApplicableShifts({
    assignments: [
      { assignmentId: 'A1', shiftId: 'S1', effectiveFrom: '2026-12-01', effectiveTo: null, slotOrder: 1 },
      { assignmentId: 'A2', shiftId: 'S2', effectiveFrom: '2026-12-01', effectiveTo: null, slotOrder: 2 },
      { assignmentId: 'A3', shiftId: 'S2', effectiveFrom: '2026-10-01', effectiveTo: '2026-10-31', slotOrder: 3 },
    ],
    policyShifts: shifts,
    defaultShiftId: 'S1',
    allowMultipleShiftsPerDay: true,
    todayIso: '2026-12-29',
  });
  assert.equal(multi.shifts.length, 2);
  const multiSel = resolveShiftSelectionRequirement(multi.shifts);
  assert.equal(multiSel.requiresExplicitSelection, true);
  assert.equal(multiSel.autoSelectedShiftId, null);

  // 3. Single shift -> auto-selected
  const single = resolveEmployeeApplicableShifts({
    assignments: [{ assignmentId: 'A1', shiftId: 'S1', effectiveFrom: '2026-12-01', effectiveTo: null, slotOrder: 1 }],
    policyShifts: shifts,
    defaultShiftId: 'S1',
    allowMultipleShiftsPerDay: true,
    todayIso: '2026-12-29',
  });
  assert.equal(single.shifts.length, 1);
  const singleSel = resolveShiftSelectionRequirement(single.shifts);
  assert.equal(singleSel.requiresExplicitSelection, false);
  assert.equal(singleSel.autoSelectedShiftId, 'S1');

  // 4. OT state resolution: Pending on attendance without overtime_requests doc must stay requestable
  const reqState = resolveOvertimeControlState(
    { overtimeMinutes: 60, overtimeStatus: 'Pending' },
    null
  );
  assert.deepEqual(reqState, { kind: 'requestable', minutes: 60 });

  // Rollup row defers OT to individual shift details
  assert.deepEqual(
    resolveOvertimeControlState({ recordKind: 'multi_shift_rollup', overtimeMinutes: 60 }, null),
    { kind: 'rollup_deferred' }
  );

  // Rejected OT doc shows remarks
  assert.deepEqual(
    resolveOvertimeControlState(
      { overtimeMinutes: 60 },
      { status: 'Rejected', calculatedOvertimeMinutes: 60, remarks: 'Unapproved extra stay' }
    ),
    { kind: 'rejected', minutes: 60, remarks: 'Unapproved extra stay' }
  );

  // 5. UI wiring guards
  const ctxSrc = fs.readFileSync(new URL('../src/context/AttendanceContext.tsx', import.meta.url), 'utf8');
  assert.ok(!ctxSrc.includes('isPaidBreak: options?.isPaidBreak'), 'Client must not send isPaidBreak');
  assert.ok(ctxSrc.includes('listShiftAssignmentsApi'), 'AttendanceContext must load employee shift assignments');

  const cardSrc = fs.readFileSync(new URL('../src/components/attendance/AttendanceCard.tsx', import.meta.url), 'utf8');
  assert.ok(cardSrc.includes("breakMode === 'punch_tracked'"), 'Break controls must respect punch_tracked mode');
  assert.ok(cardSrc.includes('maxBreaksReached'), 'Break controls must respect maxBreaksPerShift');

  const adminSrc = fs.readFileSync(new URL('../src/pages/AdminApprovalsPage.tsx', import.meta.url), 'utf8');
  assert.ok(adminSrc.includes('Self-approval restricted'), 'AdminApprovalsPage must block self-approval in UI');

  const mgrSrc = fs.readFileSync(new URL('../src/pages/ManagerDashboardPage.tsx', import.meta.url), 'utf8');
  assert.ok(mgrSrc.includes('pendingTeamOvertimeCount'), 'ManagerDashboardPage must include pending OT in pending action count');
  assert.ok(mgrSrc.includes('teamOvertimeHistory'), 'ManagerDashboardPage must display team OT decision history');
});

test(
  'Phase D.3.2 Emulator: Shift assignments CRUD, multi-shift punch/break/OT isolation, self-approval & RBAC',
  { skip: !EMULATOR_READY },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const cid = `COMP_D32_${Date.now()}`;
    const otherCid = `COMP_D32_OTHER_${Date.now()}`;

    await Promise.all([
      db.doc(`companies/${cid}`).set({ companyId: cid, name: 'D3.2 Corp', status: 'Active' }),
      db.doc(`companies/${otherCid}`).set({ companyId: otherCid, name: 'Other Corp', status: 'Active' }),
    ]);

    const [adm, mgr, otherMgr, emp, superAdm] = await Promise.all([
      createToken(auth, `adm.${cid}@test.local`, { companyId: cid, employeeId: 'ADM_D32', role: 'admin', authVersion: 1 }),
      createToken(auth, `mgr.${cid}@test.local`, { companyId: cid, employeeId: 'MGR_D32', role: 'manager', authVersion: 1 }),
      createToken(auth, `omgr.${cid}@test.local`, { companyId: otherCid, employeeId: 'MGR_OTHER', role: 'manager', authVersion: 1 }),
      createToken(auth, `emp.${cid}@test.local`, { companyId: cid, employeeId: 'EMP_D32', role: 'employee', authVersion: 1 }),
      createToken(auth, `sa.${cid}@test.local`, { role: 'super_admin', authVersion: 1 }),
    ]);

    await Promise.all([
      db.doc(`companies/${cid}/employees/ADM_D32`).set({ employeeId: 'ADM_D32', companyId: cid, authUid: adm.uid, fullName: 'Admin D32', role: 'admin', status: 'Active', authVersion: 1 }),
      db.doc(`companies/${cid}/employees/MGR_D32`).set({ employeeId: 'MGR_D32', companyId: cid, authUid: mgr.uid, fullName: 'Manager D32', role: 'manager', status: 'Active', authVersion: 1 }),
      db.doc(`companies/${cid}/employees/EMP_D32`).set({ employeeId: 'EMP_D32', companyId: cid, authUid: emp.uid, fullName: 'Employee D32', role: 'employee', managerEmployeeId: 'MGR_D32', geofenceEnabled: false, status: 'Active', authVersion: 1 }),
      db.doc(`companies/${otherCid}/employees/MGR_OTHER`).set({ employeeId: 'MGR_OTHER', companyId: otherCid, authUid: otherMgr.uid, fullName: 'Other Mgr', role: 'manager', status: 'Active', authVersion: 1 }),
    ]);

    // 1. Publish v2.1 multi-shift policy (S1 punch_tracked break + OT, S2 none break)
    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const pubRes = createMockRes();
    await settingsHandler(
      createReq({
        method: 'POST',
        url: '/api/admin/settings?op=attendance-policy',
        token: adm.idToken,
        query: { op: 'attendance-policy' },
        body: {
          action: 'publish',
          expectedActiveVersionId: null,
          effectiveFrom: '2026-01-01',
          confirmRetroactive: true,
          changeReason: 'D3.2 multi-shift setup',
          timezone: 'Asia/Kolkata',
          allowMultipleShiftsPerDay: true,
          maxShiftsPerEmployeePerDay: 2,
          defaultShiftId: 'S1',
          weeklyOffDays: [0],
          holidays: [],
          absenceProcessingDelayMinutes: 30,
          autoCheckout: true,
          geofencePolicy: {
            geofenceRadiusMeters: 250,
            maxGpsAccuracyMeters: 250,
            enforceOfficeGeofence: false,
            allowRestrictedFieldWork: true,
            defaultAllowedLocationModes: ['Office', 'Work From Home'],
          },
          latePolicy: { countTowardsReporting: true },
          earlyDeparturePolicy: { enabled: false, mode: 'flag_only', toleranceMinutes: 15 },
          shifts: [
            {
              shiftId: 'S1', code: 'S1', name: 'Morning', startTime: '00:05', endTime: '04:05', isOvernight: false,
              maxShiftDurationMinutes: 600, gracePeriodMinutes: 60,
              workingHourThresholds: { enabled: false, fullDayMinMinutes: 240, halfDayMinMinutes: 120 },
              breakPolicy: { mode: 'punch_tracked', unpaidBreakMinutes: 30, minShiftMinutesForBreak: 0, maxBreaksPerShift: 2, requireLocationOnBreak: false },
              overtimePolicy: { enabled: true, minOvertimeMinutes: 15, roundingMinutes: 15, maxDailyOvertimeMinutes: 240, requiresApproval: true },
            },
            {
              shiftId: 'S2', code: 'S2', name: 'Afternoon', startTime: '14:00', endTime: '18:00', isOvernight: false,
              maxShiftDurationMinutes: 600, gracePeriodMinutes: 60,
              workingHourThresholds: { enabled: false, fullDayMinMinutes: 240, halfDayMinMinutes: 120 },
              breakPolicy: { mode: 'none', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: null, requireLocationOnBreak: false },
              overtimePolicy: { enabled: false, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: null, requiresApproval: true },
            },
          ],
        },
      }),
      pubRes
    );
    assert.equal(pubRes.statusCode, 200, JSON.stringify(pubRes.body));

    // 2. Shift assignments CRUD & RBAC
    const saAssign = createMockRes();
    await employeesHandler(createReq({ method: 'GET', token: superAdm.idToken, query: { op: 'shift-assignments', employeeId: 'EMP_D32' } }), saAssign);
    assert.equal(saAssign.statusCode, 403);

    const a1 = createMockRes();
    await employeesHandler(createReq({ method: 'POST', token: adm.idToken, query: { op: 'shift-assignments' }, body: { action: 'create', employeeId: 'EMP_D32', shiftId: 'S1', effectiveFrom: '2026-01-01', slotOrder: 1 } }), a1);
    assert.equal(a1.statusCode, 200, JSON.stringify(a1.body));

    const a2 = createMockRes();
    await employeesHandler(createReq({ method: 'POST', token: adm.idToken, query: { op: 'shift-assignments' }, body: { action: 'create', employeeId: 'EMP_D32', shiftId: 'S2', effectiveFrom: '2026-01-01', slotOrder: 2 } }), a2);
    assert.equal(a2.statusCode, 200, JSON.stringify(a2.body));

    const empList = createMockRes();
    await employeesHandler(createReq({ method: 'GET', token: emp.idToken, query: { op: 'shift-assignments', employeeId: 'EMP_D32' } }), empList);
    assert.equal(empList.statusCode, 200);
    assert.equal(empList.body.assignments.length, 2);

    // 3. Ambiguous check-in without shiftId rejected (400 AMBIGUOUS_SHIFT_SELECTION)
    const ambIn = createMockRes();
    await punchHandler(createReq({ method: 'POST', token: emp.idToken, body: { action: 'check-in', location: { latitude: 13.08, longitude: 80.27, accuracy: 15, locationType: 'Office' } } }), ambIn);
    assert.equal(ambIn.statusCode, 400);
    assert.equal(ambIn.body.code, 'AMBIGUOUS_SHIFT_SELECTION');

    // 4. Explicit check-in on S1 + punch_tracked break + check-out on S1
    const inS1 = createMockRes();
    await punchHandler(createReq({ method: 'POST', token: emp.idToken, body: { action: 'check-in', shiftId: 'S1', location: { latitude: 13.08, longitude: 80.27, accuracy: 15, locationType: 'Office' } } }), inS1);
    assert.equal(inS1.statusCode, 200, JSON.stringify(inS1.body));

    const brkStart = createMockRes();
    await punchHandler(createReq({ method: 'POST', token: emp.idToken, body: { action: 'break_start', shiftId: 'S1', idempotencyKey: 'D32_BRK_1' } }), brkStart);
    assert.equal(brkStart.statusCode, 200, JSON.stringify(brkStart.body));

    const brkEnd = createMockRes();
    await punchHandler(createReq({ method: 'POST', token: emp.idToken, body: { action: 'break_end', shiftId: 'S1', idempotencyKey: 'D32_BRK_2' } }), brkEnd);
    assert.equal(brkEnd.statusCode, 200, JSON.stringify(brkEnd.body));

    const outS1 = createMockRes();
    await punchHandler(createReq({ method: 'POST', token: emp.idToken, body: { action: 'check-out', shiftId: 'S1', location: { latitude: 13.08, longitude: 80.27, accuracy: 15, locationType: 'Office' } } }), outS1);
    assert.equal(outS1.statusCode, 200, JSON.stringify(outS1.body));

    // 5. Explicit check-in on S2 creates a separate record (and break_start on S2 rejected since mode === 'none')
    const inS2 = createMockRes();
    await punchHandler(createReq({ method: 'POST', token: emp.idToken, body: { action: 'check-in', shiftId: 'S2', location: { latitude: 13.08, longitude: 80.27, accuracy: 15, locationType: 'Office' } } }), inS2);
    assert.equal(inS2.statusCode, 200, JSON.stringify(inS2.body));
    assert.notEqual(inS1.body.record.id, inS2.body.record.id);

    const brkS2 = createMockRes();
    await punchHandler(createReq({ method: 'POST', token: emp.idToken, body: { action: 'break_start', shiftId: 'S2', idempotencyKey: 'D32_BRK_S2' } }), brkS2);
    assert.equal(brkS2.statusCode, 400);

    // 6. Overtime submission on individual shift S1 & manager review
    await db.doc(`companies/${cid}/attendance/${inS1.body.record.id}`).update({
      netWorkedMinutes: 300,
      calculatedOvertimeMinutes: 60,
      overtimeMinutes: 60,
      overtimeStatus: 'Pending',
    });
    const otSub = createMockRes();
    await approvalsHandler(createReq({ method: 'POST', token: emp.idToken, body: { action: 'submit_overtime', date: todayStr, shiftId: 'S1', reason: 'Release support' } }), otSub);
    assert.equal(otSub.statusCode, 200, JSON.stringify(otSub.body));

    // Duplicate OT submission blocked (409)
    const otDup = createMockRes();
    await approvalsHandler(createReq({ method: 'POST', token: emp.idToken, body: { action: 'submit_overtime', date: todayStr, shiftId: 'S1', reason: 'Duplicate' } }), otDup);
    assert.equal(otDup.statusCode, 409);

    // Cross-tenant manager rejected (404: scoped to otherCid, never leaks cid existence)
    const otCross = createMockRes();
    await approvalsHandler(createReq({ method: 'POST', token: otherMgr.idToken, body: { action: 'review_overtime', requestId: otSub.body.request.id, decision: 'Approved' } }), otCross);
    assert.equal(otCross.statusCode, 404);

    // Assigned manager approves (200)
    const otApp = createMockRes();
    await approvalsHandler(createReq({ method: 'POST', token: mgr.idToken, body: { action: 'review_overtime', requestId: otSub.body.request.id, decision: 'Approved' } }), otApp);
    assert.equal(otApp.statusCode, 200);

    // 7. Low-3: Case-insensitive managerEmployeeId comparison on GET shift-assignments
    await db.doc(`companies/${cid}/employees/EMP_D32`).update({ managerEmployeeId: ' mgr_d32 ' });
    const mgrGetCase = createMockRes();
    await employeesHandler(
      createReq({
        method: 'GET',
        token: mgr.idToken,
        query: { op: 'shift-assignments', employeeId: 'EMP_D32' },
      }),
      mgrGetCase
    );
    assert.equal(mgrGetCase.statusCode, 200, JSON.stringify(mgrGetCase.body));
    assert.ok(Array.isArray(mgrGetCase.body.assignments) && mgrGetCase.body.assignments.length >= 2);
  }
);

test('D.3.3 Remediation: selectLatestOvertimeRequestMap deterministic newest-first and scoped date fallback', () => {
  const olderRejected = {
    id: 'OT_1',
    employeeId: 'EMP_1',
    date: '2026-12-03',
    shiftId: 'S1',
    status: 'Rejected',
    createdAt: '2026-12-03T10:00:00Z',
    updatedAt: '2026-12-03T11:00:00Z',
  };
  const newerResubmitted = {
    id: 'OT_2',
    employeeId: 'EMP_1',
    date: '2026-12-03',
    shiftId: 'S1',
    status: 'Pending',
    createdAt: '2026-12-03T12:00:00Z',
    updatedAt: '2026-12-03T12:00:00Z',
  };
  const shift2Approved = {
    id: 'OT_3',
    employeeId: 'EMP_1',
    date: '2026-12-03',
    shiftId: 'S2',
    status: 'Approved',
    createdAt: '2026-12-03T13:00:00Z',
    updatedAt: '2026-12-03T13:00:00Z',
  };

  // Order 1: older first, newer second -> newer must win
  const mapA = selectLatestOvertimeRequestMap([olderRejected, newerResubmitted, shift2Approved], 'emp_1');
  assert.equal(mapA.get('2026-12-03__S1')?.id, 'OT_2');
  assert.equal(mapA.get('2026-12-03__S2')?.id, 'OT_3');
  // Unscoped date fallback must NOT be populated by shift-scoped requests
  assert.equal(mapA.get('2026-12-03'), undefined);

  // Order 2: reversed input -> still deterministic
  const mapB = selectLatestOvertimeRequestMap([shift2Approved, newerResubmitted, olderRejected], 'emp_1');
  assert.equal(mapB.get('2026-12-03__S1')?.id, 'OT_2');
  assert.equal(mapB.get('2026-12-03'), undefined);

  // Unscoped legacy OT request populates date fallback
  const legacyOt = {
    id: 'OT_LEGACY',
    employeeId: 'EMP_1',
    date: '2026-12-04',
    status: 'Pending',
    createdAt: '2026-12-04T10:00:00Z',
  };
  const mapC = selectLatestOvertimeRequestMap([legacyOt], 'emp_1');
  assert.equal(mapC.get('2026-12-04')?.id, 'OT_LEGACY');
  assert.equal(mapC.get('2026-12-04__')?.id, 'OT_LEGACY');
});

test('D.3.3 Remediation: AttendanceCalendar leave filtering, RegularizationModal date, Manager OT breakdown & shift-switch error clearing', () => {
  // Medium-1: AttendanceHistoryPage uses company timezone date, no hardcoded 2026-09-18
  const historySrc = fs.readFileSync(new URL('../src/pages/AttendanceHistoryPage.tsx', import.meta.url), 'utf8');
  assert.ok(!historySrc.includes('defaultDate="2026-09-18"'), 'Hardcoded 2026-09-18 must be removed');
  assert.ok(
    historySrc.includes('defaultDate={getCompanyDateString(attendanceCalendarPolicy?.timezone)}'),
    'RegularizationModal must use company timezone date'
  );

  // Medium-3: AttendanceCalendar uses isLeaveActiveOnDate (respects partial reversal / non-contiguous approvedDates)
  const calSrc = fs.readFileSync(new URL('../src/components/attendance/AttendanceCalendar.tsx', import.meta.url), 'utf8');
  assert.ok(calSrc.includes('isLeaveActiveOnDate(l, formattedDate)'));
  const partiallyReversedLeave = {
    status: 'Approved',
    fromDate: '2026-12-01',
    toDate: '2026-12-03',
    approvedDates: ['2026-12-01', '2026-12-03'], // 2026-12-02 was cancelled/reversed
  };
  assert.equal(isLeaveActiveOnDate(partiallyReversedLeave, '2026-12-01'), true);
  assert.equal(isLeaveActiveOnDate(partiallyReversedLeave, '2026-12-02'), false);
  assert.equal(isLeaveActiveOnDate(partiallyReversedLeave, '2026-12-03'), true);

  // UX-1: ManagerDashboardPage pendingBreakdownText includes pendingTeamOvertimeCount
  const mgrSrc = fs.readFileSync(new URL('../src/pages/ManagerDashboardPage.tsx', import.meta.url), 'utf8');
  assert.ok(mgrSrc.includes('if (pendingTeamOvertimeCount > 0) parts.push(`${pendingTeamOvertimeCount} OT`)'));

  // UX-2: AttendanceContext clears stale locationError when selectedShiftId changes
  const ctxSrc = fs.readFileSync(new URL('../src/context/AttendanceContext.tsx', import.meta.url), 'utf8');
  assert.ok(ctxSrc.includes('setLocationError(null);') && ctxSrc.includes('[selectedShiftId]'));

  // Low-1: attendancePolicyV2 defaults defaultAllowedLocationModes to ['Office'] while preserving legacy modes
  const draftDefault = hydratePolicyDraftFromVersionOrLegacy(null, {});
  assert.deepEqual(draftDefault.geofencePolicy.defaultAllowedLocationModes, ['Office']);
  const draftLegacy = hydratePolicyDraftFromVersionOrLegacy(null, { defaultAllowedLocationModes: ['Office', 'WFH'] });
  assert.deepEqual(draftLegacy.geofencePolicy.defaultAllowedLocationModes, ['Office', 'WFH']);

  // Low-2: unused isPaidBreak removed from punchAttendanceApi and executeBreakPunch signature
  const authApiSrc = fs.readFileSync(new URL('../src/services/authApi.ts', import.meta.url), 'utf8');
  const breakEngineSrc = fs.readFileSync(new URL('../api/attendance/_breakAndShiftEngine.ts', import.meta.url), 'utf8');
  assert.ok(!authApiSrc.includes('isPaidBreak'), 'authApi.ts should not expose unused isPaidBreak');
  assert.ok(!breakEngineSrc.includes('isPaidBreak?: boolean'), '_breakAndShiftEngine.ts should not accept unused isPaidBreak');

  // Low-4: groupAttendanceHistoryForDisplay attaches gross/break/OT onto existing multi_shift_rollup without double counting
  const grouped = groupAttendanceHistoryForDisplay([
    {
      id: 'EMP_1_2026-12-03_ROLLUP',
      employeeId: 'EMP_1',
      date: '2026-12-03',
      recordKind: 'multi_shift_rollup',
      status: 'Present',
      workingMinutes: 0,
      workingHours: '0h 0m',
    },
    {
      id: 'EMP_1_2026-12-03_S1',
      employeeId: 'EMP_1',
      date: '2026-12-03',
      shiftId: 'S1',
      recordKind: 'shift',
      status: 'Present',
      grossWorkedMinutes: 270,
      netWorkedMinutes: 240,
      deductedBreakMinutes: 30,
      overtimeStatus: 'Approved',
      approvedOvertimeMinutes: 15,
      workingMinutes: 240,
    },
    {
      id: 'EMP_1_2026-12-03_S2',
      employeeId: 'EMP_1',
      date: '2026-12-03',
      shiftId: 'S2',
      recordKind: 'shift',
      status: 'Present',
      grossWorkedMinutes: 300,
      netWorkedMinutes: 280,
      deductedBreakMinutes: 20,
      overtimeStatus: 'Approved',
      approvedOvertimeMinutes: 30,
      workingMinutes: 280,
    },
  ]);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].grossWorkedMinutes, 570);
  assert.equal(grouped[0].netWorkedMinutes, 520);
  assert.equal(grouped[0].deductedBreakMinutes, 50);
  assert.equal(grouped[0].approvedOvertimeMinutes, 45);
  assert.equal(grouped[0].workingHours, '8h 40m');
  assert.equal(grouped[0].breakDuration, '50m');
  assert.equal(grouped[0].shiftDetails?.length, 2);
});

test('AttendanceCard status logic: all 4 states, !isCheckedIn precedence, zero-minute & min-hours boundaries', () => {
  // 1. Not Marked (!isCheckedIn always wins, even if record is Absent or isCheckedOut is stale)
  assert.deepEqual(
    resolveAttendanceCardStatus({ isCheckedIn: false, isCheckedOut: false, todayRecordStatus: undefined }),
    { label: 'Not Marked', tone: 'warning', isBelowMinHoursAbsent: false }
  );
  assert.deepEqual(
    resolveAttendanceCardStatus({ isCheckedIn: false, isCheckedOut: false, todayRecordStatus: 'Absent' }),
    { label: 'Not Marked', tone: 'warning', isBelowMinHoursAbsent: false }
  );
  assert.deepEqual(
    resolveAttendanceCardStatus({ isCheckedIn: false, isCheckedOut: true, todayRecordStatus: 'Absent' }),
    { label: 'Not Marked', tone: 'warning', isBelowMinHoursAbsent: false }
  );

  // 2. Checked In (isCheckedIn && !isCheckedOut)
  assert.deepEqual(
    resolveAttendanceCardStatus({ isCheckedIn: true, isCheckedOut: false, todayRecordStatus: 'Present' }),
    { label: 'Checked In', tone: 'info', isBelowMinHoursAbsent: false }
  );
  assert.deepEqual(
    resolveAttendanceCardStatus({ isCheckedIn: true, isCheckedOut: false, todayRecordStatus: 'Absent' }),
    { label: 'Checked In', tone: 'info', isBelowMinHoursAbsent: false }
  );

  // 3. Shift Completed (isCheckedIn && isCheckedOut && status !== 'Absent')
  assert.deepEqual(
    resolveAttendanceCardStatus({ isCheckedIn: true, isCheckedOut: true, todayRecordStatus: 'Present' }),
    { label: 'Shift Completed', tone: 'success', isBelowMinHoursAbsent: false }
  );
  assert.deepEqual(
    resolveAttendanceCardStatus({ isCheckedIn: true, isCheckedOut: true, todayRecordStatus: 'Half Day' }),
    { label: 'Shift Completed', tone: 'success', isBelowMinHoursAbsent: false }
  );

  // 4. Absent (Below Min Hours) (isCheckedIn && isCheckedOut && status === 'Absent')
  assert.deepEqual(
    resolveAttendanceCardStatus({ isCheckedIn: true, isCheckedOut: true, todayRecordStatus: 'Absent' }),
    { label: 'Absent (Below Min Hours)', tone: 'danger', isBelowMinHoursAbsent: true }
  );

  // 5. End-to-end boundary verification with resolveDailyAttendanceStatus (halfDayMin=240, fullDayMin=480)
  const policyWithThresholds = {
    holidays: [],
    weeklyOffDays: [0],
    shiftStart: '09:00',
    shiftEnd: '17:30',
    gracePeriodMinutes: 10,
    workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
  };
  const evalBoundary = (checkIn, checkOut, workingMinutes, thresholdsEnabled = true) => {
    const resolved = resolveDailyAttendanceStatus({
      employee: { employeeId: 'EMP_B', joiningDate: '2025-01-01' },
      dateStr: '2026-12-29',
      nowIst: { dateStr: '2026-12-29', minutesSinceMidnight: 18 * 60 },
      policy: {
        ...policyWithThresholds,
        workingHourThresholds: { ...policyWithThresholds.workingHourThresholds, enabled: thresholdsEnabled },
      },
      attendanceRecord: {
        employeeId: 'EMP_B',
        date: '2026-12-29',
        checkIn,
        checkOut,
        workingMinutes,
        status: 'Present',
      },
    });
    return {
      engineStatus: resolved.status,
      card: resolveAttendanceCardStatus({
        isCheckedIn: true,
        isCheckedOut: true,
        todayRecordStatus: resolved.status,
      }),
    };
  };

  // 0 minutes worked with thresholds enabled -> Absent -> Absent (Below Min Hours) (danger)
  const zeroMin = evalBoundary('09:00 AM', '09:00 AM', 0, true);
  assert.equal(zeroMin.engineStatus, 'Absent');
  assert.equal(zeroMin.card.label, 'Absent (Below Min Hours)');
  assert.equal(zeroMin.card.tone, 'danger');

  // 239 minutes (1 min below halfDayMinMinutes) -> Absent -> Absent (Below Min Hours) (danger)
  const belowHalf = evalBoundary('09:00 AM', '12:59 PM', 239, true);
  assert.equal(belowHalf.engineStatus, 'Absent');
  assert.equal(belowHalf.card.label, 'Absent (Below Min Hours)');
  assert.equal(belowHalf.card.tone, 'danger');

  // 240 minutes (exact halfDayMinMinutes boundary) -> Half Day -> Shift Completed (success)
  const exactHalf = evalBoundary('09:00 AM', '01:00 PM', 240, true);
  assert.equal(exactHalf.engineStatus, 'Half Day');
  assert.equal(exactHalf.card.label, 'Shift Completed');
  assert.equal(exactHalf.card.tone, 'success');

  // 479 minutes (1 min below fullDayMinMinutes) -> Half Day -> Shift Completed (success)
  const belowFull = evalBoundary('09:00 AM', '04:59 PM', 479, true);
  assert.equal(belowFull.engineStatus, 'Half Day');
  assert.equal(belowFull.card.label, 'Shift Completed');
  assert.equal(belowFull.card.tone, 'success');

  // 480 minutes (exact fullDayMinMinutes boundary) -> Present -> Shift Completed (success)
  const exactFull = evalBoundary('09:00 AM', '05:00 PM', 480, true);
  assert.equal(exactFull.engineStatus, 'Present');
  assert.equal(exactFull.card.label, 'Shift Completed');
  assert.equal(exactFull.card.tone, 'success');

  // 0 minutes with workingHourThresholds disabled -> Present -> Shift Completed (success)
  const disabledThresholds = evalBoundary('09:00 AM', '09:00 AM', 0, false);
  assert.equal(disabledThresholds.engineStatus, 'Present');
  assert.equal(disabledThresholds.card.label, 'Shift Completed');
  assert.equal(disabledThresholds.card.tone, 'success');

  // 6. AttendanceCard.tsx uses resolveAttendanceCardStatus and renders danger dot/pill/heading for isZeroMinuteAbsent
  const cardSrc = fs.readFileSync(new URL('../src/components/attendance/AttendanceCard.tsx', import.meta.url), 'utf8');
  assert.ok(cardSrc.includes('resolveAttendanceCardStatus('), 'AttendanceCard must use resolveAttendanceCardStatus');
  assert.ok(!/\bStatusTone\b/.test(cardSrc), 'Unused StatusTone import must be removed from AttendanceCard');
  assert.ok(cardSrc.includes("currentStatusTone === 'danger'"), 'Hero status dot must map danger tone to red');
  assert.ok(cardSrc.includes(') : isZeroMinuteAbsent ? ('), 'Completion pill must reflect Absent (Below Min Hours)');
  assert.ok(
    cardSrc.includes("? 'Shift marked Absent (Below Min Hours)'"),
    'Hero heading must reflect Absent (Below Min Hours) instead of Today’s shift is complete'
  );

  // 7. Synthetic multi-shift rollup fallback (no persisted multi_shift_rollup doc) sums grossWorkedMinutes without double-counting
  const synthGrouped = groupAttendanceHistoryForDisplay([
    {
      id: 'EMP_2_2026-12-04_S1',
      employeeId: 'EMP_2',
      date: '2026-12-04',
      shiftId: 'S1',
      recordKind: 'shift',
      status: 'Present',
      checkIn: '08:00 AM',
      checkOut: '12:30 PM',
      grossWorkedMinutes: 270,
      netWorkedMinutes: 240,
      deductedBreakMinutes: 30,
      overtimeStatus: 'Approved',
      approvedOvertimeMinutes: 10,
      workingMinutes: 240,
    },
    {
      id: 'EMP_2_2026-12-04_S2',
      employeeId: 'EMP_2',
      date: '2026-12-04',
      shiftId: 'S2',
      recordKind: 'shift',
      status: 'Present',
      checkIn: '02:00 PM',
      checkOut: '07:00 PM',
      grossWorkedMinutes: 300,
      netWorkedMinutes: 280,
      deductedBreakMinutes: 20,
      overtimeStatus: 'Approved',
      approvedOvertimeMinutes: 25,
      workingMinutes: 280,
    },
  ]);
  assert.equal(synthGrouped.length, 1);
  assert.equal(synthGrouped[0].recordKind, 'multi_shift_rollup');
  assert.equal(synthGrouped[0].grossWorkedMinutes, 570);
  assert.equal(synthGrouped[0].netWorkedMinutes, 520);
  assert.equal(synthGrouped[0].deductedBreakMinutes, 50);
  assert.equal(synthGrouped[0].approvedOvertimeMinutes, 35);
  assert.equal(synthGrouped[0].shiftDetails?.length, 2);
});

test('Phase 2 DEF-1 Unit: RegularizationModal, AttendanceContext & authApi support shiftId for multi-shift regularization', () => {
  const authApiSrc = fs.readFileSync(new URL('../src/services/authApi.ts', import.meta.url), 'utf8');
  assert.ok(
    authApiSrc.includes('submitRegularizationApi') && authApiSrc.includes('shiftId?: string;'),
    'submitRegularizationApi must accept optional shiftId'
  );

  const ctxSrc = fs.readFileSync(new URL('../src/context/AttendanceContext.tsx', import.meta.url), 'utf8');
  assert.ok(
    ctxSrc.includes('if (reqShiftId && r.shiftId)') && ctxSrc.includes('...(reqShiftId ? { shiftId: reqShiftId } : {})'),
    'AttendanceContext.applyRegularization must scope duplicate checks by shiftId and forward shiftId'
  );

  const modalSrc = fs.readFileSync(new URL('../src/components/attendance/RegularizationModal.tsx', import.meta.url), 'utf8');
  assert.ok(modalSrc.includes('resolveEmployeeApplicableShifts('), 'RegularizationModal must resolve applicable shifts');
  assert.ok(modalSrc.includes('id="reg-shift-select"'), 'RegularizationModal must render shift selector when multiple shifts apply');
  assert.ok(modalSrc.includes('disabled={isSubmitting || shiftSelectionMissing}'), 'Submit must be disabled until shift is selected');
  assert.ok(modalSrc.includes("r.recordKind !== 'multi_shift_rollup'"), 'Existing record lookup must exclude multi_shift_rollup');
  assert.ok(modalSrc.includes('...(selectedShiftId ? { shiftId: selectedShiftId } : {})'), 'RegularizationModal must forward selectedShiftId');
});

test(
  'Phase 2 DEF-1 Emulator: Multi-shift S1 & S2 regularization, duplicate guard, 400 missing/invalid shiftId, single-shift & self-approval block',
  { skip: !EMULATOR_READY },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const cid = `COMP_DEF1_${Date.now()}`;
    const [adm, mgr, empMulti, empSingle] = await Promise.all([
      createToken(auth, `adm.${cid}@test.local`, { companyId: cid, employeeId: 'EMP_ADM_DEF1', role: 'admin', authVersion: 1 }),
      createToken(auth, `mgr.${cid}@test.local`, { companyId: cid, employeeId: 'EMP_MGR_DEF1', role: 'manager', authVersion: 1 }),
      createToken(auth, `empm.${cid}@test.local`, { companyId: cid, employeeId: 'EMP_MULTI_DEF1', role: 'employee', authVersion: 1 }),
      createToken(auth, `emps.${cid}@test.local`, { companyId: cid, employeeId: 'EMP_SINGLE_DEF1', role: 'employee', authVersion: 1 }),
    ]);

    await Promise.all([
      db.doc(`companies/${cid}`).set({ companyId: cid, name: 'DEF1 Corp', status: 'active' }),
      db.doc(`companies/${cid}/employees/EMP_ADM_DEF1`).set({ employeeId: 'EMP_ADM_DEF1', companyId: cid, authUid: adm.uid, fullName: 'Admin DEF1', role: 'admin', status: 'Active', authVersion: 1 }),
      db.doc(`companies/${cid}/employees/EMP_MGR_DEF1`).set({ employeeId: 'EMP_MGR_DEF1', companyId: cid, authUid: mgr.uid, fullName: 'Mgr DEF1', role: 'manager', status: 'Active', authVersion: 1 }),
      db.doc(`companies/${cid}/employees/EMP_MULTI_DEF1`).set({ employeeId: 'EMP_MULTI_DEF1', companyId: cid, authUid: empMulti.uid, fullName: 'Multi DEF1', role: 'employee', managerEmployeeId: 'EMP_MGR_DEF1', joiningDate: '2026-01-01', status: 'Active', authVersion: 1 }),
      db.doc(`companies/${cid}/employees/EMP_SINGLE_DEF1`).set({ employeeId: 'EMP_SINGLE_DEF1', companyId: cid, authUid: empSingle.uid, fullName: 'Single DEF1', role: 'employee', managerEmployeeId: 'EMP_MGR_DEF1', joiningDate: '2026-01-01', status: 'Active', authVersion: 1 }),
      db.doc(`companies/${cid}/employees/EMP_MULTI_DEF1/shift_assignments/ASG1`).set({ assignmentId: 'ASG1', companyId: cid, employeeId: 'EMP_MULTI_DEF1', shiftId: 'S1', effectiveFrom: '2026-01-01', effectiveTo: null, effectiveToSortKey: '9999-12-31', slotOrder: 1 }),
      db.doc(`companies/${cid}/employees/EMP_MULTI_DEF1/shift_assignments/ASG2`).set({ assignmentId: 'ASG2', companyId: cid, employeeId: 'EMP_MULTI_DEF1', shiftId: 'S2', effectiveFrom: '2026-01-01', effectiveTo: null, effectiveToSortKey: '9999-12-31', slotOrder: 2 }),
    ]);

    const pubDef1 = createMockRes();
    await settingsHandler(
      createReq({
        method: 'POST',
        url: '/api/admin/settings?op=attendance-policy',
        token: adm.idToken,
        query: { op: 'attendance-policy' },
        body: {
          action: 'publish',
          expectedActiveVersionId: null,
          effectiveFrom: '2026-01-01',
          confirmRetroactive: true,
          changeReason: 'DEF-1 multi-shift setup',
          timezone: 'Asia/Kolkata',
          attendanceGoLiveDate: '2026-01-01',
          allowMultipleShiftsPerDay: true,
          maxShiftsPerEmployeePerDay: 2,
          defaultShiftId: 'S1',
          weeklyOffDays: [0],
          holidays: [],
          absenceProcessingDelayMinutes: 30,
          autoCheckout: true,
          geofencePolicy: {
            geofenceRadiusMeters: 250,
            maxGpsAccuracyMeters: 250,
            enforceOfficeGeofence: false,
            allowRestrictedFieldWork: true,
            defaultAllowedLocationModes: ['Office'],
          },
          latePolicy: { countTowardsReporting: true },
          earlyDeparturePolicy: { enabled: false, mode: 'flag_only', toleranceMinutes: 15 },
          shifts: [
            { shiftId: 'S1', code: 'S1', name: 'Morning', startTime: '09:00', endTime: '13:00', isOvernight: false, maxShiftDurationMinutes: 480, gracePeriodMinutes: 10 },
            { shiftId: 'S2', code: 'S2', name: 'Afternoon', startTime: '14:00', endTime: '18:00', isOvernight: false, maxShiftDurationMinutes: 480, gracePeriodMinutes: 10 },
          ],
        },
      }),
      pubDef1
    );
    assert.equal(pubDef1.statusCode, 200, JSON.stringify(pubDef1.body));

    const regDate = '2026-12-10';

    // 1. Missing shiftId on multi-shift date -> HTTP 400
    const missingRes = createMockRes();
    await approvalsHandler(
      createReq({ method: 'POST', token: empMulti.idToken, body: { action: 'submit_regularization', date: regDate, punchType: 'Both (Full Day)', requestedCheckIn: '09:00 AM', requestedCheckOut: '01:00 PM', category: 'Forgot Punch', reason: 'Missing shift test' } }),
      missingRes
    );
    assert.equal(missingRes.statusCode, 400);

    // 2. Invalid shiftId -> HTTP 400
    const invalidRes = createMockRes();
    await approvalsHandler(
      createReq({ method: 'POST', token: empMulti.idToken, body: { action: 'submit_regularization', date: regDate, shiftId: 'S_BAD', punchType: 'Both (Full Day)', requestedCheckIn: '09:00 AM', requestedCheckOut: '01:00 PM', category: 'Forgot Punch', reason: 'Invalid shift test' } }),
      invalidRes
    );
    assert.equal(invalidRes.statusCode, 400);

    // 3. Submit S1 regularization -> 200
    const s1Res = createMockRes();
    await approvalsHandler(
      createReq({ method: 'POST', token: empMulti.idToken, body: { action: 'submit_regularization', date: regDate, shiftId: 'S1', punchType: 'Both (Full Day)', requestedCheckIn: '09:00 AM', requestedCheckOut: '01:00 PM', category: 'Forgot Punch', reason: 'S1 missed punch' } }),
      s1Res
    );
    assert.equal(s1Res.statusCode, 200, JSON.stringify(s1Res.body));
    assert.equal(s1Res.body.request.shiftId, 'S1');

    // 4. Submit S2 regularization on SAME date -> 200
    const s2Res = createMockRes();
    await approvalsHandler(
      createReq({ method: 'POST', token: empMulti.idToken, body: { action: 'submit_regularization', date: regDate, shiftId: 'S2', punchType: 'Both (Full Day)', requestedCheckIn: '02:00 PM', requestedCheckOut: '06:00 PM', category: 'Forgot Punch', reason: 'S2 missed punch' } }),
      s2Res
    );
    assert.equal(s2Res.statusCode, 200, JSON.stringify(s2Res.body));
    assert.equal(s2Res.body.request.shiftId, 'S2');

    // 5. Duplicate S1 on same date -> 409
    const dupS1 = createMockRes();
    await approvalsHandler(
      createReq({ method: 'POST', token: empMulti.idToken, body: { action: 'submit_regularization', date: regDate, shiftId: 'S1', punchType: 'Both (Full Day)', requestedCheckIn: '09:00 AM', requestedCheckOut: '01:00 PM', category: 'Forgot Punch', reason: 'Duplicate S1' } }),
      dupS1
    );
    assert.equal(dupS1.statusCode, 409);

    // 6. Single-shift employee workflow unchanged (no shiftId needed -> 200)
    const singleRes = createMockRes();
    await approvalsHandler(
      createReq({ method: 'POST', token: empSingle.idToken, body: { action: 'submit_regularization', date: regDate, punchType: 'Both (Full Day)', requestedCheckIn: '09:00 AM', requestedCheckOut: '01:00 PM', category: 'Forgot Punch', reason: 'Single shift missed' } }),
      singleRes
    );
    assert.equal(singleRes.statusCode, 200, JSON.stringify(singleRes.body));

    // 7. Self-approval blocked (403) & Manager approval of S1 succeeds (200)
    const selfApp = createMockRes();
    await approvalsHandler(
      createReq({ method: 'POST', token: empMulti.idToken, body: { action: 'review_regularization', entity: 'regularization', requestId: s1Res.body.request.id, decision: 'Approved' } }),
      selfApp
    );
    assert.equal(selfApp.statusCode, 403);

    const mgrApp = createMockRes();
    await approvalsHandler(
      createReq({ method: 'POST', token: mgr.idToken, body: { action: 'review_regularization', entity: 'regularization', requestId: s1Res.body.request.id, decision: 'Approved' } }),
      mgrApp
    );
    assert.equal(mgrApp.statusCode, 200, JSON.stringify(mgrApp.body));
  }
);

test('Phase 3 DEF-3: LocationMarkingModal is tenant-neutral, uses tenant geofence coords only, and preserves LocationType security', () => {
  const modalPath = new URL('../src/components/attendance/LocationMarkingModal.tsx', import.meta.url);
  const modalSrc = fs.readFileSync(modalPath, 'utf8');

  // 1. Zero hardcoded MSIR / client / calibration / city strings
  const forbidden = [
    /MSIR/i,
    /Science\s*&\s*Industrial/i,
    /Hyundai/i,
    /Ashok\s*Leyland/i,
    /TVS/i,
    /Calibration/i,
    /HQ Center/i,
    /Chennai/i,
    /Hosur/i,
    /OFFICE_GEOFENCE/,
  ];
  for (const rx of forbidden) {
    assert.ok(!rx.test(modalSrc), `LocationMarkingModal.tsx must not contain ${rx}`);
  }

  // 2. Preserves LocationType values and field-category lock
  for (const lt of ['Office', 'Client On-Site', 'Field Work', 'Work From Home']) {
    assert.ok(modalSrc.includes(`'${lt}'`), `LocationMarkingModal must preserve LocationType '${lt}'`);
  }
  assert.ok(modalSrc.includes('!canUseFieldCategories'), 'Field-category authorization lock must be preserved');

  // 3. Test resolveTenantOfficeLabel hierarchy and previewTenantGeofence
  const { resolveTenantOfficeLabel, previewTenantGeofence } = jiti('../src/utils/geofence.ts');

  // Hierarchy: assignedGeofence > officeAddress > workLocation > companyName + ' Office' > 'Primary Office'
  assert.equal(
    resolveTenantOfficeLabel({
      assignedGeofence: 'Acme Campus Gate A',
      officeAddress: '100 Tech Park',
      workLocation: 'Bangalore Hub',
      companyName: 'Acme Corp',
    }),
    'Acme Campus Gate A'
  );
  assert.equal(
    resolveTenantOfficeLabel({
      officeAddress: '100 Tech Park',
      workLocation: 'Bangalore Hub',
      companyName: 'Acme Corp',
    }),
    '100 Tech Park'
  );
  assert.equal(
    resolveTenantOfficeLabel({
      workLocation: 'Bangalore Hub',
      companyName: 'Acme Corp',
    }),
    'Bangalore Hub'
  );
  assert.equal(
    resolveTenantOfficeLabel({ companyName: 'Acme Corp' }),
    'Acme Corp Office'
  );
  // MSIR branding loaded via tenant configuration (not hardcoded)
  assert.equal(
    resolveTenantOfficeLabel({ companyName: 'MSIR' }),
    'MSIR Office'
  );
  // Empty configuration fallback
  assert.equal(resolveTenantOfficeLabel({}), 'Primary Office');

  // 4. Tenant-specific geofence preview: never falls back to MSIR default coordinates
  const noCoords = previewTenantGeofence({
    lat: 12.9516,
    lng: 80.1410,
    geofencePolicy: { enforceOfficeGeofence: true, geofenceRadiusMeters: 250 },
  });
  assert.equal(noCoords.hasConfiguredOfficeCoords, false);
  assert.equal(noCoords.distance, null);
  assert.equal(noCoords.isWithin, false);

  const tenantCoordsIn = previewTenantGeofence({
    lat: 37.7749,
    lng: -122.4194,
    geofencePolicy: {
      officeLatitude: 37.7749,
      officeLongitude: -122.4194,
      geofenceRadiusMeters: 200,
      enforceOfficeGeofence: true,
    },
  });
  assert.equal(tenantCoordsIn.hasConfiguredOfficeCoords, true);
  assert.equal(tenantCoordsIn.distance, 0);
  assert.equal(tenantCoordsIn.isWithin, true);

  // 5. Outside configured geofence & coordinates unavailable when enforcement disabled
  const tenantCoordsOut = previewTenantGeofence({
    lat: 37.7850,
    lng: -122.4194,
    geofencePolicy: {
      officeLatitude: 37.7749,
      officeLongitude: -122.4194,
      geofenceRadiusMeters: 200,
      enforceOfficeGeofence: true,
    },
  });
  assert.equal(tenantCoordsOut.hasConfiguredOfficeCoords, true);
  assert.ok(tenantCoordsOut.distance > 200);
  assert.equal(tenantCoordsOut.isWithin, false);

  const coordsUnavailableUnconstrained = previewTenantGeofence({
    lat: 37.7749,
    lng: -122.4194,
    geofencePolicy: { enforceOfficeGeofence: false },
  });
  assert.equal(coordsUnavailableUnconstrained.hasConfiguredOfficeCoords, false);
  assert.equal(coordsUnavailableUnconstrained.distance, null);
  assert.equal(coordsUnavailableUnconstrained.isWithin, true);

  // 6. Valid vs invalid GPS coordinates & invalid configured office coords
  const { isValidGpsCoordinates } = jiti('../src/utils/geofence.ts');
  assert.equal(isValidGpsCoordinates(13.0827, 80.2707), true);
  assert.equal(isValidGpsCoordinates(-90, 180), true);
  assert.equal(isValidGpsCoordinates(0, 0), false);
  assert.equal(isValidGpsCoordinates(91, 80), false);
  assert.equal(isValidGpsCoordinates(Number.NaN, 80), false);

  const invalidOfficeCoords = previewTenantGeofence({
    lat: 13.0827,
    lng: 80.2707,
    geofencePolicy: { officeLatitude: 95, officeLongitude: 80, enforceOfficeGeofence: true },
  });
  assert.equal(invalidOfficeCoords.hasConfiguredOfficeCoords, false);
  assert.equal(invalidOfficeCoords.isWithin, false);

  // 7. LocationMarkingModal removes Compass/Crosshair, uses isValidGpsCoordinates, and gates Field Authorized on locationType !== 'Office'
  assert.ok(!/\bCompass\b/.test(modalSrc), 'Unused Compass import must be removed');
  assert.ok(!/\bCrosshair\b/.test(modalSrc), 'Unused Crosshair import must be removed');
  assert.ok(modalSrc.includes('isValidGpsCoordinates(lat, lng)'), 'LocationMarkingModal must use isValidGpsCoordinates');
  assert.ok(
    modalSrc.includes("if (canUseFieldCategories && locationType !== 'Office')"),
    'Field Authorized banner must not display for Office punches'
  );
  assert.ok(modalSrc.includes('Office Geofence Coordinates Unavailable'));
});

test('Phase 4 DEF-4: Manager Approvals Hub badge counts all 5 categories, deduplicates IDs, excludes self & unassigned, preserves Admin', () => {
  const { computeManagerPendingBadgeCounts } = jiti('../src/utils/managerScope.ts');

  const employees = [
    { employeeId: 'MGR_1', fullName: 'Manager One', role: 'manager', joiningDate: '2025-01-01', status: 'Active' },
    { employeeId: 'EMP_A', fullName: 'Emp A', role: 'employee', managerEmployeeId: 'MGR_1', joiningDate: '2025-01-01', status: 'Active' },
    { employeeId: 'EMP_OTHER', fullName: 'Emp Other', role: 'employee', managerEmployeeId: 'MGR_2', joiningDate: '2025-01-01', status: 'Active' },
  ];

  const counts = computeManagerPendingBadgeCounts({
    role: 'manager',
    managerEmployeeId: 'MGR_1',
    employees,
    leaveRequests: [
      { id: 'L1', employeeId: 'EMP_A', status: 'Pending', category: 'Casual', leaveType: 'Casual Leave' },
      { id: 'L1', employeeId: 'EMP_A', status: 'Pending', category: 'Casual', leaveType: 'Casual Leave' }, // duplicate ID
      { id: 'L_SELF', employeeId: 'MGR_1', status: 'Pending', category: 'Casual', leaveType: 'Casual Leave' }, // self
      { id: 'L_OTHER', employeeId: 'EMP_OTHER', status: 'Pending', category: 'Casual', leaveType: 'Casual Leave' }, // unassigned
      { id: 'LC1', employeeId: 'EMP_A', status: 'Approved', cancellationStatus: 'Pending', leaveType: 'Casual Leave' },
      { id: 'LC_SELF', employeeId: 'MGR_1', status: 'Approved', cancellationStatus: 'Pending', leaveType: 'Casual Leave' }, // self
    ],
    regularizationRequests: [
      { id: 'R1', employeeId: 'EMP_A', status: 'Pending', date: '2026-12-10' },
      { id: 'R1', employeeId: 'EMP_A', status: 'Pending', date: '2026-12-10' }, // duplicate ID
      { id: 'R_OTHER', employeeId: 'EMP_OTHER', status: 'Pending', date: '2026-12-10' },
    ],
    overtimeRequests: [
      { id: 'OT1', employeeId: 'EMP_A', status: 'Pending', date: '2026-12-01' },
      { id: 'OT2', employeeId: 'EMP_A', status: 'Pending', date: '2026-12-03' },
      { id: 'OT2', employeeId: 'EMP_A', status: 'Pending', date: '2026-12-03' }, // duplicate ID
      { id: 'OT_SELF', employeeId: 'MGR_1', status: 'Pending', date: '2026-12-01' }, // self
      { id: 'OT_OTHER', employeeId: 'EMP_OTHER', status: 'Pending', date: '2026-12-01' }, // unassigned
    ],
    attendanceHistory: [
      // Sunday 2026-12-06 worked off day for EMP_A
      { id: 'ATT_SUN', employeeId: 'EMP_A', date: '2026-12-06', checkIn: '09:00 AM', checkOut: '05:00 PM', workingMinutes: 480, status: 'Present' },
      // Manager own Sunday should be excluded
      { id: 'ATT_SUN_MGR', employeeId: 'MGR_1', date: '2026-12-06', checkIn: '09:00 AM', checkOut: '05:00 PM', workingMinutes: 480, status: 'Present' },
    ],
    compOffCredits: [],
    weeklyOffDays: [0],
    holidays: [],
  });

  assert.equal(counts.pendingLeavesAndPermissions, 1);
  assert.equal(counts.pendingLeaveCancellations, 1);
  assert.equal(counts.pendingRegularizations, 1);
  assert.equal(counts.pendingOvertime, 2);
  assert.equal(counts.pendingSundays, 1);
  assert.equal(counts.total, 6);

  const sidebarSrc = fs.readFileSync(new URL('../src/components/navigation/Sidebar.tsx', import.meta.url), 'utf8');
  assert.ok(sidebarSrc.includes('computeManagerPendingBadgeCounts('), 'Sidebar must use computeManagerPendingBadgeCounts');
  assert.ok(
    sidebarSrc.includes('const adminApprovals = pendingRegularizationCount + pendingLeaveCount;'),
    'Admin approvals badge behavior must remain preserved'
  );
});

test('Phase 4 DEF-5: Admin Employee Calendar cell populates breakDuration & shiftDetails without double-counting', () => {
  const { computeEmployeeMonthCalendar } = jiti('../src/utils/employeeCalendarData.ts');
  const employee = { employeeId: 'EMP_CAL_5', fullName: 'Calendar Tester', joiningDate: '2026-01-01', role: 'employee', status: 'Active' };
  const policy = {
    holidays: [],
    weeklyOffDays: [0],
    shiftStart: '09:00',
    shiftEnd: '18:00',
    gracePeriodMinutes: 10,
    allowMultipleShiftsPerDay: true,
    maxShiftsPerEmployeePerDay: 2,
    shifts: [
      { shiftId: 'S1', name: 'Morning', startTime: '09:00', endTime: '13:00', isOvernight: false, gracePeriodMinutes: 10 },
      { shiftId: 'S2', name: 'Afternoon', startTime: '14:00', endTime: '18:00', isOvernight: false, gracePeriodMinutes: 10 },
    ],
  };

  const records = [
    // Day 1: Legacy single-shift without shiftId
    {
      id: 'EMP_CAL_5_2026-12-01',
      employeeId: 'EMP_CAL_5',
      date: '2026-12-01',
      checkIn: '09:00',
      checkOut: '17:30',
      workingMinutes: 480,
      netWorkedMinutes: 480,
      grossWorkedMinutes: 510,
      deductedBreakMinutes: 30,
      status: 'Present',
    },
    // Day 2: Multi-shift rollup + S1 & S2 sibling shifts
    {
      id: 'EMP_CAL_5_2026-12-02',
      employeeId: 'EMP_CAL_5',
      date: '2026-12-02',
      checkIn: '09:00',
      checkOut: '18:00',
      workingMinutes: 480,
      netWorkedMinutes: 480,
      grossWorkedMinutes: 510,
      deductedBreakMinutes: 30,
      status: 'Present',
      recordKind: 'multi_shift_rollup',
    },
    {
      id: 'EMP_CAL_5_2026-12-02__S1',
      employeeId: 'EMP_CAL_5',
      date: '2026-12-02',
      shiftId: 'S1',
      checkIn: '09:00',
      checkOut: '13:00',
      checkInTimestampMs: 1796182200000,
      workingMinutes: 240,
      netWorkedMinutes: 240,
      grossWorkedMinutes: 255,
      deductedBreakMinutes: 15,
      status: 'Present',
      recordKind: 'shift',
    },
    {
      id: 'EMP_CAL_5_2026-12-02__S2',
      employeeId: 'EMP_CAL_5',
      date: '2026-12-02',
      shiftId: 'S2',
      checkIn: '14:00',
      checkOut: '18:00',
      checkInTimestampMs: 1796200200000,
      workingMinutes: 240,
      netWorkedMinutes: 240,
      grossWorkedMinutes: 255,
      deductedBreakMinutes: 15,
      status: 'Present',
      recordKind: 'shift',
    },
    // Day 3: Incomplete shift (no checkOut)
    {
      id: 'EMP_CAL_5_2026-12-03__S1',
      employeeId: 'EMP_CAL_5',
      date: '2026-12-03',
      shiftId: 'S1',
      checkIn: '09:00',
      checkOut: null,
      workingMinutes: 0,
      status: 'Incomplete',
      recordKind: 'shift',
    },
  ];

  const cal = computeEmployeeMonthCalendar(employee, 2026, 11, records, [], [], new Date('2026-12-10T10:00:00Z'), policy);

  const day1 = cal.cells.find((c) => c.dateStr === '2026-12-01');
  assert.equal(day1.workingHours, '8h 00m');
  assert.equal(day1.grossWorkingHours, '8h 30m');
  assert.equal(day1.breakDuration, '30m');
  assert.equal(day1.payableDays, 1);
  assert.equal(day1.shiftDetails.length, 1);

  const day2 = cal.cells.find((c) => c.dateStr === '2026-12-02');
  assert.equal(day2.workingHours, '8h 00m');
  assert.equal(day2.grossWorkingHours, '8h 30m');
  assert.equal(day2.breakDuration, '30m');
  assert.equal(day2.payableDays, 1);
  assert.equal(day2.shiftDetails.length, 2); // multi_shift_rollup excluded
  assert.equal(day2.shiftDetails[0].shiftId, 'S1');
  assert.equal(day2.shiftDetails[0].breakDuration, '15m');
  assert.equal(day2.shiftDetails[0].netHours, '4h 00m');
  assert.equal(day2.shiftDetails[1].shiftId, 'S2');
  assert.equal(day2.shiftDetails[1].breakDuration, '15m');

  const day3 = cal.cells.find((c) => c.dateStr === '2026-12-03');
  assert.equal(day3.status, 'Incomplete');
  assert.equal(day3.breakDuration, '0m');
  assert.equal(day3.shiftDetails.length, 1);
  assert.equal(day3.shiftDetails[0].checkOut, null);
  assert.equal(day3.shiftDetails[0].netHours, '-');

  const modalSrc = fs.readFileSync(new URL('../src/components/attendance/EmployeeMonthlyCalendarView.tsx', import.meta.url), 'utf8');
  assert.ok(modalSrc.includes('Break Duration'), 'Day-detail modal must display Break Duration');
  assert.ok(modalSrc.includes('Shift Breakdown'), 'Day-detail modal must display Shift Breakdown');
});

test('DEF-6: AttendanceContext, EmployeeLocationModal & EmployeeManagementPage use previewTenantGeofence with zero MSIR/Chennai fallbacks', () => {
  const files = [
    '../src/context/AttendanceContext.tsx',
    '../src/components/attendance/EmployeeLocationModal.tsx',
    '../src/pages/EmployeeManagementPage.tsx',
  ];
  for (const rel of files) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.ok(!src.includes('verifyGeofence'), `${rel} must not use legacy verifyGeofence`);
    assert.ok(!src.includes('OFFICE_GEOFENCE'), `${rel} must not use legacy OFFICE_GEOFENCE`);
    assert.ok(!/\bChennai\b/.test(src), `${rel} must not contain hardcoded Chennai fallback`);
    assert.ok(src.includes('previewTenantGeofence('), `${rel} must use previewTenantGeofence`);
    assert.ok(src.includes('activeV21Policy?.geofencePolicy'), `${rel} must use tenant activeV21Policy.geofencePolicy`);
  }
});
