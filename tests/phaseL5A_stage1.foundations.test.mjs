import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const {
  calculateLeaveDaysAndDates,
  normalizeLeaveCategoryPolicyConfig,
  resolveLeaveCategoryBalancePreview,
  validateLeavePolicyConfig,
} = jiti('../src/utils/leavePolicyEngine.ts');
const {
  isUnpaidLeaveRecord,
  resolveDailyAttendanceStatus,
  resolveMultiShiftDailyAttendance,
} = jiti('../src/utils/attendanceStatusEngine.ts');
const { calculateAllEmployeesMonthlyAttendance } = jiti('../src/utils/monthlyAttendanceReport.ts');
const { evaluateOptionAReadinessFromDocs } = jiti('../api/admin/_leaveMigration.ts');
const { resolveEffectiveAndUpcomingPolicy, handleLeavePolicyRequest } = jiti('../api/admin/_leaveFoundation.ts');
const { getAdminAuth, getAdminDb, getCompanyNowParts } = jiti('../api/_lib/firebaseAdmin.ts');

function makeBasePolicy(overrides = {}) {
  return {
    companyId: 'CO_L5A1',
    activeVersionId: 'v_base',
    effectiveFrom: '2026-01-01',
    leaveYearType: 'jan_dec',
    leaveYearStartMonth: 1,
    leaveYearStartDay: 1,
    sandwichLeaveEnabled: false,
    probationPolicy: {
      enabled: true,
      durationMonths: 3,
      blockPaidLeaveDuringProbation: true,
      roundingUnit: 0.5,
      roundingMode: 'half_up',
    },
    resignationPolicy: {
      settlementEnabled: true,
      excludeUnearnedAdvanceFromSettlement: true,
      flagExcessUsedForPayrollReview: true,
      requireAdminApproval: true,
    },
    categories: [
      normalizeLeaveCategoryPolicyConfig({
        code: 'CL',
        name: 'Casual Leave',
        isPaid: true,
        annualEntitlement: 12,
      }),
      normalizeLeaveCategoryPolicyConfig({
        code: 'SAB',
        name: 'Sabbatical',
        isPaid: false,
        annualEntitlement: 0,
      }),
    ],
    ...overrides,
  };
}

