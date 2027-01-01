import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const { getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
const {
  acquireCompanyLeaveLock,
  getCompanyLeaveLockRef,
  releaseCompanyLeaveLock,
  verifyCompanyLeaveLockOwner,
} = jiti('../api/admin/_leaveFoundation.ts');
const {
  approveAllocationProposal,
  initiateCompanyAllocationCycle,
  processCarryForwardExpiry,
  recalculateAllocationProposal,
  rejectAllocationProposal,
} = jiti('../api/admin/_leaveSettlementEngine.ts');
const approvalsHandler = jiti('../api/approvals/action.ts').default;
const {
  normalizeLeaveCategoryPolicyConfig,
  reconcileLeaveCategoryBalance,
} = jiti('../src/utils/leavePolicyEngine.ts');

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
  const signInRes = await fetch(
    `${AUTH_EMU}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const signIn = await signInRes.json();
  return { localId: signUp.localId, idToken: signIn.idToken };
}

const hasIsolatedEmulator =
  process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:38080' &&
  process.env.FIREBASE_AUTH_EMULATOR_HOST === '127.0.0.1:39099';

test('Phase L3 Stage 1 Unit: reconcileLeaveCategoryBalance separates allocationReserved and settlementReserved', () => {
  const entries = [
    {
      id: 'CR_1',
      companyId: 'C1',
      employeeId: 'E1',
      categoryCode: 'CL',
      leaveYearKey: '2026-27',
      periodKey: '2026-27-Q4',
      txType: 'AUTO_CREDIT',
      daysDelta: 5,
      earnedDelta: 5,
      policyVersionId: 'v1',
      actorId: 'SYS',
      createdAt: '2027-01-01T00:00:00.000Z',
    },
    {
      id: 'ALLOC_RES_1',
      companyId: 'C1',
      employeeId: 'E1',
      categoryCode: 'CL',
      leaveYearKey: '2026-27',
      periodKey: '2026-27-Q4',
      txType: 'ALLOCATION_RESERVATION',
      daysDelta: 0,
      allocationReservedDelta: 3,
      policyVersionId: 'v1',
      actorId: 'ADM',
      createdAt: '2027-03-31T00:00:00.000Z',
    },
    {
      id: 'SETTLE_RES_1',
      companyId: 'C1',
      employeeId: 'E1',
      categoryCode: 'CL',
      leaveYearKey: '2026-27',
      periodKey: '2026-27-Q4',
      txType: 'SETTLEMENT_RESERVATION',
      daysDelta: 0,
      settlementReservedDelta: 1.5,
      policyVersionId: 'v1',
      actorId: 'ADM',
      createdAt: '2027-03-31T00:00:00.000Z',
    },
  ];

  const reserved = reconcileLeaveCategoryBalance({
    categoryCode: 'CL',
    categoryName: 'Casual Leave',
    annualEntitlement: 8,
    entries,
  });
  assert.equal(reserved.allocationReserved, 3);
  assert.equal(reserved.settlementReserved, 1.5);
  assert.equal(reserved.available, 0.5);

  const released = reconcileLeaveCategoryBalance({
    categoryCode: 'CL',
    categoryName: 'Casual Leave',
    annualEntitlement: 8,
    entries: [
      ...entries,
      {
        id: 'ALLOC_REL_1',
        companyId: 'C1',
        employeeId: 'E1',
        categoryCode: 'CL',
        leaveYearKey: '2026-27',
        periodKey: '2026-27-Q4',
        txType: 'ALLOCATION_RESERVATION_RELEASE',
        daysDelta: 0,
        allocationReservedDelta: -3,
        policyVersionId: 'v1',
        actorId: 'ADM',
        createdAt: '2027-04-01T00:00:00.000Z',
      },
    ],
  });
  assert.equal(released.allocationReserved, 0);
  assert.equal(released.settlementReserved, 1.5);
  assert.equal(released.available, 3.5);
});

test(
  'Phase L3 Stage 1 Emulator: MSIR quarterly encashment drafts, pre-effective guard, postponed pending leave, separate allocationReserved, pause/resume & lock contention',
  { skip: !hasIsolatedEmulator && 'Requires isolated Firebase Emulator' },
  async () => {
    const db = getAdminDb();
    const cid = 'L3_MSIR_DRAFT';
    const msirPolicy = {
      companyId: cid,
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
      updatedBy: 'ADM_L3',
    };

    await Promise.all([
      db.doc(`companies/${cid}`).set({ id: cid, name: cid, status: 'Active' }),
      db.doc(`companies/${cid}/settings/leave_policy`).set(msirPolicy),
      db.doc(`companies/${cid}/settings/leave_policy/versions/v_msir_2027`).set({
        versionId: 'v_msir_2027',
        companyId: cid,
        effectiveFrom: '2027-01-01',
        changeReason: 'MSIR 2027-01-01',
        createdAt: '2026-12-20T00:00:00.000Z',
        createdBy: 'ADM_L3',
        policy: msirPolicy,
      }),
      db.doc(`companies/${cid}/employees/EMP_1`).set({
        companyId: cid,
        employeeId: 'EMP_1',
        name: 'EMP_1',
        role: 'employee',
        status: 'Active',
        joiningDate: '2025-01-01',
      }),
      db.doc(`companies/${cid}/employees/EMP_2`).set({
        companyId: cid,
        employeeId: 'EMP_2',
        name: 'EMP_2',
        role: 'employee',
        status: 'Active',
        joiningDate: '2025-01-01',
      }),
      // EMP_1: 2.5 CL and 1.5 SL unused; Comp Off = 2 untouched
      db.doc(`companies/${cid}/leave_ledger/CR_E1_CL`).set({
        id: 'CR_E1_CL',
        companyId: cid,
        employeeId: 'EMP_1',
        categoryCode: 'CL',
        leaveYearKey: '2026-27',
        periodKey: '2026-27-Q4',
        txType: 'AUTO_CREDIT',
        daysDelta: 2.5,
        earnedDelta: 2.5,
        policyVersionId: 'v_msir_2027',
        actorId: 'SYS',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
      db.doc(`companies/${cid}/leave_ledger/CR_E1_SL`).set({
        id: 'CR_E1_SL',
        companyId: cid,
        employeeId: 'EMP_1',
        categoryCode: 'SL',
        leaveYearKey: '2026-27',
        periodKey: '2026-27-Q4',
        txType: 'AUTO_CREDIT',
        daysDelta: 1.5,
        earnedDelta: 1.5,
        policyVersionId: 'v_msir_2027',
        actorId: 'SYS',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
      db.doc(`companies/${cid}/leave_balances/EMP_1`).set({
        companyId: cid,
        employeeId: 'EMP_1',
        compOff: { available: 2, total: 2, used: 0 },
      }),
      // EMP_2: 2 CL unused + overlapping Pending CL leave request in Q4
      db.doc(`companies/${cid}/leave_ledger/CR_E2_CL`).set({
        id: 'CR_E2_CL',
        companyId: cid,
        employeeId: 'EMP_2',
        categoryCode: 'CL',
        leaveYearKey: '2026-27',
        periodKey: '2026-27-Q4',
        txType: 'AUTO_CREDIT',
        daysDelta: 2,
        earnedDelta: 2,
        policyVersionId: 'v_msir_2027',
        actorId: 'SYS',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
      db.doc(`companies/${cid}/leave_requests/LR_E2_PEND`).set({
        id: 'LR_E2_PEND',
        companyId: cid,
        employeeId: 'EMP_2',
        categoryCode: 'CL',
        fromDate: '2027-03-20',
        toDate: '2027-03-20',
        days: 1,
        status: 'Pending',
      }),
    ]);

    // 1. Pre-effective cycle (2026-12-31) must be skipped
    const preEff = await initiateCompanyAllocationCycle({
      db,
      companyId: cid,
      targetDate: '2026-12-31',
      executedBy: 'ADM_L3',
    });
    assert.equal(preEff.status, 'skipped_no_policy');

    // 2. Mid-cycle (2027-02-15) must be skipped (cycle not closed)
    const midCycle = await initiateCompanyAllocationCycle({
      db,
      companyId: cid,
      targetDate: '2027-02-15',
      executedBy: 'ADM_L3',
    });
    assert.equal(midCycle.status, 'skipped_cycle_not_closed');

    // 3. Shared lock contention blocks allocation cycle
    await acquireCompanyLeaveLock(db, {
      companyId: cid,
      runId: 'CREDIT_ACTIVE',
      ownerExecId: 'EXEC_CR_1',
      operationType: 'leave_credit',
      lockTtlMs: 30_000,
    });
    const lockedRes = await initiateCompanyAllocationCycle({
      db,
      companyId: cid,
      targetDate: '2027-03-31',
      executedBy: 'ADM_L3',
    });
    assert.equal(lockedRes.status, 'locked');
    await releaseCompanyLeaveLock(db, cid, 'EXEC_CR_1');

    // 4. Quarter close (2027-03-31) with pause/resume (maxEmployeesPerRun=1)
    const part1 = await initiateCompanyAllocationCycle({
      db,
      companyId: cid,
      targetDate: '2027-03-31',
      runId: 'ALLOC_Q4_RUN',
      maxEmployeesPerRun: 1,
      executedBy: 'ADM_L3',
    });
    assert.equal(part1.status, 'paused_for_continuation');
    assert.equal(part1.hasMore, true);
    assert.equal(part1.cursorEmpId, 'EMP_1');

    const part2 = await initiateCompanyAllocationCycle({
      db,
      companyId: cid,
      targetDate: '2027-03-31',
      runId: 'ALLOC_Q4_RUN',
      executedBy: 'ADM_L3',
    });
    assert.equal(part2.status, 'completed');
    assert.equal(part2.hasMore, false);
    assert.equal(part2.postponedCount, 1);

    // Verify EMP_1 CL & SL proposals (decimal days, Pending_Admin) + zero final ledger entries
    const clProp = (
      await db.doc(`companies/${cid}/leave_settlement_proposals/SETTLE_FY2026-27-Q4_EMP_1_CL`).get()
    ).data();
    const slProp = (
      await db.doc(`companies/${cid}/leave_settlement_proposals/SETTLE_FY2026-27-Q4_EMP_1_SL`).get()
    ).data();
    assert.equal(clProp?.status, 'Pending_Admin');
    assert.equal(clProp?.payableDays, 2.5);
    assert.equal(clProp?.settlementReservedDays, 2.5);
    assert.equal(clProp?.allocationReservedDays, 0);
    assert.equal(slProp?.payableDays, 1.5);

    // Verify EMP_1 balances & Comp Off preserved
    const bal1 = (await db.doc(`companies/${cid}/leave_balances/EMP_1`).get()).data();
    assert.equal(bal1?.categories?.CL?.available, 0);
    assert.equal(bal1?.categories?.CL?.settlementReserved, 2.5);
    assert.equal(bal1?.categories?.CL?.allocationReserved, 0);
    assert.equal(bal1?.compOff?.available, 2);

    // Verify ZERO final allocations posted before approval
    const allLedger = (await db.collection(`companies/${cid}/leave_ledger`).get()).docs.map((d) => d.data());
    const finalTxTypes = new Set(['CARRY_FORWARD_OUT', 'CARRY_FORWARD_IN', 'EXPIRY', 'APPROVED_SETTLEMENT']);
    assert.equal(allLedger.some((e) => finalTxTypes.has(e.txType)), false);

    // Verify EMP_2 Postponed_PendingLeave with 0 reserved
    const e2Prop = (
      await db.doc(`companies/${cid}/leave_settlement_proposals/SETTLE_FY2026-27-Q4_EMP_2_CL`).get()
    ).data();
    assert.equal(e2Prop?.status, 'Postponed_PendingLeave');
    assert.equal(e2Prop?.settlementReservedDays, 0);

    // 5. Carry-forward + Expiry tenant uses ALLOCATION_RESERVATION (not settlementReserved)
    const cfCid = 'L3_CF_EXP';
    const cfPolicy = {
      companyId: cfCid,
      activeVersionId: 'v_cf_1',
      effectiveFrom: '2027-01-01',
      leaveYearType: 'jan_dec',
      leaveYearStartMonth: 1,
      leaveYearStartDay: 1,
      sandwichLeaveEnabled: false,
      probationPolicy: {
        enabled: false,
        durationMonths: 0,
        blockPaidLeaveDuringProbation: false,
        roundingUnit: 0.5,
        roundingMode: 'half_up',
      },
      resignationPolicy: {
        settlementEnabled: false,
        excludeUnearnedAdvanceFromSettlement: true,
        flagExcessUsedForPayrollReview: true,
        requireAdminApproval: true,
      },
      categories: [
        normalizeLeaveCategoryPolicyConfig({
          code: 'EL',
          name: 'Earned Leave',
          enabled: true,
          isPaid: true,
          annualEntitlement: 12,
          creditFrequency: 'yearly',
          creditTiming: 'cycle_start',
          allocationFrequency: 'annual',
          carryForwardEnabled: true,
          maxCarryForwardDays: 2,
          excessExpires: true,
          encashable: false,
          allocationPriority: ['carry_forward', 'expiry', 'settlement'],
          isCustom: false,
        }),
      ],
      updatedAt: '2027-01-01T00:00:00.000Z',
      updatedBy: 'ADM_CF',
    };
    await Promise.all([
      db.doc(`companies/${cfCid}`).set({ id: cfCid, name: cfCid, status: 'Active' }),
      db.doc(`companies/${cfCid}/settings/leave_policy`).set(cfPolicy),
      db.doc(`companies/${cfCid}/settings/leave_policy/versions/v_cf_1`).set({
        versionId: 'v_cf_1',
        companyId: cfCid,
        effectiveFrom: '2027-01-01',
        changeReason: 'CF + Expiry test',
        createdAt: '2027-01-01T00:00:00.000Z',
        createdBy: 'ADM_CF',
        policy: cfPolicy,
      }),
      db.doc(`companies/${cfCid}/employees/EMP_CF1`).set({
        companyId: cfCid,
        employeeId: 'EMP_CF1',
        name: 'EMP_CF1',
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-01-01',
      }),
      db.doc(`companies/${cfCid}/leave_ledger/CR_CF1`).set({
        id: 'CR_CF1',
        companyId: cfCid,
        employeeId: 'EMP_CF1',
        categoryCode: 'EL',
        leaveYearKey: '2027',
        periodKey: '2027',
        txType: 'AUTO_CREDIT',
        daysDelta: 5,
        earnedDelta: 5,
        policyVersionId: 'v_cf_1',
        actorId: 'SYS',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    ]);

    const cfRes = await initiateCompanyAllocationCycle({
      db,
      companyId: cfCid,
      targetDate: '2027-12-31',
      executedBy: 'ADM_CF',
    });
    assert.equal(cfRes.status, 'completed');
    assert.equal(cfRes.draftCreatedCount, 1);

    const cfPropsSnap = await db
      .collection(`companies/${cfCid}/leave_settlement_proposals`)
      .where('employeeId', '==', 'EMP_CF1')
      .get();
    assert.equal(cfPropsSnap.size, 1);
    const cfProp = cfPropsSnap.docs[0].data();
    assert.equal(cfProp?.status, 'Pending_Admin');
    assert.equal(cfProp?.carryForwardDays, 2);
    assert.equal(cfProp?.expiredDays, 3);
    assert.equal(cfProp?.payableDays, 0);
    assert.equal(cfProp?.allocationReservedDays, 5);
    assert.equal(cfProp?.settlementReservedDays, 0);

    const cfBal = (await db.doc(`companies/${cfCid}/leave_balances/EMP_CF1`).get()).data();
    assert.equal(cfBal?.categories?.EL?.allocationReserved, 5);
    assert.equal(cfBal?.categories?.EL?.settlementReserved, 0);
    assert.equal(cfBal?.categories?.EL?.available, 0);
  }
);

test(
  'Phase L3 Stage 2 Emulator: Approval, exact-once rejection, explicit recalculation, carry-forward expiry, self-approval block, RBAC/tenant isolation, and stale-owner fencing',
  { skip: !hasIsolatedEmulator && 'Requires isolated Firebase Emulator' },
  async () => {
    const db = getAdminDb();
    const cid = 'L3_MSIR_DRAFT';
    const cfCid = 'L3_CF_EXP';

    // 1. Approve EMP_1 CL proposal (2.5d encashment)
    const aprCl = await approveAllocationProposal({
      db,
      companyId: cid,
      proposalId: 'SETTLE_FY2026-27-Q4_EMP_1_CL',
      actorId: 'ADM_L3',
      reviewRemarks: 'Approved Q4 CL encashment',
    });
    assert.equal(aprCl.status, 'Approved');
    assert.equal(aprCl.proposal?.status, 'Approved');

    const bal1AfterApr = (await db.doc(`companies/${cid}/leave_balances/EMP_1`).get()).data();
    assert.equal(bal1AfterApr?.categories?.CL?.settledDays, 2.5);
    assert.equal(bal1AfterApr?.categories?.CL?.settlementReserved, 0);
    assert.equal(bal1AfterApr?.categories?.CL?.available, 0);
    assert.equal(bal1AfterApr?.compOff?.available, 2);

    // Duplicate approval must fail with 409
    await assert.rejects(
      () =>
        approveAllocationProposal({
          db,
          companyId: cid,
          proposalId: 'SETTLE_FY2026-27-Q4_EMP_1_CL',
          actorId: 'ADM_L3',
        }),
      (err) => err?.statusCode === 409
    );

    // 2. Reject EMP_1 SL proposal (1.5d) -> exact-once release back to available
    const rejSl = await rejectAllocationProposal({
      db,
      companyId: cid,
      proposalId: 'SETTLE_FY2026-27-Q4_EMP_1_SL',
      actorId: 'ADM_L3',
      reviewRemarks: 'Hold SL for verification',
    });
    assert.equal(rejSl.status, 'Rejected');
    const bal1AfterRej = (await db.doc(`companies/${cid}/leave_balances/EMP_1`).get()).data();
    assert.equal(bal1AfterRej?.categories?.SL?.settlementReserved, 0);
    assert.equal(bal1AfterRej?.categories?.SL?.available, 1.5);

    // Duplicate rejection must fail with 409
    await assert.rejects(
      () =>
        rejectAllocationProposal({
          db,
          companyId: cid,
          proposalId: 'SETTLE_FY2026-27-Q4_EMP_1_SL',
          actorId: 'ADM_L3',
          reviewRemarks: 'Second reject',
        }),
      (err) => err?.statusCode === 409
    );

    // Re-running cycle close must NOT auto-redraft Rejected proposal
    const rerunCycle = await initiateCompanyAllocationCycle({
      db,
      companyId: cid,
      targetDate: '2027-03-31',
      runId: 'ALLOC_Q4_RERUN',
      executedBy: 'ADM_L3',
    });
    assert.equal(rerunCycle.draftCreatedCount, 0);
    const slStillRejected = (
      await db.doc(`companies/${cid}/leave_settlement_proposals/SETTLE_FY2026-27-Q4_EMP_1_SL`).get()
    ).data();
    assert.equal(slStillRejected?.status, 'Rejected');

    // 3. Explicit recalculation after live SL usage (-0.5d) -> new draft payableDays = 1
    await db.doc(`companies/${cid}/leave_ledger/USE_E1_SL`).set({
      id: 'USE_E1_SL',
      companyId: cid,
      employeeId: 'EMP_1',
      categoryCode: 'SL',
      leaveYearKey: '2026-27',
      periodKey: '2026-27-Q4',
      txType: 'LEAVE_USAGE',
      daysDelta: -0.5,
      policyVersionId: 'v_msir_2027',
      actorId: 'MGR',
      createdAt: '2027-04-01T00:00:00.000Z',
    });
    const recalcSl = await recalculateAllocationProposal({
      db,
      companyId: cid,
      proposalId: 'SETTLE_FY2026-27-Q4_EMP_1_SL',
      actorId: 'ADM_L3',
    });
    assert.equal(recalcSl.status, 'Pending_Admin');
    assert.equal(recalcSl.proposal?.payableDays, 1);
    assert.equal(recalcSl.proposal?.revision, 2);

    // 4. Carry-forward approval + expiry processing
    // Add carryForwardExpiryDays=90 to cfCid EL policy
    const cfPolicyRef = db.doc(`companies/${cfCid}/settings/leave_policy`);
    const cfPolicyData = (await cfPolicyRef.get()).data();
    cfPolicyData.categories[0].carryForwardExpiryDays = 90;
    await cfPolicyRef.set(cfPolicyData);
    await db.doc(`companies/${cfCid}/settings/leave_policy/versions/v_cf_1`).set(
      { policy: cfPolicyData },
      { merge: true }
    );

    const cfPropSnap = (
      await db.collection(`companies/${cfCid}/leave_settlement_proposals`).where('employeeId', '==', 'EMP_CF1').get()
    ).docs[0];
    const aprCf = await approveAllocationProposal({
      db,
      companyId: cfCid,
      proposalId: cfPropSnap.id,
      actorId: 'ADM_CF',
      reviewRemarks: 'Approve EL CF + Expiry',
    });
    assert.equal(aprCf.status, 'Approved');
    const cfBalApr = (await db.doc(`companies/${cfCid}/leave_balances/EMP_CF1`).get()).data();
    assert.equal(cfBalApr?.categories?.EL?.available, 2);
    assert.equal(cfBalApr?.categories?.EL?.carriedForwardIn, 2);
    assert.equal(cfBalApr?.categories?.EL?.expired, 3);
    assert.equal(cfBalApr?.categories?.EL?.allocationReserved, 0);

    // Before expiry date (2028-02-01) -> 0 expired
    const expBefore = await processCarryForwardExpiry({
      db,
      companyId: cfCid,
      targetDate: '2028-02-01',
      executedBy: 'ADM_CF',
    });
    assert.equal(expBefore.expiredCount, 0);

    // After 90 days from 2027-12-31 (2028-03-30) -> expires remaining 2d
    const expAfter = await processCarryForwardExpiry({
      db,
      companyId: cfCid,
      targetDate: '2028-04-01',
      executedBy: 'ADM_CF',
    });
    assert.equal(expAfter.expiredCount, 1);
    assert.equal(expAfter.expiredDaysTotal, 2);
    const cfBalExp = (await db.doc(`companies/${cfCid}/leave_balances/EMP_CF1`).get()).data();
    assert.equal(cfBalExp?.categories?.EL?.available, 0);
    assert.equal(cfBalExp?.categories?.EL?.expired, 5);

    // Re-run expiry -> 0 duplicates
    const expRepeat = await processCarryForwardExpiry({
      db,
      companyId: cfCid,
      targetDate: '2028-04-01',
      executedBy: 'ADM_CF',
    });
    assert.equal(expRepeat.expiredCount, 0);

    // 5. Self-approval restriction + RBAC + Tenant isolation via ?op=leave-settlement
    // Create an Admin's own proposal on cid
    await db.doc(`companies/${cid}/leave_settlement_proposals/SETTLE_SELF_ADM`).set({
      id: 'SETTLE_SELF_ADM',
      companyId: cid,
      employeeId: 'ADM_L3_USER',
      employeeName: 'ADM_L3_USER',
      categoryCode: 'SL',
      categoryName: 'Sick Leave',
      leaveYearKey: 'FY2026-27',
      periodKey: 'FY2026-27-Q4',
      periodStart: '2027-01-01',
      periodEnd: '2027-03-31',
      unusedDays: 1,
      payableDays: 1,
      carryForwardDays: 0,
      expiredDays: 0,
      allocationReservedDays: 0,
      settlementReservedDays: 1,
      revision: 1,
      processingDate: '2027-03-31',
      status: 'Pending_Admin',
      policyVersionId: 'v_msir_2027',
      createdAt: '2027-03-31T00:00:00.000Z',
      updatedAt: '2027-03-31T00:00:00.000Z',
    });

    const [admUser, empUser, mgrUser, superAdminUser, otherAdmUser] = await Promise.all([
      createAuthUser('l3_adm@test.com', { companyId: cid, employeeId: 'ADM_L3_USER', role: 'admin', authVersion: 1 }),
      createAuthUser('l3_emp@test.com', { companyId: cid, employeeId: 'EMP_1', role: 'employee', authVersion: 1 }),
      createAuthUser('l3_mgr@test.com', { companyId: cid, employeeId: 'MGR_L3', role: 'manager', authVersion: 1 }),
      createAuthUser('l3_sa@test.com', { role: 'super_admin', superAdminId: 'SA_L3', authVersion: 1 }),
      createAuthUser('l3_other@test.com', { companyId: cfCid, employeeId: 'ADM_CF_USER', role: 'admin', authVersion: 1 }),
    ]);

    await Promise.all([
      db.doc(`companies/${cid}/employees/ADM_L3_USER`).set({
        companyId: cid,
        employeeId: 'ADM_L3_USER',
        authUid: admUser.localId,
        role: 'admin',
        status: 'Active',
      }),
      db.doc(`companies/${cid}/employees/EMP_1`).set(
        { authUid: empUser.localId, managerEmployeeId: 'MGR_L3' },
        { merge: true }
      ),
      db.doc(`companies/${cid}/employees/MGR_L3`).set({
        companyId: cid,
        employeeId: 'MGR_L3',
        authUid: mgrUser.localId,
        role: 'manager',
        status: 'Active',
      }),
      db.doc(`companies/${cfCid}/employees/ADM_CF_USER`).set({
        companyId: cfCid,
        employeeId: 'ADM_CF_USER',
        authUid: otherAdmUser.localId,
        role: 'admin',
        status: 'Active',
      }),
    ]);

    const callSettlement = async (method, token, query = {}, body = {}) => {
      let status = 0;
      let payload = null;
      await approvalsHandler(
        {
          method,
          query: { op: 'leave-settlement', ...query },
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

    // Self-approval & self-rejection blocked (403)
    const selfApr = await callSettlement('POST', admUser.idToken, {}, {
      action: 'approve_proposal',
      proposalId: 'SETTLE_SELF_ADM',
    });
    assert.equal(selfApr.status, 403);

    const selfRej = await callSettlement('POST', admUser.idToken, {}, {
      action: 'reject_proposal',
      proposalId: 'SETTLE_SELF_ADM',
      reviewRemarks: 'Self reject attempt',
    });
    assert.equal(selfRej.status, 403);

    // Super Admin, Employee, Manager, and cross-tenant Admin blocked on POST (403)
    assert.equal(
      (await callSettlement('POST', superAdminUser.idToken, {}, { action: 'initiate_cycle_close', companyId: cid })).status,
      403
    );
    assert.equal(
      (await callSettlement('POST', empUser.idToken, {}, { action: 'approve_proposal', proposalId: 'SETTLE_FY2026-27-Q4_EMP_1_SL' })).status,
      403
    );
    assert.equal(
      (await callSettlement('POST', mgrUser.idToken, {}, { action: 'approve_proposal', proposalId: 'SETTLE_FY2026-27-Q4_EMP_1_SL' })).status,
      403
    );
    assert.equal(
      (await callSettlement('POST', otherAdmUser.idToken, {}, { action: 'approve_proposal', proposalId: 'SETTLE_FY2026-27-Q4_EMP_1_SL', companyId: cid })).status,
      403
    );

    // Super Admin blocked on GET (403); Employee sees only EMP_1; Manager sees only assigned EMP_1
    assert.equal((await callSettlement('GET', superAdminUser.idToken, { companyId: cid })).status, 403);
    const empGet = await callSettlement('GET', empUser.idToken);
    assert.equal(empGet.status, 200);
    assert.ok(empGet.payload?.proposals.every((p) => p.employeeId === 'EMP_1'));
    const mgrGet = await callSettlement('GET', mgrUser.idToken);
    assert.equal(mgrGet.status, 200);
    assert.ok(mgrGet.payload?.proposals.every((p) => p.employeeId === 'EMP_1'));

    // 6. Dedicated stale-owner lease-expiry takeover test
    const staleLock = await acquireCompanyLeaveLock(db, {
      companyId: cid,
      runId: 'STALE_ALLOC_RUN',
      ownerExecId: 'EXEC_STALE_ALLOC',
      operationType: 'leave_allocation',
      lockTtlMs: 30_000,
    });
    assert.equal(staleLock.acquired, true);
    await getCompanyLeaveLockRef(db, cid).set({ lockedUntilMs: Date.now() - 1_000 }, { merge: true });

    const newOwnerLock = await acquireCompanyLeaveLock(db, {
      companyId: cid,
      runId: 'NEW_CREDIT_RUN',
      ownerExecId: 'EXEC_NEW_CREDIT',
      operationType: 'leave_credit',
      lockTtlMs: 30_000,
    });
    assert.equal(newOwnerLock.acquired, true);

    const staleStillValid = await db.runTransaction((tx) =>
      verifyCompanyLeaveLockOwner(tx, db, cid, 'EXEC_STALE_ALLOC')
    );
    assert.equal(staleStillValid, false);
    await releaseCompanyLeaveLock(db, cid, 'EXEC_NEW_CREDIT');
  }
);

test('Phase L3 Stage 3: Frontend Allocation & Settlement Proposals UI, Employee visibility, and authApi wiring', () => {
  const root = process.cwd();
  const authApiSrc = fs.readFileSync(path.join(root, 'src/services/authApi.ts'), 'utf8');
  const settlementUiSrc = fs.readFileSync(
    path.join(root, 'src/components/settings/LeaveSettlementProposalsSection.tsx'),
    'utf8'
  );
  const panelSrc = fs.readFileSync(
    path.join(root, 'src/components/settings/LeavePolicySettingsPanel.tsx'),
    'utf8'
  );
  const empLeaveSrc = fs.readFileSync(path.join(root, 'src/pages/LeaveManagementPage.tsx'), 'utf8');

  assert.ok(authApiSrc.includes('fetchLeaveSettlementProposalsApi'));
  assert.ok(authApiSrc.includes('initiateLeaveAllocationCycleApi'));
  assert.ok(authApiSrc.includes('approveLeaveAllocationProposalApi'));
  assert.ok(authApiSrc.includes('rejectLeaveAllocationProposalApi'));
  assert.ok(authApiSrc.includes('recalculateLeaveAllocationProposalApi'));
  assert.ok(authApiSrc.includes('processCarryForwardExpiryApi'));

  assert.ok(settlementUiSrc.includes("if (role !== 'admin')"));
  assert.ok(settlementUiSrc.includes('isSelf'));
  assert.ok(settlementUiSrc.includes('Self-approval restricted'));
  assert.ok(settlementUiSrc.includes('Initiate Cycle Close'));
  assert.ok(settlementUiSrc.includes('Process CF Expiry'));

  assert.ok(panelSrc.includes('<LeaveSettlementProposalsSection />'));
  assert.ok(empLeaveSrc.includes('fetchLeaveSettlementProposalsApi'));
  assert.ok(empLeaveSrc.includes('allocationReservedDelta'));
});
