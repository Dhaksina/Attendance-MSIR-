import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const { normalizeLeaveCategoryPolicyConfig } = jiti('../src/utils/leavePolicyEngine.ts');
const {
  evaluateCategoryCreditForEmployee,
  processCompanyLeaveCredits,
} = jiti('../api/admin/_leaveCreditEngine.ts');
const { getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
const approvalsHandler = jiti('../api/approvals/action.ts').default;
const settingsHandler = jiti('../api/admin/settings.ts').default;

const hasIsolatedEmulator =
  process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:38080' &&
  process.env.FIREBASE_AUTH_EMULATOR_HOST === '127.0.0.1:39099';

function makeMsirStylePolicy(overrides = {}) {
  return {
    companyId: 'MSIR_TEST',
    activeVersionId: 'v_msir_2027',
    effectiveFrom: '2027-01-01',
    leaveYearType: 'apr_mar',
    leaveYearStartMonth: 4,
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
        enabled: true,
        annualEntitlement: 8,
        creditFrequency: 'quarterly',
        creditTiming: 'cycle_start',
        allocationFrequency: 'quarterly',
        carryForwardEnabled: false,
        encashable: true,
      }),
      normalizeLeaveCategoryPolicyConfig({
        code: 'SL',
        name: 'Sick Leave',
        enabled: true,
        annualEntitlement: 8,
        creditFrequency: 'quarterly',
        creditTiming: 'cycle_start',
        allocationFrequency: 'quarterly',
        carryForwardEnabled: false,
        encashable: true,
      }),
      normalizeLeaveCategoryPolicyConfig({
        code: 'EL',
        name: 'Earned Leave',
        enabled: false,
        annualEntitlement: 0,
        creditFrequency: 'quarterly',
        creditTiming: 'cycle_start',
      }),
    ],
    ...overrides,
  };
}

test('B5.2 Phase 3 Unit: Normal credits, probation boundaries, catch-up, disabled categories, and creditTiming', () => {
  const policy = makeMsirStylePolicy({ effectiveFrom: '2026-07-01' });
  const cl = policy.categories.find((c) => c.code === 'CL');
  const el = policy.categories.find((c) => c.code === 'EL');

  // 1. Disabled category (EL) is never credited
  const disabledRes = evaluateCategoryCreditForEmployee({
    policy,
    category: el,
    employee: { employeeId: 'E1', joiningDate: '2025-01-01', status: 'Active' },
    targetDate: '2026-07-01',
  });
  assert.equal(disabledRes.eligible, false);
  assert.equal(disabledRes.skipReason, 'category_disabled_or_manual');

  // 2. Before policy effectiveFrom -> skipped
  const futurePolicy = makeMsirStylePolicy({ effectiveFrom: '2027-01-01' });
  const beforeEffRes = evaluateCategoryCreditForEmployee({
    policy: futurePolicy,
    category: futurePolicy.categories[0],
    employee: { employeeId: 'E1', joiningDate: '2025-01-01', status: 'Active' },
    targetDate: '2026-12-31',
  });
  assert.equal(beforeEffRes.eligible, false);
  assert.equal(beforeEffRes.skipReason, 'before_policy_effective_date');

  // 3. v2.4 Probation boundaries for July-September Q2 (2026-07-01..2026-09-30)
  // Join 2026-04-01 -> probationEnd 2026-06-30, firstEligible 2026-07-01 -> 2.0 on 2026-07-01
  const jun30End = evaluateCategoryCreditForEmployee({
    policy,
    category: cl,
    employee: { employeeId: 'E_JUN30', joiningDate: '2026-04-01', status: 'Active' },
    targetDate: '2026-07-01',
  });
  assert.equal(jun30End.eligible, true);
  assert.equal(jun30End.credit.days, 2);
  assert.equal(jun30End.credit.txType, 'AUTO_CREDIT');
  assert.equal(jun30End.credit.txId, 'CREDIT_FY2026-27-Q2_E_JUN30_CL');

  // Join 2026-04-02 -> probationEnd 2026-07-01, firstEligible 2026-07-02
  const jul1EndBefore = evaluateCategoryCreditForEmployee({
    policy,
    category: cl,
    employee: { employeeId: 'E_JUL01', joiningDate: '2026-04-02', status: 'On Probation' },
    targetDate: '2026-07-01',
  });
  assert.equal(jul1EndBefore.eligible, false);
  assert.equal(jul1EndBefore.skipReason, 'in_probation_until_2026-07-02');

  const jul1EndCatchup = evaluateCategoryCreditForEmployee({
    policy,
    category: cl,
    employee: { employeeId: 'E_JUL01', joiningDate: '2026-04-02', status: 'Active' },
    targetDate: '2026-07-02',
  });
  assert.equal(jul1EndCatchup.eligible, true);
  assert.equal(jul1EndCatchup.credit.days, 1.5);
  assert.equal(jul1EndCatchup.credit.txType, 'PROBATION_PRORATED_CREDIT');

  // Join 2026-04-16 -> firstEligible 2026-07-16 -> 1.5 on catch-up
  const jul15End = evaluateCategoryCreditForEmployee({
    policy,
    category: cl,
    employee: { employeeId: 'E_JUL15', joiningDate: '2026-04-16', status: 'Active' },
    targetDate: '2026-07-16',
  });
  assert.equal(jul15End.eligible, true);
  assert.equal(jul15End.credit.days, 1.5);

  // Join 2026-05-01 -> firstEligible 2026-08-01 -> 0.5 on catch-up
  const jul31End = evaluateCategoryCreditForEmployee({
    policy,
    category: cl,
    employee: { employeeId: 'E_JUL31', joiningDate: '2026-05-01', status: 'Active' },
    targetDate: '2026-08-01',
  });
  assert.equal(jul31End.eligible, true);
  assert.equal(jul31End.credit.days, 0.5);

  // Join 2026-06-01 -> firstEligible 2026-09-01 -> 0 days
  const aug31End = evaluateCategoryCreditForEmployee({
    policy,
    category: cl,
    employee: { employeeId: 'E_AUG31', joiningDate: '2026-06-01', status: 'Active' },
    targetDate: '2026-09-01',
  });
  assert.equal(aug31End.eligible, false);
  assert.equal(aug31End.skipReason, 'zero_entitlement');

  // 4. cycle_end creditTiming waits until periodEndDate
  const endPolicy = makeMsirStylePolicy({
    effectiveFrom: '2026-07-01',
    categories: [
      normalizeLeaveCategoryPolicyConfig({
        code: 'EL',
        name: 'Earned Leave',
        enabled: true,
        annualEntitlement: 12,
        creditFrequency: 'quarterly',
        creditTiming: 'cycle_end',
      }),
    ],
  });
  const elEnd = endPolicy.categories[0];
  const beforeCycleEnd = evaluateCategoryCreditForEmployee({
    policy: endPolicy,
    category: elEnd,
    employee: { employeeId: 'E1', joiningDate: '2025-01-01', status: 'Active' },
    targetDate: '2026-09-29',
  });
  assert.equal(beforeCycleEnd.eligible, false);
  assert.equal(beforeCycleEnd.skipReason, 'waiting_for_cycle_end');

  const atCycleEnd = evaluateCategoryCreditForEmployee({
    policy: endPolicy,
    category: elEnd,
    employee: { employeeId: 'E1', joiningDate: '2025-01-01', status: 'Active' },
    targetDate: '2026-09-30',
  });
  assert.equal(atCycleEnd.eligible, true);
  assert.equal(atCycleEnd.credit.days, 3);
  assert.equal(atCycleEnd.credit.txId, 'CREDIT_FY2026-27-Q2_E1_EL');
});