test('L5-A.2 Stage 1 Unit: Findings 1, 2, 4, 5, 8 + policy validation & cutover readiness', () => {
  const policy = makeBasePolicy();

  // --- Policy validation: requiresApproval: false rejected & preserved during normalization ---
  const badCat = normalizeLeaveCategoryPolicyConfig({
    code: 'CL',
    name: 'Casual Leave',
    requiresApproval: false,
  });
  assert.equal(badCat.requiresApproval, false);
  const valErrors = validateLeavePolicyConfig(makeBasePolicy({ categories: [badCat] }));
  assert.ok(valErrors.some((e) => e.includes('requiresApproval must be true')));

  // --- Finding 5: Sandwich leave inclusive calendar-day counting & sandwichApplied flag ---
  // Fri 2026-12-18 to Mon 2026-12-21 (Sat/Sun off) -> 4 days, sandwichApplied: true
  const friMon = calculateLeaveDaysAndDates({
    fromDate: '2026-12-18',
    toDate: '2026-12-21',
    sandwichLeaveEnabled: true,
    workingDates: ['2026-12-18', '2026-12-21'],
  });
  assert.equal(friMon.days, 4);
  assert.deepEqual(friMon.activeDates, ['2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21']);
  assert.equal(friMon.sandwichApplied, true);

  // Sat 2026-12-19 to Mon 2026-12-21 -> 3 days, sandwichApplied: true
  const satMon = calculateLeaveDaysAndDates({
    fromDate: '2026-12-19',
    toDate: '2026-12-21',
    sandwichLeaveEnabled: true,
    workingDates: ['2026-12-21'],
  });
  assert.equal(satMon.days, 3);
  assert.deepEqual(satMon.activeDates, ['2026-12-19', '2026-12-20', '2026-12-21']);
  assert.equal(satMon.sandwichApplied, true);

  // Weekday-only Mon 2026-12-14 to Wed 2026-12-16 -> 3 days, sandwichApplied: false (Finding 5)
  const monWed = calculateLeaveDaysAndDates({
    fromDate: '2026-12-14',
    toDate: '2026-12-16',
    sandwichLeaveEnabled: true,
    workingDates: ['2026-12-14', '2026-12-15', '2026-12-16'],
  });
  assert.equal(monWed.days, 3);
  assert.equal(monWed.sandwichApplied, false);

  // Half-day, permission, single-day, 0 working days boundaries
  assert.equal(
    calculateLeaveDaysAndDates({
      fromDate: '2026-12-14',
      toDate: '2026-12-14',
      isHalfDay: true,
      sandwichLeaveEnabled: true,
      workingDates: ['2026-12-14'],
    }).days,
    0.5
  );
  assert.equal(
    calculateLeaveDaysAndDates({
      fromDate: '2026-12-14',
      toDate: '2026-12-14',
      isPermission: true,
      sandwichLeaveEnabled: true,
      workingDates: ['2026-12-14'],
    }).days,
    0.25
  );
  assert.equal(
    calculateLeaveDaysAndDates({
      fromDate: '2026-12-19',
      toDate: '2026-12-20',
      sandwichLeaveEnabled: true,
      workingDates: [],
    }).days,
    0
  );

  // --- Finding 4: Persisted isPaid === true takes precedence over later policy toggle ---
  const previewPaidPersisted = resolveLeaveCategoryBalancePreview({
    leaveType: 'Sabbatical',
    categoryCode: 'SAB',
    isPaid: true,
    policyVersionId: 'v_base',
    leaveYearKey: '2026',
    days: 2,
    status: 'Pending',
    empBalances: {
      casualLeave: { available: 5 },
      sickLeave: { available: 5 },
      earnedLeave: { available: 5 },
      permissionsRemaining: 2,
      permissionsTotal: 2,
      categories: { SAB: { categoryName: 'Sabbatical', available: 3, pendingReserved: 2 } },
    },
    effectivePolicy: policy, // SAB is isPaid: false in current policy, but request has persisted isPaid: true
  });
  assert.equal(previewPaidPersisted.isQuotaTracked, true);
  assert.equal(previewPaidPersisted.wasReservedOnSubmit, true);

  const previewUnpaidPersisted = resolveLeaveCategoryBalancePreview({
    leaveType: 'Casual Leave',
    categoryCode: 'CL',
    isPaid: false,
    policyVersionId: 'v_base',
    leaveYearKey: '2026',
    days: 2,
    status: 'Pending',
    empBalances: {
      casualLeave: { available: 5 },
      sickLeave: { available: 5 },
      earnedLeave: { available: 5 },
      permissionsRemaining: 2,
      permissionsTotal: 2,
    },
    effectivePolicy: policy,
  });
  assert.equal(previewUnpaidPersisted.isQuotaTracked, false);
  assert.equal(previewUnpaidPersisted.wasReservedOnSubmit, false);

  // --- Finding 1: calculateAllEmployeesMonthlyAttendance forwards leavePolicy ---
  const emp = {
    employeeId: 'EMP_SAB',
    fullName: 'Sabbatical Tester',
    department: 'Engineering',
    designation: 'Engineer',
    joiningDate: '2025-01-01',
    status: 'Active',
  };
  // Historical custom unpaid leave WITHOUT persisted `isPaid` field
  const histUnpaidLeave = {
    id: 'LR_HIST_SAB',
    employeeId: 'EMP_SAB',
    employeeName: 'Sabbatical Tester',
    category: 'Leave',
    categoryCode: 'SAB',
    leaveType: 'Sabbatical',
    fromDate: '2026-12-14',
    toDate: '2026-12-14',
    days: 1,
    reason: 'Personal sabbatical',
    status: 'Approved',
    appliedDate: '2026-12-10',
  };
  assert.equal(isUnpaidLeaveRecord(histUnpaidLeave, policy), true);
  assert.equal(isUnpaidLeaveRecord({ ...histUnpaidLeave, isPaid: true }, policy), false);

  const summaries = calculateAllEmployeesMonthlyAttendance({
    employees: [emp],
    year: 2026,
    month: 11, // Dec 2026
    leaves: [histUnpaidLeave],
    regularizations: [],
    historicalRecords: [],
    systemDate: new Date('2026-12-20T12:00:00Z'),
    calendarPolicy: { timezone: 'Asia/Kolkata', weeklyOffDays: [0, 6], holidays: [] },
    leavePolicy: policy,
  });
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].approvedUnpaidLeaveDays, 1);
  assert.equal(summaries[0].approvedPaidLeaveDays, 0);
  const dec14 = summaries[0].dailyRecords.find((d) => d.date === '2026-12-14');
  assert.equal(dec14?.payableDays, 0);
  assert.equal(dec14?.lossOfPayDays, 1);

  // --- Finding 8: rawStatus === 'Leave' attendance doc respects unpaid leave ---
  const rawLeaveRes = resolveDailyAttendanceStatus({
    employee: { employeeId: 'EMP_SAB', joiningDate: '2025-01-01' },
    dateStr: '2026-12-14',
    nowIst: { dateStr: '2026-12-20', minutesSinceMidnight: 720 },
    policy: { timezone: 'Asia/Kolkata', weeklyOffDays: [0, 6], holidays: [] },
    leavePolicy: policy,
    attendanceRecord: { date: '2026-12-14', status: 'Leave' },
    leavesForDate: [histUnpaidLeave],
  });
  assert.equal(rawLeaveRes.status, 'Leave');
  assert.equal(rawLeaveRes.payableDays, 0);
  assert.equal(rawLeaveRes.lossOfPayDays, 1);
  assert.equal(rawLeaveRes.isPaidDay, false);

  // --- Finding 2: resolveMultiShiftDailyAttendance uses isUnpaidLeaveRecord ---
  const halfShift = {
    status: 'Half Day',
    checkIn: '09:00',
    checkOut: '13:00',
    workingMinutes: 240,
    isLate: false,
    lateMinutes: 0,
    isEarlyDeparture: false,
    earlyDepartureMinutes: 0,
    isHalfDay: true,
    isWorkedOffDay: false,
    isWeekend: false,
    isHoliday: false,
    isRegularized: false,
    isRegularizationPending: false,
    payableDays: 0.5,
    lossOfPayDays: 0.5,
    isPaidDay: true,
    isBeforeCutoff: false,
    isOutOfEmployment: false,
    isFuture: false,
    hasPermission: false,
    notes: 'Half shift',
  };
  const multiUnpaid = resolveMultiShiftDailyAttendance({
    shiftResults: [halfShift],
    shiftsThresholdsAllEnabled: false,
    approvedHalfLeave: { ...histUnpaidLeave, days: 0.5 },
    leavePolicy: policy,
  });
  assert.equal(multiUnpaid.payableDays, 0.5);
  assert.equal(multiUnpaid.lossOfPayDays, 0.5);

  const multiPaid = resolveMultiShiftDailyAttendance({
    shiftResults: [halfShift],
    shiftsThresholdsAllEnabled: false,
    approvedHalfLeave: { ...histUnpaidLeave, leaveType: 'Casual Leave', categoryCode: 'CL', isPaid: true, days: 0.5 },
    leavePolicy: policy,
  });
  assert.equal(multiPaid.payableDays, 1);
  assert.equal(multiPaid.lossOfPayDays, 0);

  // --- Cutover validation: no MSIR/2027-01-01 hardcoding ---
  const nonMsir2027 = makeBasePolicy({
    companyId: 'NON_MSIR_CO',
    activeVersionId: 'v_2027',
    effectiveFrom: '2027-01-01',
    leaveYearType: 'jan_dec',
    categories: [
      normalizeLeaveCategoryPolicyConfig({ code: 'CL', name: 'Casual Leave', isPaid: true, annualEntitlement: 12 }),
      normalizeLeaveCategoryPolicyConfig({ code: 'EL', name: 'Earned Leave', isPaid: true, annualEntitlement: 15, carryForwardEnabled: true }),
    ],
  });
  const readiness = evaluateOptionAReadinessFromDocs({
    companyId: 'NON_MSIR_CO',
    activePolicy: nonMsir2027,
    versions: [{ versionId: 'v_2027', companyId: 'NON_MSIR_CO', effectiveFrom: '2027-01-01', policy: nonMsir2027, createdAt: '2026-12-01T00:00:00Z', createdBy: 'admin' }],
    expectedEffectiveFrom: '2027-01-01',
  });
  assert.equal(readiness.ready, true);
  assert.ok(!readiness.checks.some((c) => c.key.startsWith('msir_')));

  // --- Finding 3 pure check: earliest upcoming + stale pointer resolution ---
  const v1 = makeBasePolicy({ activeVersionId: 'v1', effectiveFrom: '2026-01-01' });
  const v2 = makeBasePolicy({ activeVersionId: 'v2', effectiveFrom: '2026-06-01' });
  const v3 = makeBasePolicy({ activeVersionId: 'v3', effectiveFrom: '2027-06-01' });
  const v4 = makeBasePolicy({ activeVersionId: 'v4', effectiveFrom: '2027-08-01' });
  const res = resolveEffectiveAndUpcomingPolicy(
    [
      { versionId: 'v1', companyId: 'CO_L5A1', effectiveFrom: '2026-01-01', policy: v1, createdAt: '2026-01-01T00:00:00Z', createdBy: 'a' },
      { versionId: 'v2', companyId: 'CO_L5A1', effectiveFrom: '2026-06-01', policy: v2, createdAt: '2026-05-01T00:00:00Z', createdBy: 'a' },
      { versionId: 'v3', companyId: 'CO_L5A1', effectiveFrom: '2027-06-01', policy: v3, createdAt: '2026-12-01T00:00:00Z', createdBy: 'a' },
      { versionId: 'v4', companyId: 'CO_L5A1', effectiveFrom: '2027-08-01', policy: v4, createdAt: '2026-12-02T00:00:00Z', createdBy: 'a' },
    ],
    v1, // stale pointer still on v1
    '2026-12-29'
  );
  assert.equal(res.effectivePolicy?.activeVersionId, 'v2');
  assert.equal(res.upcomingPolicy?.activeVersionId, 'v3');

  // --- Finding 7 source check: _leaveGovernance.ts uses bounded .limit(50) ---
  const govSrc = fs.readFileSync(path.resolve('api/saas/_leaveGovernance.ts'), 'utf8');
  assert.match(govSrc, /leave_policy\/versions[\s\S]*?\.limit\(50\)/);
});

