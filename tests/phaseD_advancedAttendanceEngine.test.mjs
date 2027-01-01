import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const {
  computeBreakDeductionMinutes,
  computeOvertimeMinutes,
  computeShiftWindowUtcMs,
  computeWorkedMinutesFromPunches,
  resolveMultiShiftDailyAttendance,
} = jiti('../src/utils/attendanceStatusEngine.ts');
const { calculateEmployeeMonthlyAttendance } = jiti('../src/utils/monthlyAttendanceReport.ts');

const { getAdminDb, getCompanyNowParts } = jiti('../api/_lib/firebaseAdmin.ts');
const { publishAttendancePolicyVersion } = jiti('../api/admin/_attendanceFoundation.ts');
const {
  mutateShiftAssignmentsInTx,
  runEffectiveToSortKeyBackfill,
  validateShiftAssignmentOverlap,
} = jiti('../api/admin/_shiftAssignments.ts');
const employeesHandler = jiti('../api/admin/employees.ts').default;
const settingsHandler = jiti('../api/admin/settings.ts').default;
const punchHandler = jiti('../api/attendance/punch.ts').default;
const approvalsHandler = jiti('../api/approvals/action.ts').default;
const { processCompanyAbsences } = jiti('../api/attendance/_absenceProcessor.ts');

const hasIsolatedEmulator =
  process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:38080' &&
  process.env.FIREBASE_AUTH_EMULATOR_HOST === '127.0.0.1:39099';

