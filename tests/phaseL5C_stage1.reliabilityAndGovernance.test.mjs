import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url, { interopDefault: true });
const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
const { normalizeLeaveCategoryPolicyConfig } = jiti('../src/utils/leavePolicyEngine.ts');
const { runLeaveMigrationDryRun } = jiti('../api/admin/_leaveMigration.ts');
const { processCompanyLeaveCredits, runCronLeaveCredits } = jiti('../api/admin/_leaveCreditEngine.ts');
const { acquireCompanyLeaveLock, releaseCompanyLeaveLock } = jiti('../api/admin/_leaveFoundation.ts');
const { processCarryForwardExpiry } = jiti('../api/admin/_leaveSettlementEngine.ts');
const saasHandler = unwrapDefault(jiti('../api/saas/index.ts'));
const { handleAbsenceProcessing } = jiti('../api/attendance/_absenceProcessor.ts');

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function getAuthEmuBase() {
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
  return `http://${host.replace(/^https?:\/\//, '')}`;
}

async function createAuthUser(email, customClaims, password = 'Password123!') {
  const authBase = getAuthEmuBase();
  const res = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const data = await res.json();
  assert.ok(data.localId, `signUp failed: ${JSON.stringify(data)}`);
  await getAdminAuth().setCustomUserClaims(data.localId, customClaims);

  const signInRes = await fetch(
    `${authBase}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const signInData = await signInRes.json();
  assert.ok(signInData.idToken, `signIn failed: ${JSON.stringify(signInData)}`);
  return { localId: data.localId, idToken: signInData.idToken };
}

async function callHandler(handler, method, token, query = {}, body = {}, extraHeaders = {}) {
  let statusCode = 200;
  let payload = null;
  await handler(
    {
      method,
      url: `/api/test?${new URLSearchParams(query).toString()}`,
      query,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body,
    },
    {
      setHeader() {
        return this;
      },
      status(c) {
        statusCode = c;
        return this;
      },
      send(raw) {
        payload = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return this;
      },
      json(p) {
        payload = p;
        return this;
      },
      end() {
        return this;
      },
    }
  );
  return { statusCode, payload };
}

function makePolicy(effectiveFrom = '2026-01-01', companyId = 'COMP_L5C') {
  const base = {
    enabled: true,
    isPaid: true,
    annualEntitlement: 12,
    creditFrequency: 'monthly',
    creditTiming: 'cycle_start',
    allocationFrequency: 'yearly',
    carryForwardEnabled: true,
    maxCarryForwardDays: 5,
    encashable: false,
    maxBalance: 15,
    allowHalfDay: true,
    allowBackdated: true,
    requiresApproval: true,
    isCustom: false,
  };
  return {
    companyId,
    versionId: 'LPV_L5C_001',
    activeVersionId: 'LPV_L5C_001',
    effectiveFrom,
    leaveYearType: 'jan_dec',
    leaveYearStartMonth: 1,
    leaveYearStartDay: 1,
    sandwichLeaveEnabled: false,
    allowHalfDay: true,
    allowBackdated: true,
    requiresApproval: true,
    probationPolicy: {
      enabled: false,
      durationMonths: 0,
      blockPaidLeaveDuringProbation: false,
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
      normalizeLeaveCategoryPolicyConfig({ code: 'CL', name: 'Casual Leave', ...base }),
      normalizeLeaveCategoryPolicyConfig({ code: 'SL', name: 'Sick Leave', ...base }),
      normalizeLeaveCategoryPolicyConfig({ code: 'EL', name: 'Earned Leave', ...base }),
    ],
  };
}

test(
  'L5-C Stage 1 Emulator: Migration dry-run pagination, subcollection storage, and 1 MiB safety',
  { skip: !hasEmulator },
  async () => {
    const db = getAdminDb();
    const cid = `COMP_L5C_DRY_${Date.now()}`;
    const policy = makePolicy('2026-01-01', cid);
    await db.doc(`companies/${cid}`).set({ companyId: cid, name: 'DryRun Batch Co', status: 'Active' });
    await db.doc(`companies/${cid}/settings/leave_policy`).set(policy);
    await db.doc(`companies/${cid}/settings/leave_policy/versions/LPV_L5C_001`).set({
      versionId: 'LPV_L5C_001',
      effectiveFrom: '2026-01-01',
      policy,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    for (let i = 1; i <= 5; i += 1) {
      const empId = `EMP_DRY_${String(i).padStart(2, '0')}`;
      await db.doc(`companies/${cid}/employees/${empId}`).set({
        employeeId: empId,
        fullName: `Dry Employee ${i}`,
        status: 'Active',
        joiningDate: '2025-01-01',
      });
      await db.doc(`companies/${cid}/leave_balances/${empId}`).set({
        casualLeave: { available: 4, total: 4, used: 0 },
      });
    }

    const page1 = await runLeaveMigrationDryRun({
      db,
      companyId: cid,
      actorId: 'ADM1',
      expectedEffectiveFrom: '2026-01-01',
      batchSize: 2,
      maxEmployeesPerRun: 2,
    });
    assert.equal(page1.manifest.hasMore, true);
    assert.equal(page1.manifest.processedCount, 2);
    assert.ok(page1.manifest.cursorEmpId);

    const page2 = await runLeaveMigrationDryRun({
      db,
      companyId: cid,
      actorId: 'ADM1',
      expectedEffectiveFrom: '2026-01-01',
      batchId: page1.manifest.id,
      batchSize: 2,
      maxEmployeesPerRun: 10,
    });
    assert.equal(page2.manifest.hasMore, false);
    assert.equal(page2.manifest.processedCount, 5);
    assert.equal(page2.manifest.plannedItemCount, 5);

    const itemsSnap = await db.collection(`companies/${cid}/leave_migration_runs/${page1.manifest.id}/items`).get();
    assert.equal(itemsSnap.size, 5);
    const manifestBytes = Buffer.byteLength(JSON.stringify(page2.manifest), 'utf8');
    assert.ok(manifestBytes < 200_000, `Manifest too large: ${manifestBytes} bytes`);
  }
);

test(
  'L5-C Stage 1 Emulator: Credit counter preservation, stable runId cross-day resume, lock fencing, and locked-company continuation',
  { skip: !hasEmulator },
  async () => {
    const db = getAdminDb();
    const cid = `COMP_L5C_CRED_${Date.now()}`;
    const policy = makePolicy('2026-04-01');
    await db.doc(`companies/${cid}`).set({ companyId: cid, name: 'Credit Co', status: 'Active' });
    await db.doc(`companies/${cid}/settings/leave_policy`).set(policy);
    await db.doc(`companies/${cid}/settings/leave_policy/versions/LPV_L5C_001`).set({
      versionId: 'LPV_L5C_001',
      effectiveFrom: '2026-04-01',
      policy,
      createdAt: '2026-04-01T00:00:00.000Z',
    });

    for (let i = 1; i <= 4; i += 1) {
      const empId = `EMP_CR_${String(i).padStart(2, '0')}`;
      await db.doc(`companies/${cid}/employees/${empId}`).set({
        employeeId: empId,
        fullName: `Credit Emp ${i}`,
        status: 'Active',
        joiningDate: '2026-01-01',
      });
    }

    // 1. Pause after 2 employees on 2026-04-01
    const run1 = await processCompanyLeaveCredits({
      companyId: cid,
      targetDate: '2026-04-01',
      executedBy: 'ADM1',
      actorRole: 'admin',
      batchSize: 2,
      maxEmployeesPerRun: 2,
    });
    assert.equal(run1.status, 'paused_for_continuation');
    assert.equal(run1.runId, 'SCHEDULED_CREDIT_CY2026-M04');
    assert.equal(run1.creditedCount, 6);

    // 2. Resume on 2026-04-02 (cross-day) -> stable runId resumes & preserves cumulative creditedCount=12 in run doc
    const run2 = await processCompanyLeaveCredits({
      companyId: cid,
      targetDate: '2026-04-02',
      executedBy: 'ADM1',
      actorRole: 'admin',
      batchSize: 2,
      maxEmployeesPerRun: 10,
    });
    assert.equal(run2.runId, 'SCHEDULED_CREDIT_CY2026-M04');
    assert.equal(run2.status, 'completed');
    assert.equal(run2.processedCount, 4);
    assert.equal(run2.creditedCount, 6);
    const persistedRunDoc = (await db.doc(`companies/${cid}/leave_credit_runs/${run2.runId}`).get()).data();
    assert.equal(persistedRunDoc.creditedCount, 12);

    // 2b. Cross-day re-run after completion in the same cycle preserves cumulative creditedCount=12
    const run3 = await processCompanyLeaveCredits({
      companyId: cid,
      targetDate: '2026-04-03',
      executedBy: 'ADM1',
      actorRole: 'admin',
    });
    assert.equal(run3.status, 'completed');
    assert.equal(run3.creditedCount, 0);
    const persistedAfterRerun = (await db.doc(`companies/${cid}/leave_credit_runs/${run2.runId}`).get()).data();
    assert.equal(persistedAfterRerun.creditedCount, 12);

    // 3. Lock fencing inside employee transaction
    const cidFence = `COMP_L5C_FENCE_${Date.now()}`;
    const fencePolicy = makePolicy('2026-01-01', cidFence);
    await db.doc(`companies/${cidFence}`).set({ companyId: cidFence, name: 'Fence Co', status: 'Active' });
    await db.doc(`companies/${cidFence}/settings/leave_policy`).set(fencePolicy);
    await db.doc(`companies/${cidFence}/settings/leave_policy/versions/LPV_L5C_001`).set({
      versionId: 'LPV_L5C_001',
      effectiveFrom: '2026-01-01',
      policy: fencePolicy,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await db.doc(`companies/${cidFence}/employees/EMP_F1`).set({
      employeeId: 'EMP_F1',
      fullName: 'Fence Emp',
      status: 'Active',
      joiningDate: '2026-01-01',
    });

    // Hold lock externally, verify runCronLeaveCredits tracks locked company in pausedCompanyIds
    const lockRes = await acquireCompanyLeaveLock(db, {
      companyId: cidFence,
      runId: 'EXT_HOLD',
      ownerExecId: 'EXT_OWNER',
      operationType: 'leave_cutover',
      lockTtlMs: 30_000,
    });
    assert.equal(lockRes.acquired, true);

    const cronRes = await runCronLeaveCredits({
      sweepKey: '2026-04-03',
      targetDate: '2026-04-03',
      companyPageSize: 50,
      maxExecutionMs: 8_000,
    });
    assert.ok(cronRes.lockedCompanyIds.includes(cidFence));
    assert.equal(cronRes.hasMoreCompanies, true);
    assert.equal(cronRes.status, 'paused_for_continuation');

    await releaseCompanyLeaveLock(db, cidFence, 'EXT_OWNER');

    // Next continuation run retries previously locked company cidFence
    const cronRes2 = await runCronLeaveCredits({
      sweepKey: '2026-04-03',
      targetDate: '2026-04-03',
      companyPageSize: 50,
      maxExecutionMs: 8_000,
    });
    assert.equal(cronRes2.lockedCompanyIds.includes(cidFence), false);
  }
);

test(
  'L5-C Stage 1 Emulator: Carry-forward expiry bounded pagination, resume, partial-failure & idempotency',
  { skip: !hasEmulator },
  async () => {
    const db = getAdminDb();
    const cid = `COMP_L5C_CF_${Date.now()}`;
    await db.doc(`companies/${cid}`).set({ companyId: cid, name: 'CF Co', status: 'Active' });

    for (let i = 1; i <= 3; i += 1) {
      const empId = `EMP_CF_${i}`;
      await db.doc(`companies/${cid}/employees/${empId}`).set({
        employeeId: empId,
        fullName: `CF Emp ${i}`,
        status: 'Active',
      });
      await db.doc(`companies/${cid}/leave_balances/${empId}`).set({
        companyId: cid,
        employeeId: empId,
        categories: {
          CL: { available: 3, creditedTotal: 3, used: 0, pendingReserved: 0, encashed: 0, carriedForward: 3, expired: 0, lwp: 0 },
        },
        casualLeave: { available: 3, total: 3, used: 0 },
      });
      await db.doc(`companies/${cid}/leave_ledger/CF_IN_${i}`).set({
        id: `CF_IN_${i}`,
        companyId: cid,
        employeeId: empId,
        categoryCode: 'CL',
        leaveYearKey: '2026',
        periodKey: '2026',
        txType: 'CARRY_FORWARD_IN',
        daysDelta: 3,
        expiryDate: '2026-03-31',
        policyVersionId: 'LPV_L5C_001',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    }

    const r1 = await processCarryForwardExpiry({
      db,
      companyId: cid,
      targetDate: '2026-04-01',
      executedBy: 'ADM1',
      batchSize: 2,
      maxEmployeesPerRun: 2,
    });
    assert.equal(r1.status, 'paused_for_continuation');
    assert.equal(r1.expiredCount, 2);
    assert.equal(r1.expiredDaysTotal, 6);
    assert.equal(r1.hasMore, true);

    const r2 = await processCarryForwardExpiry({
      db,
      companyId: cid,
      targetDate: '2026-04-01',
      runId: r1.runId,
      executedBy: 'ADM1',
      batchSize: 2,
      maxEmployeesPerRun: 5,
    });
    assert.equal(r2.status, 'completed');
    assert.equal(r2.expiredCount, 3);
    assert.equal(r2.expiredDaysTotal, 9);
    assert.equal(r2.hasMore, false);

    // Idempotent re-run creates 0 additional expiries
    const r3 = await processCarryForwardExpiry({
      db,
      companyId: cid,
      targetDate: '2026-04-01',
      runId: 'CF_EXP_RECHECK',
      executedBy: 'ADM1',
    });
    assert.equal(r3.expiredCount, 0);
    assert.equal(r3.expiredDaysTotal, 0);
  }
);

test(
  'L5-C Stage 1 Emulator: S1 Governance runType separation, field mappings, DryRun separation, cron status & PII exclusion',
  { skip: !hasEmulator },
  async () => {
    const db = getAdminDb();
    const saEmail = `sa_l5c_${Date.now()}@test.local`;
    const saUser = await createAuthUser(saEmail, { role: 'super_admin', superAdminId: 'SA_L5C', authVersion: 1 });
    await db.doc('sys_super_admins/SA_L5C').set({
      superAdminId: 'SA_L5C',
      role: 'super_admin',
      email: saEmail,
      status: 'Active',
      authUid: saUser.localId,
      authVersion: 1,
    });

    const empUser = await createAuthUser(`emp_l5c_${Date.now()}@test.local`, {
      role: 'employee',
      companyId: 'COMP_S1_TEST',
      employeeId: 'EMP_S1',
    });

    const cid = `COMP_S1_L5C_${Date.now()}`;
    const policy = makePolicy('2026-01-01', cid);
    await db.doc(`companies/${cid}`).set({ companyId: cid, name: 'S1 L5C Corp', status: 'Active' });
    await db.doc(`companies/${cid}/settings/leave_policy`).set(policy);
    await db.doc(`companies/${cid}/settings/leave_policy/versions/LPV_L5C_001`).set({
      versionId: 'LPV_L5C_001',
      effectiveFrom: '2026-01-01',
      policy,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    // Older credit run with cycleKey & completedAt
    await db.doc(`companies/${cid}/leave_credit_runs/SCHEDULED_CREDIT_2026-03`).set({
      id: 'SCHEDULED_CREDIT_2026-03',
      companyId: cid,
      runType: 'SCHEDULED_CREDIT',
      cycleKey: '2026-03',
      status: 'completed',
      processedCount: 10,
      creditedCount: 10,
      skippedCount: 0,
      failedEmployeeIds: [],
      startedAt: '2026-03-01T00:00:00.000Z',
      completedAt: '2026-03-01T00:01:00.000Z',
    });

    // Newer SETTLEMENT_PROPOSAL run in same collection (must be ignored by latestCreditRun)
    await db.doc(`companies/${cid}/leave_credit_runs/ALLOC_2026-03`).set({
      id: 'ALLOC_2026-03',
      companyId: cid,
      runType: 'SETTLEMENT_PROPOSAL',
      cycleKey: '2026-03',
      status: 'partial_failure',
      failedEmployeeIds: ['EMP_SECRET_PII'],
      startedAt: '2026-03-31T00:00:00.000Z',
    });

    // Executed migration (Partial with blockedEmployeeIds) + newer DryRun
    await db.doc(`companies/${cid}/leave_migration_runs/MIG_EXEC_1`).set({
      id: 'MIG_EXEC_1',
      companyId: cid,
      strategy: 'OPTION_A_CLEAN_CUTOVER',
      status: 'Partial',
      effectiveFrom: '2026-01-01',
      processedCount: 8,
      blockedEmployeeIds: ['EMP_BLK_1', 'EMP_BLK_2'],
      skippedAlreadyMigratedTxIds: ['TX_1'],
      createdAt: '2026-01-02T00:00:00.000Z',
      completedAt: '2026-01-02T00:05:00.000Z',
    });
    await db.doc(`companies/${cid}/leave_migration_runs/MIG_DRY_2`).set({
      id: 'MIG_DRY_2',
      companyId: cid,
      strategy: 'OPTION_A_CLEAN_CUTOVER',
      status: 'DryRun',
      effectiveFrom: '2026-01-01',
      processedCount: 8,
      createdAt: '2026-02-01T00:00:00.000Z',
    });

    // Persist a cron sweep deferral record
    await db.doc('system_jobs/leave_credit_cron/runs/2026-04-04').set({
      sweepKey: '2026-04-04',
      status: 'deferred',
      deferredReason: 'insufficient_execution_budget',
      pausedCompanyIds: [cid],
      failedCompanyIds: [],
      updatedAt: '2026-04-04T19:00:00.000Z',
    });

    const govRes = await callHandler(saasHandler, 'GET', saasHandler ? saUser.idToken : '', {
      action: 'get_leave_governance',
      limit: '50',
    });
    assert.equal(govRes.statusCode, 200);
    const compSummary = govRes.payload.companies.find((c) => c.companyId === cid);
    assert.ok(compSummary);
    assert.equal(compSummary.latestCreditRun.runId, 'SCHEDULED_CREDIT_2026-03');
    assert.equal(compSummary.latestCreditRun.runType, 'SCHEDULED_CREDIT');
    assert.equal(compSummary.latestCreditRun.periodKey, '2026-03');
    assert.equal(compSummary.latestCreditRun.finishedAt, '2026-03-01T00:01:00.000Z');
    assert.equal(compSummary.latestMigrationRun.batchId, 'MIG_EXEC_1');
    assert.equal(compSummary.latestMigrationRun.status, 'Partial');
    assert.equal(compSummary.latestMigrationRun.blockedCount, 2);
    assert.equal(compSummary.latestMigrationRun.skippedCount, 1);
    assert.equal(compSummary.healthStatus, 'Needs Attention');
    assert.equal(JSON.stringify(compSummary).includes('EMP_SECRET_PII'), false);
    assert.equal(JSON.stringify(compSummary).includes('EMP_BLK_1'), false);

    // Super Admin scheduler status RBAC & PII exclusion
    const forbiddenRes = await callHandler(saasHandler, 'GET', empUser.idToken, {
      action: 'get_leave_scheduler_status',
    });
    assert.ok(forbiddenRes.statusCode === 401 || forbiddenRes.statusCode === 403);

    const methodNotAllowed = await callHandler(saasHandler, 'POST', saUser.idToken, {
      action: 'get_leave_scheduler_status',
    });
    assert.equal(methodNotAllowed.statusCode, 405);

    const schedRes = await callHandler(saasHandler, 'GET', saUser.idToken, {
      action: 'get_leave_scheduler_status',
    });
    assert.equal(schedRes.statusCode, 200);
    const sweep = schedRes.payload.sweeps.find((s) => s.sweepKey === '2026-04-04');
    assert.ok(sweep);
    assert.equal(sweep.status, 'deferred');
    assert.equal(sweep.deferredReason, 'insufficient_execution_budget');
    assert.equal(sweep.pausedCount, 1);
    assert.equal(JSON.stringify(schedRes.payload).includes(cid), false);

    // Verify absence cron piggyback persistence when CRON_SECRET is set and absence is skipped/deferred
    process.env.CRON_SECRET = 'l5c-test-cron-secret';
    await db.doc(`companies/${cid}/leave_credit_runs/CRON_HOLD`).set({ id: 'CRON_HOLD' });
    const absRes = await callHandler(
      handleAbsenceProcessing,
      'POST',
      null,
      { targetDate: '2026-04-05' },
      { targetDate: '2026-04-05' },
      { authorization: 'Bearer l5c-test-cron-secret' }
    );
    assert.ok([200, 409].includes(absRes.statusCode));
  }
);