const EMULATOR_READY =
  Boolean(process.env.FIRESTORE_EMULATOR_HOST) && Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST);

test(
  'L5-A.2 Stage 1 Emulator: Findings 3 & 6 — POST stale-pointer recovery, earliest upcoming, and tenant companyToday default',
  { skip: !EMULATOR_READY && 'Requires isolated Firebase Emulator (firebase.ci.json)' },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();

    const cid = 'CO_L5A1_EMU';
    const email = `admin_${Date.now()}@l5a1.local`;
    const u = await auth.createUser({ email, password: 'Password@123' });
    await auth.setCustomUserClaims(u.uid, { companyId: cid, employeeId: 'ADM_L5A1', role: 'admin' });
    const customToken = await auth.createCustomToken(u.uid, { companyId: cid, employeeId: 'ADM_L5A1', role: 'admin' });
    const signInRes = await fetch(
      `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: customToken, returnSecureToken: true }) }
    );
    const idToken = (await signInRes.json()).idToken;

    await Promise.all([
      db.doc(`companies/${cid}`).set({ companyId: cid, companyName: 'L5A1 Test Co', status: 'Active' }),
      db.doc(`companies/${cid}/settings/attendance`).set({ timezone: 'America/New_York' }),
      db.doc(`companies/${cid}/employees/ADM_L5A1`).set({
        employeeId: 'ADM_L5A1',
        companyId: cid,
        fullName: 'L5A1 Admin',
        role: 'admin',
        status: 'Active',
        authUid: u.uid,
      }),
    ]);

    const invoke = async (method, body = {}) => {
      let statusCode = 200;
      let payload = null;
      const req = {
        method,
        headers: { authorization: `Bearer ${idToken}` },
        query: { op: 'leave-policy' },
        body,
      };
      const res = {
        status(code) { statusCode = code; return this; },
        json(data) { payload = data; return this; },
        send(data) { payload = typeof data === 'string' ? JSON.parse(data) : data; return this; },
        setHeader() {},
      };
      await handleLeavePolicyRequest(req, res);
      return { statusCode, payload };
    };

    const cats = [
      { code: 'CL', name: 'Casual Leave', isPaid: true, annualEntitlement: 12, requiresApproval: true },
    ];

    // 1. Finding 6: Omitted effectiveFrom defaults to tenant companyToday (America/New_York)
    const nyToday = getCompanyNowParts('America/New_York').dateStr;
    const postDefault = await invoke('POST', { versionId: 'v_ny_today', categories: cats });
    assert.equal(postDefault.statusCode, 200);
    assert.equal(postDefault.payload.version.effectiveFrom, nyToday);
    assert.equal(postDefault.payload.policy.activeVersionId, 'v_ny_today');

    // 2. Seed a stale pointer scenario: pointer on v_2026_01, while v_2026_06 is already effective today
    const v202601 = makeBasePolicy({ companyId: cid, activeVersionId: 'v_2026_01', effectiveFrom: '2026-01-01' });
    const v202606 = makeBasePolicy({ companyId: cid, activeVersionId: 'v_2026_06', effectiveFrom: '2026-06-01' });
    await Promise.all([
      db.doc(`companies/${cid}/settings/leave_policy`).set(v202601),
      db.doc(`companies/${cid}/settings/leave_policy/versions/v_ny_today`).delete(),
      db.doc(`companies/${cid}/settings/leave_policy/versions/v_2026_01`).set({
        versionId: 'v_2026_01', companyId: cid, effectiveFrom: '2026-01-01', policy: v202601, createdAt: '2026-01-01T00:00:00Z', createdBy: 'seed',
      }),
      db.doc(`companies/${cid}/settings/leave_policy/versions/v_2026_06`).set({
        versionId: 'v_2026_06', companyId: cid, effectiveFrom: '2026-06-01', policy: v202606, createdAt: '2026-05-01T00:00:00Z', createdBy: 'seed',
      }),
    ]);

    // 3. Schedule V3 (2027-06-01): pointer must advance from stale v_2026_01 to v_2026_06, upcoming = v_2027_06
    const postV3 = await invoke('POST', { versionId: 'v_2027_06', effectiveFrom: '2027-06-01', categories: cats });
    assert.equal(postV3.statusCode, 200);
    assert.equal(postV3.payload.policy.activeVersionId, 'v_2026_06');
    assert.equal(postV3.payload.policy.upcomingVersionId, 'v_2027_06');

    // 4. Schedule later V4 (2027-08-01): pointer must STILL keep earliest upcoming v_2027_06
    const postV4 = await invoke('POST', { versionId: 'v_2027_08', effectiveFrom: '2027-08-01', categories: cats });
    assert.equal(postV4.statusCode, 200);
    assert.equal(postV4.payload.policy.activeVersionId, 'v_2026_06');
    assert.equal(postV4.payload.policy.upcomingVersionId, 'v_2027_06');
    assert.equal(postV4.payload.policy.upcomingEffectiveFrom, '2027-06-01');

    // 5. Reject requiresApproval: false with HTTP 400
    const postBad = await invoke('POST', {
      versionId: 'v_bad_req',
      effectiveFrom: '2027-09-01',
      categories: [{ code: 'CL', name: 'Casual Leave', isPaid: true, annualEntitlement: 12, requiresApproval: false }],
    });
    assert.equal(postBad.statusCode, 400);
    assert.match(String(postBad.payload.error || ''), /requiresApproval must be true/i);
  }
);