function createMockRes() {
  return {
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
  if (!data.idToken) throw new Error(`Token error: ${JSON.stringify(data)}`);
  return data.idToken;
}

function createReq({ method = 'POST', url = '/', token, body = {}, query = {} }) {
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

test('Phase D Unit 1: Overnight shift UTC windows, DST boundaries & wraparound worked minutes', () => {
  const normalNight = computeShiftWindowUtcMs(
    '2026-12-15',
    { startTime: '22:00', endTime: '06:00', isOvernight: true, maxShiftDurationMinutes: 960 },
    'Asia/Kolkata'
  );
  assert.equal(normalNight.isOvernight, true);
  assert.equal(normalNight.durationMinutes, 480);

  // America/New_York DST spring-forward on 2026-03-08 (22:00 Mar 7 -> 06:00 Mar 8 = 7 hours = 420m)
  const springNight = computeShiftWindowUtcMs(
    '2026-03-07',
    { startTime: '22:00', endTime: '06:00', isOvernight: true, maxShiftDurationMinutes: 960 },
    'America/New_York'
  );
  assert.equal(springNight.durationMinutes, 420);

  // America/New_York DST fall-back on 2026-11-01 (22:00 Oct 31 -> 06:00 Nov 1 = 9 hours = 540m)
  const fallNight = computeShiftWindowUtcMs(
    '2026-10-31',
    { startTime: '22:00', endTime: '06:00', isOvernight: true, maxShiftDurationMinutes: 960 },
    'America/New_York'
  );
  assert.equal(fallNight.durationMinutes, 540);

  assert.equal(computeWorkedMinutesFromPunches('09:00 PM', '06:00 AM', undefined, true), 540);
});

test('Phase D Unit 2: Break deduction, overtime calculation & Weekly-Off no-double-benefit guard', () => {
  assert.equal(
    computeBreakDeductionMinutes(540, [], { mode: 'auto_deduct', unpaidBreakMinutes: 45, minShiftMinutesForBreak: 300 }),
    45
  );
  assert.equal(
    computeBreakDeductionMinutes(240, [], { mode: 'auto_deduct', unpaidBreakMinutes: 45, minShiftMinutesForBreak: 300 }),
    0
  );
  assert.equal(
    computeBreakDeductionMinutes(
      540,
      [
        { durationMinutes: 30, isPaid: false, breakInAtMs: 1000 },
        { durationMinutes: 15, isPaid: true, breakInAtMs: 2000 },
      ],
      { mode: 'punch_tracked' }
    ),
    30
  );

  const shiftWithOt = {
    startTime: '09:00',
    endTime: '18:00',
    workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
    overtimePolicy: { enabled: true, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: 120, requiresApproval: true },
  };
  // 580m net -> 100m raw OT -> floored to 15m = 90m
  assert.equal(computeOvertimeMinutes({ netWorkedMinutes: 580, shift: shiftWithOt, isWeeklyOff: false, isHoliday: false }).overtimeMinutes, 90);
  // Capped at 120m
  assert.equal(computeOvertimeMinutes({ netWorkedMinutes: 700, shift: shiftWithOt, isWeeklyOff: false, isHoliday: false }).overtimeMinutes, 120);
  // Weekly-off blocks overtime (no double benefit with Comp Off)
  const woOt = computeOvertimeMinutes({ netWorkedMinutes: 600, shift: shiftWithOt, isWeeklyOff: true, isHoliday: false });
  assert.equal(woOt.overtimeMinutes, 0);
  assert.equal(woOt.blockedReason, 'COMP_OFF_ELIGIBLE_NO_DOUBLE_BENEFIT');
});

test('Phase D Unit 3: Multi-shift aggregation & multi_shift_rollup exclusion in reports', () => {
  const agg = resolveMultiShiftDailyAttendance({
    shiftResults: [
      { status: 'Present', workingMinutes: 240, isEarlyDeparture: false } ,
      { status: 'Present', workingMinutes: 240, isEarlyDeparture: false } ,
    ],
    dayWorkingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
    shiftsThresholdsAllEnabled: true,
    approvedHalfLeave: { id: 'L1', employeeId: 'E1', fromDate: '2026-12-15', toDate: '2026-12-15', leaveType: 'Half Day Leave (CL)', status: 'Approved', days: 0.5 },
  });
  assert.equal(agg.status, 'Present');
  assert.equal(agg.payableDays, 1);
  assert.equal(agg.lossOfPayDays, 0);

  // Report uses recordKind: 'multi_shift_rollup' and prevents duplicate counting with sibling shift docs
  const rep = calculateEmployeeMonthlyAttendance(
    { employeeId: 'E1', fullName: 'Test', joiningDate: '2026-01-01', department: 'Eng', role: 'Employee' },
    2026,
    11,
    [],
    [],
    [
      { id: 'E1_2026-12-15', employeeId: 'E1', date: '2026-12-15', status: 'Present', checkIn: '09:00 AM', checkOut: '06:00 PM', workingMinutes: 480, recordKind: 'multi_shift_rollup' },
      { id: 'E1_2026-12-15__S1', employeeId: 'E1', date: '2026-12-15', shiftId: 'S1', status: 'Present', checkIn: '09:00 AM', checkOut: '01:00 PM', workingMinutes: 240, recordKind: 'shift' },
      { id: 'E1_2026-12-15__S2', employeeId: 'E1', date: '2026-12-15', shiftId: 'S2', status: 'Present', checkIn: '02:00 PM', checkOut: '06:00 PM', workingMinutes: 240, recordKind: 'shift' },
    ],
    new Date('2026-12-16T12:00:00Z'),
    { timezone: 'UTC', weeklyOffDays: [0, 6], holidays: [], shiftStart: '09:00', shiftEnd: '18:00' },
    []
  );
  assert.equal(rep.daysPresent, 1);
  assert.equal(rep.totalNetWorkedMinutes, 480);
});

test('Phase D Unit 4: Overlap validation detects overnight and DST overlaps', () => {
  const shiftsById = new Map([
    ['S1', { shiftId: 'S1', code: 'S1', name: 'Morning', startTime: '06:00', endTime: '14:00', isOvernight: false, maxShiftDurationMinutes: 960, gracePeriodMinutes: 10, workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 }, breakPolicy: { mode: 'none', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: null, requireLocationOnBreak: false }, overtimePolicy: { enabled: false, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: null, requiresApproval: true } }],
    ['S2', { shiftId: 'S2', code: 'S2', name: 'Night', startTime: '22:00', endTime: '07:00', isOvernight: true, maxShiftDurationMinutes: 960, gracePeriodMinutes: 10, workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 }, breakPolicy: { mode: 'none', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: null, requireLocationOnBreak: false }, overtimePolicy: { enabled: false, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: null, requiresApproval: true } }],
  ]);

  assert.throws(
    () =>
      validateShiftAssignmentOverlap({
        candidate: { shiftId: 'S2', effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' },
        existingAssignments: [
          {
            assignmentId: 'A1',
            companyId: 'C1',
            employeeId: 'E1',
            shiftId: 'S1',
            effectiveFrom: '2026-12-01',
            effectiveTo: '2026-12-31',
            effectiveToSortKey: '2026-12-31',
            slotOrder: 1,
            createdAt: '',
            createdBy: 'ADMIN',
          },
        ],
        shiftsById,
        timeZone: 'Asia/Kolkata',
        maxShiftsPerDay: 2,
      }),
    (err) => err?.code === 'SHIFT_ASSIGNMENT_OVERLAP'
  );
});

test(
  'Phase D Emulator: Shift assignments, concurrency, resumable backfill, overnight punch, durable break idempotency, and overtime approvals',
  { skip: !hasIsolatedEmulator },
  async () => {
    const db = getAdminDb();
    const auth = getAdminAuth();
    const coId = `PHD_CO_${Date.now()}`;
    const adminId = 'ADM_D1';
    const mgrId = 'MGR_D1';
    const empId = 'EMP_D1';
    const emp2Id = 'EMP_D2';
    const uids = {
      admin: `u_${coId}_adm`,
      mgr: `u_${coId}_mgr`,
      emp: `u_${coId}_emp`,
      emp2: `u_${coId}_emp2`,
    };

    await Promise.all([
      auth.createUser({ uid: uids.admin, email: `${uids.admin}@example.com`, password: 'Password123!' }),
      auth.createUser({ uid: uids.mgr, email: `${uids.mgr}@example.com`, password: 'Password123!' }),
      auth.createUser({ uid: uids.emp, email: `${uids.emp}@example.com`, password: 'Password123!' }),
      auth.createUser({ uid: uids.emp2, email: `${uids.emp2}@example.com`, password: 'Password123!' }),
    ]);
    await Promise.all([
      auth.setCustomUserClaims(uids.admin, { companyId: coId, employeeId: adminId, role: 'admin' }),
      auth.setCustomUserClaims(uids.mgr, { companyId: coId, employeeId: mgrId, role: 'manager' }),
      auth.setCustomUserClaims(uids.emp, { companyId: coId, employeeId: empId, role: 'employee' }),
      auth.setCustomUserClaims(uids.emp2, { companyId: coId, employeeId: emp2Id, role: 'employee' }),
    ]);

    await db.doc(`companies/${coId}`).set({ companyId: coId, name: 'Phase D Co', status: 'Active' });
    await Promise.all([
      db.doc(`companies/${coId}/employees/${adminId}`).set({ employeeId: adminId, fullName: 'Admin', role: 'admin', status: 'Active', authUid: uids.admin, companyId: coId }),
      db.doc(`companies/${coId}/employees/${mgrId}`).set({ employeeId: mgrId, fullName: 'Manager', role: 'manager', status: 'Active', authUid: uids.mgr, companyId: coId }),
      db.doc(`companies/${coId}/employees/${empId}`).set({ employeeId: empId, fullName: 'Emp One', role: 'employee', status: 'Active', managerEmployeeId: mgrId, authUid: uids.emp, companyId: coId, joiningDate: '2026-01-01', allowedLocationModes: ['Work From Home'] }),
      db.doc(`companies/${coId}/employees/${emp2Id}`).set({ employeeId: emp2Id, fullName: 'Emp Two', role: 'employee', status: 'Active', managerEmployeeId: mgrId, authUid: uids.emp2, companyId: coId, joiningDate: '2026-01-01', allowedLocationModes: ['Work From Home'] }),
    ]);

    await publishAttendancePolicyVersion(db, {
      companyId: coId,
      actorEmployeeId: adminId,
      actorRole: 'Company Admin',
      input: {
        effectiveFrom: '2026-01-01',
        timezone: 'Asia/Kolkata',
        attendanceCycleStartDay: 1,
        allowMultipleShiftsPerDay: true,
        maxShiftsPerEmployeePerDay: 2,
        weeklyOffDays: [0],
        holidays: [],
        defaultShiftId: 'NIGHT',
        shifts: [
          {
            shiftId: 'NIGHT',
            code: 'NIGHT',
            name: 'Night Shift',
            startTime: '22:00',
            endTime: '06:00',
            isOvernight: true,
            maxShiftDurationMinutes: 960,
            gracePeriodMinutes: 15,
            workingHourThresholds: { enabled: true, fullDayMinMinutes: 420, halfDayMinMinutes: 210 },
            breakPolicy: { mode: 'punch_tracked', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: 2, requireLocationOnBreak: false },
            overtimePolicy: { enabled: true, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: 180, requiresApproval: true },
          },
          {
            shiftId: 'MORNING',
            code: 'MORNING',
            name: 'Morning Shift',
            startTime: '09:00',
            endTime: '17:00',
            isOvernight: false,
            maxShiftDurationMinutes: 960,
            gracePeriodMinutes: 15,
            workingHourThresholds: { enabled: true, fullDayMinMinutes: 420, halfDayMinMinutes: 210 },
            breakPolicy: { mode: 'none', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: null, requireLocationOnBreak: false },
            overtimePolicy: { enabled: false, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: null, requiresApproval: true },
          },
        ],
        absenceProcessingDelayMinutes: 30,
        geofencePolicy: {
          officeLatitude: 13.0827,
          officeLongitude: 80.2707,
          officeAddress: 'HQ',
          geofenceRadiusMeters: 500,
          maxGpsAccuracyMeters: 2000,
          enforceOfficeGeofence: true,
          allowRestrictedFieldWork: false,
          defaultAllowedLocationModes: ['Office', 'Work From Home'],
        },
        earlyDeparturePolicy: { enabled: true, mode: 'flag_only', toleranceMinutes: 15 },
        latePolicy: { countTowardsReporting: true },
        changeReason: 'Phase D policy',
      },
    });

    const [adminToken, mgrToken, empToken] = await Promise.all([
      getIdTokenForUid(uids.admin),
      getIdTokenForUid(uids.mgr),
      getIdTokenForUid(uids.emp),
    ]);

    // 1. Shift Assignment CRUD + Employee Authorization Rejection (403) + Concurrent Revision Init
    const empAssignDenied = createMockRes();
    await employeesHandler(
      createReq({
        url: '/api/admin/employees?op=shift-assignments',
        query: { op: 'shift-assignments' },
        token: empToken,
        body: { action: 'create', employeeId: empId, shiftId: 'MORNING', effectiveFrom: '2026-12-01' },
      }),
      empAssignDenied
    );
    assert.equal(empAssignDenied.statusCode, 403);

    const assignOk = createMockRes();
    await employeesHandler(
      createReq({
        url: '/api/admin/employees?op=shift-assignments',
        query: { op: 'shift-assignments' },
        token: adminToken,
        body: { action: 'create', employeeId: empId, shiftId: 'NIGHT', effectiveFrom: '2026-12-01', slotOrder: 1 },
      }),
      assignOk
    );
    assert.equal(assignOk.statusCode, 200, JSON.stringify(assignOk.body));

    // Seed legacy assignment missing effectiveToSortKey on emp2 and run bounded resumable backfill (batchSize: 1)
    await db.doc(`companies/${coId}/employees/${emp2Id}/shift_assignments/LEG_1`).set({
      assignmentId: 'LEG_1',
      companyId: coId,
      employeeId: emp2Id,
      shiftId: 'MORNING',
      effectiveFrom: '2026-01-01',
      effectiveTo: null,
      slotOrder: 1,
      createdAt: new Date().toISOString(),
      createdBy: adminId,
    });
    let bfRes = createMockRes();
    let safety = 0;
    do {
      bfRes = createMockRes();
      await settingsHandler(
        createReq({
          url: '/api/admin/settings?op=attendance-backfill',
          query: { op: 'attendance-backfill' },
          token: adminToken,
          body: { batchSize: 1 },
        }),
        bfRes
      );
      assert.equal(bfRes.statusCode, 200);
      safety += 1;
    } while (bfRes.body.hasMore && safety < 10);
    assert.equal(bfRes.body.shiftAssignmentBackfillCompleted, true);
    const legDoc = (await db.doc(`companies/${coId}/employees/${emp2Id}/shift_assignments/LEG_1`).get()).data();
    assert.equal(legDoc.effectiveToSortKey, '9999-12-31');

    // Concurrent revision initialization race test on emp2
    const emp2Ref = db.doc(`companies/${coId}/employees/${emp2Id}`);
    await Promise.all([
      db.runTransaction((tx) => mutateShiftAssignmentsInTx(tx, emp2Ref, async () => ({ result: true }))),
      db.runTransaction((tx) => mutateShiftAssignmentsInTx(tx, emp2Ref, async () => ({ result: true }))),
    ]);
    const emp2After = (await emp2Ref.get()).data();
    assert.ok(emp2After.shiftAssignmentRevision >= 3);

    // 2. Seed an open overnight punch from yesterday (9 hours ago) + test break_start/break_end idempotency & overnight check-out
    const istNow = getCompanyNowParts('Asia/Kolkata');
    const yDate = new Date(istNow.nowMs - 86_400_000 + 330 * 60_000).toISOString().slice(0, 10);
    const checkInMs = istNow.nowMs - 9 * 3600_000; // 9h ago (540m gross)
    const overnightDocId = `${empId}_${yDate}__NIGHT`;
    await db.doc(`companies/${coId}/attendance/${overnightDocId}`).set({
      id: overnightDocId,
      companyId: coId,
      employeeId: empId,
      employeeName: 'Emp One',
      managerEmployeeId: mgrId,
      date: yDate,
      dayName: 'Thursday',
      shiftId: 'NIGHT',
      isOvernight: true,
      recordKind: 'shift',
      checkIn: '10:00 PM',
      checkInTimestampMs: checkInMs,
      checkOut: null,
      checkOutTimestampMs: null,
      workingMinutes: 0,
      workingHours: 'In Progress',
      nextBreakSeq: 1,
      breaks: [],
      activeBreakId: null,
      totalBreakMinutes: 0,
      status: 'Present',
    });

    // Break start + identical retry + mismatched retry
    const bStartTs = checkInMs + 2 * 3600_000;
    const bStartReq = {
      action: 'break_start',
      shiftId: 'NIGHT',
      idempotencyKey: 'idem_brk_start_001',
      eventTimestampMs: bStartTs,
      isPaidBreak: false,
    };
    const brk1 = createMockRes();
    await punchHandler(createReq({ url: '/api/attendance/punch', token: empToken, body: bStartReq }), brk1);
    assert.equal(brk1.statusCode, 200, JSON.stringify(brk1.body));
    assert.equal(brk1.body.breakId, 'BRK_1');

    // Identical retry -> 200 same breakId
    const brk1Retry = createMockRes();
    await punchHandler(createReq({ url: '/api/attendance/punch', token: empToken, body: bStartReq }), brk1Retry);
    assert.equal(brk1Retry.statusCode, 200);
    assert.equal(brk1Retry.body.breakId, 'BRK_1');

    // Mismatched payload with same idempotencyKey -> 409
    const brk1Mismatch = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: { ...bStartReq, eventTimestampMs: bStartTs + 60_000 },
      }),
      brk1Mismatch
    );
    assert.equal(brk1Mismatch.statusCode, 409);

    // Check-out blocked while break is open -> 409
    const coBlocked = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: {
          action: 'check-out',
          shiftId: 'NIGHT',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Work From Home', address: 'Home' },
        },
      }),
      coBlocked
    );
    assert.equal(coBlocked.statusCode, 409);

    // Break end (30m unpaid break)
    const bEndRes = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: {
          action: 'break_end',
          shiftId: 'NIGHT',
          idempotencyKey: 'idem_brk_end_001',
          eventTimestampMs: bStartTs + 30 * 60_000,
        },
      }),
      bEndRes
    );
    assert.equal(bEndRes.statusCode, 200, JSON.stringify(bEndRes.body));
    assert.equal(bEndRes.body.totalBreakMinutes, 30);

    // Overnight check-out attributes to yesterday (540m gross - 30m break = 510m net, 510 - 420 = 90m OT)
    const coRes = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: {
          action: 'check-out',
          shiftId: 'NIGHT',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Work From Home', address: 'Home' },
        },
      }),
      coRes
    );
    assert.equal(coRes.statusCode, 200, JSON.stringify(coRes.body));
    assert.equal(coRes.body.record.date, yDate);
    assert.equal(coRes.body.record.deductedBreakMinutes, 30);
    assert.equal(coRes.body.record.netWorkedMinutes, 510);
    assert.equal(coRes.body.record.overtimeMinutes, 90);
    assert.equal(coRes.body.record.overtimeStatus, 'Pending');

    // 3. Overtime submit + Manager approval (and self-approval rejection)
    const otSub = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empToken,
        body: { action: 'submit_overtime', date: yDate, shiftId: 'NIGHT', reason: 'Release deployment support' },
      }),
      otSub
    );
    assert.equal(otSub.statusCode, 200, JSON.stringify(otSub.body));
    const otReqId = otSub.body.request.id;

    // Manager approves overtime
    const otRev = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: mgrToken,
        body: { action: 'review_overtime', requestId: otReqId, decision: 'Approved', remarks: 'Verified' },
      }),
      otRev
    );
    assert.equal(otRev.statusCode, 200, JSON.stringify(otRev.body));
    assert.equal(otRev.body.request.approvedOvertimeMinutes, 90);

    const attAfterOt = (await db.doc(`companies/${coId}/attendance/${overnightDocId}`).get()).data();
    assert.equal(attAfterOt.overtimeStatus, 'Approved');
    assert.equal(attAfterOt.approvedOvertimeMinutes, 90);
  }
);

