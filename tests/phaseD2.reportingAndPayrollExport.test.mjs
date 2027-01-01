import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const {
  calculateEmployeeMonthlyAttendance,
  computeWorkedMinutes,
  generateDailyAttendanceCSV,
  generateMonthlyAttendanceCSV,
  buildMonthlyWorkbookSheets,
  resolveAggregatedDayAttendance,
} = jiti('../src/utils/monthlyAttendanceReport.ts');
const {
  computeEmployeeMonthCalendar,
  groupAttendanceHistoryForDisplay,
  buildAggregatedCalendarDisplayMetrics,
} = jiti('../src/utils/employeeCalendarData.ts');
const settingsHandler = jiti('../api/admin/settings.ts').default;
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

function createReq({ method = 'POST', token = null, query = {}, body = {} }) {
  return {
    method,
    url: '/api/admin/settings?op=payroll-export',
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

test('Phase D.2 Unit: Single/multi-shift (2 & 3 shifts), overnight fallback, rollup dedupe, breaks, OT, calendar parity & CSV/XLSX sanitization', () => {
  // 1. Overnight worked-minute fallback
  assert.equal(computeWorkedMinutes('10:00 PM', '06:30 AM', undefined, true), 510);
  assert.equal(computeWorkedMinutes('10:00 PM', '06:30 AM', undefined, false), 0);

  const emp = {
    employeeId: 'EMP_R',
    fullName: '=SUM(A1)',
    department: 'Eng',
    designation: 'Lead',
    joiningDate: '2025-01-01',
    role: 'Employee',
  };
  const policy = {
    timezone: 'UTC',
    weeklyOffDays: [0, 6],
    holidays: [],
    shiftStart: '09:00',
    shiftEnd: '18:00',
    dayWorkingHourThresholds: { enabled: true, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
    shifts: [
      { shiftId: 'S1', workingHourThresholds: { enabled: true, fullDayMinMinutes: 180, halfDayMinMinutes: 90 } },
      { shiftId: 'S2', workingHourThresholds: { enabled: true, fullDayMinMinutes: 180, halfDayMinMinutes: 90 } },
      { shiftId: 'S3', workingHourThresholds: { enabled: true, fullDayMinMinutes: 120, halfDayMinMinutes: 60 } },
    ],
  };

  const records = [
    // Day 1 (2026-12-01): Historical single-shift record WITHOUT v2.1 fields
    {
      id: 'EMP_R_2026-12-01',
      employeeId: 'EMP_R',
      date: '2026-12-01',
      checkIn: '09:00 AM',
      checkOut: '05:30 PM',
      workingMinutes: 510,
      status: 'Present',
    },
    // Day 2 (2026-12-02): 2 shifts WITH both multi_shift_rollup AND sibling shift docs (must NOT double count!)
    {
      id: 'EMP_R_2026-12-02',
      employeeId: 'EMP_R',
      date: '2026-12-02',
      checkIn: '09:00 AM',
      checkOut: '06:00 PM',
      workingMinutes: 480,
      netWorkedMinutes: 480,
      status: 'Present',
      recordKind: 'multi_shift_rollup',
    },
    {
      id: 'EMP_R_2026-12-02__S1',
      employeeId: 'EMP_R',
      date: '2026-12-02',
      shiftId: 'S1',
      checkIn: '09:00 AM',
      checkOut: '01:30 PM',
      grossWorkedMinutes: 270,
      deductedBreakMinutes: 30,
      netWorkedMinutes: 240,
      workingMinutes: 240,
      overtimeMinutes: 30,
      overtimeStatus: 'Approved',
      approvedOvertimeMinutes: 30,
      status: 'Present',
      recordKind: 'shift',
    },
    {
      id: 'EMP_R_2026-12-02__S2',
      employeeId: 'EMP_R',
      date: '2026-12-02',
      shiftId: 'S2',
      checkIn: '02:00 PM',
      checkOut: '06:00 PM',
      grossWorkedMinutes: 240,
      deductedBreakMinutes: 0,
      netWorkedMinutes: 240,
      workingMinutes: 240,
      overtimeMinutes: 45,
      overtimeStatus: 'Pending', // Pending OT must NOT count in approvedOvertimeMinutes
      approvedOvertimeMinutes: 0,
      status: 'Present',
      recordKind: 'shift',
    },
    // Day 3 (2026-12-03): 3 shifts WITHOUT rollup doc (must aggregate all 3)
    {
      id: 'EMP_R_2026-12-03__S1',
      employeeId: 'EMP_R',
      date: '2026-12-03',
      shiftId: 'S1',
      checkIn: '08:00 AM',
      checkOut: '11:00 AM',
      workingMinutes: 180,
      netWorkedMinutes: 180,
      grossWorkedMinutes: 180,
      status: 'Present',
      recordKind: 'shift',
    },
    {
      id: 'EMP_R_2026-12-03__S2',
      employeeId: 'EMP_R',
      date: '2026-12-03',
      shiftId: 'S2',
      checkIn: '12:00 PM',
      checkOut: '03:00 PM',
      workingMinutes: 180,
      netWorkedMinutes: 180,
      grossWorkedMinutes: 180,
      status: 'Present',
      recordKind: 'shift',
    },
    {
      id: 'EMP_R_2026-12-03__S3',
      employeeId: 'EMP_R',
      date: '2026-12-03',
      shiftId: 'S3',
      checkIn: '04:00 PM',
      checkOut: '06:30 PM',
      workingMinutes: 150,
      netWorkedMinutes: 150,
      grossWorkedMinutes: 150,
      overtimeMinutes: 30,
      overtimeStatus: 'Approved',
      approvedOvertimeMinutes: 30,
      status: 'Present',
      recordKind: 'shift',
    },
    // Day 4 (2026-12-04): Overnight shift without stored workingMinutes (fallback 10:00 PM -> 06:30 AM = 510m)
    {
      id: 'EMP_R_2026-12-04',
      employeeId: 'EMP_R',
      date: '2026-12-04',
      checkIn: '10:00 PM',
      checkOut: '06:30 AM',
      isOvernight: true,
      status: 'Present',
    },
  ];

  const sysDate = new Date('2026-12-10T12:00:00Z');
  const summary = calculateEmployeeMonthlyAttendance(
    emp,
    2026,
    11,
    [],
    [],
    records,
    sysDate,
    policy,
    []
  );

  // 4 Present days: 510 + 480 + 510 + 510 = 2010 net mins; 30m break -> 2040 gross; 60m approved OT
  assert.equal(summary.daysPresent, 4);
  assert.equal(summary.totalNetWorkedMinutes, 2010);
  assert.equal(summary.totalDeductedBreakMinutes, 30);
  assert.equal(summary.totalGrossWorkedMinutes, 2040);
  assert.equal(summary.totalApprovedOvertimeMinutes, 60);

  // Employee calendar parity on the same records
  const cal = computeEmployeeMonthCalendar(emp, 2026, 11, records, [], [], sysDate, policy, []);
  assert.equal(cal.presentDays, 4);
  assert.equal(cal.totalWorkingMinutes, 2010);
  const dec3Cell = cal.cells.find((c) => c.dateStr === '2026-12-03');
  assert.equal(dec3Cell.status, 'Present');
  assert.equal(dec3Cell.workingHours, '8h 30m');

  // CSV & XLSX exports include new columns and sanitize formula injection
  const sumCsv = generateMonthlyAttendanceCSV([summary], 11, 2026);
  assert.match(sumCsv, /Gross Worked \(Mins\),Net Worked \(Mins\),Deducted Break \(Mins\),Approved Overtime \(Mins\)/);
  assert.match(sumCsv, /'=SUM\(A1\)/);
  assert.match(sumCsv, /,2040,2010,30,60/);

  const dayCsv = generateDailyAttendanceCSV([summary], 11, 2026);
  assert.match(dayCsv, /2026-12-02,.*510,480,30,30/);

  const sheets = buildMonthlyWorkbookSheets([summary], 11, 2026, true);
  assert.equal(sheets.length, 2);
  assert.equal(sheets[0].rows[2].length, 32);
  assert.equal(sheets[1].rows[1].length, 20);
});

test(
  'Phase D.2 Emulator: Data-only overtime payroll export, idempotency, duplicate prevention, RBAC & tenant isolation',
  { skip: !EMULATOR_READY && 'Requires isolated Firebase Emulator (firebase.ci.json)' },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const cid = 'CO_PHASE_D2_OT_EXP';
    const otherCid = 'CO_PHASE_D2_OTHER';
    const ts = Date.now();

    const [adm, mgr, emp, superAdm, otherAdm] = await Promise.all([
      createToken(auth, `adm_d2_${ts}@d2.local`, { companyId: cid, employeeId: 'ADM_D2', role: 'admin' }),
      createToken(auth, `mgr_d2_${ts}@d2.local`, { companyId: cid, employeeId: 'MGR_D2', role: 'manager' }),
      createToken(auth, `emp_d2_${ts}@d2.local`, { companyId: cid, employeeId: 'EMP_D2', role: 'employee' }),
      createToken(auth, `sa_d2_${ts}@d2.local`, { role: 'super_admin', superAdminId: 'SA_D2', authVersion: 1 }),
      createToken(auth, `oadm_d2_${ts}@d2.local`, { companyId: otherCid, employeeId: 'OADM_D2', role: 'admin' }),
    ]);

    await Promise.all([
      db.doc(`companies/${cid}`).set({ companyId: cid, companyName: 'D2 Export Co', status: 'Active' }),
      db.doc(`companies/${otherCid}`).set({ companyId: otherCid, companyName: 'Other D2 Co', status: 'Active' }),
      db.doc(`companies/${cid}/employees/ADM_D2`).set({ employeeId: 'ADM_D2', companyId: cid, fullName: 'Admin D2', role: 'admin', status: 'Active', authUid: adm.uid }),
      db.doc(`companies/${cid}/employees/MGR_D2`).set({ employeeId: 'MGR_D2', companyId: cid, fullName: 'Mgr D2', role: 'manager', status: 'Active', authUid: mgr.uid }),
      db.doc(`companies/${cid}/employees/EMP_D2`).set({ employeeId: 'EMP_D2', companyId: cid, fullName: '=EMP_FORMULA', role: 'employee', status: 'Active', authUid: emp.uid }),
      db.doc(`companies/${otherCid}/employees/OADM_D2`).set({ employeeId: 'OADM_D2', companyId: otherCid, fullName: 'Other Adm', role: 'admin', status: 'Active', authUid: otherAdm.uid }),
      db.doc(`companies/${cid}/overtime_requests/OT_APP_1`).set({
        id: 'OT_APP_1', companyId: cid, employeeId: 'EMP_D2', employeeName: '=EMP_FORMULA',
        date: '2026-12-10', shiftId: 'DAY', attendanceDocId: 'EMP_D2_2026-12-10',
        calculatedOvertimeMinutes: 90, requestedOvertimeMinutes: 90, approvedOvertimeMinutes: 90,
        netWorkedMinutes: 570, reason: 'Deploy', status: 'Approved', appliedDate: '2026-12-10',
        reviewedBy: 'Mgr D2', reviewedAt: '2026-12-11T10:00:00Z',
      }),
      db.doc(`companies/${cid}/overtime_requests/OT_PEND_1`).set({
        id: 'OT_PEND_1', companyId: cid, employeeId: 'EMP_D2', employeeName: '=EMP_FORMULA',
        date: '2026-12-11', shiftId: 'DAY', attendanceDocId: 'EMP_D2_2026-12-11',
        calculatedOvertimeMinutes: 60, requestedOvertimeMinutes: 60, approvedOvertimeMinutes: 0,
        netWorkedMinutes: 540, reason: 'Pending OT', status: 'Pending', appliedDate: '2026-12-11',
      }),
    ]);

    // RBAC & tenant isolation
    for (const tok of [mgr.idToken, emp.idToken, superAdm.idToken]) {
      const r = createMockRes();
      await settingsHandler(createReq({ method: 'POST', token: tok, query: { op: 'payroll-export' }, body: { action: 'create_export_batch', exportType: 'overtime_payout', payrollPeriod: '2026-12', idempotencyKey: 'OT_RBAC_1' } }), r);
      assert.equal(r.statusCode, 403);
    }
    const cross = createMockRes();
    await settingsHandler(createReq({ method: 'POST', token: otherAdm.idToken, query: { op: 'payroll-export', companyId: cid }, body: { action: 'create_export_batch', exportType: 'overtime_payout', payrollPeriod: '2026-12', idempotencyKey: 'OT_CROSS_1' } }), cross);
    assert.equal(cross.statusCode, 403);

    // Create overtime export batch
    const createRes = createMockRes();
    await settingsHandler(
      createReq({
        method: 'POST',
        token: adm.idToken,
        query: { op: 'payroll-export' },
        body: { action: 'create_export_batch', exportType: 'overtime_payout', payrollPeriod: '2026-12', monthKey: '2026-12', idempotencyKey: 'OT_DEC_001' },
      }),
      createRes
    );
    assert.equal(createRes.statusCode, 200, JSON.stringify(createRes.body));
    assert.equal(createRes.body.batch.batchId, 'PAYEXP_OT_OT_DEC_001');
    assert.equal(createRes.body.batch.recordCount, 1);
    assert.equal(createRes.body.batch.totalApprovedOvertimeMinutes, 90);
    assert.equal(createRes.body.batch.totalApprovedOvertimeHours, '1.50');
    assert.equal(createRes.body.batch.totalPayoutPaise, undefined); // Data-only: no monetary values
    assert.match(createRes.body.csv, /'=EMP_FORMULA/);
    assert.match(createRes.body.csv, /,90,1\.50,/);

    // Idempotent replay with same key
    const replayRes = createMockRes();
    await settingsHandler(
      createReq({
        method: 'POST',
        token: adm.idToken,
        query: { op: 'payroll-export' },
        body: { action: 'create_export_batch', exportType: 'overtime_payout', payrollPeriod: '2026-12', monthKey: '2026-12', idempotencyKey: 'OT_DEC_001' },
      }),
      replayRes
    );
    assert.equal(replayRes.statusCode, 200);
    assert.equal(replayRes.body.idempotentReplay, true);

    // Duplicate export prevention with a NEW key -> 400 (no unexported eligible records)
    const dupRes = createMockRes();
    await settingsHandler(
      createReq({
        method: 'POST',
        token: adm.idToken,
        query: { op: 'payroll-export' },
        body: { action: 'create_export_batch', exportType: 'overtime_payout', payrollPeriod: '2026-12', monthKey: '2026-12', idempotencyKey: 'OT_DEC_002' },
      }),
      dupRes
    );
    assert.equal(dupRes.statusCode, 400);

    // Export history & CSV re-download
    const histRes = createMockRes();
    await settingsHandler(
      createReq({ method: 'GET', token: adm.idToken, query: { op: 'payroll-export', exportType: 'overtime_payout' } }),
      histRes
    );
    assert.equal(histRes.statusCode, 200);
    assert.equal(histRes.body.batches.length, 1);
    assert.equal(histRes.body.batches[0].batchId, 'PAYEXP_OT_OT_DEC_001');

    // Invalid monthKey rejected with HTTP 400
    const badMonthRes = createMockRes();
    await settingsHandler(
      createReq({
        method: 'POST',
        token: adm.idToken,
        query: { op: 'payroll-export' },
        body: {
          action: 'create_export_batch',
          exportType: 'overtime_payout',
          payrollPeriod: '2026-12',
          monthKey: '2026-1',
          idempotencyKey: 'OT_BAD_MONTH_1',
        },
      }),
      badMonthRes
    );
    assert.equal(badMonthRes.statusCode, 400);
    assert.match(String(badMonthRes.body?.error || ''), /YYYY-MM/);
  }
);

test('Phase D.2 Remediation: rollup zero-minutes fallback, calendar Incomplete parity, and overtime index', () => {
  const emp = {
    employeeId: 'EMP_REM_1',
    fullName: 'Remediation Tester',
    role: 'Employee',
    department: 'Ops',
    shift: 'General',
    joiningDate: '2026-01-01',
    status: 'Active',
  };
  const policy = {
    shiftStart: '09:00',
    shiftEnd: '18:00',
    gracePeriodMinutes: 15,
    halfDayThresholdHours: 4,
    fullDayThresholdHours: 8,
    weeklyOffDays: [0],
    holidays: [],
  };
  const systemDate = new Date('2026-12-20T18:00:00+05:30');
  const nowIst = { dateStr: '2026-12-20', minutesSinceMidnight: 1080 };

  // 1. multi_shift_rollup with workingMinutes: 0 + sibling shift docs (1 Absent + 1 Present with gap)
  // Must NOT return 0 and must NOT inflate to checkOut - checkIn span (09:00..18:00 = 540 mins)
  const dayAgg = resolveAggregatedDayAttendance({
    recordsForDate: [
      {
        id: 'EMP_REM_1_2026-12-10',
        employeeId: 'EMP_REM_1',
        employeeName: 'Remediation Tester',
        date: '2026-12-10',
        dayName: 'Thu',
        checkIn: '09:00',
        checkOut: '18:00',
        workingMinutes: 0,
        workingHours: '0h 0m',
        breakDuration: '-',
        status: 'Present',
        recordKind: 'multi_shift_rollup',
      },
      {
        id: 'EMP_REM_1_2026-12-10__SHIFT_1',
        employeeId: 'EMP_REM_1',
        employeeName: 'Remediation Tester',
        date: '2026-12-10',
        dayName: 'Thu',
        shiftId: 'SHIFT_1',
        checkIn: '09:00',
        checkOut: '09:10',
        workingMinutes: 0,
        netWorkedMinutes: 0,
        grossWorkedMinutes: 0,
        deductedBreakMinutes: 0,
        status: 'Absent',
        recordKind: 'shift',
      },
      {
        id: 'EMP_REM_1_2026-12-10__SHIFT_2',
        employeeId: 'EMP_REM_1',
        employeeName: 'Remediation Tester',
        date: '2026-12-10',
        dayName: 'Thu',
        shiftId: 'SHIFT_2',
        checkIn: '14:00',
        checkOut: '18:00',
        workingMinutes: 240,
        netWorkedMinutes: 240,
        grossWorkedMinutes: 255,
        deductedBreakMinutes: 15,
        status: 'Present',
        recordKind: 'shift',
      },
    ],
    employee: emp,
    dateStr: '2026-12-10',
    nowIst,
    policy,
    leavePolicy: null,
    leavesForDate: [],
    regularizationsForDate: [],
    compOffCreditsForDate: [],
  });
  assert.equal(dayAgg.netWorkedMinutes, 240);
  assert.equal(dayAgg.grossWorkedMinutes, 255);
  assert.equal(dayAgg.deductedBreakMinutes, 15);

  // 2. Non-finalized (Incomplete) multi-shift day: calendar totalWorkingMinutes must match monthly totalNetWorkedMinutes
  const incompleteRecords = [
    {
      id: 'EMP_REM_1_2026-12-11__S1',
      employeeId: 'EMP_REM_1',
      employeeName: 'Remediation Tester',
      date: '2026-12-11',
      dayName: 'Fri',
      shiftId: 'S1',
      checkIn: '09:00',
      checkOut: '13:00',
      workingMinutes: 240,
      netWorkedMinutes: 240,
      grossWorkedMinutes: 240,
      deductedBreakMinutes: 0,
      status: 'Present',
      recordKind: 'shift',
    },
    {
      id: 'EMP_REM_1_2026-12-11__S2',
      employeeId: 'EMP_REM_1',
      employeeName: 'Remediation Tester',
      date: '2026-12-11',
      dayName: 'Fri',
      shiftId: 'S2',
      checkIn: '14:00',
      checkOut: null,
      workingMinutes: 0,
      netWorkedMinutes: 0,
      grossWorkedMinutes: 0,
      deductedBreakMinutes: 0,
      status: 'Incomplete',
      recordKind: 'shift',
    },
  ];
  const monthly = calculateEmployeeMonthlyAttendance(
    emp,
    2026,
    11,
    [],
    [],
    incompleteRecords,
    systemDate,
    policy
  );
  const calendar = computeEmployeeMonthCalendar(
    emp,
    2026,
    11,
    incompleteRecords,
    [],
    [],
    systemDate,
    policy
  );
  assert.equal(monthly.totalNetWorkedMinutes, 240);
  assert.equal(calendar.totalWorkingMinutes, monthly.totalNetWorkedMinutes);

  // 3. firestore.indexes.json includes overtime_requests [status ASC, date DESC]
  const idxRaw = fs.readFileSync(path.resolve(process.cwd(), 'firestore.indexes.json'), 'utf8');
  const idxJson = JSON.parse(idxRaw);
  const hasOtIndex = Array.isArray(idxJson.indexes) && idxJson.indexes.some(
    (idx) =>
      idx.collectionGroup === 'overtime_requests' &&
      Array.isArray(idx.fields) &&
      idx.fields.length === 2 &&
      idx.fields[0].fieldPath === 'status' &&
      idx.fields[0].order === 'ASCENDING' &&
      idx.fields[1].fieldPath === 'date' &&
      idx.fields[1].order === 'DESCENDING'
  );
  assert.equal(hasOtIndex, true);
});

test('Phase D.2 UI Correction: Calendar day-detail metrics and Attendance History multi-shift grouping', () => {
  const emp = {
    employeeId: 'EMP_UI_1',
    fullName: 'UI Tester',
    role: 'Employee',
    department: 'Ops',
    shift: 'General',
    joiningDate: '2026-01-01',
    status: 'Active',
  };
  const policy = {
    shiftStart: '09:00',
    shiftEnd: '18:00',
    gracePeriodMinutes: 15,
    halfDayThresholdHours: 4,
    fullDayThresholdHours: 8,
    weeklyOffDays: [0],
    holidays: [],
  };
  const nowIst = { dateStr: '2026-12-20', minutesSinceMidnight: 1080 };

  // 1. Single-shift record without pre-formatted workingHours / breakDuration strings
  const singleAgg = resolveAggregatedDayAttendance({
    recordsForDate: [
      {
        id: 'EMP_UI_1_2026-12-01',
        employeeId: 'EMP_UI_1',
        date: '2026-12-01',
        dayName: 'Tue',
        checkIn: '09:00',
        checkOut: '18:00',
        workingMinutes: 510,
        netWorkedMinutes: 510,
        grossWorkedMinutes: 540,
        deductedBreakMinutes: 30,
        status: 'Present',
      },
    ],
    employee: emp,
    dateStr: '2026-12-01',
    nowIst,
    policy,
    leavePolicy: null,
    leavesForDate: [],
    regularizationsForDate: [],
    compOffCreditsForDate: [],
  });
  const singleMetrics = buildAggregatedCalendarDisplayMetrics(singleAgg);
  assert.equal(singleMetrics.workingHours, '8h 30m');
  assert.equal(singleMetrics.breakDuration, '30m');

  // 2. Multi-shift rollup + sibling shift docs without pre-formatted strings
  const multiRecords = [
    {
      id: 'EMP_UI_1_2026-12-02',
      employeeId: 'EMP_UI_1',
      date: '2026-12-02',
      dayName: 'Wed',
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
      id: 'EMP_UI_1_2026-12-02__S1',
      employeeId: 'EMP_UI_1',
      date: '2026-12-02',
      dayName: 'Wed',
      shiftId: 'S1',
      checkIn: '09:00',
      checkOut: '13:00',
      workingMinutes: 240,
      netWorkedMinutes: 240,
      deductedBreakMinutes: 15,
      status: 'Present',
      recordKind: 'shift',
    },
    {
      id: 'EMP_UI_1_2026-12-02__S2',
      employeeId: 'EMP_UI_1',
      date: '2026-12-02',
      dayName: 'Wed',
      shiftId: 'S2',
      checkIn: '14:00',
      checkOut: '18:00',
      workingMinutes: 240,
      netWorkedMinutes: 240,
      deductedBreakMinutes: 15,
      status: 'Present',
      recordKind: 'shift',
    },
  ];
  const multiAgg = resolveAggregatedDayAttendance({
    recordsForDate: multiRecords,
    employee: emp,
    dateStr: '2026-12-02',
    nowIst,
    policy,
    leavePolicy: null,
    leavesForDate: [],
    regularizationsForDate: [],
    compOffCreditsForDate: [],
  });
  const multiMetrics = buildAggregatedCalendarDisplayMetrics(multiAgg);
  assert.equal(multiMetrics.workingHours, '8h 00m');
  assert.equal(multiMetrics.breakDuration, '30m');

  // 3. Attendance History grouping deduplicates rollup + sibling shift docs & preserves shiftDetails
  const rawHistory = [
    {
      id: 'EMP_UI_1_2026-12-01',
      employeeId: 'EMP_UI_1',
      date: '2026-12-01',
      dayName: 'Tue',
      checkIn: '09:00',
      checkOut: '18:00',
      workingMinutes: 510,
      netWorkedMinutes: 510,
      status: 'Present',
    },
    ...multiRecords,
  ];
  const snapshotBefore = JSON.stringify(rawHistory);
  const grouped = groupAttendanceHistoryForDisplay(rawHistory);
  assert.equal(JSON.stringify(rawHistory), snapshotBefore); // underlying records untouched
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].date, '2026-12-02');
  assert.equal(grouped[0].workingHours, '8h 00m');
  assert.equal(grouped[0].shiftDetails.length, 2);
  assert.deepEqual(
    grouped[0].shiftDetails.map((s) => s.shiftId),
    ['S1', 'S2']
  );
  assert.equal(grouped[1].date, '2026-12-01');
  assert.equal(grouped[1].workingHours, '8h 30m');
  assert.equal(grouped[1].shiftDetails.length, 0);

  // 4. Stale multi_shift_rollup ('0h 0m', workingMinutes: 0) with positive sibling shift netWorkedMinutes
  const staleRollupGrouped = groupAttendanceHistoryForDisplay([
    {
      id: 'EMP_UI_1_2026-12-03',
      employeeId: 'EMP_UI_1',
      date: '2026-12-03',
      dayName: 'Thu',
      checkIn: '09:00',
      checkOut: '18:00',
      workingMinutes: 0,
      workingHours: '0h 0m',
      status: 'Present',
      recordKind: 'multi_shift_rollup',
    },
    {
      id: 'EMP_UI_1_2026-12-03__S1',
      employeeId: 'EMP_UI_1',
      date: '2026-12-03',
      dayName: 'Thu',
      shiftId: 'S1',
      checkIn: '09:00',
      checkOut: '13:00',
      workingMinutes: 240,
      netWorkedMinutes: 240,
      status: 'Present',
      recordKind: 'shift',
    },
    {
      id: 'EMP_UI_1_2026-12-03__S2',
      employeeId: 'EMP_UI_1',
      date: '2026-12-03',
      dayName: 'Thu',
      shiftId: 'S2',
      checkIn: '14:00',
      checkOut: '18:00',
      workingMinutes: 240,
      netWorkedMinutes: 240,
      status: 'Present',
      recordKind: 'shift',
    },
  ]);
  assert.equal(staleRollupGrouped.length, 1);
  assert.equal(staleRollupGrouped[0].workingMinutes, 480);
  assert.equal(staleRollupGrouped[0].workingHours, '8h 00m');
  assert.equal(staleRollupGrouped[0].shiftDetails.length, 2);
});

test('Phase 1 DEF-2: Unfinalized multi-shift day with closed S1 preserves checkOut without false Missing Check-Out', async () => {
  const { syncMultiShiftCanonicalRollupInTx } = jiti('../api/attendance/_breakAndShiftEngine.ts');
  const employee = { employeeId: 'EMP_DEF2', fullName: 'DEF2 Tester', joiningDate: '2026-01-01', role: 'employee' };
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

  // 1. Verify syncMultiShiftCanonicalRollupInTx preserves S1 checkOut while keeping day Incomplete and payableDays=0
  const written = [];
  const fakeDb = { doc: (path) => ({ path }) };
  const fakeTx = { set: (ref, data) => written.push({ path: ref.path, data }) };
  await syncMultiShiftCanonicalRollupInTx({
    tx: fakeTx,
    db: fakeDb,
    companyId: 'COMP_DEF2',
    employeeId: 'EMP_DEF2',
    employeeName: 'DEF2 Tester',
    managerEmployeeId: 'MGR_1',
    joiningDate: '2026-01-01',
    relievingDate: null,
    shiftDate: '2026-12-29',
    dayName: 'Tue',
    policyVersion: policy,
    settings: null,
    shiftDocs: [
      {
        id: 'EMP_DEF2_2026-12-29__S1',
        employeeId: 'EMP_DEF2',
        date: '2026-12-29',
        shiftId: 'S1',
        checkIn: '10:55 PM',
        checkOut: '10:56 PM',
        checkInTimestampMs: 1798565100000,
        checkOutTimestampMs: 1798565160000,
        workingMinutes: 1,
        netWorkedMinutes: 1,
        status: 'Present',
        recordKind: 'shift',
      },
    ],
    expectedShiftCount: 2,
    nowIst: { dateStr: '2026-12-29', minutesSinceMidnight: 23 * 60 },
  });
  assert.equal(written.length, 1);
  const syncedRollup = written[0].data;
  assert.equal(syncedRollup.recordKind, 'multi_shift_rollup');
  assert.equal(syncedRollup.checkIn, '10:55 PM');
  assert.equal(syncedRollup.checkOut, '10:56 PM');
  assert.equal(syncedRollup.status, 'Incomplete');
  assert.equal(syncedRollup.isIncomplete, true);
  assert.equal(syncedRollup.hasOpenShift, false);
  assert.equal(syncedRollup.payableDays, 0);

  // 2. Verify resolveAggregatedDayAttendance & computeEmployeeMonthCalendar on both synced rollup AND legacy checkOut=null rollup
  for (const rollupCheckOut of ['10:56 PM', null]) {
    const records = [
      { ...syncedRollup, checkOut: rollupCheckOut },
      {
        id: 'EMP_DEF2_2026-12-29__S1',
        employeeId: 'EMP_DEF2',
        date: '2026-12-29',
        shiftId: 'S1',
        checkIn: '10:55 PM',
        checkOut: '10:56 PM',
        checkInTimestampMs: 1798565100000,
        checkOutTimestampMs: 1798565160000,
        workingMinutes: 1,
        netWorkedMinutes: 1,
        status: 'Present',
        recordKind: 'shift',
      },
    ];
    const agg = resolveAggregatedDayAttendance({
      recordsForDate: records,
      employee,
      dateStr: '2026-12-29',
      nowIst: { dateStr: '2026-12-29', minutesSinceMidnight: 23 * 60 },
      policy,
      leavesForDate: [],
      regularizationsForDate: [],
      compOffCreditsForDate: [],
    });
    assert.equal(agg.resolved.status, 'Incomplete');
    assert.equal(agg.resolved.checkIn, '10:55 PM');
    assert.equal(agg.resolved.checkOut, '10:56 PM');
    assert.equal(agg.resolved.payableDays, 0);
    assert.ok(!agg.resolved.notes.includes('Missing Check-Out punch'), 'Must not report Missing Check-Out when S1 is closed');
    assert.equal(agg.resolved.notes, 'Shift completed — remaining assigned shift pending');

    const cal = computeEmployeeMonthCalendar(
      employee,
      2026,
      11,
      records,
      [],
      [],
      new Date('2026-12-29T17:30:00Z'),
      policy
    );
    const cell29 = cal.cells.find((c) => c.dateStr === '2026-12-29');
    assert.equal(cell29.status, 'Incomplete');
    assert.equal(cell29.checkOut, '10:56 PM');
    assert.equal(cell29.subLabel, 'Shift Pending');
    assert.equal(cell29.payableDays, 0);
  }

  // 3. Genuinely open shift (S1 checked in, NOT checked out) on past/report day MUST still report Missing Check-Out punch
  const openShiftRecords = [
    {
      ...syncedRollup,
      checkOut: null,
      hasOpenShift: true,
      workingMinutes: 0,
    },
    {
      id: 'EMP_DEF2_2026-12-28__S1',
      employeeId: 'EMP_DEF2',
      date: '2026-12-28',
      shiftId: 'S1',
      checkIn: '09:00 AM',
      checkOut: null,
      checkInTimestampMs: 1798448400000,
      workingMinutes: 0,
      status: 'Incomplete',
      recordKind: 'shift',
    },
  ];
  const openAgg = resolveAggregatedDayAttendance({
    recordsForDate: openShiftRecords,
    employee,
    dateStr: '2026-12-28',
    nowIst: { dateStr: '2026-12-29', minutesSinceMidnight: 23 * 60 },
    policy,
    leavesForDate: [],
    regularizationsForDate: [],
    compOffCreditsForDate: [],
  });
  assert.equal(openAgg.resolved.status, 'Incomplete');
  assert.equal(openAgg.resolved.checkOut, null);
  assert.ok(openAgg.resolved.notes.includes('Missing Check-Out punch'));

  // 4. Weekly Off day (2026-12-27 Sunday) with unfinalized closed multi-shift rollup must preserve Weekly Off status
  const woAgg = resolveAggregatedDayAttendance({
    recordsForDate: [
      { ...syncedRollup, date: '2026-12-27', checkOut: '01:00 PM' },
      {
        id: 'EMP_DEF2_2026-12-27__S1',
        employeeId: 'EMP_DEF2',
        date: '2026-12-27',
        shiftId: 'S1',
        checkIn: '09:00 AM',
        checkOut: '01:00 PM',
        workingMinutes: 240,
        status: 'Present',
        recordKind: 'shift',
      },
    ],
    employee,
    dateStr: '2026-12-27',
    nowIst: { dateStr: '2026-12-29', minutesSinceMidnight: 23 * 60 },
    policy,
    leavesForDate: [],
    regularizationsForDate: [],
    compOffCreditsForDate: [],
  });
  assert.equal(woAgg.resolved.status, 'Weekly Off – Pending Approval');
});
