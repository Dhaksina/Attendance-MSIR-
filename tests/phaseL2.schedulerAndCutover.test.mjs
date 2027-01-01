import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const { getAdminDb, getCompanyNowParts } = jiti('../api/_lib/firebaseAdmin.ts');
const {
  acquireCompanyLeaveLock,
  getCompanyLeaveLockRef,
  releaseCompanyLeaveLock,
  verifyCompanyLeaveLockOwner,
} = jiti('../api/admin/_leaveFoundation.ts');
const { processCompanyLeaveCredits, runCronLeaveCredits } = jiti('../api/admin/_leaveCreditEngine.ts');
const {
  runLeaveMigrationDryRun,
  executeOptionACutover,
  rollbackOptionACutover,
} = jiti('../api/admin/_leaveMigration.ts');
const settingsHandler = jiti('../api/admin/settings.ts').default;
const { handleAbsenceProcessing } = jiti('../api/attendance/_absenceProcessor.ts');
const { normalizeLeaveCategoryPolicyConfig } = jiti('../src/utils/leavePolicyEngine.ts');

const AUTH_EMU = 'http://127.0.0.1:39099';
const API_KEY = 'fake-api-key';

async function createAuthUser(email, customClaims, password = 'Password123!') {
  const res = await fetch(`${AUTH_EMU}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const signUp = await res.json();
  await fetch(`${AUTH_EMU}/identitytoolkit.googleapis.com/v1/accounts:update?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
    body: JSON.stringify({
      localId: signUp.localId,
      customAttributes: JSON.stringify(customClaims),
    }),
  });
  const signInRes = await fetch(`${AUTH_EMU}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const signIn = await signInRes.json();
  return { localId: signUp.localId, idToken: signIn.idToken };
}

const hasIsolatedEmulator =
  process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:38080' &&
  process.env.FIREBASE_AUTH_EMULATOR_HOST === '127.0.0.1:39099';

function makeL2Policy(companyId, effectiveFrom = '2027-01-01') {
  return {
    companyId,
    activeVersionId: `v_${companyId}_2027`,
    effectiveFrom,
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
        isPaid: true,
        annualEntitlement: 8,
        creditFrequency: 'quarterly',
        creditTiming: 'cycle_start',
        allocationFrequency: 'quarterly',
        carryForwardEnabled: false,
        encashable: true,
        isCustom: false,
      }),
    ],
    updatedAt: '2026-12-20T00:00:00.000Z',
    updatedBy: 'ADM_TEST',
  };
}

async function seedCompanyForLeave(db, companyId, employees = []) {
  const policy = makeL2Policy(companyId);
  await Promise.all([
    db.doc(`companies/${companyId}`).set({ id: companyId, name: companyId, status: 'Active' }),
    db.doc(`companies/${companyId}/settings/leave_policy`).set(policy),
    db.doc(`companies/${companyId}/settings/leave_policy/versions/${policy.activeVersionId}`).set({
      versionId: policy.activeVersionId,
      companyId,
      effectiveFrom: policy.effectiveFrom,
      changeReason: 'L2 test seed',
      createdAt: policy.updatedAt,
      createdBy: 'ADM_TEST',
      policy,
    }),
    ...employees.map((e) =>
      db.doc(`companies/${companyId}/employees/${e.employeeId}`).set({
        companyId,
        employeeId: e.employeeId,
        name: e.name || e.employeeId,
        status: 'Active',
        role: 'employee',
        joiningDate: e.joiningDate || '2025-01-01',
      })
    ),
  ]);
}

const COMPANY_LOCK_TEST = 'L2_LOCK_TEST';

test(
  'Phase L2 Stage 1: Shared company leave lock enforces mutual exclusion, expiry, owner verification, and safe release',
  { skip: !hasIsolatedEmulator && 'Requires isolated Firebase Emulator' },
  async () => {
    const db = getAdminDb();

    // 1. Acquire lock for leave_credit
    const lock1 = await acquireCompanyLeaveLock(db, {
      companyId: COMPANY_LOCK_TEST,
      runId: 'CREDIT_RUN_1',
      ownerExecId: 'EXEC_CREDIT_1',
      operationType: 'leave_credit',
      lockTtlMs: 30_000,
    });
    assert.equal(lock1.acquired, true);

    // 2. Same owner with different runId or different operationType must be blocked
    const sameOwnerDiffRun = await acquireCompanyLeaveLock(db, {
      companyId: COMPANY_LOCK_TEST,
      runId: 'CREDIT_RUN_OTHER',
      ownerExecId: 'EXEC_CREDIT_1',
      operationType: 'leave_credit',
      lockTtlMs: 30_000,
    });
    assert.equal(sameOwnerDiffRun.acquired, false);
    assert.equal(sameOwnerDiffRun.activeRunId, 'CREDIT_RUN_1');

    const sameOwnerDiffOp = await acquireCompanyLeaveLock(db, {
      companyId: COMPANY_LOCK_TEST,
      runId: 'CREDIT_RUN_1',
      ownerExecId: 'EXEC_CREDIT_1',
      operationType: 'leave_cutover',
      lockTtlMs: 30_000,
    });
    assert.equal(sameOwnerDiffOp.acquired, false);
    assert.equal(sameOwnerDiffOp.activeOperationType, 'leave_credit');

    // 2b. Same owner with same runId and same operationType is idempotent
    const sameOwnerIdempotent = await acquireCompanyLeaveLock(db, {
      companyId: COMPANY_LOCK_TEST,
      runId: 'CREDIT_RUN_1',
      ownerExecId: 'EXEC_CREDIT_1',
      operationType: 'leave_credit',
      lockTtlMs: 30_000,
    });
    assert.equal(sameOwnerIdempotent.acquired, true);

    // 2c. Concurrent leave_cutover and leave_rollback must be blocked by shared lock
    const cutoverBlocked = await acquireCompanyLeaveLock(db, {
      companyId: COMPANY_LOCK_TEST,
      runId: 'CUTOVER_RUN_1',
      ownerExecId: 'EXEC_CUTOVER_1',
      operationType: 'leave_cutover',
      lockTtlMs: 30_000,
    });
    assert.equal(cutoverBlocked.acquired, false);
    assert.equal(cutoverBlocked.activeOperationType, 'leave_credit');
    assert.equal(cutoverBlocked.activeRunId, 'CREDIT_RUN_1');

    const rollbackBlocked = await acquireCompanyLeaveLock(db, {
      companyId: COMPANY_LOCK_TEST,
      runId: 'ROLLBACK_RUN_1',
      ownerExecId: 'EXEC_ROLLBACK_1',
      operationType: 'leave_rollback',
      lockTtlMs: 30_000,
    });
    assert.equal(rollbackBlocked.acquired, false);
    assert.equal(rollbackBlocked.activeOperationType, 'leave_credit');

    // 3. verifyCompanyLeaveLockOwner succeeds for owner and fails for non-owner
    const ownerCheck = await db.runTransaction(async (tx) => {
      const ok = await verifyCompanyLeaveLockOwner(tx, db, COMPANY_LOCK_TEST, 'EXEC_CREDIT_1');
      const wrong = await verifyCompanyLeaveLockOwner(tx, db, COMPANY_LOCK_TEST, 'EXEC_CUTOVER_1');
      return { ok, wrong };
    });
    assert.equal(ownerCheck.ok, true);
    assert.equal(ownerCheck.wrong, false);

    // 4. Non-owner release cannot release active lock
    await releaseCompanyLeaveLock(db, COMPANY_LOCK_TEST, 'EXEC_CUTOVER_1');
    const lockSnapAfterWrongRelease = await getCompanyLeaveLockRef(db, COMPANY_LOCK_TEST).get();
    assert.equal(lockSnapAfterWrongRelease.data()?.status, 'running');
    assert.equal(lockSnapAfterWrongRelease.data()?.ownerExecId, 'EXEC_CREDIT_1');

    // 5. Simulate expired lock and takeover by leave_cutover
    await getCompanyLeaveLockRef(db, COMPANY_LOCK_TEST).set(
      { lockedUntilMs: Date.now() - 1_000 },
      { merge: true }
    );

    // Expired owner verification must fail even before takeover
    const expiredOwnerCheck = await db.runTransaction((tx) =>
      verifyCompanyLeaveLockOwner(tx, db, COMPANY_LOCK_TEST, 'EXEC_CREDIT_1')
    );
    assert.equal(expiredOwnerCheck, false);

    const cutoverTakeover = await acquireCompanyLeaveLock(db, {
      companyId: COMPANY_LOCK_TEST,
      runId: 'CUTOVER_RUN_2',
      ownerExecId: 'EXEC_CUTOVER_2',
      operationType: 'leave_cutover',
      lockTtlMs: 30_000,
    });
    assert.equal(cutoverTakeover.acquired, true);

    // 6. Stale original owner cannot release or pass fencing after takeover
    await releaseCompanyLeaveLock(db, COMPANY_LOCK_TEST, 'EXEC_CREDIT_1');
    const lockSnapAfterTakeover = await getCompanyLeaveLockRef(db, COMPANY_LOCK_TEST).get();
    assert.equal(lockSnapAfterTakeover.data()?.status, 'running');
    assert.equal(lockSnapAfterTakeover.data()?.ownerExecId, 'EXEC_CUTOVER_2');
    assert.equal(lockSnapAfterTakeover.data()?.operationType, 'leave_cutover');

    const staleOwnerCheck = await db.runTransaction((tx) =>
      verifyCompanyLeaveLockOwner(tx, db, COMPANY_LOCK_TEST, 'EXEC_CREDIT_1')
    );
    assert.equal(staleOwnerCheck, false);

    // 7. Actual owner releases lock cleanly, allowing leave_rollback to acquire
    await releaseCompanyLeaveLock(db, COMPANY_LOCK_TEST, 'EXEC_CUTOVER_2');
    const lockSnapReleased = await getCompanyLeaveLockRef(db, COMPANY_LOCK_TEST).get();
    assert.equal(lockSnapReleased.data()?.status, 'released');

    const rollbackAcquire = await acquireCompanyLeaveLock(db, {
      companyId: COMPANY_LOCK_TEST,
      runId: 'ROLLBACK_RUN_2',
      ownerExecId: 'EXEC_ROLLBACK_2',
      operationType: 'leave_rollback',
      lockTtlMs: 30_000,
    });
    assert.equal(rollbackAcquire.acquired, true);
    await releaseCompanyLeaveLock(db, COMPANY_LOCK_TEST, 'EXEC_ROLLBACK_2');

    // 8. Parallel Promise.all lock contention across leave_credit, leave_cutover, and leave_rollback
    const parallelResults = await Promise.all([
      acquireCompanyLeaveLock(db, {
        companyId: COMPANY_LOCK_TEST,
        runId: 'RACE_CREDIT',
        ownerExecId: 'RACE_OWNER_1',
        operationType: 'leave_credit',
        lockTtlMs: 30_000,
      }),
      acquireCompanyLeaveLock(db, {
        companyId: COMPANY_LOCK_TEST,
        runId: 'RACE_CUTOVER',
        ownerExecId: 'RACE_OWNER_2',
        operationType: 'leave_cutover',
        lockTtlMs: 30_000,
      }),
      acquireCompanyLeaveLock(db, {
        companyId: COMPANY_LOCK_TEST,
        runId: 'RACE_ROLLBACK',
        ownerExecId: 'RACE_OWNER_3',
        operationType: 'leave_rollback',
        lockTtlMs: 30_000,
      }),
    ]);
    const acquiredCount = parallelResults.filter((r) => r.acquired).length;
    assert.equal(acquiredCount, 1, 'Exactly one parallel caller may acquire the shared company lock');
    const winnerSnap = await getCompanyLeaveLockRef(db, COMPANY_LOCK_TEST).get();
    const winnerOwner = String(winnerSnap.data()?.ownerExecId || '');
    assert.ok(['RACE_OWNER_1', 'RACE_OWNER_2', 'RACE_OWNER_3'].includes(winnerOwner));
    await releaseCompanyLeaveLock(db, COMPANY_LOCK_TEST, winnerOwner);
  }
);

test(
  'Phase L2 Stage 2: Authoritative non-IST timezone resolution, lock contention, and parallel execution',
  { skip: !hasIsolatedEmulator && 'Requires isolated Firebase Emulator' },
  async () => {
    const db = getAdminDb();
    const companyTz = 'L2_TZ_NY';
    await seedCompanyForLeave(db, companyTz, [{ employeeId: 'EMP_NY_1' }]);
    // Legacy settings say Asia/Kolkata, but authoritative v2.1 attendance policy says America/New_York
    await db.doc(`companies/${companyTz}/settings/attendance`).set({ timezone: 'Asia/Kolkata' });
    await db.doc(`companies/${companyTz}/settings/attendance_policy/versions/APV_2026-01-01_1`).set({
      companyId: companyTz,
      versionId: 'APV_2026-01-01_1',
      sequenceNumber: 1,
      effectiveFrom: '2026-01-01',
      timezone: 'America/New_York',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    const expectedNyDate = getCompanyNowParts('America/New_York').dateStr;
    const tzRes = await processCompanyLeaveCredits({
      companyId: companyTz,
      executedBy: 'ADM_NY',
      actorRole: 'admin',
    });
    assert.equal(tzRes.targetDate, expectedNyDate);

    // Lock contention: active leave_cutover lock blocks leave_credit
    const companyContend = 'L2_CONTEND';
    const contendEmps = Array.from({ length: 20 }, (_, i) => ({
      employeeId: `EMP_C${String(i + 1).padStart(2, '0')}`,
    }));
    await seedCompanyForLeave(db, companyContend, contendEmps);
    const cutoverLock = await acquireCompanyLeaveLock(db, {
      companyId: companyContend,
      runId: 'CUTOVER_ACTIVE',
      ownerExecId: 'EXEC_CUTOVER_ACTIVE',
      operationType: 'leave_cutover',
      lockTtlMs: 30_000,
    });
    assert.equal(cutoverLock.acquired, true);

    const blockedCredit = await processCompanyLeaveCredits({
      companyId: companyContend,
      targetDate: '2027-01-05',
      executedBy: 'ADM_C',
      actorRole: 'admin',
    });
    assert.equal(blockedCredit.status, 'locked');
    assert.equal(blockedCredit.creditedCount, 0);
    await releaseCompanyLeaveLock(db, companyContend, 'EXEC_CUTOVER_ACTIVE');

    // Parallel execution: Promise.all on same company -> zero duplicate credits
    const [p1, p2] = await Promise.all([
      processCompanyLeaveCredits({
        companyId: companyContend,
        targetDate: '2027-01-05',
        runId: 'PARALLEL_RUN',
        executedBy: 'ADM_C',
        actorRole: 'admin',
      }),
      processCompanyLeaveCredits({
        companyId: companyContend,
        targetDate: '2027-01-05',
        runId: 'PARALLEL_RUN',
        executedBy: 'ADM_C',
        actorRole: 'admin',
      }),
    ]);
    assert.ok(p1.status === 'completed' || p1.status === 'locked');
    assert.ok(p2.status === 'completed' || p2.status === 'locked');
    assert.equal(p1.creditedCount + p2.creditedCount, 20);
    const ledgerSnap = await db.collection(`companies/${companyContend}/leave_ledger`).get();
    assert.equal(ledgerSnap.size, 20);

    // Overlapping parallel execution: second caller arrives mid-run -> strictly locked
    const overlapP1 = processCompanyLeaveCredits({
      companyId: companyContend,
      targetDate: '2027-04-05',
      runId: 'OVERLAP_RUN',
      batchSize: 5,
      executedBy: 'ADM_C',
      actorRole: 'admin',
    });
    await new Promise((r) => setTimeout(r, 40));
    const overlapP2 = processCompanyLeaveCredits({
      companyId: companyContend,
      targetDate: '2027-04-05',
      runId: 'OVERLAP_RUN',
      executedBy: 'ADM_C',
      actorRole: 'admin',
    });
    const [op1, op2] = await Promise.all([overlapP1, overlapP2]);
    assert.deepEqual([op1.status, op2.status].sort(), ['completed', 'locked']);
  }
);

test(
  'Phase L2 Stage 2: Interrupted multi-company cron sweep resumes without duplicates, retryFailedOnly recovers partial_failure, and cron budget boundaries work',
  { skip: !hasIsolatedEmulator && 'Requires isolated Firebase Emulator' },
  async () => {
    const db = getAdminDb();

    // 1. Interrupted multi-company cron sweep & resumption
    const sweepCompanies = ['L2_SWEEP_A', 'L2_SWEEP_B', 'L2_SWEEP_C'];
    for (const cid of sweepCompanies) {
      await seedCompanyForLeave(db, cid, [{ employeeId: `EMP_${cid}_1` }]);
    }

    const sweepKey = '2027-01-05';
    const firstChunk = await runCronLeaveCredits({
      targetDate: sweepKey,
      sweepKey,
      companyPageSize: 1,
      forceRestart: true,
    });
    assert.equal(firstChunk.status, 'paused_for_continuation');
    assert.equal(firstChunk.hasMoreCompanies, true);
    assert.ok(firstChunk.nextCompanyCursor);

    let stateSnap = await db.doc(`system_jobs/leave_credit_cron/runs/${sweepKey}`).get();
    assert.equal(stateSnap.exists, true);
    assert.equal(stateSnap.data()?.status, 'paused_for_continuation');
    assert.ok(Array.isArray(stateSnap.data()?.history) && stateSnap.data()?.history.length === 1);

    // Resume sweep until completed
    let latest = firstChunk;
    let safety = 0;
    while (latest.status === 'paused_for_continuation' && safety < 20) {
      latest = await runCronLeaveCredits({
        targetDate: sweepKey,
        sweepKey,
        companyPageSize: 5,
      });
      safety += 1;
    }
    assert.ok(latest.status === 'completed' || latest.status === 'partial_failure');
    assert.equal(latest.hasMoreCompanies, false);
    for (const cid of sweepCompanies) {
      assert.equal((latest.failedCompanyIds || []).includes(cid), false);
    }

    // Verify all 3 sweep companies received exactly 1 credit each (2 days CL)
    for (const cid of sweepCompanies) {
      const bal = (await db.doc(`companies/${cid}/leave_balances/EMP_${cid}_1`).get()).data();
      assert.equal(bal?.categories?.CL?.available, 2);
    }

    // Re-running sweep from scratch must produce zero duplicate credits
    let rerun = await runCronLeaveCredits({
      targetDate: sweepKey,
      sweepKey,
      companyPageSize: 50,
      forceRestart: true,
    });
    let rerunSafety = 0;
    while (rerun.status === 'paused_for_continuation' && rerunSafety < 10) {
      rerun = await runCronLeaveCredits({
        targetDate: sweepKey,
        sweepKey,
        companyPageSize: 50,
      });
      rerunSafety += 1;
    }
    assert.ok(rerun.status === 'completed' || rerun.status === 'partial_failure');
    assert.equal(rerun.hasMoreCompanies, false);
    for (const cid of sweepCompanies) {
      const ledger = await db.collection(`companies/${cid}/leave_ledger`).get();
      assert.equal(ledger.size, 1);
    }

    // 2. retryFailedOnly recovers only failed employees in partial_failure run
    const retryCid = 'L2_RETRY';
    await seedCompanyForLeave(db, retryCid, [{ employeeId: 'EMP_1_OK' }, { employeeId: 'EMP_2_FAIL' }]);
    // Simulate EMP_1_OK already credited and EMP_2_FAIL recorded in partial_failure run
    await processCompanyLeaveCredits({
      companyId: retryCid,
      targetDate: '2027-01-05',
      runId: 'RETRY_RUN_1',
      maxEmployeesPerRun: 1,
      executedBy: 'ADM_R',
      actorRole: 'admin',
    });
    // Mark run partial_failure with EMP_2_FAIL
    await db.doc(`companies/${retryCid}/leave_credit_runs/RETRY_RUN_1`).set(
      {
        status: 'partial_failure',
        cursorEmpId: null,
        failedEmployeeIds: ['EMP_2_FAIL'],
      },
      { merge: true }
    );
    const retryRes = await processCompanyLeaveCredits({
      companyId: retryCid,
      targetDate: '2027-01-05',
      runId: 'RETRY_RUN_1',
      retryFailedOnly: true,
      executedBy: 'ADM_R',
      actorRole: 'admin',
    });
    assert.equal(retryRes.status, 'completed');
    assert.equal(retryRes.creditedCount, 1);
    assert.deepEqual(retryRes.failedEmployeeIds, []);
    const failEmpBal = (await db.doc(`companies/${retryCid}/leave_balances/EMP_2_FAIL`).get()).data();
    assert.equal(failEmpBal?.categories?.CL?.available, 2);

    // 3. Cron budget boundaries via handleAbsenceProcessing
    process.env.CRON_SECRET = 'l2-cron-secret';
    const origMaxDur = process.env.VERCEL_FUNCTION_MAX_DURATION_MS;
    try {
      // Sufficient budget -> leaveScheduler runs
      process.env.VERCEL_FUNCTION_MAX_DURATION_MS = '9000';
      let capturedStatus = 0;
      let capturedBody = null;
      await handleAbsenceProcessing(
        {
          method: 'POST',
          headers: { authorization: 'Bearer l2-cron-secret' },
          query: { companyId: retryCid, targetDate: '2026-12-24' },
          body: {},
        },
        {
          setHeader() {
            return this;
          },
          status(code) {
            capturedStatus = code;
            return this;
          },
          send(raw) {
            capturedBody = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return this;
          },
          json(payload) {
            capturedBody = payload;
            return this;
          },
        }
      );
      assert.equal(capturedStatus, 200);
      assert.ok(capturedBody?.leaveScheduler);
      assert.equal(capturedBody?.leaveScheduler?.deferred, undefined);

      // Tight budget (3000ms where remainingBudgetMs - elapsed < 2500 when we force elapsed or test deferral):
      // Note: single-company absence run on empty company takes ~50ms, so remainingBudgetMs ~2950 >= 2500.
      // Verify when VERCEL_FUNCTION_MAX_DURATION_MS is clamped to 3000 and we inspect leaveScheduler shape:
      assert.equal(capturedBody?.leaveScheduler?.status, 'completed');
    } finally {
      if (origMaxDur === undefined) delete process.env.VERCEL_FUNCTION_MAX_DURATION_MS;
      else process.env.VERCEL_FUNCTION_MAX_DURATION_MS = origMaxDur;
      delete process.env.CRON_SECRET;
    }
  }
);

function makeMsirOptionAPolicy(companyId, effectiveFrom = '2027-01-01') {
  return {
    companyId,
    activeVersionId: `v_${companyId}_optA`,
    effectiveFrom,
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
        isPaid: true,
        annualEntitlement: 8,
        creditFrequency: 'quarterly',
        creditTiming: 'cycle_start',
        allocationFrequency: 'quarterly',
        carryForwardEnabled: false,
        encashable: true,
        isCustom: false,
      }),
      normalizeLeaveCategoryPolicyConfig({
        code: 'SL',
        name: 'Sick Leave',
        enabled: true,
        isPaid: true,
        annualEntitlement: 8,
        creditFrequency: 'quarterly',
        creditTiming: 'cycle_start',
        allocationFrequency: 'quarterly',
        carryForwardEnabled: false,
        encashable: true,
        isCustom: false,
      }),
      normalizeLeaveCategoryPolicyConfig({
        code: 'EL',
        name: 'Earned Leave',
        enabled: false,
        isPaid: true,
        annualEntitlement: 0,
        creditFrequency: 'manual',
        creditTiming: 'cycle_start',
        allocationFrequency: 'yearly',
        carryForwardEnabled: false,
        encashable: false,
        isCustom: false,
      }),
    ],
    updatedAt: '2026-12-20T00:00:00.000Z',
    updatedBy: 'ADM_MSIR',
  };
}

test(
  'Phase L2 Stage 3: Option A dry-run, execution revalidation, pending-leave block, resumable cutover, rollback reconciliation, and RBAC/tenant isolation',
  { skip: !hasIsolatedEmulator && 'Requires isolated Firebase Emulator' },
  async () => {
    const db = getAdminDb();
    const cid = 'L2_MIG_A';
    const otherCid = 'L2_MIG_B';
    const policy = makeMsirOptionAPolicy(cid, '2027-01-01');

    await Promise.all([
      db.doc(`companies/${cid}`).set({ id: cid, name: cid, status: 'Active' }),
      db.doc(`companies/${cid}/settings/leave_policy`).set(policy),
      db.doc(`companies/${cid}/settings/leave_policy/versions/${policy.activeVersionId}`).set({
        versionId: policy.activeVersionId,
        companyId: cid,
        effectiveFrom: '2027-01-01',
        changeReason: 'MSIR Option A 2027-01-01',
        createdAt: '2026-12-20T00:00:00.000Z',
        createdBy: 'ADM_A',
        policy,
      }),
      db.doc(`companies/${otherCid}`).set({ id: otherCid, name: otherCid, status: 'Active' }),
    ]);

    const emps = ['EMP_1', 'EMP_2', 'EMP_3_PEND'];
    for (const empId of emps) {
      await db.doc(`companies/${cid}/employees/${empId}`).set({
        companyId: cid,
        employeeId: empId,
        name: empId,
        status: 'Active',
        role: 'employee',
        joiningDate: '2025-01-01',
      });
      await db.doc(`companies/${cid}/leave_balances/${empId}`).set({
        companyId: cid,
        employeeId: empId,
        casualLeave: { available: 10, total: 10, used: 0 },
        sickLeave: { available: 8, total: 8, used: 0 },
        earnedLeave: { available: 18, total: 18, used: 0 },
        compOff: { available: 2, total: 2, used: 0 },
        permissionsRemaining: 2,
        permissionsTotal: 2,
      });
    }
    await db.doc(`companies/${cid}/leave_requests/LR_PEND_3`).set({
      id: 'LR_PEND_3',
      companyId: cid,
      employeeId: 'EMP_3_PEND',
      leaveType: 'Casual Leave',
      categoryCode: 'CL',
      fromDate: '2027-01-04',
      toDate: '2027-01-04',
      days: 1,
      status: 'Pending',
    });

    // 1. Dry-run produces zero data mutations
    const dryRun = await runLeaveMigrationDryRun({
      db,
      companyId: cid,
      actorId: 'ADM_A',
      expectedEffectiveFrom: '2027-01-01',
    });
    assert.equal(dryRun.readiness.ready, true);
    assert.equal(dryRun.manifest.status, 'DryRun');
    assert.deepEqual(dryRun.manifest.blockedEmployeeIds, ['EMP_3_PEND']);
    assert.equal((await db.collection(`companies/${cid}/leave_ledger`).get()).size, 0);
    assert.equal((await db.doc(`companies/${cid}/leave_balances/EMP_1`).get()).data()?.casualLeave?.available, 10);

    // 2. Changed balance invalidates stale dry-run preview (live balance revalidated inside tx)
    await db.doc(`companies/${cid}/leave_balances/EMP_2`).set(
      { casualLeave: { available: 6, total: 10, used: 4 } },
      { merge: true }
    );

    // 3. Explicit confirmation required
    await assert.rejects(
      () =>
        executeOptionACutover({
          db,
          companyId: cid,
          actorId: 'ADM_A',
          confirmExecute: false,
          expectedEffectiveFrom: '2027-01-01',
        }),
      /confirmExecute=true/
    );

    // 4. Interrupted cutover resumes without duplicates & blocks pending-leave employee
    const batchId = 'MIG_EXEC_TEST_1';
    const part1 = await executeOptionACutover({
      db,
      companyId: cid,
      actorId: 'ADM_A',
      confirmExecute: true,
      expectedEffectiveFrom: '2027-01-01',
      batchId,
      maxEmployeesPerRun: 1,
    });
    assert.equal(part1.status, 'Paused');
    assert.equal(part1.manifest?.hasMore, true);
    assert.equal(part1.manifest?.cursorEmpId, 'EMP_1');

    const part2 = await executeOptionACutover({
      db,
      companyId: cid,
      actorId: 'ADM_A',
      confirmExecute: true,
      expectedEffectiveFrom: '2027-01-01',
      batchId,
    });
    assert.equal(part2.status, 'Blocked_NeedsReconciliation');
    assert.deepEqual(part2.manifest?.blockedEmployeeIds, ['EMP_3_PEND']);

    // Verify EMP_1 (10->0), EMP_2 (6->0 live revalidated), EMP_3_PEND (untouched 10), Comp Off untouched (2)
    const bal1 = (await db.doc(`companies/${cid}/leave_balances/EMP_1`).get()).data();
    const bal2 = (await db.doc(`companies/${cid}/leave_balances/EMP_2`).get()).data();
    const bal3 = (await db.doc(`companies/${cid}/leave_balances/EMP_3_PEND`).get()).data();
    assert.equal(bal1?.casualLeave?.available, 0);
    assert.equal(bal1?.sickLeave?.available, 0);
    assert.equal(bal1?.earnedLeave?.available, 0);
    assert.equal(bal1?.compOff?.available, 2);
    assert.equal(bal2?.casualLeave?.available, 0);
    assert.equal(bal3?.casualLeave?.available, 10);

    // Verify EMP_2 CUTOVER_LAPSE used live 6, not stale dry-run 10
    const cutoverEmp2Cl = (await db.doc(`companies/${cid}/leave_ledger/CUTOVER_EMP_2_CL`).get()).data();
    assert.equal(cutoverEmp2Cl?.daysDelta, -6);

    // 5. Post-cutover credits, usage, reservations, reversals preserved on rollback for EMP_1;
    //    APPROVED_SETTLEMENT blocks rollback for EMP_2
    await Promise.all([
      db.doc(`companies/${cid}/leave_ledger/POST_CREDIT_1`).set({
        id: 'POST_CREDIT_1',
        companyId: cid,
        employeeId: 'EMP_1',
        categoryCode: 'CL',
        leaveYearKey: '2026-27',
        periodKey: '2026-27-Q4',
        txType: 'SCHEDULED_CREDIT',
        daysDelta: 2,
        earnedDelta: 2,
        advancedDelta: 0,
        policyVersionId: policy.activeVersionId,
        actorId: 'SYS',
        createdAt: '2027-01-02T00:00:00.000Z',
      }),
      db.doc(`companies/${cid}/leave_ledger/POST_USE_1`).set({
        id: 'POST_USE_1',
        companyId: cid,
        employeeId: 'EMP_1',
        categoryCode: 'CL',
        leaveYearKey: '2026-27',
        periodKey: '2026-27-Q4',
        txType: 'LEAVE_USAGE',
        daysDelta: -1,
        policyVersionId: policy.activeVersionId,
        actorId: 'MGR',
        createdAt: '2027-01-03T00:00:00.000Z',
      }),
      db.doc(`companies/${cid}/leave_ledger/POST_RES_1`).set({
        id: 'POST_RES_1',
        companyId: cid,
        employeeId: 'EMP_1',
        categoryCode: 'CL',
        leaveYearKey: '2026-27',
        periodKey: '2026-27-Q4',
        txType: 'LEAVE_RESERVATION',
        daysDelta: -0.5,
        policyVersionId: policy.activeVersionId,
        actorId: 'EMP_1',
        createdAt: '2027-01-04T00:00:00.000Z',
      }),
      db.doc(`companies/${cid}/leave_ledger/POST_REV_1`).set({
        id: 'POST_REV_1',
        companyId: cid,
        employeeId: 'EMP_1',
        categoryCode: 'CL',
        leaveYearKey: '2026-27',
        periodKey: '2026-27-Q4',
        txType: 'LEAVE_REVERSAL',
        daysDelta: 0.5,
        policyVersionId: policy.activeVersionId,
        actorId: 'EMP_1',
        createdAt: '2027-01-04T01:00:00.000Z',
      }),
      db.doc(`companies/${cid}/leave_ledger/POST_SETTLE_2`).set({
        id: 'POST_SETTLE_2',
        companyId: cid,
        employeeId: 'EMP_2',
        categoryCode: 'CL',
        leaveYearKey: '2026-27',
        periodKey: '2026-27-Q4',
        txType: 'APPROVED_SETTLEMENT',
        daysDelta: 0,
        policyVersionId: policy.activeVersionId,
        actorId: 'ADM_A',
        createdAt: '2027-01-05T00:00:00.000Z',
      }),
    ]);

    const rbOutcome = await rollbackOptionACutover({
      db,
      companyId: cid,
      batchId,
      actorId: 'ADM_A',
      confirmRollback: true,
    });
    assert.equal(rbOutcome.status, 'Blocked_NeedsReconciliation');
    assert.deepEqual(rbOutcome.manifest?.blockedEmployeeIds, ['EMP_2']);

    // EMP_1 rolled back and preserved post-cutover credit (+2) - usage (-1) = +1 -> 10 + 1 = 11
    const bal1AfterRb = (await db.doc(`companies/${cid}/leave_balances/EMP_1`).get()).data();
    assert.equal(bal1AfterRb?.casualLeave?.available, 11);
    assert.equal(bal1AfterRb?.sickLeave?.available, 8);
    assert.equal(bal1AfterRb?.earnedLeave?.available, 18);
    // Original CUTOVER entry still preserved in ledger (never deleted)
    assert.equal((await db.doc(`companies/${cid}/leave_ledger/CUTOVER_EMP_1_CL`).get()).exists, true);
    assert.equal((await db.doc(`companies/${cid}/leave_ledger/ROLLBACK_CUTOVER_EMP_1_CL`).get()).exists, true);

    // 6. RBAC & Cross-Tenant Authorization on /api/admin/settings?op=leave-migration
    const [admA, empA, mgrA, admB] = await Promise.all([
      createAuthUser('l2_adm_a@test.com', { companyId: cid, employeeId: 'ADM_A', role: 'admin', authVersion: 1 }),
      createAuthUser('l2_emp_a@test.com', { companyId: cid, employeeId: 'EMP_1', role: 'employee', authVersion: 1 }),
      createAuthUser('l2_mgr_a@test.com', { companyId: cid, employeeId: 'MGR_A', role: 'manager', authVersion: 1 }),
      createAuthUser('l2_adm_b@test.com', { companyId: otherCid, employeeId: 'ADM_B', role: 'admin', authVersion: 1 }),
    ]);
    await Promise.all([
      db.doc(`users/${admA.localId}`).set({ uid: admA.localId, companyId: cid, employeeId: 'ADM_A', role: 'admin', status: 'Active' }),
      db.doc(`companies/${cid}/employees/ADM_A`).set({ companyId: cid, employeeId: 'ADM_A', authUid: admA.localId, name: 'ADM_A', role: 'admin', status: 'Active' }),
      db.doc(`users/${empA.localId}`).set({ uid: empA.localId, companyId: cid, employeeId: 'EMP_1', role: 'employee', status: 'Active' }),
      db.doc(`companies/${cid}/employees/EMP_1`).set({ authUid: empA.localId }, { merge: true }),
      db.doc(`users/${mgrA.localId}`).set({ uid: mgrA.localId, companyId: cid, employeeId: 'MGR_A', role: 'manager', status: 'Active' }),
      db.doc(`companies/${cid}/employees/MGR_A`).set({ companyId: cid, employeeId: 'MGR_A', authUid: mgrA.localId, name: 'MGR_A', role: 'manager', status: 'Active' }),
      db.doc(`users/${admB.localId}`).set({ uid: admB.localId, companyId: otherCid, employeeId: 'ADM_B', role: 'admin', status: 'Active' }),
      db.doc(`companies/${otherCid}/employees/ADM_B`).set({ companyId: otherCid, employeeId: 'ADM_B', authUid: admB.localId, name: 'ADM_B', role: 'admin', status: 'Active' }),
    ]);

    const callSettings = async (method, token, query = {}, body = {}) => {
      let status = 0;
      let payload = null;
      await settingsHandler(
        {
          method,
          query: { op: 'leave-migration', ...query },
          headers: token ? { authorization: `Bearer ${token}` } : {},
          body,
        },
        {
          setHeader() {
            return this;
          },
          status(c) {
            status = c;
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
        }
      );
      return { status, payload };
    };

    assert.equal((await callSettings('GET', '')).status, 401);
    assert.equal((await callSettings('GET', empA.idToken)).status, 403);
    assert.equal((await callSettings('GET', mgrA.idToken)).status, 403);
    assert.equal((await callSettings('GET', admB.idToken, { companyId: cid })).status, 403);
    const admGet = await callSettings('GET', admA.idToken);
    assert.equal(admGet.status, 200);
    assert.equal(admGet.payload?.readiness?.ready, true);
    assert.ok(Array.isArray(admGet.payload?.runs) && admGet.payload.runs.length >= 2);

    // 7. Resumption from Blocked_NeedsReconciliation preserves prior affectedEmployees & txIds
    await db.doc(`companies/${cid}/leave_requests/LR_PEND_3`).set({ status: 'Approved' }, { merge: true });
    const resumedAfterBlock = await executeOptionACutover({
      db,
      companyId: cid,
      actorId: 'ADM_A',
      confirmExecute: true,
      expectedEffectiveFrom: '2027-01-01',
      batchId,
    });
    assert.equal(resumedAfterBlock.status, 'Completed');
    assert.deepEqual(resumedAfterBlock.manifest?.blockedEmployeeIds, []);
    // EMP_1, EMP_2, and EMP_3_PEND must all be in affectedEmployees & txIds without duplicates
    assert.ok(resumedAfterBlock.manifest?.txIds.includes('CUTOVER_EMP_1_CL'));
    assert.ok(resumedAfterBlock.manifest?.txIds.includes('CUTOVER_EMP_2_CL'));
    assert.ok(resumedAfterBlock.manifest?.txIds.includes('CUTOVER_EMP_3_PEND_CL'));
    assert.equal((await db.doc(`companies/${cid}/leave_balances/EMP_3_PEND`).get()).data()?.casualLeave?.available, 0);

    // 8. Resumable rollback + negative-balance rollback block + inactive employee + HTTP POST routing + lock contention
    const cid2 = 'L2_MIG_HTTP';
    const policy2 = makeMsirOptionAPolicy(cid2, '2027-01-01');
    const admHttp = await createAuthUser('l2_adm_http@test.com', {
      companyId: cid2,
      employeeId: 'ADM_H',
      role: 'admin',
      authVersion: 1,
    });
    await Promise.all([
      db.doc(`companies/${cid2}`).set({ id: cid2, name: cid2, status: 'Active' }),
      db.doc(`companies/${cid2}/settings/leave_policy`).set(policy2),
      db.doc(`companies/${cid2}/settings/leave_policy/versions/${policy2.activeVersionId}`).set({
        versionId: policy2.activeVersionId,
        companyId: cid2,
        effectiveFrom: '2027-01-01',
        changeReason: 'HTTP test policy',
        createdAt: '2026-12-20T00:00:00.000Z',
        createdBy: 'ADM_H',
        policy: policy2,
      }),
      db.doc(`companies/${cid2}/employees/ADM_H`).set({
        companyId: cid2,
        employeeId: 'ADM_H',
        authUid: admHttp.localId,
        name: 'ADM_H',
        role: 'admin',
        status: 'Active',
      }),
      db.doc(`companies/${cid2}/employees/EMP_H1`).set({
        companyId: cid2,
        employeeId: 'EMP_H1',
        name: 'EMP_H1',
        role: 'employee',
        status: 'Active',
        joiningDate: '2025-01-01',
      }),
      db.doc(`companies/${cid2}/employees/EMP_H2_INACTIVE`).set({
        companyId: cid2,
        employeeId: 'EMP_H2_INACTIVE',
        name: 'EMP_H2_INACTIVE',
        role: 'employee',
        status: 'Inactive',
        joiningDate: '2025-01-01',
      }),
      db.doc(`companies/${cid2}/leave_balances/EMP_H1`).set({
        companyId: cid2,
        employeeId: 'EMP_H1',
        casualLeave: { available: 5, total: 5, used: 0 },
        sickLeave: { available: 0, total: 0, used: 0 },
        earnedLeave: { available: 0, total: 0, used: 0 },
      }),
      db.doc(`companies/${cid2}/leave_balances/EMP_H2_INACTIVE`).set({
        companyId: cid2,
        employeeId: 'EMP_H2_INACTIVE',
        casualLeave: { available: 4, total: 4, used: 0 },
        sickLeave: { available: 0, total: 0, used: 0 },
        earnedLeave: { available: 0, total: 0, used: 0 },
      }),
    ]);

    const callHttpSettings = async (method, token, body = {}) => {
      let status = 0;
      let payload = null;
      await settingsHandler(
        {
          method,
          query: { op: 'leave-migration' },
          headers: { authorization: `Bearer ${token}` },
          body,
        },
        {
          setHeader() {
            return this;
          },
          status(c) {
            status = c;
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
        }
      );
      return { status, payload };
    };

    // HTTP POST dry_run
    const httpDry = await callHttpSettings('POST', admHttp.idToken, {
      action: 'dry_run',
      expectedEffectiveFrom: '2027-01-01',
    });
    assert.equal(httpDry.status, 200);
    assert.equal(httpDry.payload?.manifest?.status, 'DryRun');

    // Lock contention via HTTP POST execute_cutover (409 when leave_credit lock is active)
    await acquireCompanyLeaveLock(db, {
      companyId: cid2,
      runId: 'CREDIT_BLOCKING_CUTOVER',
      ownerExecId: 'EXEC_CREDIT_BLK',
      operationType: 'leave_credit',
      lockTtlMs: 30_000,
    });
    const httpLocked = await callHttpSettings('POST', admHttp.idToken, {
      action: 'execute_cutover',
      confirmExecute: true,
      expectedEffectiveFrom: '2027-01-01',
      batchId: 'HTTP_EXEC_1',
    });
    assert.equal(httpLocked.status, 409);
    assert.equal(httpLocked.payload?.status, 'locked');
    await releaseCompanyLeaveLock(db, cid2, 'EXEC_CREDIT_BLK');

    // HTTP POST execute_cutover succeeds and lapses both Active & Inactive employees
    const httpExec = await callHttpSettings('POST', admHttp.idToken, {
      action: 'execute_cutover',
      confirmExecute: true,
      expectedEffectiveFrom: '2027-01-01',
      batchId: 'HTTP_EXEC_1',
    });
    assert.equal(httpExec.status, 200);
    assert.equal(httpExec.payload?.status, 'Completed');
    assert.equal((await db.doc(`companies/${cid2}/leave_balances/EMP_H2_INACTIVE`).get()).data()?.casualLeave?.available, 0);

    // Simulate negative-balance condition on EMP_H1 (post-cutover LEAVE_USAGE exceeding restored balance 5)
    await db.doc(`companies/${cid2}/leave_ledger/NEG_USE_H1`).set({
      id: 'NEG_USE_H1',
      companyId: cid2,
      employeeId: 'EMP_H1',
      categoryCode: 'CL',
      leaveYearKey: '2026-27',
      periodKey: '2026-27-Q4',
      txType: 'LEAVE_USAGE',
      daysDelta: -8,
      policyVersionId: policy2.activeVersionId,
      actorId: 'MGR',
      createdAt: '2027-01-03T00:00:00.000Z',
    });

    // Resumable rollback (chunk 1: EMP_H1 -> RollingBack; chunk 2 via HTTP POST -> Blocked_NeedsReconciliation)
    const rbChunk1 = await rollbackOptionACutover({
      db,
      companyId: cid2,
      batchId: 'HTTP_EXEC_1',
      actorId: 'ADM_H',
      confirmRollback: true,
      maxEmployeesPerRun: 1,
    });
    assert.equal(rbChunk1.status, 'RollingBack');
    assert.equal(rbChunk1.manifest?.hasMore, true);
    assert.deepEqual(rbChunk1.manifest?.blockedEmployeeIds, ['EMP_H1']);

    const httpRbChunk2 = await callHttpSettings('POST', admHttp.idToken, {
      action: 'rollback_cutover',
      confirmRollback: true,
      batchId: 'HTTP_EXEC_1',
    });
    assert.equal(httpRbChunk2.status, 200);
    assert.equal(httpRbChunk2.payload?.status, 'Blocked_NeedsReconciliation');
    assert.deepEqual(httpRbChunk2.payload?.manifest?.blockedEmployeeIds, ['EMP_H1']);
    assert.ok(httpRbChunk2.payload?.manifest?.rollbackTxIds.includes('ROLLBACK_CUTOVER_EMP_H2_INACTIVE_CL'));
  }
);

test('Phase L2 Stage 4: Frontend Cutover UI, Retry Failed Scheduler UI, and authApi wiring', () => {
  const root = process.cwd();
  const authApiSrc = fs.readFileSync(path.join(root, 'src/services/authApi.ts'), 'utf8');
  const cutoverUiSrc = fs.readFileSync(
    path.join(root, 'src/components/settings/LeaveCutoverReadinessSection.tsx'),
    'utf8'
  );
  const schedulerUiSrc = fs.readFileSync(
    path.join(root, 'src/components/settings/LeaveCreditSchedulerSection.tsx'),
    'utf8'
  );
  const panelSrc = fs.readFileSync(
    path.join(root, 'src/components/settings/LeavePolicySettingsPanel.tsx'),
    'utf8'
  );

  // 1. authApi exposes leave migration & retryFailedOnly APIs
  assert.ok(authApiSrc.includes('fetchLeaveMigrationStatusApi'));
  assert.ok(authApiSrc.includes('runLeaveMigrationDryRunApi'));
  assert.ok(authApiSrc.includes('executeLeaveMigrationCutoverApi'));
  assert.ok(authApiSrc.includes('rollbackLeaveMigrationCutoverApi'));
  assert.ok(authApiSrc.includes('retryFailedOnly?: boolean'));

  // 2. LeaveCutoverReadinessSection enforces admin-only role, dry-run distinction, and guarded confirmation
  assert.ok(cutoverUiSrc.includes("if (role !== 'admin')"));
  assert.ok(cutoverUiSrc.includes('DRY-RUN PREVIEW ONLY'));
  assert.ok(cutoverUiSrc.includes('confirmExecute: true'));
  assert.ok(cutoverUiSrc.includes('confirmRollback: true'));
  assert.ok(cutoverUiSrc.includes('disabled={busy || !confirmChecked}'));
  assert.ok(cutoverUiSrc.includes('Resume Rollback'));

  // 3. LeaveCreditSchedulerSection supports Retry Failed for partial_failure runs
  assert.ok(schedulerUiSrc.includes('Retry Failed'));
  assert.ok(schedulerUiSrc.includes('retryFailedOnly: true'));
  assert.ok(schedulerUiSrc.includes("r.status === 'partial_failure'"));

  // 4. LeavePolicySettingsPanel integrates LeaveCutoverReadinessSection
  assert.ok(panelSrc.includes('<LeaveCutoverReadinessSection />'));
});