test('Phase D Unit 5: Frontend integration wiring for break controls, shift assignments & overtime approvals', () => {
  const authApiSrc = fs.readFileSync(new URL('../src/services/authApi.ts', import.meta.url), 'utf8');
  assert.ok(authApiSrc.includes("'break_start' | 'break_end'"));
  assert.ok(authApiSrc.includes('export async function listShiftAssignmentsApi'));
  assert.ok(authApiSrc.includes('export async function mutateShiftAssignmentApi'));
  assert.ok(authApiSrc.includes('export async function submitOvertimeApi'));
  assert.ok(authApiSrc.includes('export async function reviewOvertimeApi'));

  const cardSrc = fs.readFileSync(new URL('../src/components/attendance/AttendanceCard.tsx', import.meta.url), 'utf8');
  assert.ok(cardSrc.includes('Start Break') && cardSrc.includes('End Break'));
  assert.ok(cardSrc.includes('Boolean(activeBreakId)'));

  const shiftModalSrc = fs.readFileSync(new URL('../src/components/employees/ShiftAssignmentsModal.tsx', import.meta.url), 'utf8');
  assert.ok(shiftModalSrc.includes('listShiftAssignmentsApi'));
  assert.ok(shiftModalSrc.includes('mutateShiftAssignmentApi'));

  const empPageSrc = fs.readFileSync(new URL('../src/pages/EmployeeManagementPage.tsx', import.meta.url), 'utf8');
  assert.ok(empPageSrc.includes('ShiftAssignmentsModal'));

  const historySrc = fs.readFileSync(new URL('../src/pages/AttendanceHistoryPage.tsx', import.meta.url), 'utf8');
  assert.ok(historySrc.includes('submitOvertime'));
  assert.ok(historySrc.includes('Request OT'));

  const adminAppSrc = fs.readFileSync(new URL('../src/pages/AdminApprovalsPage.tsx', import.meta.url), 'utf8');
  assert.ok(adminAppSrc.includes("activeTab === 'overtime'"));
  assert.ok(adminAppSrc.includes('reviewOvertime'));

  const mgrDashSrc = fs.readFileSync(new URL('../src/pages/ManagerDashboardPage.tsx', import.meta.url), 'utf8');
  assert.ok(mgrDashSrc.includes('pendingTeamOvertime'));
  assert.ok(mgrDashSrc.includes('reviewOvertime'));

  // Defect 1 fix: mobile cards render shared renderOvertimeControl(row)
  assert.ok(historySrc.includes('renderOvertimeControl(row)'));
  assert.ok(historySrc.indexOf('renderOvertimeControl(row)', historySrc.indexOf('md:hidden')) > 0);

  // Defect 2 fix: AttendanceContext resolves requireLocationOnBreak & acquires GPS when required
  const ctxSrc = fs.readFileSync(new URL('../src/context/AttendanceContext.tsx', import.meta.url), 'utf8');
  assert.ok(ctxSrc.includes('getEffectiveAttendancePolicyV21'));
  assert.ok(ctxSrc.includes('resolveBreakLocationPayload'));
  assert.ok(ctxSrc.includes('requireLocationOnBreak'));
});