async function createAuthUser({ email, password, customClaims }) {
  const authBase = `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1`;
  const signUpRes = await fetch(`${authBase}/accounts:signUp?key=fake-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const signUp = await signUpRes.json();
  assert.ok(signUp.localId, `Auth signUp failed: ${JSON.stringify(signUp)}`);

  await fetch(`${authBase}/accounts:update?key=fake-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
    body: JSON.stringify({
      localId: signUp.localId,
      customAttributes: JSON.stringify(customClaims),
    }),
  });

  const signInRes = await fetch(`${authBase}/accounts:signInWithPassword?key=fake-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const signIn = await signInRes.json();
  assert.ok(signIn.idToken, `Auth signIn failed: ${JSON.stringify(signIn)}`);
  return { uid: signUp.localId, idToken: signIn.idToken };
}

function makeMockRes() {
  const out = { statusCode: 200, body: null };
  const res = {
    status(code) {
      out.statusCode = code;
      return res;
    },
    json(payload) {
      out.body = payload;
      return res;
    },
    send(payload) {
      out.body = typeof payload === 'string' ? JSON.parse(payload) : payload;
      return res;
    },
    setHeader() {
      return res;
    },
  };
  return { res, out };
}

test('B5.2 Phase 3 Emulator: Scheduled credits, probation catch-up, idempotency, policy versions, tenant isolation & auth', async (t) => {
  if (!hasIsolatedEmulator) {
    t.skip('Isolated emulator env vars (38080/39099) not active');
    return;
  }

  const db = getAdminDb();
  const prevCronSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'phase3-test-cron-secret';

  try {
    const adminA = await createAuthUser({
      email: 'p3_admina@example.com',
      password: 'Password123!',
      customClaims: { companyId: 'P3_A', employeeId: 'P3_ADMINA', role: 'admin', authVersion: 1 },
    });
    const mgrA = await createAuthUser({
      email: 'p3_mgra@example.com',
      password: 'Password123!',
      customClaims: { companyId: 'P3_A', employeeId: 'P3_MGRA', role: 'manager', authVersion: 1 },
    });
    const empA = await createAuthUser({
      email: 'p3_empa@example.com',
      password: 'Password123!',
      customClaims: { companyId: 'P3_A', employeeId: 'P3_EMPA', role: 'employee', authVersion: 1 },
    });
    const superAdmin = await createAuthUser({
      email: 'p3_sa@example.com',
      password: 'Password123!',
      customClaims: { companyId: 'PLATFORM', employeeId: 'SUPERADMIN', role: 'super_admin' },
    });
    const adminB = await createAuthUser({
      email: 'p3_adminb@example.com',
      password: 'Password123!',
      customClaims: { companyId: 'P3_B', employeeId: 'P3_ADMINB', role: 'admin', authVersion: 1 },
    });

    await db.doc('companies/P3_A').set({ name: 'Tenant A', status: 'Active' });
    await db.doc('companies/P3_B').set({ name: 'Tenant B', status: 'Active' });

    await db.doc('companies/P3_A/employees/P3_ADMINA').set({
      employeeId: 'P3_ADMINA',
      companyId: 'P3_A',
      fullName: 'Admin A',
      role: 'admin',
      status: 'Active',
      joiningDate: '2024-01-01',
      authUid: adminA.uid,
      authVersion: 1,
    });
    await db.doc('companies/P3_A/employees/P3_MGRA').set({
      employeeId: 'P3_MGRA',
      companyId: 'P3_A',
      fullName: 'Manager A',
      role: 'manager',
      status: 'Active',
      joiningDate: '2025-01-01',
      authUid: mgrA.uid,
      authVersion: 1,
    });
    await db.doc('companies/P3_A/employees/P3_EMPA').set({
      employeeId: 'P3_EMPA',
      companyId: 'P3_A',
      fullName: 'Probation Employee A',
      role: 'employee',
      managerEmployeeId: 'P3_MGRA',
      status: 'On Probation',
      joiningDate: '2026-04-16', // probationEnd 2026-07-15, firstEligible 2026-07-16 -> 1.5 days in Q2
      authUid: empA.uid,
      authVersion: 1,
    });
    await db.doc('companies/P3_A/employees/P3_INACTIVE').set({
      employeeId: 'P3_INACTIVE',
      companyId: 'P3_A',
      fullName: 'Inactive Emp',
      role: 'employee',
      status: 'Inactive',
      joiningDate: '2025-01-01',
    });

    await db.doc('companies/P3_B/employees/P3_ADMINB').set({
      employeeId: 'P3_ADMINB',
      companyId: 'P3_B',
      fullName: 'Admin B',
      role: 'admin',
      status: 'Active',
      joiningDate: '2024-01-01',
      authUid: adminB.uid,
      authVersion: 1,
    });
    await db.doc('companies/P3_B/employees/P3_EMPB').set({
      employeeId: 'P3_EMPB',
      companyId: 'P3_B',
      fullName: 'Employee B',
      role: 'employee',
      status: 'Active',
      joiningDate: '2025-01-01',
    });

    // Save Tenant A policy (Apr-Mar, CL=8, SL=8, EL disabled, effective 2026-07-01)
    {
      const { res, out } = makeMockRes();
      await settingsHandler(
        {
          method: 'POST',
          query: { op: 'leave-policy' },
          headers: { authorization: `Bearer ${adminA.idToken}` },
          body: {
            versionId: 'v_p3a_1',
            effectiveFrom: '2026-07-01',
            leaveYearType: 'apr_mar',
            probationPolicy: { enabled: true, durationMonths: 3, blockPaidLeaveDuringProbation: true },
            categories: [
              { code: 'CL', name: 'Casual Leave', enabled: true, annualEntitlement: 8, creditFrequency: 'quarterly', creditTiming: 'cycle_start', encashable: true },
              { code: 'SL', name: 'Sick Leave', enabled: true, annualEntitlement: 8, creditFrequency: 'quarterly', creditTiming: 'cycle_start', encashable: true },
              { code: 'EL', name: 'Earned Leave', enabled: false, annualEntitlement: 0, creditFrequency: 'quarterly', creditTiming: 'cycle_start' },
            ],
          },
        },
        res
      );
      assert.equal(out.statusCode, 200);
    }

    // Save Tenant B policy (Jan-Dec, EL=12 enabled, effective 2026-01-01)
    {
      const { res, out } = makeMockRes();
      await settingsHandler(
        {
          method: 'POST',
          query: { op: 'leave-policy' },
          headers: { authorization: `Bearer ${adminB.idToken}` },
          body: {
            versionId: 'v_p3b_1',
            effectiveFrom: '2026-01-01',
            leaveYearType: 'jan_dec',
            probationPolicy: { enabled: false, durationMonths: 0, blockPaidLeaveDuringProbation: false },
            categories: [
              { code: 'EL', name: 'Earned Leave', enabled: true, annualEntitlement: 12, creditFrequency: 'quarterly', creditTiming: 'cycle_start' },
            ],
          },
        },
        res
      );
      assert.equal(out.statusCode, 200);
    }

    // 1. Authorization checks: Employee, Manager, Super Admin, and cross-tenant Admin rejected
    for (const [label, tok] of [
      ['employee', empA.idToken],
      ['manager', mgrA.idToken],
      ['super_admin', superAdmin.idToken],
    ]) {
      const { res, out } = makeMockRes();
      await approvalsHandler(
        {
          method: 'POST',
          query: { op: 'leave-scheduler' },
          headers: { authorization: `Bearer ${tok}` },
          body: { targetDate: '2026-07-01' },
        },
        res
      );
      assert.equal(out.statusCode, 403, `${label} must be rejected`);
    }

    // Cross-tenant admin rejected
    {
      const { res, out } = makeMockRes();
      await approvalsHandler(
        {
          method: 'POST',
          query: { op: 'leave-scheduler' },
          headers: { authorization: `Bearer ${adminA.idToken}` },
          body: { companyId: 'P3_B', targetDate: '2026-07-01' },
        },
        res
      );
      assert.equal(out.statusCode, 403);
    }

    // 2. Scheduled run on 2026-07-01 for P3_A: P3_ADMINA & P3_MGRA get 2.0 CL & 2.0 SL; P3_EMPA (in probation until 2026-07-16) & P3_INACTIVE skipped; EL skipped
    {
      const { res, out } = makeMockRes();
      await approvalsHandler(
        {
          method: 'POST',
          query: { op: 'leave-scheduler' },
          headers: { authorization: `Bearer ${adminA.idToken}` },
          body: { targetDate: '2026-07-01', runType: 'SCHEDULED_CREDIT' },
        },
        res
      );
      assert.equal(out.statusCode, 200);
      assert.equal(out.body.result.status, 'completed');
      assert.equal(out.body.result.creditedCount, 4); // ADMINA (CL,SL) + MGRA (CL,SL)
    }

    const mgrBalAfterJul1 = (await db.doc('companies/P3_A/leave_balances/P3_MGRA').get()).data();
    assert.equal(mgrBalAfterJul1.categories.CL.available, 2);
    assert.equal(mgrBalAfterJul1.categories.SL.available, 2);
    assert.equal(mgrBalAfterJul1.categories.EL, undefined);

    const empBalAfterJul1 = await db.doc('companies/P3_A/leave_balances/P3_EMPA').get();
    assert.equal(empBalAfterJul1.exists, false);

    // 3. Daily probation catch-up on 2026-07-16: P3_EMPA receives 1.5 CL & 1.5 SL; ADMINA & MGRA are deduplicated (no double credit)
    {
      const { res, out } = makeMockRes();
      await approvalsHandler(
        {
          method: 'POST',
          query: { op: 'leave-scheduler' },
          headers: { authorization: `Bearer ${adminA.idToken}` },
          body: { targetDate: '2026-07-16', runType: 'PROBATION_CATCHUP' },
        },
        res
      );
      assert.equal(out.statusCode, 200);
      assert.equal(out.body.result.creditedCount, 2); // EMPA CL + SL
      assert.equal(out.body.result.duplicateSkippedCount, 4); // ADMINA + MGRA already credited
    }

    const empBalAfterCatchup = (await db.doc('companies/P3_A/leave_balances/P3_EMPA').get()).data();
    assert.equal(empBalAfterCatchup.categories.CL.available, 1.5);
    assert.equal(empBalAfterCatchup.categories.SL.available, 1.5);
    assert.equal(empBalAfterCatchup.casualLeave.available, 1.5);
    assert.equal(empBalAfterCatchup.sickLeave.available, 1.5);

    const empLedgerSnap = await db.doc('companies/P3_A/leave_ledger/CREDIT_FY2026-27-Q2_P3_EMPA_CL').get();
    assert.equal(empLedgerSnap.exists, true);
    assert.equal(empLedgerSnap.data().txType, 'PROBATION_PRORATED_CREDIT');
    assert.equal(empLedgerSnap.data().daysDelta, 1.5);
    assert.equal(empLedgerSnap.data().policyVersionId, 'v_p3a_1');

    // 4. Repeat catch-up execution on 2026-07-20: zero new credits, complete idempotency
    const repeatRes = await processCompanyLeaveCredits({
      companyId: 'P3_A',
      targetDate: '2026-07-20',
      runType: 'PROBATION_CATCHUP',
      executedBy: 'P3_ADMINA',
      actorRole: 'admin',
    });
    assert.equal(repeatRes.creditedCount, 0);
    assert.equal(repeatRes.duplicateSkippedCount, 6);

    // 5. Cron execution with CRON_SECRET works for Tenant B without touching Tenant A's policy
    {
      const { res, out } = makeMockRes();
      await approvalsHandler(
        {
          method: 'POST',
          query: { op: 'leave-scheduler' },
          headers: { authorization: 'Bearer phase3-test-cron-secret' },
          body: { companyId: 'P3_B', targetDate: '2026-07-01' },
        },
        res
      );
      assert.equal(out.statusCode, 200);
      assert.equal(out.body.success, true);
      assert.equal(out.body.results[0].creditedCount, 6); // ADMINB + EMPB recovered Q1, Q2, Q3 EL=3 each
    }
    const empBBal = (await db.doc('companies/P3_B/leave_balances/P3_EMPB').get()).data();
    assert.equal(empBBal.categories.EL.available, 9);
    assert.equal(empBBal.earnedLeave.available, 9);

    // 6. Client Firestore writes on leave_credit_runs & leave_ledger remain blocked
    const baseFs = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${process.env.FIREBASE_PROJECT_ID || 'attendancemsir'}/databases/(default)/documents`;
    const clientWriteRun = await fetch(
      `${baseFs}/companies/P3_A/leave_credit_runs/CLIENT_FORGED_RUN`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminA.idToken}`,
        },
        body: JSON.stringify({ fields: { companyId: { stringValue: 'P3_A' } } }),
      }
    );
    assert.equal(clientWriteRun.status, 403);
  } finally {
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
  }
});

test('B5.2 Phase 3 Reliability: Multi-cycle recovery, policy version transitions, batch timeout/cursor resume, and concurrency lock', async (t) => {
  if (!hasIsolatedEmulator) {
    t.skip('Isolated emulator env vars (38080/39099) not active');
    return;
  }

  const db = getAdminDb();
  const adminR = await createAuthUser({
    email: 'p3_rel_admin@example.com',
    password: 'Password123!',
    customClaims: { companyId: 'P3_REL', employeeId: 'P3_REL_ADMIN', role: 'admin', authVersion: 1 },
  });

  await db.doc('companies/P3_REL').set({ name: 'Reliability Tenant', status: 'Active' });
  for (const empId of ['P3_REL_01', 'P3_REL_02', 'P3_REL_03']) {
    await db.doc(`companies/P3_REL/employees/${empId}`).set({
      employeeId: empId,
      companyId: 'P3_REL',
      fullName: `Emp ${empId}`,
      role: empId === 'P3_REL_01' ? 'admin' : 'employee',
      status: 'Active',
      joiningDate: '2025-01-01',
      ...(empId === 'P3_REL_01' ? { authUid: adminR.uid, authVersion: 1 } : {}),
    });
  }

  // Create two immutable policy versions:
  // v1 (effective 2026-07-01): CL=8/yr (2/qtr, cycle_start), EL=12/yr (3/qtr, cycle_end)
  // v2 (effective 2026-10-01): CL=12/yr (3/qtr, cycle_start), EL=16/yr (4/qtr, cycle_end)
  const v1Policy = makeMsirStylePolicy({
    companyId: 'P3_REL',
    activeVersionId: 'v_rel_1',
    effectiveFrom: '2026-07-01',
    probationPolicy: { enabled: false, durationMonths: 0, blockPaidLeaveDuringProbation: false, roundingUnit: 0.5, roundingMode: 'half_up' },
    categories: [
      normalizeLeaveCategoryPolicyConfig({ code: 'CL', name: 'Casual Leave', enabled: true, annualEntitlement: 8, creditFrequency: 'quarterly', creditTiming: 'cycle_start' }),
      normalizeLeaveCategoryPolicyConfig({ code: 'EL', name: 'Earned Leave', enabled: true, annualEntitlement: 12, creditFrequency: 'quarterly', creditTiming: 'cycle_end' }),
    ],
  });
  const v2Policy = makeMsirStylePolicy({
    companyId: 'P3_REL',
    activeVersionId: 'v_rel_2',
    effectiveFrom: '2026-10-01',
    probationPolicy: { enabled: false, durationMonths: 0, blockPaidLeaveDuringProbation: false, roundingUnit: 0.5, roundingMode: 'half_up' },
    categories: [
      normalizeLeaveCategoryPolicyConfig({ code: 'CL', name: 'Casual Leave', enabled: true, annualEntitlement: 12, creditFrequency: 'quarterly', creditTiming: 'cycle_start' }),
      normalizeLeaveCategoryPolicyConfig({ code: 'EL', name: 'Earned Leave', enabled: true, annualEntitlement: 16, creditFrequency: 'quarterly', creditTiming: 'cycle_end' }),
    ],
  });

  await db.doc('companies/P3_REL/settings/leave_policy/versions/v_rel_1').set({
    versionId: 'v_rel_1',
    companyId: 'P3_REL',
    effectiveFrom: '2026-07-01',
    policy: v1Policy,
    createdAt: '2026-06-01T00:00:00Z',
    createdBy: 'P3_REL_ADMIN',
  });
  await db.doc('companies/P3_REL/settings/leave_policy/versions/v_rel_2').set({
    versionId: 'v_rel_2',
    companyId: 'P3_REL',
    effectiveFrom: '2026-10-01',
    policy: v2Policy,
    createdAt: '2026-09-15T00:00:00Z',
    createdBy: 'P3_REL_ADMIN',
  });
  await db.doc('companies/P3_REL/settings/leave_policy').set(v2Policy);

  // 1. Timeout BEFORE first employee (maxExecutionMs: 0): must pause with hasMore=true & cursorEmpId=null
  const t0 = await processCompanyLeaveCredits({
    companyId: 'P3_REL',
    targetDate: '2027-01-05',
    runId: 'REL_RESUME_RUN',
    executedBy: 'P3_REL_ADMIN',
    actorRole: 'admin',
    batchSize: 5,
    maxExecutionMs: 0,
  });
  assert.equal(t0.status, 'paused_for_continuation');
  assert.equal(t0.hasMore, true);
  assert.equal(t0.cursorEmpId, null);
  assert.equal(t0.processedCount, 0);

  // 2. Timeout MIDWAY / ON FINAL PAGE SMALLER THAN BATCH SIZE (3 employees < batchSize 5, maxExecutionMs: 120ms vs 0ms?):
  // Test deterministic cursor resume by running with batchSize: 1 and maxExecutionMs: 1ms (breaks after 1st emp or before 2nd)
  // Then simulate partial final page (2 remaining < batchSize 5) with maxExecutionMs: 1ms or explicit cursor
  const t1 = await processCompanyLeaveCredits({
    companyId: 'P3_REL',
    targetDate: '2027-01-05',
    runId: 'REL_RESUME_RUN',
    executedBy: 'P3_REL_ADMIN',
    actorRole: 'admin',
    batchSize: 5,
    maxEmployeesPerRun: 1, // stops after 1st employee while page length 3 < batchSize 5
  });
  assert.equal(t1.status, 'paused_for_continuation');
  assert.equal(t1.hasMore, true);
  assert.equal(t1.cursorEmpId, 'P3_REL_01');
  assert.equal(t1.processedCount, 1);

  // 3. Concurrency lock check: while _lock_company is held, concurrent run returns 'locked' without clobbering cursor
  await db.doc('companies/P3_REL/leave_credit_runs/_lock_company').set({
    id: '_lock_company',
    companyId: 'P3_REL',
    runId: 'OTHER_RUN',
    ownerExecId: 'FOREIGN_EXEC',
    status: 'running',
    lockedAt: new Date().toISOString(),
    lockedUntilMs: Date.now() + 60_000,
  });
  const lockedRes = await processCompanyLeaveCredits({
    companyId: 'P3_REL',
    targetDate: '2027-01-05',
    runId: 'REL_RESUME_RUN',
    executedBy: 'P3_REL_ADMIN',
    actorRole: 'admin',
  });
  assert.equal(lockedRes.status, 'locked');
  const pausedRunSnap = (await db.doc('companies/P3_REL/leave_credit_runs/REL_RESUME_RUN').get()).data();
  assert.equal(pausedRunSnap.cursorEmpId, 'P3_REL_01');
  assert.equal(pausedRunSnap.status, 'paused_for_continuation');

  // Release lock and resume to completion
  await db.doc('companies/P3_REL/leave_credit_runs/_lock_company').set({
    status: 'released',
    lockedUntilMs: 0,
  });
  const t2 = await processCompanyLeaveCredits({
    companyId: 'P3_REL',
    targetDate: '2027-01-05',
    runId: 'REL_RESUME_RUN',
    executedBy: 'P3_REL_ADMIN',
    actorRole: 'admin',
    batchSize: 5,
    maxExecutionMs: 15_000,
  });
  assert.equal(t2.status, 'completed');
  assert.equal(t2.hasMore, false);
  assert.equal(t2.cursorEmpId, null);
  assert.equal(t2.processedCount, 3); // 1 from t1 + 2 resumed

  // Verify multi-cycle recovery & policy version transitions on P3_REL_02:
  // Q1 (before 2026-07-01): NOT credited
  // Q2 (v1): CL=2 (cycle_start), EL=3 (cycle_end)
  // Q3 (v2): CL=3 (cycle_start), EL=4 (cycle_end)
  // Q4 (v2, targetDate 2027-01-05): CL=3 (cycle_start), EL=0 (cycle_end not reached yet!)
  const bal02 = (await db.doc('companies/P3_REL/leave_balances/P3_REL_02').get()).data();
  assert.equal(bal02.categories.CL.available, 8); // 2 + 3 + 3
  assert.equal(bal02.categories.EL.available, 7); // 3 + 4

  const q1Check = await db.doc('companies/P3_REL/leave_ledger/CREDIT_FY2026-27-Q1_P3_REL_02_CL').get();
  assert.equal(q1Check.exists, false);
  const q2Cl = (await db.doc('companies/P3_REL/leave_ledger/CREDIT_FY2026-27-Q2_P3_REL_02_CL').get()).data();
  assert.equal(q2Cl.policyVersionId, 'v_rel_1');
  assert.equal(q2Cl.daysDelta, 2);
  const q3El = (await db.doc('companies/P3_REL/leave_ledger/CREDIT_FY2026-27-Q3_P3_REL_02_EL').get()).data();
  assert.equal(q3El.policyVersionId, 'v_rel_2');
  assert.equal(q3El.daysDelta, 4);
  const q4El = await db.doc('companies/P3_REL/leave_ledger/CREDIT_FY2026-27-Q4_P3_REL_02_EL').get();
  assert.equal(q4El.exists, false);

  // 4. Re-run recovery: zero duplicate credits
  const tRepeat = await processCompanyLeaveCredits({
    companyId: 'P3_REL',
    targetDate: '2027-01-05',
    executedBy: 'P3_REL_ADMIN',
    actorRole: 'admin',
  });
  assert.equal(tRepeat.creditedCount, 0);
  assert.equal(tRepeat.duplicateSkippedCount, 15); // 3 employees * (3 CL cycles + 2 EL cycles)
});

test('B5.2 Phase 3 Final Corrections: >24 monthly cycles chunked recovery & expired-lease stale execution fencing', async (t) => {
  if (!hasIsolatedEmulator) {
    t.skip('Isolated emulator env vars (38080/39099) not active');
    return;
  }

  const db = getAdminDb();

  // Part A: 26 monthly cycles (2024-01-01 .. 2026-02-15) -> must chunk cleanly at 24 cycles, never report completed early
  await db.doc('companies/P3_26M').set({ name: 'Monthly 26 Tenant', status: 'Active' });
  await db.doc('companies/P3_26M/employees/M_EMP1').set({
    employeeId: 'M_EMP1',
    companyId: 'P3_26M',
    fullName: 'Monthly Emp 1',
    role: 'employee',
    status: 'Active',
    joiningDate: '2023-01-01',
  });
  const monthlyPolicy = makeMsirStylePolicy({
    companyId: 'P3_26M',
    activeVersionId: 'v_26m_1',
    effectiveFrom: '2024-01-01',
    leaveYearType: 'jan_dec',
    leaveYearStartMonth: 1,
    leaveYearStartDay: 1,
    probationPolicy: { enabled: false, durationMonths: 0, blockPaidLeaveDuringProbation: false, roundingUnit: 0.5, roundingMode: 'half_up' },
    categories: [
      normalizeLeaveCategoryPolicyConfig({
        code: 'CL',
        name: 'Casual Leave',
        enabled: true,
        annualEntitlement: 12,
        creditFrequency: 'monthly',
        creditTiming: 'cycle_start',
      }),
    ],
  });
  await db.doc('companies/P3_26M/settings/leave_policy').set(monthlyPolicy);

  const chunk1 = await processCompanyLeaveCredits({
    companyId: 'P3_26M',
    targetDate: '2026-02-15',
    runId: 'MONTHLY_26_RUN',
    executedBy: 'SYS',
    actorRole: 'system',
  });
  assert.equal(chunk1.status, 'paused_for_continuation');
  assert.equal(chunk1.hasMore, true);
  assert.equal(chunk1.hasMoreCycles, true);
  assert.equal(chunk1.cursorEmpId, null);
  assert.equal(chunk1.cycleCursorDate, '2026-01-01');
  assert.equal(chunk1.creditedCount, 24);

  const balAfterChunk1 = (await db.doc('companies/P3_26M/leave_balances/M_EMP1').get()).data();
  assert.equal(balAfterChunk1.categories.CL.available, 24);

  // Resume chunk 2 -> processes remaining 2 months (2026-01 and 2026-02) and completes
  const chunk2 = await processCompanyLeaveCredits({
    companyId: 'P3_26M',
    targetDate: '2026-02-15',
    runId: 'MONTHLY_26_RUN',
    executedBy: 'SYS',
    actorRole: 'system',
  });
  assert.equal(chunk2.status, 'completed');
  assert.equal(chunk2.hasMore, false);
  assert.equal(chunk2.hasMoreCycles, false);
  assert.equal(chunk2.cursorEmpId, null);
  assert.equal(chunk2.cycleCursorDate, null);
  assert.equal(chunk2.creditedCount, 2);

  const balAfterChunk2 = (await db.doc('companies/P3_26M/leave_balances/M_EMP1').get()).data();
  assert.equal(balAfterChunk2.categories.CL.available, 26);

  // Part B: Expired-lease takeover & stale execution fencing
  await db.doc('companies/P3_FENCE').set({ name: 'Fence Tenant', status: 'Active' });
  await db.doc('companies/P3_FENCE/employees/F_EMP1').set({
    employeeId: 'F_EMP1',
    companyId: 'P3_FENCE',
    fullName: 'Fence Emp 1',
    role: 'employee',
    status: 'Active',
    joiningDate: '2025-01-01',
  });
  await db.doc('companies/P3_FENCE/settings/leave_policy').set(
    makeMsirStylePolicy({
      companyId: 'P3_FENCE',
      activeVersionId: 'v_fence_1',
      effectiveFrom: '2026-07-01',
      probationPolicy: { enabled: false, durationMonths: 0, blockPaidLeaveDuringProbation: false, roundingUnit: 0.5, roundingMode: 'half_up' },
      categories: [
        normalizeLeaveCategoryPolicyConfig({
          code: 'CL',
          name: 'Casual Leave',
          enabled: true,
          annualEntitlement: 8,
          creditFrequency: 'quarterly',
          creditTiming: 'cycle_start',
        }),
      ],
    })
  );

  // Pre-seed an expired lock from a dead execution and verify a new execution takes over cleanly
  await db.doc('companies/P3_FENCE/leave_credit_runs/_lock_company').set({
    id: '_lock_company',
    companyId: 'P3_FENCE',
    runId: 'DEAD_RUN',
    ownerExecId: 'DEAD_EXEC',
    status: 'running',
    lockedAt: new Date(Date.now() - 120_000).toISOString(),
    lockedUntilMs: Date.now() - 10_000,
  });

  // Run with tiny lease (10ms) and wait until SHARED_RUN enters 'running' before stealing the expired lock mid-flight
  const stalePromise = processCompanyLeaveCredits({
    companyId: 'P3_FENCE',
    targetDate: '2026-07-01',
    runId: 'SHARED_RUN',
    executedBy: 'OLD_ACTOR',
    actorRole: 'system',
    lockTtlMs: 10,
  });
  for (let i = 0; i < 40; i++) {
    const snap = await db.doc('companies/P3_FENCE/leave_credit_runs/SHARED_RUN').get();
    if (snap.exists && snap.data()?.status === 'running') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 15));
  await db.doc('companies/P3_FENCE/leave_credit_runs/_lock_company').set({
    id: '_lock_company',
    companyId: 'P3_FENCE',
    runId: 'SHARED_RUN',
    ownerExecId: 'NEWER_OWNER_EXEC',
    status: 'running',
    lockedAt: new Date().toISOString(),
    lockedUntilMs: Date.now() + 60_000,
  });
  await db.doc('companies/P3_FENCE/leave_credit_runs/SHARED_RUN').set({
    id: 'SHARED_RUN',
    companyId: 'P3_FENCE',
    status: 'running',
    cursorEmpId: 'NEWER_CURSOR',
  });

  const staleRes = await stalePromise;
  // Stale execution must be fenced if it finished after the takeover; and in all cases NEWER_OWNER_EXEC lock & NEWER_CURSOR must remain intact
  const lockAfter = (await db.doc('companies/P3_FENCE/leave_credit_runs/_lock_company').get()).data();
  assert.equal(lockAfter.ownerExecId, 'NEWER_OWNER_EXEC');
  assert.equal(lockAfter.status, 'running');
  if (staleRes.fencedByNewerExecution) {
    const runAfter = (await db.doc('companies/P3_FENCE/leave_credit_runs/SHARED_RUN').get()).data();
    assert.equal(runAfter.cursorEmpId, 'NEWER_CURSOR');
    assert.equal(runAfter.status, 'running');
  }
  await db.doc('companies/P3_FENCE/leave_credit_runs/_lock_company').delete();
});

test('B5.2 Phase 3 Combined Pagination: 3 employees x 26 monthly cycles with batchSize=1, mid-chunk & pre-final timeouts', async (t) => {
  if (!hasIsolatedEmulator) {
    t.skip('Isolated emulator env vars (38080/39099) not active');
    return;
  }

  const db = getAdminDb();
  const companyId = 'P3_COMBO';
  const empIds = ['C_EMP1', 'C_EMP2', 'C_EMP3'];

  await db.doc(`companies/${companyId}`).set({ name: 'Combined Pagination Tenant', status: 'Active' });
  for (const empId of empIds) {
    await db.doc(`companies/${companyId}/employees/${empId}`).set({
      employeeId: empId,
      companyId,
      fullName: `Combo ${empId}`,
      role: 'employee',
      status: 'Active',
      joiningDate: '2023-01-01',
    });
  }

  await db.doc(`companies/${companyId}/settings/leave_policy`).set(
    makeMsirStylePolicy({
      companyId,
      activeVersionId: 'v_combo_1',
      effectiveFrom: '2024-01-01',
      leaveYearType: 'jan_dec',
      leaveYearStartMonth: 1,
      leaveYearStartDay: 1,
      probationPolicy: {
        enabled: false,
        durationMonths: 0,
        blockPaidLeaveDuringProbation: false,
        roundingUnit: 0.5,
        roundingMode: 'half_up',
      },
      categories: [
        normalizeLeaveCategoryPolicyConfig({
          code: 'CL',
          name: 'Casual Leave',
          enabled: true,
          annualEntitlement: 12,
          creditFrequency: 'monthly',
          creditTiming: 'cycle_start',
        }),
      ],
    })
  );

  // Chunk 1, Continuation 1: processes C_EMP1 across 24 monthly cycles (2024-01..2025-12)
  const r1 = await processCompanyLeaveCredits({
    companyId,
    targetDate: '2026-02-15',
    runId: 'COMBO_RUN',
    executedBy: 'SYS',
    actorRole: 'system',
    batchSize: 1,
    maxEmployeesPerRun: 1,
  });
  assert.equal(r1.status, 'paused_for_continuation');
  assert.equal(r1.hasMore, true);
  assert.equal(r1.cursorEmpId, 'C_EMP1');
  assert.equal(r1.cycleCursorDate, null);
  assert.equal(r1.creditedCount, 24);

  // Chunk 1, Continuation 2: processes C_EMP2, times out BEFORE final employee C_EMP3 -> must NOT advance cycleCursorDate
  const r2 = await processCompanyLeaveCredits({
    companyId,
    targetDate: '2026-02-15',
    runId: 'COMBO_RUN',
    executedBy: 'SYS',
    actorRole: 'system',
    batchSize: 1,
    maxEmployeesPerRun: 1,
  });
  assert.equal(r2.status, 'paused_for_continuation');
  assert.equal(r2.hasMore, true);
  assert.equal(r2.cursorEmpId, 'C_EMP2');
  assert.equal(r2.cycleCursorDate, null);
  assert.equal(r2.creditedCount, 24);

  // Chunk 1, Continuation 3: processes C_EMP3 -> finishes Chunk 1 for all 3 employees and advances cycleCursorDate to 2026-01-01
  const r3 = await processCompanyLeaveCredits({
    companyId,
    targetDate: '2026-02-15',
    runId: 'COMBO_RUN',
    executedBy: 'SYS',
    actorRole: 'system',
    batchSize: 1,
    maxEmployeesPerRun: 5,
  });
  assert.equal(r3.status, 'paused_for_continuation');
  assert.equal(r3.hasMore, true);
  assert.equal(r3.hasMoreCycles, true);
  assert.equal(r3.cursorEmpId, null);
  assert.equal(r3.cycleCursorDate, '2026-01-01');
  assert.equal(r3.creditedCount, 24);

  // Chunk 2, Continuation 4: processes C_EMP1 & C_EMP2 for remaining 2 months (2026-01, 2026-02)
  const r4 = await processCompanyLeaveCredits({
    companyId,
    targetDate: '2026-02-15',
    runId: 'COMBO_RUN',
    executedBy: 'SYS',
    actorRole: 'system',
    batchSize: 1,
    maxEmployeesPerRun: 2,
  });
  assert.equal(r4.status, 'paused_for_continuation');
  assert.equal(r4.hasMore, true);
  assert.equal(r4.cursorEmpId, 'C_EMP2');
  assert.equal(r4.cycleCursorDate, '2026-01-01');
  assert.equal(r4.creditedCount, 4);

  // Chunk 2, Continuation 5: processes C_EMP3 -> completes all 3 employees x 26 cycles
  const r5 = await processCompanyLeaveCredits({
    companyId,
    targetDate: '2026-02-15',
    runId: 'COMBO_RUN',
    executedBy: 'SYS',
    actorRole: 'system',
    batchSize: 1,
    maxEmployeesPerRun: 5,
  });
  assert.equal(r5.status, 'completed');
  assert.equal(r5.hasMore, false);
  assert.equal(r5.hasMoreCycles, false);
  assert.equal(r5.cursorEmpId, null);
  assert.equal(r5.cycleCursorDate, null);
  assert.equal(r5.creditedCount, 2);

  // Repeat continuation requests: zero duplicate credits, zero missing credits
  const repeatSameRun = await processCompanyLeaveCredits({
    companyId,
    targetDate: '2026-02-15',
    runId: 'COMBO_RUN',
    executedBy: 'SYS',
    actorRole: 'system',
    batchSize: 1,
  });
  assert.equal(repeatSameRun.status, 'paused_for_continuation');
  assert.equal(repeatSameRun.creditedCount, 0);
  assert.equal(repeatSameRun.duplicateSkippedCount, 72);

  const repeatChunk2 = await processCompanyLeaveCredits({
    companyId,
    targetDate: '2026-02-15',
    runId: 'COMBO_RUN',
    executedBy: 'SYS',
    actorRole: 'system',
    batchSize: 1,
  });
  assert.equal(repeatChunk2.status, 'completed');
  assert.equal(repeatChunk2.creditedCount, 0);
  assert.equal(repeatChunk2.duplicateSkippedCount, 6);

  // Verify final balance (26) and exact ledger entry count (26) for every employee
  for (const empId of empIds) {
    const bal = (await db.doc(`companies/${companyId}/leave_balances/${empId}`).get()).data();
    assert.equal(bal.categories.CL.available, 26, `${empId} available`);
    assert.equal(bal.casualLeave.available, 26, `${empId} legacy casualLeave`);

    const ledgerSnap = await db
      .collection(`companies/${companyId}/leave_ledger`)
      .where('employeeId', '==', empId)
      .get();
    assert.equal(ledgerSnap.size, 26, `${empId} ledger entry count`);
  }
});

test('B5.2 Phase 4.2 API: Admin run-history isolation, resume via HTTP POST, and 409 locked response', async (t) => {
  if (!hasIsolatedEmulator) {
    t.skip('Isolated emulator env vars (38080/39099) not active');
    return;
  }

  const db = getAdminDb();
  const admin1 = await createAuthUser({
    email: 'p42_admin1@example.com',
    password: 'Password123!',
    customClaims: { companyId: 'P42_T1', employeeId: 'P42_ADMIN1', role: 'admin', authVersion: 1 },
  });
  const emp1 = await createAuthUser({
    email: 'p42_emp1@example.com',
    password: 'Password123!',
    customClaims: { companyId: 'P42_T1', employeeId: 'P42_EMP1', role: 'employee', authVersion: 1 },
  });
  const admin2 = await createAuthUser({
    email: 'p42_admin2@example.com',
    password: 'Password123!',
    customClaims: { companyId: 'P42_T2', employeeId: 'P42_ADMIN2', role: 'admin', authVersion: 1 },
  });

  await db.doc('companies/P42_T1').set({ name: 'P42 Tenant 1', status: 'Active' });
  await db.doc('companies/P42_T2').set({ name: 'P42 Tenant 2', status: 'Active' });

  await db.doc('companies/P42_T1/employees/P42_ADMIN1').set({
    employeeId: 'P42_ADMIN1',
    companyId: 'P42_T1',
    fullName: 'P42 Admin 1',
    role: 'admin',
    status: 'Active',
    joiningDate: '2025-01-01',
    authUid: admin1.uid,
    authVersion: 1,
  });
  await db.doc('companies/P42_T1/employees/P42_EMP1').set({
    employeeId: 'P42_EMP1',
    companyId: 'P42_T1',
    fullName: 'P42 Emp 1',
    role: 'employee',
    status: 'Active',
    joiningDate: '2025-01-01',
    authUid: emp1.uid,
    authVersion: 1,
  });
  await db.doc('companies/P42_T2/employees/P42_ADMIN2').set({
    employeeId: 'P42_ADMIN2',
    companyId: 'P42_T2',
    fullName: 'P42 Admin 2',
    role: 'admin',
    status: 'Active',
    joiningDate: '2025-01-01',
    authUid: admin2.uid,
    authVersion: 1,
  });

  const policy1 = makeMsirStylePolicy({
    companyId: 'P42_T1',
    activeVersionId: 'v_p42_1',
    effectiveFrom: '2026-07-01',
    probationPolicy: { enabled: false, durationMonths: 0, blockPaidLeaveDuringProbation: false, roundingUnit: 0.5, roundingMode: 'half_up' },
    categories: [
      normalizeLeaveCategoryPolicyConfig({
        code: 'CL',
        name: 'Casual Leave',
        enabled: true,
        annualEntitlement: 8,
        creditFrequency: 'quarterly',
        creditTiming: 'cycle_start',
      }),
    ],
  });
  await db.doc('companies/P42_T1/settings/leave_policy').set(policy1);
  await db.doc('companies/P42_T2/leave_credit_runs/OTHER_TENANT_RUN').set({
    id: 'OTHER_TENANT_RUN',
    companyId: 'P42_T2',
    runType: 'SCHEDULED_CREDIT',
    cycleKey: 'FY2026-27-Q2',
    status: 'completed',
    startedAt: '2026-07-01T00:00:00Z',
    processedCount: 1,
    failedEmployeeIds: [],
  });

  // 1. Employee GET run history -> 403; cross-tenant GET -> 403
  {
    const { res, out } = makeMockRes();
    await approvalsHandler(
      { method: 'GET', query: { op: 'leave-scheduler' }, headers: { authorization: `Bearer ${emp1.idToken}` }, body: {} },
      res
    );
    assert.equal(out.statusCode, 403);
  }
  {
    const { res, out } = makeMockRes();
    await approvalsHandler(
      { method: 'GET', query: { op: 'leave-scheduler', companyId: 'P42_T2' }, headers: { authorization: `Bearer ${admin1.idToken}` }, body: {} },
      res
    );
    assert.equal(out.statusCode, 403);
  }

  // 2. Paused run via POST -> Resume via POST with runId & cursorEmpId
  const pausedRun = await processCompanyLeaveCredits({
    companyId: 'P42_T1',
    targetDate: '2026-07-01',
    runId: 'P42_RESUME_UI',
    executedBy: 'P42_ADMIN1',
    actorRole: 'admin',
    batchSize: 1,
    maxEmployeesPerRun: 1,
  });
  assert.equal(pausedRun.status, 'paused_for_continuation');
  assert.equal(pausedRun.cursorEmpId, 'P42_ADMIN1');

  {
    const { res, out } = makeMockRes();
    await approvalsHandler(
      {
        method: 'POST',
        query: { op: 'leave-scheduler' },
        headers: { authorization: `Bearer ${admin1.idToken}` },
        body: {
          targetDate: '2026-07-01',
          runType: 'SCHEDULED_CREDIT',
          runId: 'P42_RESUME_UI',
          cursorEmpId: pausedRun.cursorEmpId,
          cycleCursorDate: pausedRun.cycleCursorDate,
        },
      },
      res
    );
    assert.equal(out.statusCode, 200);
    assert.equal(out.body.result.status, 'completed');
    assert.equal(out.body.result.creditedCount, 1); // P42_EMP1
  }

  // 3. GET run history returns only P42_T1's runs (never P42_T2's OTHER_TENANT_RUN or _lock_company)
  {
    const { res, out } = makeMockRes();
    await approvalsHandler(
      { method: 'GET', query: { op: 'leave-scheduler' }, headers: { authorization: `Bearer ${admin1.idToken}` }, body: {} },
      res
    );
    assert.equal(out.statusCode, 200);
    const ids = out.body.runs.map((r) => r.id);
    assert.ok(ids.includes('P42_RESUME_UI'));
    assert.equal(ids.includes('OTHER_TENANT_RUN'), false);
    assert.equal(ids.includes('_lock_company'), false);
  }

  // 4. Locked run returns 409 with clear error message
  await db.doc('companies/P42_T1/leave_credit_runs/_lock_company').set({
    id: '_lock_company',
    companyId: 'P42_T1',
    ownerExecId: 'ACTIVE_FOREIGN_EXEC',
    status: 'running',
    lockedAt: new Date().toISOString(),
    lockedUntilMs: Date.now() + 60_000,
  });
  {
    const { res, out } = makeMockRes();
    await approvalsHandler(
      {
        method: 'POST',
        query: { op: 'leave-scheduler' },
        headers: { authorization: `Bearer ${admin1.idToken}` },
        body: { targetDate: '2026-07-01', runType: 'SCHEDULED_CREDIT' },
      },
      res
    );
    assert.equal(out.statusCode, 409);
    assert.equal(out.body.result.status, 'locked');
    assert.ok(String(out.body.error || '').toLowerCase().includes('already in progress'));
  }
  await db.doc('companies/P42_T1/leave_credit_runs/_lock_company').delete();
});
