import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const {
  allocateUnusedLeaveDays,
  computeCycleProratedEntitlement,
  computeLeaveYearBounds,
  computeProbationDates,
  getCycleBoundsForDate,
  normalizeLeaveCategoryPolicyConfig,
  reconcileLeaveCategoryBalance,
  roundHalfUpToNearestHalf,
  validateLeavePolicyConfig,
} = jiti('../src/utils/leavePolicyEngine.ts');

const {
  buildOptionACutoverDryRunPlan,
  evaluateCompensatingRollbackForEmployee,
} = jiti('../src/utils/leaveMigration.ts');

const { getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
const settingsHandler = jiti('../api/admin/settings.ts').default;
const { appendLeaveLedgerEntryInTx } = jiti('../api/admin/_leaveFoundation.ts');

const hasIsolatedEmulator =
  process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:38080' &&
  process.env.FIREBASE_AUTH_EMULATOR_HOST === '127.0.0.1:39099';

test('B5.2 Phase 2: Probation date semantics, 0.5-day rounding, and cycle boundaries (v2.4)', () => {
  // Agreed rounding examples
  assert.equal(roundHalfUpToNearestHalf(2.45), 2.5);
  assert.equal(roundHalfUpToNearestHalf(2.65), 2.5);
  assert.equal(roundHalfUpToNearestHalf(2.75), 3.0);

  // Probation date calculation: Jan 15 + 3m -> Apr 14 end, Apr 15 firstEligibleDate
  const jan15Prob = computeProbationDates('2027-01-15', 3);
  assert.equal(jan15Prob.probationEndDate, '2027-04-14');
  assert.equal(jan15Prob.firstEligibleDate, '2027-04-15');

  // Required July-September (Q2 of Apr-Mar FY) examples with entitlement = 2
  const julSepCases = [
    { join: '2026-04-01', expectedEnd: '2026-06-30', expectedElig: '2026-07-01', expectedDays: 2.0 },
    { join: '2026-04-02', expectedEnd: '2026-07-01', expectedElig: '2026-07-02', expectedDays: 1.5 },
    { join: '2026-04-16', expectedEnd: '2026-07-15', expectedElig: '2026-07-16', expectedDays: 1.5 },
    { join: '2026-05-01', expectedEnd: '2026-07-31', expectedElig: '2026-08-01', expectedDays: 0.5 },
    { join: '2026-06-01', expectedEnd: '2026-08-31', expectedElig: '2026-09-01', expectedDays: 0 },
  ];

  for (const c of julSepCases) {
    const res = computeCycleProratedEntitlement({
      periodEntitlement: 2,
      periodStartDate: '2026-07-01',
      periodEndDate: '2026-09-30',
      totalMonthsInPeriod: 3,
      joiningDate: c.join,
      applyProbation: true,
      probationDurationMonths: 3,
      applyJoiningProration: true,
    });
    assert.equal(res.probationEndDate, c.expectedEnd, `join=${c.join}`);
    assert.equal(res.firstEligibleDate, c.expectedElig, `join=${c.join}`);
    assert.equal(res.entitlement, c.expectedDays, `join=${c.join}`);
  }

  // Joining without probation: day 1 counts that month; day > 1 excludes joining month
  const noProbDay1 = computeCycleProratedEntitlement({
    periodEntitlement: 2,
    periodStartDate: '2026-07-01',
    periodEndDate: '2026-09-30',
    totalMonthsInPeriod: 3,
    joiningDate: '2026-08-01',
    applyProbation: false,
    probationDurationMonths: 0,
    applyJoiningProration: true,
  });
  assert.equal(noProbDay1.eligibleMonths, 2);
  assert.equal(noProbDay1.entitlement, 1.5);

  const noProbMid = computeCycleProratedEntitlement({
    periodEntitlement: 2,
    periodStartDate: '2026-07-01',
    periodEndDate: '2026-09-30',
    totalMonthsInPeriod: 3,
    joiningDate: '2026-08-10',
    applyProbation: false,
    probationDurationMonths: 0,
    applyJoiningProration: true,
  });
  assert.equal(noProbMid.eligibleMonths, 1);
  assert.equal(noProbMid.entitlement, 0.5);
});

test('B5.2 Phase 2: Leave year, category defaults, allocation priority, and signed-delta ledger reconciliation', () => {
  const fy = computeLeaveYearBounds('apr_mar', 4, 1, '2027-01-15');
  assert.equal(fy.leaveYearKey, 'FY2026-27');
  assert.equal(fy.leaveYearStart, '2026-04-01');
  assert.equal(fy.leaveYearEnd, '2027-03-31');

  const q4 = getCycleBoundsForDate({
    leaveYearType: 'apr_mar',
    creditFrequency: 'quarterly',
    referenceDate: '2027-01-01',
  });
  assert.equal(q4.cycleKey, 'FY2026-27-Q4');
  assert.equal(q4.periodStartDate, '2027-01-01');
  assert.equal(q4.periodEndDate, '2027-03-31');

  // Default allocationFrequency = 'annual' when both carryForwardEnabled & encashable are true
  const bothCat = normalizeLeaveCategoryPolicyConfig({
    code: 'EL',
    name: 'Earned Leave',
    annualEntitlement: 12,
    carryForwardEnabled: true,
    maxCarryForwardDays: 5,
    encashable: true,
  });
  assert.equal(bothCat.allocationFrequency, 'annual');

  // Explicit quarterly override must not be overwritten
  const explicitQuarterly = normalizeLeaveCategoryPolicyConfig({
    code: 'EL',
    name: 'Earned Leave',
    annualEntitlement: 12,
    carryForwardEnabled: true,
    maxCarryForwardDays: 5,
    encashable: true,
    allocationFrequency: 'quarterly',
  });
  assert.equal(explicitQuarterly.allocationFrequency, 'quarterly');

  // Allocation priority: 5 unused, cap 3, encashable -> 3 CF + 2 settlement + 0 expiry
  const alloc = allocateUnusedLeaveDays(5, {
    carryForwardEnabled: true,
    maxCarryForwardDays: 3,
    encashable: true,
    excessExpires: true,
    allocationPriority: ['carry_forward', 'settlement', 'expiry'],
  });
  assert.deepEqual(alloc, {
    carryForwardDays: 3,
    settlementDays: 2,
    expiredDays: 0,
    remainingUnallocated: 0,
  });

  // Policy validation catches duplicate categories
  const errs = validateLeavePolicyConfig({
    companyId: 'MSIR',
    activeVersionId: 'v1',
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
    categories: [bothCat, bothCat],
  });
  assert.ok(errs.some((e) => e.includes('Duplicate leave category code')));

  // Signed-delta reconciliation with reservation, usage, suspension, restoration & carry-forward
  const entries = [
    { id: 'T1', companyId: 'C1', employeeId: 'E1', categoryCode: 'CL', leaveYearKey: 'FY2026-27', periodKey: 'Q4', txType: 'AUTO_CREDIT', daysDelta: 2, policyVersionId: 'v1', actorId: 'SYS', createdAt: '2027-01-01T00:00:00Z' },
    { id: 'T2', companyId: 'C1', employeeId: 'E1', categoryCode: 'CL', leaveYearKey: 'FY2026-27', periodKey: 'Q4', txType: 'LEAVE_RESERVATION', daysDelta: 0, reservedDelta: 1, policyVersionId: 'v1', actorId: 'E1', createdAt: '2027-01-02T00:00:00Z' },
    { id: 'T3', companyId: 'C1', employeeId: 'E1', categoryCode: 'CL', leaveYearKey: 'FY2026-27', periodKey: 'Q4', txType: 'CATEGORY_SUSPENSION', daysDelta: -1, suspendedDelta: 1, policyVersionId: 'v1', actorId: 'ADM', createdAt: '2027-01-03T00:00:00Z' },
  ];
  const balSuspended = reconcileLeaveCategoryBalance({
    categoryCode: 'CL',
    categoryName: 'Casual Leave',
    annualEntitlement: 8,
    entries,
  });
  assert.equal(balSuspended.available, 0);
  assert.equal(balSuspended.suspended, 1);
  assert.equal(balSuspended.pendingReserved, 1);

  const balRestored = reconcileLeaveCategoryBalance({
    categoryCode: 'CL',
    categoryName: 'Casual Leave',
    annualEntitlement: 8,
    entries: [
      ...entries,
      { id: 'T4', companyId: 'C1', employeeId: 'E1', categoryCode: 'CL', leaveYearKey: 'FY2026-27', periodKey: 'Q4', txType: 'CATEGORY_RESTORATION', daysDelta: 1, suspendedDelta: -1, policyVersionId: 'v1', actorId: 'ADM', createdAt: '2027-01-04T00:00:00Z' },
    ],
  });
  assert.equal(balRestored.available, 1);
  assert.equal(balRestored.suspended, 0);
});

test('B5.2 Phase 2: Option A Dry-Run and all 8 Mandatory Compensating Rollback Scenarios', () => {
  const dryRun = buildOptionACutoverDryRunPlan({
    batchId: 'MIG_MSIR_2027_01',
    companyId: 'MSIR',
    effectiveFrom: '2027-01-01',
    leaveYearKey: 'FY2026-27',
    policyVersionId: 'v1',
    actorId: 'ADMIN',
    createdAt: '2027-01-01T00:00:00Z',
    employeeBalances: [
      {
        employeeId: 'EMP41005',
        balance: {
          casualLeave: { total: 12, available: 10, used: 2 },
          sickLeave: { total: 8, available: 8, used: 0 },
          earnedLeave: { total: 18, available: 18, used: 0 },
          permissionsRemaining: 2,
          permissionsTotal: 2,
        },
      },
    ],
  });
  assert.equal(dryRun.items.length, 3);
  assert.deepEqual(dryRun.items.map((i) => i.txId), [
    'CUTOVER_EMP41005_CL',
    'CUTOVER_EMP41005_SL',
    'CUTOVER_EMP41005_EL',
  ]);

  const manifest = {
    id: 'MIG_MSIR_2027_01',
    companyId: 'MSIR',
    strategy: 'OPTION_A_CLEAN_CUTOVER',
    effectiveFrom: '2027-01-01',
    status: 'Completed',
    txIds: dryRun.items.map((i) => i.txId),
    rollbackTxIds: [],
    blockedEmployeeIds: [],
    affectedEmployees: dryRun.items.map((i) => ({
      employeeId: i.employeeId,
      categoryCode: i.categoryCode,
      priorAvailable: i.priorAvailable,
      txId: i.txId,
    })),
    createdBy: 'ADMIN',
    createdAt: '2027-01-01T00:00:00Z',
  };

  const baseLedger = [
    { id: 'OPEN_CL', companyId: 'MSIR', employeeId: 'EMP41005', categoryCode: 'CL', leaveYearKey: 'FY2026-27', periodKey: '2026-12', txType: 'OPENING_BALANCE', daysDelta: 10, policyVersionId: 'v0', actorId: 'SYS', createdAt: '2026-12-31T00:00:00Z' },
    { id: 'OPEN_SL', companyId: 'MSIR', employeeId: 'EMP41005', categoryCode: 'SL', leaveYearKey: 'FY2026-27', periodKey: '2026-12', txType: 'OPENING_BALANCE', daysDelta: 8, policyVersionId: 'v0', actorId: 'SYS', createdAt: '2026-12-31T00:00:00Z' },
    { id: 'OPEN_EL', companyId: 'MSIR', employeeId: 'EMP41005', categoryCode: 'EL', leaveYearKey: 'FY2026-27', periodKey: '2026-12', txType: 'OPENING_BALANCE', daysDelta: 18, policyVersionId: 'v0', actorId: 'SYS', createdAt: '2026-12-31T00:00:00Z' },
    ...dryRun.items.map((i) => i.ledgerEntry),
  ];

  // 1. Immediate rollback after cutover
  const rb1 = evaluateCompensatingRollbackForEmployee({
    batchId: manifest.id,
    companyId: 'MSIR',
    employeeId: 'EMP41005',
    manifest,
    allEmployeeLedgerEntries: baseLedger,
    policyVersionId: 'v1',
    actorId: 'ADMIN',
    rolledBackAt: '2027-01-01T01:00:00Z',
  });
  assert.equal(rb1.canRollback, true);
  assert.equal(rb1.compensatingEntries.length, 3);
  assert.equal(rb1.recalculatedBalances.CL.available, 10);
  assert.equal(rb1.recalculatedBalances.SL.available, 8);
  assert.equal(rb1.recalculatedBalances.EL.available, 18);

  // 2. Rollback after legitimate post-cutover leave credits (preserves new credits)
  const postCreditLedger = [
    ...baseLedger,
    { id: 'CREDIT_Q4_CL', companyId: 'MSIR', employeeId: 'EMP41005', categoryCode: 'CL', leaveYearKey: 'FY2026-27', periodKey: 'FY2026-27-Q4', txType: 'AUTO_CREDIT', daysDelta: 2, policyVersionId: 'v1', actorId: 'SYS', createdAt: '2027-01-01T00:05:00Z' },
  ];
  const rb2 = evaluateCompensatingRollbackForEmployee({
    batchId: manifest.id,
    companyId: 'MSIR',
    employeeId: 'EMP41005',
    manifest,
    allEmployeeLedgerEntries: postCreditLedger,
    policyVersionId: 'v1',
    actorId: 'ADMIN',
    rolledBackAt: '2027-01-02T00:00:00Z',
  });
  assert.equal(rb2.canRollback, true);
  assert.equal(rb2.recalculatedBalances.CL.available, 12); // 10 restored + 2 post-cutover credit preserved

  // 3 & 4. Rollback after leave usage and manual adjustments (preserves both)
  const postUsageAdjLedger = [
    ...postCreditLedger,
    { id: 'USE_1', companyId: 'MSIR', employeeId: 'EMP41005', categoryCode: 'CL', leaveYearKey: 'FY2026-27', periodKey: 'FY2026-27-Q4', txType: 'LEAVE_USAGE', daysDelta: -1, policyVersionId: 'v1', actorId: 'MGR', createdAt: '2027-01-05T00:00:00Z' },
    { id: 'ADJ_1', companyId: 'MSIR', employeeId: 'EMP41005', categoryCode: 'CL', leaveYearKey: 'FY2026-27', periodKey: 'FY2026-27-Q4', txType: 'MANUAL_ADJUSTMENT_ADD', daysDelta: 1, policyVersionId: 'v1', actorId: 'ADMIN', createdAt: '2027-01-06T00:00:00Z' },
  ];
  const rb34 = evaluateCompensatingRollbackForEmployee({
    batchId: manifest.id,
    companyId: 'MSIR',
    employeeId: 'EMP41005',
    manifest,
    allEmployeeLedgerEntries: postUsageAdjLedger,
    policyVersionId: 'v1',
    actorId: 'ADMIN',
    rolledBackAt: '2027-01-07T00:00:00Z',
  });
  assert.equal(rb34.canRollback, true);
  assert.equal(rb34.recalculatedBalances.CL.available, 12); // 10 + 2 - 1 + 1

  // 5. Rollback after settlement reservation (allowed) vs approved settlement (blocked)
  const withReservation = [
    ...postCreditLedger,
    { id: 'SR_1', companyId: 'MSIR', employeeId: 'EMP41005', categoryCode: 'CL', leaveYearKey: 'FY2026-27', periodKey: 'FY2026-27-Q4', txType: 'SETTLEMENT_RESERVATION', daysDelta: 0, settlementReservedDelta: 2, policyVersionId: 'v1', actorId: 'SYS', createdAt: '2027-04-01T00:00:00Z' },
  ];
  const rb5a = evaluateCompensatingRollbackForEmployee({
    batchId: manifest.id,
    companyId: 'MSIR',
    employeeId: 'EMP41005',
    manifest,
    allEmployeeLedgerEntries: withReservation,
    policyVersionId: 'v1',
    actorId: 'ADMIN',
    rolledBackAt: '2027-04-01T01:00:00Z',
  });
  assert.equal(rb5a.canRollback, true);
  assert.equal(rb5a.recalculatedBalances.CL.available, 10); // 12 - 2 settlementReserved

  const withApprovedSettlement = [
    ...postCreditLedger,
    { id: 'AS_1', companyId: 'MSIR', employeeId: 'EMP41005', categoryCode: 'CL', leaveYearKey: 'FY2026-27', periodKey: 'FY2026-27-Q4', txType: 'APPROVED_SETTLEMENT', daysDelta: -2, policyVersionId: 'v1', actorId: 'ADMIN', createdAt: '2027-04-02T00:00:00Z' },
  ];
  const rb5b = evaluateCompensatingRollbackForEmployee({
    batchId: manifest.id,
    companyId: 'MSIR',
    employeeId: 'EMP41005',
    manifest,
    allEmployeeLedgerEntries: withApprovedSettlement,
    policyVersionId: 'v1',
    actorId: 'ADMIN',
    rolledBackAt: '2027-04-02T01:00:00Z',
  });
  assert.equal(rb5b.canRollback, false);
  assert.ok(rb5b.blockedReasons[0].includes('explicit Admin reconciliation required'));

  // 6 & 7. Repeat rollback execution (idempotent) + partial failure retry
  const partialCompleted = [...baseLedger, rb1.compensatingEntries[0]]; // CL already compensated, SL & EL remaining
  const rbRetry = evaluateCompensatingRollbackForEmployee({
    batchId: manifest.id,
    companyId: 'MSIR',
    employeeId: 'EMP41005',
    manifest,
    allEmployeeLedgerEntries: partialCompleted,
    policyVersionId: 'v1',
    actorId: 'ADMIN',
    rolledBackAt: '2027-01-01T02:00:00Z',
  });
  assert.equal(rbRetry.canRollback, true);
  assert.deepEqual(rbRetry.skippedAlreadyReversedTxIds, ['CUTOVER_EMP41005_CL']);
  assert.equal(rbRetry.compensatingEntries.length, 2); // SL & EL only

  const fullCompleted = [...baseLedger, ...rb1.compensatingEntries];
  const rbRepeat = evaluateCompensatingRollbackForEmployee({
    batchId: manifest.id,
    companyId: 'MSIR',
    employeeId: 'EMP41005',
    manifest,
    allEmployeeLedgerEntries: fullCompleted,
    policyVersionId: 'v1',
    actorId: 'ADMIN',
    rolledBackAt: '2027-01-01T03:00:00Z',
  });
  assert.equal(rbRepeat.canRollback, true);
  assert.equal(rbRepeat.compensatingEntries.length, 0);
  assert.equal(rbRepeat.skippedAlreadyReversedTxIds.length, 3);
});

test(
  'B5.2 Phase 2 Emulator: Firestore Security Rules block client writes & cross-tenant reads on leave_ledger, settlement_proposals & versions',
  { skip: !hasIsolatedEmulator ? 'Requires isolated emulator (38080/39099)' : false },
  async () => {
    const db = getAdminDb();
    const authBase = `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`;

    async function mkUser(email, claims) {
      const r1 = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'TestPass#123', returnSecureToken: true }),
      }).then((r) => r.json());
      await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:update?key=fake-api-key`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer owner' },
        body: JSON.stringify({ localId: r1.localId, customAttributes: JSON.stringify(claims) }),
      });
      const r2 = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-api-key`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'TestPass#123', returnSecureToken: true }),
      }).then((r) => r.json());
      return { uid: r1.localId, idToken: r2.idToken };
    }

    const [empA, empB2, mgrA, adminB] = await Promise.all([
      mkUser('empa@compa.local', { companyId: 'COMPA', employeeId: 'EMPA', role: 'employee' }),
      mkUser('empb2@compa.local', { companyId: 'COMPA', employeeId: 'EMPA2', role: 'employee' }),
      mkUser('mgra@compa.local', { companyId: 'COMPA', employeeId: 'MGRA', role: 'manager' }),
      mkUser('adminb@compb.local', { companyId: 'COMPB', employeeId: 'ADMINB', role: 'admin' }),
    ]);
    const superAdminA = await mkUser('sa@plat.local', { role: 'super_admin', superAdminId: 'SA1' });
    const empAToken = empA.idToken;
    const mgrAToken = mgrA.idToken;
    const adminBToken = adminB.idToken;
    const saToken = superAdminA.idToken;

    await Promise.all([
      db.doc('sys_super_admins/SA1').set({ id: 'SA1', status: 'Active', authUid: superAdminA.uid }),
      db.doc('companies/COMPA').set({ companyId: 'COMPA', status: 'Active' }),
      db.doc('companies/COMPB').set({ companyId: 'COMPB', status: 'Active' }),
      db.doc('companies/COMPA/employees/EMPA').set({ employeeId: 'EMPA', companyId: 'COMPA', status: 'Active', role: 'employee', managerEmployeeId: 'MGRA', authUid: empA.uid }),
      db.doc('companies/COMPA/employees/EMPA2').set({ employeeId: 'EMPA2', companyId: 'COMPA', status: 'Active', role: 'employee', managerEmployeeId: 'OTHER_MGR', authUid: empB2.uid }),
      db.doc('companies/COMPA/employees/MGRA').set({ employeeId: 'MGRA', companyId: 'COMPA', status: 'Active', role: 'manager', authUid: mgrA.uid }),
      db.doc('companies/COMPB/employees/ADMINB').set({ employeeId: 'ADMINB', companyId: 'COMPB', status: 'Active', role: 'admin', authUid: adminB.uid }),
      db.doc('companies/COMPA/leave_balances/EMPA').set({ companyId: 'COMPA', employeeId: 'EMPA' }),
      db.doc('companies/COMPA/leave_balances/EMPA2').set({ companyId: 'COMPA', employeeId: 'EMPA2' }),
      db.doc('companies/COMPA/leave_ledger/TX_1').set({ id: 'TX_1', companyId: 'COMPA', employeeId: 'EMPA', categoryCode: 'CL', daysDelta: 2 }),
      db.doc('companies/COMPA/leave_ledger/TX_2').set({ id: 'TX_2', companyId: 'COMPA', employeeId: 'EMPA2', categoryCode: 'CL', daysDelta: 2 }),
      db.doc('companies/COMPA/leave_credit_runs/RUN_1').set({ id: 'RUN_1', companyId: 'COMPA' }),
      db.doc('companies/COMPA/leave_migration_runs/MIG_1').set({ id: 'MIG_1', companyId: 'COMPA' }),
      db.doc('companies/COMPA/leave_settlement_proposals/SP_1').set({ id: 'SP_1', companyId: 'COMPA', employeeId: 'EMPA', payableDays: 2, status: 'Pending_Admin' }),
      db.doc('companies/COMPA/leave_settlement_proposals/SP_2').set({ id: 'SP_2', companyId: 'COMPA', employeeId: 'EMPA2', payableDays: 2, status: 'Pending_Admin' }),
      db.doc('companies/COMPA/settings/leave_policy').set({ activeVersionId: 'v1', companyId: 'COMPA' }),
      db.doc('companies/COMPA/settings/leave_policy/versions/v1').set({
        versionId: 'v1',
        companyId: 'COMPA',
        createdAt: '2026-12-01T00:00:00Z',
      }),
    ]);

    const fsBase = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/attendancemsir/databases/(default)/documents`;
    const fsGet = (p, t) => fetch(`${fsBase}/${p}`, { headers: { Authorization: `Bearer ${t}` } }).then((r) => r.status);
    const fsPatch = (p, t) =>
      fetch(`${fsBase}/${p}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${t}`, 'content-type': 'application/json' },
        body: JSON.stringify({ fields: { tampered: { booleanValue: true } } }),
      }).then((r) => r.status);

    // 1. Employee self-only access (200 own, 403 other employee)
    assert.equal(await fsGet('companies/COMPA/leave_balances/EMPA', empAToken), 200);
    assert.equal(await fsGet('companies/COMPA/leave_ledger/TX_1', empAToken), 200);
    assert.equal(await fsGet('companies/COMPA/leave_settlement_proposals/SP_1', empAToken), 200);
    assert.equal(await fsGet('companies/COMPA/leave_balances/EMPA2', empAToken), 403);
    assert.equal(await fsGet('companies/COMPA/leave_ledger/TX_2', empAToken), 403);
    assert.equal(await fsGet('companies/COMPA/leave_settlement_proposals/SP_2', empAToken), 403);

    // 2. Manager assigned vs unassigned employee access
    assert.equal(await fsGet('companies/COMPA/leave_balances/EMPA', mgrAToken), 200);
    assert.equal(await fsGet('companies/COMPA/leave_ledger/TX_1', mgrAToken), 200);
    assert.equal(await fsGet('companies/COMPA/leave_settlement_proposals/SP_1', mgrAToken), 200);
    assert.equal(await fsGet('companies/COMPA/leave_balances/EMPA2', mgrAToken), 403);
    assert.equal(await fsGet('companies/COMPA/leave_ledger/TX_2', mgrAToken), 403);
    assert.equal(await fsGet('companies/COMPA/leave_settlement_proposals/SP_2', mgrAToken), 403);

    // 3. Credit-run and migration-run non-admin access restrictions
    assert.equal(await fsGet('companies/COMPA/leave_credit_runs/RUN_1', empAToken), 403);
    assert.equal(await fsGet('companies/COMPA/leave_credit_runs/RUN_1', mgrAToken), 403);
    assert.equal(await fsGet('companies/COMPA/leave_migration_runs/MIG_1', empAToken), 403);
    assert.equal(await fsGet('companies/COMPA/leave_migration_runs/MIG_1', mgrAToken), 403);

    // Phase 2.1 Backend API: /api/admin/settings?op=leave-policy + appendLeaveLedgerEntryInTx
    const adminA = await mkUser('admina@compa.local', { companyId: 'COMPA', employeeId: 'ADMINA', role: 'admin' });
    await db.doc('companies/COMPA/employees/ADMINA').set({
      employeeId: 'ADMINA',
      companyId: 'COMPA',
      fullName: 'Admin A',
      role: 'admin',
      status: 'Active',
      authUid: adminA.uid,
    });

    // Company Admin can read credit_runs & migration_runs
    assert.equal(await fsGet('companies/COMPA/leave_credit_runs/RUN_1', adminA.idToken), 200);
    assert.equal(await fsGet('companies/COMPA/leave_migration_runs/MIG_1', adminA.idToken), 200);

    // 5. Cross-tenant access rejection across all protected collections
    const protectedPaths = [
      'companies/COMPA/settings/leave_policy',
      'companies/COMPA/settings/leave_policy/versions/v1',
      'companies/COMPA/leave_balances/EMPA',
      'companies/COMPA/leave_ledger/TX_1',
      'companies/COMPA/leave_credit_runs/RUN_1',
      'companies/COMPA/leave_migration_runs/MIG_1',
      'companies/COMPA/leave_settlement_proposals/SP_1',
    ];
    for (const p of protectedPaths) {
      assert.equal(await fsGet(p, adminBToken), 403, `Cross-tenant read must be 403 for ${p}`);
      assert.equal(await fsGet(p, saToken), 403, `Super Admin operational read must be 403 for ${p}`);
      // 6. Client write rejection across all protected collections (even for Company Admin A)
      assert.equal(await fsPatch(p, adminA.idToken), 403, `Client write must be 403 for ${p}`);
    }

    async function callSettings({ method = 'POST', token, body, query = { op: 'leave-policy' } }) {
      let statusCode = 200;
      let jsonBody = null;
      await settingsHandler(
        {
          method,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body,
          query,
          socket: { remoteAddress: '127.0.0.1' },
        },
        {
          status(c) { statusCode = c; return this; },
          setHeader() {},
          json(p) { jsonBody = p; return this; },
          send(p) { jsonBody = typeof p === 'string' ? JSON.parse(p) : p; return this; },
        }
      );
      return { statusCode, body: jsonBody };
    }

    // 4. Employee, Manager, and Super Admin policy-write rejection (403)
    const samplePolicyBody = {
      versionId: 'v_blocked',
      effectiveFrom: '2027-01-01',
      leaveYearType: 'apr_mar',
      categories: [{ code: 'CL', name: 'Casual Leave', annualEntitlement: 8 }],
    };
    assert.equal((await callSettings({ token: empAToken, body: samplePolicyBody })).statusCode, 403);
    assert.equal((await callSettings({ token: mgrAToken, body: samplePolicyBody })).statusCode, 403);
    assert.equal((await callSettings({ token: saToken, body: { ...samplePolicyBody, companyId: 'COMPA' } })).statusCode, 403);
    assert.equal((await callSettings({ method: 'GET', token: saToken, query: { op: 'leave-policy', companyId: 'COMPA' } })).statusCode, 403);

    // Cross-tenant Admin B cannot update COMPA policy (403)
    const crossWritePolicy = await callSettings({
      token: adminBToken,
      body: {
        companyId: 'COMPA',
        versionId: 'v_cross',
        effectiveFrom: '2027-01-01',
        leaveYearType: 'apr_mar',
        categories: [{ code: 'CL', name: 'Casual Leave', annualEntitlement: 8 }],
      },
    });
    assert.equal(crossWritePolicy.statusCode, 403);

    // Admin A creates immutable version v_2027_1
    const createV1 = await callSettings({
      token: adminA.idToken,
      body: {
        versionId: 'v_2027_1',
        effectiveFrom: '2027-01-01',
        leaveYearType: 'apr_mar',
        probationPolicy: { enabled: true, durationMonths: 3, blockPaidLeaveDuringProbation: true },
        categories: [
          { code: 'CL', name: 'Casual Leave', enabled: true, annualEntitlement: 8, creditFrequency: 'quarterly', allocationFrequency: 'quarterly', encashable: true, carryForwardEnabled: false },
          { code: 'EL', name: 'Earned Leave', enabled: false, annualEntitlement: 0 },
        ],
      },
    });
    assert.equal(createV1.statusCode, 200);
    assert.equal(createV1.body.policy.activeVersionId, 'v_2027_1');

    // Reusing versionId v_2027_1 must fail (409 immutable)
    const dupV1 = await callSettings({
      token: adminA.idToken,
      body: {
        versionId: 'v_2027_1',
        effectiveFrom: '2027-01-01',
        leaveYearType: 'apr_mar',
        categories: [{ code: 'CL', name: 'Casual Leave', annualEntitlement: 8 }],
      },
    });
    assert.equal(dupV1.statusCode, 409);

    // Employee A can GET active policy & immutable version history
    const getPolicyRes = await callSettings({ method: 'GET', token: empAToken });
    assert.equal(getPolicyRes.statusCode, 200);
    assert.equal(getPolicyRes.body.policy.activeVersionId, 'v_2027_1');
    assert.equal(getPolicyRes.body.versions.length, 2); // seeded v1 + v_2027_1

    // Foundational ledger helper: deterministic txId prevents duplicate & reconciles leave_balances
    await db.runTransaction(async (tx) => {
      await appendLeaveLedgerEntryInTx(tx, db, {
        companyId: 'COMPA',
        categoryName: 'Casual Leave',
        annualEntitlement: 8,
        entry: {
          id: 'OPEN_COMPA_EMPA_CL',
          companyId: 'COMPA',
          employeeId: 'EMPA',
          categoryCode: 'CL',
          leaveYearKey: 'FY2026-27',
          periodKey: 'FY2026-27-Q4',
          txType: 'OPENING_BALANCE',
          daysDelta: 2,
          policyVersionId: 'v_2027_1',
          actorId: 'ADMINA',
          createdAt: '2027-01-01T00:00:00Z',
        },
      });
    });

    const balAfterOpen = (await db.doc('companies/COMPA/leave_balances/EMPA').get()).data();
    assert.equal(balAfterOpen.categories.CL.available, 4); // TX_1 (2) + OPEN_COMPA_EMPA_CL (2)
    assert.equal(balAfterOpen.casualLeave.available, 4);

    // Duplicate deterministic txId must reject with 409
    await assert.rejects(
      () =>
        db.runTransaction(async (tx) => {
          await appendLeaveLedgerEntryInTx(tx, db, {
            companyId: 'COMPA',
            categoryName: 'Casual Leave',
            annualEntitlement: 8,
            entry: {
              id: 'OPEN_COMPA_EMPA_CL',
              companyId: 'COMPA',
              employeeId: 'EMPA',
              categoryCode: 'CL',
              leaveYearKey: 'FY2026-27',
              periodKey: 'FY2026-27-Q4',
              txType: 'OPENING_BALANCE',
              daysDelta: 2,
              policyVersionId: 'v_2027_1',
              actorId: 'ADMINA',
              createdAt: '2027-01-01T00:00:00Z',
            },
          });
        }),
      (err) => err?.statusCode === 409
    );
  }
);