test(
  'Phase D Audit Fixes Emulator: requireLocationOnBreak enforces GPS, accuracy, and server location authorization on break_start and break_end',
  { skip: !hasIsolatedEmulator },
  async () => {
    const db = getAdminDb();
    const auth = getAdminAuth();
    const coId = `PHD_BRKLOC_${Date.now()}`;
    const empId = 'EMP_BL1';
    const empUid = `u_${coId}_${empId}`;
    await auth.createUser({ uid: empUid, email: `${empUid}@example.com`, password: 'Password123!' });
    await auth.setCustomUserClaims(empUid, { companyId: coId, employeeId: empId, role: 'employee' });
    await db.doc(`companies/${coId}`).set({ companyId: coId, name: 'Break Loc Co', status: 'Active' });
    await db.doc(`companies/${coId}/employees/${empId}`).set({
      employeeId: empId,
      fullName: 'Break Loc Emp',
      role: 'employee',
      status: 'Active',
      authUid: empUid,
      companyId: coId,
      joiningDate: '2026-01-01',
      allowedLocationModes: ['Office'],
    });

    await publishAttendancePolicyVersion(db, {
      companyId: coId,
      actorEmployeeId: 'ADM_BL',
      actorRole: 'Company Admin',
      input: {
        effectiveFrom: '2026-01-01',
        timezone: 'Asia/Kolkata',
        attendanceCycleStartDay: 1,
        weeklyOffDays: [0],
        holidays: [],
        defaultShiftId: 'OFFICE_DAY',
        shifts: [
          {
            shiftId: 'OFFICE_DAY',
            code: 'OFFICE_DAY',
            name: 'Office Day',
            startTime: '00:00',
            endTime: '16:00',
            isOvernight: false,
            maxShiftDurationMinutes: 960,
            gracePeriodMinutes: 0,
            workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
            breakPolicy: { mode: 'punch_tracked', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: 2, requireLocationOnBreak: true },
            overtimePolicy: { enabled: false, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: null, requiresApproval: true },
          },
        ],
        absenceProcessingDelayMinutes: 30,
        geofencePolicy: {
          officeLatitude: 13.0827,
          officeLongitude: 80.2707,
          officeAddress: 'HQ',
          geofenceRadiusMeters: 500,
          maxGpsAccuracyMeters: 200,
          enforceOfficeGeofence: true,
          allowRestrictedFieldWork: false,
          defaultAllowedLocationModes: ['Office'],
        },
        earlyDeparturePolicy: { enabled: true, mode: 'flag_only', toleranceMinutes: 15 },
        latePolicy: { countTowardsReporting: true },
        changeReason: 'Require break GPS',
      },
    });

    const empToken = await getIdTokenForUid(empUid);
    const checkInRes = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: {
          action: 'check-in',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Office', address: 'HQ' },
        },
      }),
      checkInRes
    );
    assert.equal(checkInRes.statusCode, 200, JSON.stringify(checkInRes.body));

    // Missing location -> 400
    const missingLoc = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: { action: 'break_start', idempotencyKey: 'brk_loc_miss_01', location: null },
      }),
      missingLoc
    );
    assert.equal(missingLoc.statusCode, 400);

    // Poor accuracy (500 > 200) -> 400
    const poorAcc = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: {
          action: 'break_start',
          idempotencyKey: 'brk_loc_acc_01',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 500, locationType: 'Office' },
        },
      }),
      poorAcc
    );
    assert.equal(poorAcc.statusCode, 400);

    // Unauthorized mode (Work From Home) -> 403
    const unauthMode = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: {
          action: 'break_start',
          idempotencyKey: 'brk_loc_403_01',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Work From Home' },
        },
      }),
      unauthMode
    );
    assert.equal(unauthMode.statusCode, 403);

    // Valid Office GPS inside geofence -> 200 break_start & 200 break_end
    const validStart = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: {
          action: 'break_start',
          idempotencyKey: 'brk_loc_ok_01',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Office' },
        },
      }),
      validStart
    );
    assert.equal(validStart.statusCode, 200, JSON.stringify(validStart.body));

    const validEnd = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: {
          action: 'break_end',
          idempotencyKey: 'brk_loc_end_01',
          location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Office' },
        },
      }),
      validEnd
    );
    assert.equal(validEnd.statusCode, 200, JSON.stringify(validEnd.body));
  }
);

test('Phase D Regression: AttendanceCard compact and hero variants both include break controls and active-break checkout guard', () => {
  const cardSrc = fs.readFileSync(new URL('../src/components/attendance/AttendanceCard.tsx', import.meta.url), 'utf8');
  const compactStart = cardSrc.indexOf("if (variant === 'compact')");
  const heroStart = cardSrc.indexOf('CLEAN ENTERPRISE HERO VARIANT');
  assert.ok(compactStart > 0 && heroStart > compactStart);

  const compactSection = cardSrc.slice(compactStart, heroStart);
  const heroSection = cardSrc.slice(heroStart);

  for (const [name, section] of [
    ['compact', compactSection],
    ['hero', heroSection],
  ]) {
    assert.ok(section.includes('handleBreakToggle'), `${name} missing handleBreakToggle`);
    assert.ok(section.includes('Start Break'), `${name} missing Start Break`);
    assert.ok(section.includes('End Break'), `${name} missing End Break`);
    assert.ok(section.includes('totalBreakMinutes'), `${name} missing totalBreakMinutes`);
    assert.ok(section.includes('Boolean(activeBreakId)'), `${name} missing activeBreakId checkout disable`);
    assert.ok(section.includes('isBreakLoading'), `${name} missing isBreakLoading guard`);
  }

  assert.ok(heroSection.includes('On Break'), 'hero variant missing On Break status pill');
});

test(
  'Phase D Regression Emulator: submit_overtime supports single-shift fallback, prefers multi-shift doc, and rejects mismatched/cross-tenant records',
  { skip: !hasIsolatedEmulator },
  async () => {
    const db = getAdminDb();
    const auth = getAdminAuth();
    const coId = `PHD_OTLK_${Date.now()}`;
    const empId = 'EMP_OT1';
    const mgrId = 'MGR_OT1';
    const empUid = `u_${coId}_${empId}`;

    await auth.createUser({ uid: empUid, email: `${empUid}@example.com`, password: 'Password123!' });
    await auth.setCustomUserClaims(empUid, { companyId: coId, employeeId: empId, role: 'employee' });
    await db.doc(`companies/${coId}`).set({ companyId: coId, name: 'OT Lookup Co', status: 'Active' });
    await db.doc(`companies/${coId}/employees/${empId}`).set({
      employeeId: empId,
      fullName: 'OT Lookup Emp',
      role: 'employee',
      status: 'Active',
      authUid: empUid,
      companyId: coId,
      managerEmployeeId: mgrId,
      joiningDate: '2026-01-01',
    });

    await publishAttendancePolicyVersion(db, {
      companyId: coId,
      actorEmployeeId: 'ADM_OT',
      actorRole: 'Company Admin',
      input: {
        effectiveFrom: '2026-01-01',
        timezone: 'Asia/Kolkata',
        attendanceCycleStartDay: 1,
        weeklyOffDays: [0],
        holidays: [],
        defaultShiftId: 'DAY',
        shifts: [
          {
            shiftId: 'DAY',
            code: 'DAY',
            name: 'Day Shift',
            startTime: '09:00',
            endTime: '18:00',
            isOvernight: false,
            maxShiftDurationMinutes: 720,
            gracePeriodMinutes: 15,
            workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
            breakPolicy: { mode: 'punch_tracked', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: 3 },
            overtimePolicy: { enabled: true, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: 180, requiresApproval: true },
          },
          {
            shiftId: 'NIGHT',
            code: 'NIGHT',
            name: 'Night Shift',
            startTime: '22:00',
            endTime: '06:00',
            isOvernight: true,
            maxShiftDurationMinutes: 720,
            gracePeriodMinutes: 15,
            workingHourThresholds: { enabled: true, fullDayMinMinutes: 420, halfDayMinMinutes: 210 },
            breakPolicy: { mode: 'punch_tracked', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: 3 },
            overtimePolicy: { enabled: true, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: 180, requiresApproval: true },
          },
        ],
        absenceProcessingDelayMinutes: 30,
        geofencePolicy: {
          officeLatitude: 13.0827,
          officeLongitude: 80.2707,
          officeAddress: 'HQ',
          geofenceRadiusMeters: 500,
          maxGpsAccuracyMeters: 200,
          enforceOfficeGeofence: true,
          allowRestrictedFieldWork: false,
          defaultAllowedLocationModes: ['Office'],
        },
        earlyDeparturePolicy: { enabled: true, mode: 'flag_only', toleranceMinutes: 15 },
        latePolicy: { countTowardsReporting: true },
        changeReason: 'OT lookup regression policy',
      },
    });

    const empToken = await getIdTokenForUid(empUid);
    const dSingle = '2026-12-21';
    const dMulti = '2026-12-22';
    const dMismatch = '2026-12-23';
    const dTamper = '2026-12-24';

    // 1. Single-shift attendance doc (${empId}_${date}) with shiftId: 'DAY'
    await db.doc(`companies/${coId}/attendance/${empId}_${dSingle}`).set({
      id: `${empId}_${dSingle}`,
      companyId: coId,
      employeeId: empId,
      date: dSingle,
      shiftId: 'DAY',
      status: 'Present',
      checkIn: '09:00 AM',
      checkOut: '07:30 PM',
      workingMinutes: 570,
      netWorkedMinutes: 570,
    });

    const singleRes = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empToken,
        body: { action: 'submit_overtime', date: dSingle, shiftId: 'DAY', reason: 'Single-shift OT fallback' },
      }),
      singleRes
    );
    assert.equal(singleRes.statusCode, 200, JSON.stringify(singleRes.body));
    assert.equal(singleRes.body.request.attendanceDocId, `${empId}_${dSingle}`);
    assert.equal(singleRes.body.request.calculatedOvertimeMinutes, 90);

    // 2. Both single-shift and multi-shift docs exist -> multi-shift doc (${empId}_${date}__NIGHT) takes precedence
    await db.doc(`companies/${coId}/attendance/${empId}_${dMulti}`).set({
      id: `${empId}_${dMulti}`,
      companyId: coId,
      employeeId: empId,
      date: dMulti,
      shiftId: 'DAY',
      status: 'Present',
      checkIn: '09:00 AM',
      checkOut: '06:30 PM',
      workingMinutes: 510,
      netWorkedMinutes: 510,
    });
    await db.doc(`companies/${coId}/attendance/${empId}_${dMulti}__NIGHT`).set({
      id: `${empId}_${dMulti}__NIGHT`,
      companyId: coId,
      employeeId: empId,
      date: dMulti,
      shiftId: 'NIGHT',
      status: 'Present',
      checkIn: '10:00 PM',
      checkOut: '07:30 AM',
      workingMinutes: 570,
      netWorkedMinutes: 570,
    });

    const multiRes = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empToken,
        body: { action: 'submit_overtime', date: dMulti, shiftId: 'NIGHT', reason: 'Multi-shift OT priority' },
      }),
      multiRes
    );
    assert.equal(multiRes.statusCode, 200, JSON.stringify(multiRes.body));
    assert.equal(multiRes.body.request.attendanceDocId, `${empId}_${dMulti}__NIGHT`);
    assert.equal(multiRes.body.request.calculatedOvertimeMinutes, 90);

    // 3. Mismatched shiftId on single-shift doc -> 404
    await db.doc(`companies/${coId}/attendance/${empId}_${dMismatch}`).set({
      id: `${empId}_${dMismatch}`,
      companyId: coId,
      employeeId: empId,
      date: dMismatch,
      shiftId: 'DAY',
      status: 'Present',
      checkIn: '09:00 AM',
      checkOut: '07:30 PM',
      workingMinutes: 570,
      netWorkedMinutes: 570,
    });
    const mismatchRes = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empToken,
        body: { action: 'submit_overtime', date: dMismatch, shiftId: 'NIGHT', reason: 'Wrong shift' },
      }),
      mismatchRes
    );
    assert.equal(mismatchRes.statusCode, 404);

    // 4. Cross-tenant / tampered companyId in fallback doc -> 404
    await db.doc(`companies/${coId}/attendance/${empId}_${dTamper}`).set({
      id: `${empId}_${dTamper}`,
      companyId: 'OTHER_COMPANY',
      employeeId: empId,
      date: dTamper,
      shiftId: 'DAY',
      status: 'Present',
      checkIn: '09:00 AM',
      checkOut: '07:30 PM',
      workingMinutes: 570,
      netWorkedMinutes: 570,
    });
    const tamperRes = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empToken,
        body: { action: 'submit_overtime', date: dTamper, shiftId: 'DAY', reason: 'Cross-tenant attempt' },
      }),
      tamperRes
    );
    assert.equal(tamperRes.statusCode, 404);
  }
);

test('Milestone 1 Regression Unit: Effective policy integration, zero holiday fallback, manager resolution, and display consistency', () => {
  // Fix 1 & 3: No runtime DEFAULT_COMPANY_HOLIDAYS fallback in AttendanceContext, dbService, Calendar, Leave, Manager, Approvals, or compOffHelpers
  for (const rel of [
    '../src/context/AttendanceContext.tsx',
    '../src/services/dbService.ts',
    '../src/components/attendance/AttendanceCalendar.tsx',
    '../src/pages/LeaveManagementPage.tsx',
    '../src/pages/ManagerDashboardPage.tsx',
    '../src/pages/AdminApprovalsPage.tsx',
    '../src/utils/compOffHelpers.ts',
  ]) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.ok(!src.includes('DEFAULT_COMPANY_HOLIDAYS'), `${rel} still references DEFAULT_COMPANY_HOLIDAYS`);
  }

  const settingsSrc = fs.readFileSync(new URL('../src/pages/SettingsPage.tsx', import.meta.url), 'utf8');
  const policyEditorSrc = fs.readFileSync(new URL('../src/components/settings/AttendancePolicyV2Editor.tsx', import.meta.url), 'utf8');
  assert.ok(settingsSrc.includes('loadMergedAttendancePolicy'), 'SettingsPage should load merged v2.1 policy');
  assert.ok((settingsSrc + policyEditorSrc).includes('Scheduled (Future)'), 'SettingsPage/AttendancePolicyV2Editor should badge future-effective policies');

  const dbSrc = fs.readFileSync(new URL('../src/services/dbService.ts', import.meta.url), 'utf8');
  assert.ok(dbSrc.includes('listAttendancePolicyVersionsV21'), 'dbService should read v2.1 policy versions');
  assert.ok(dbSrc.includes('item.id || item.employeeId'), 'mergeById should fall back to employeeId');
  assert.ok(dbSrc.includes('{ ...d.data(), id: d.id }'), 'getEmployees/subscribeToEmployees should preserve doc id');

  const modalSrc = fs.readFileSync(new URL('../src/components/employees/ShiftAssignmentsModal.tsx', import.meta.url), 'utf8');
  assert.ok(modalSrc.includes('effectiveVersion'), 'ShiftAssignmentsModal should prefer effectiveVersion');

  const empMgmtSrc = fs.readFileSync(new URL('../src/pages/EmployeeManagementPage.tsx', import.meta.url), 'utf8');
  assert.ok(empMgmtSrc.includes('emp.managerEmployeeId'), 'EmployeeManagementPage should fall back to managerEmployeeId');

  // Fix 5: Zero-minute Absent consistency & non-empty mobile weekday label
  const cardSrc = fs.readFileSync(new URL('../src/components/attendance/AttendanceCard.tsx', import.meta.url), 'utf8');
  assert.ok(cardSrc.includes('isZeroMinuteAbsent'), 'AttendanceCard should handle zero-minute Absent status');

  const attPageSrc = fs.readFileSync(new URL('../src/pages/AttendancePage.tsx', import.meta.url), 'utf8');
  assert.ok(attPageSrc.includes("effectiveTodayStatus === 'Absent'"), 'AttendancePage should display Absent when effectiveTodayStatus is Absent');

  const histSrc = fs.readFileSync(new URL('../src/pages/AttendanceHistoryPage.tsx', import.meta.url), 'utf8');
  assert.ok(!histSrc.includes('({row.dayName})'), 'AttendanceHistoryPage should not render raw empty ({row.dayName})');

  const dashSrc = fs.readFileSync(new URL('../src/pages/DashboardPage.tsx', import.meta.url), 'utf8');
  assert.ok(!dashSrc.includes('({record.dayName})'), 'DashboardPage should not render raw empty ({record.dayName})');

  const calSrc = fs.readFileSync(new URL('../src/components/attendance/AttendanceCalendar.tsx', import.meta.url), 'utf8');
  assert.ok(!calSrc.includes('{selectedRecord.dayName}, {selectedRecord.date}'), 'AttendanceCalendar should use weekday fallback for selectedRecord');
});

test(
  'Milestone 1 Regression Emulator: GET attendance-policy resolves effectiveVersion ignoring future-dated policy & preserves scheduledFutureVersions',
  { skip: !hasIsolatedEmulator },
  async () => {
    const db = getAdminDb();
    const auth = getAdminAuth();
    const coId = `M1_FPOL_${Date.now()}`;
    const admId = 'ADM_FP1';
    const admUid = `u_${coId}_${admId}`;

    await auth.createUser({ uid: admUid, email: `${admUid}@example.com`, password: 'Password123!' });
    await auth.setCustomUserClaims(admUid, { companyId: coId, employeeId: admId, role: 'admin' });
    await db.doc(`companies/${coId}`).set({ companyId: coId, name: 'Future Policy Co', status: 'Active' });
    await db.doc(`companies/${coId}/employees/${admId}`).set({
      employeeId: admId,
      fullName: 'Admin FP',
      role: 'admin',
      status: 'Active',
      authUid: admUid,
      companyId: coId,
    });

    await publishAttendancePolicyVersion(db, {
      companyId: coId,
      actorEmployeeId: admId,
      actorRole: 'Company Admin',
      input: {
        effectiveFrom: '2026-01-01',
        timezone: 'Asia/Kolkata',
        attendanceCycleStartDay: 1,
        weeklyOffDays: [0],
        holidays: [{ date: '2026-12-24', name: 'Christmas Eve' }],
        defaultShiftId: 'DAY',
        shifts: [
          {
            shiftId: 'DAY',
            code: 'DAY',
            name: 'Day Shift',
            startTime: '09:00',
            endTime: '18:00',
            isOvernight: false,
            maxShiftDurationMinutes: 720,
            gracePeriodMinutes: 15,
            workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
            breakPolicy: { mode: 'punch_tracked', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: 3 },
            overtimePolicy: { enabled: true, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: 180, requiresApproval: true },
          },
          {
            shiftId: 'EVE',
            code: 'EVE',
            name: 'Evening Shift',
            startTime: '14:00',
            endTime: '22:00',
            isOvernight: false,
            maxShiftDurationMinutes: 720,
            gracePeriodMinutes: 15,
            workingHourThresholds: { enabled: true, fullDayMinMinutes: 420, halfDayMinMinutes: 210 },
            breakPolicy: { mode: 'punch_tracked', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: 3 },
            overtimePolicy: { enabled: true, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: 180, requiresApproval: true },
          },
        ],
        absenceProcessingDelayMinutes: 30,
        geofencePolicy: {
          officeLatitude: 13.0827,
          officeLongitude: 80.2707,
          officeAddress: 'HQ',
          geofenceRadiusMeters: 500,
          maxGpsAccuracyMeters: 200,
          enforceOfficeGeofence: true,
          allowRestrictedFieldWork: false,
          defaultAllowedLocationModes: ['Office'],
        },
        earlyDeparturePolicy: { enabled: true, mode: 'flag_only', toleranceMinutes: 15 },
        latePolicy: { countTowardsReporting: true },
        changeReason: 'Active 2026 policy',
      },
    });

    await publishAttendancePolicyVersion(db, {
      companyId: coId,
      actorEmployeeId: admId,
      actorRole: 'Company Admin',
      input: {
        effectiveFrom: '2099-02-01',
        timezone: 'America/New_York',
        attendanceCycleStartDay: 1,
        weeklyOffDays: [0, 6],
        holidays: [],
        defaultShiftId: 'NY_FUTURE',
        shifts: [
          {
            shiftId: 'NY_FUTURE',
            code: 'NY_FUTURE',
            name: 'Future NY Shift',
            startTime: '08:30',
            endTime: '17:30',
            isOvernight: false,
            maxShiftDurationMinutes: 720,
            gracePeriodMinutes: 10,
            workingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
            breakPolicy: { mode: 'punch_tracked', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: 2 },
            overtimePolicy: { enabled: true, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: 120, requiresApproval: true },
          },
        ],
        absenceProcessingDelayMinutes: 30,
        geofencePolicy: {
          officeLatitude: 40.7128,
          officeLongitude: -74.006,
          officeAddress: 'NYC',
          geofenceRadiusMeters: 500,
          maxGpsAccuracyMeters: 200,
          enforceOfficeGeofence: true,
          allowRestrictedFieldWork: false,
          defaultAllowedLocationModes: ['Office'],
        },
        earlyDeparturePolicy: { enabled: true, mode: 'flag_only', toleranceMinutes: 10 },
        latePolicy: { countTowardsReporting: true },
        changeReason: 'Future 2099 policy',
      },
    });

    const admToken = await getIdTokenForUid(admUid);
    const res = createMockRes();
    await settingsHandler(
      createReq({
        method: 'GET',
        url: '/api/admin/settings?op=attendance-policy',
        query: { op: 'attendance-policy' },
        token: admToken,
      }),
      res
    );

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.effectiveVersion.effectiveFrom, '2026-01-01');
    assert.equal(res.body.activeVersion.effectiveFrom, '2026-01-01');
    assert.deepEqual(
      res.body.activeVersion.shifts.map((s) => s.shiftId),
      ['DAY', 'EVE']
    );
    assert.equal(res.body.scheduledFutureVersions.length, 1);
    assert.equal(res.body.scheduledFutureVersions[0].effectiveFrom, '2099-02-01');
  }
);
