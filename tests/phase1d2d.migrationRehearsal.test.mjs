import test from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import createJiti from 'jiti';

const jiti = createJiti(import.meta.url, { interopDefault: true });
const {
  computeTenantFinancialTotalsPaise,
  migrateCompanyMoneyPrecision,
} = jiti('../scripts/migrateMoneyPrecision.ts');

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
if (!getApps().length) {
  initializeApp({ projectId: PROJECT_ID });
}
const db = getFirestore();

test('Phase 1D.2d Stage 2A: Isolated Emulator Financial Migration Rehearsal', async (t) => {
  const REHEARSAL_CID = `REHEARSAL_1D2D_${Date.now()}`;
  const SENTINEL_CID = `MSIR_SENTINEL_${Date.now()}`;

  // Seed untouched sentinel tenant to verify strict tenant isolation
  await db.doc(`companies/${SENTINEL_CID}`).set({ companyId: SENTINEL_CID, companyName: 'Untouched Sentinel' });
  await db.doc(`companies/${SENTINEL_CID}/employees/EMP_S1`).set({
    id: 'EMP_S1',
    employeeId: 'EMP_S1',
    grossSalary: 45000,
  });

  // Seed isolated rehearsal tenant with all required fixture categories
  await db.doc(`companies/${REHEARSAL_CID}`).set({
    companyId: REHEARSAL_CID,
    companyName: 'Rehearsal 1D2D Corp',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
  });

  // 1. Employees (legacy-only, paise-only, matching, missing optional, mismatched, corrupt)
  await db.doc(`companies/${REHEARSAL_CID}/employees/E_LEG`).set({ id: 'E_LEG', employeeId: 'E_LEG', grossSalary: 32500.5 });
  await db.doc(`companies/${REHEARSAL_CID}/employees/E_PAISE`).set({ id: 'E_PAISE', employeeId: 'E_PAISE', grossSalaryPaise: 4100025 });
  await db.doc(`companies/${REHEARSAL_CID}/employees/E_MATCH`).set({ id: 'E_MATCH', employeeId: 'E_MATCH', grossSalary: 50000, grossSalaryPaise: 5000000 });
  await db.doc(`companies/${REHEARSAL_CID}/employees/E_MISSING`).set({ id: 'E_MISSING', employeeId: 'E_MISSING' });
  await db.doc(`companies/${REHEARSAL_CID}/employees/E_MISMATCH`).set({ id: 'E_MISMATCH', employeeId: 'E_MISMATCH', grossSalary: 20000, grossSalaryPaise: 2500000 });
  await db.doc(`companies/${REHEARSAL_CID}/employees/E_CORRUPT`).set({ id: 'E_CORRUPT', employeeId: 'E_CORRUPT', grossSalary: 15000, grossSalaryPaise: 15000.75 });

  // 2. Comp Off ledger & payouts
  await db.doc(`companies/${REHEARSAL_CID}/comp_off_ledger/CO_AVAIL`).set({
    id: 'CO_AVAIL',
    employeeId: 'E_LEG',
    status: 'Available', // missing optional payoutAmount & grossSalary -> must stay absent
  });
  await db.doc(`companies/${REHEARSAL_CID}/comp_off_ledger/CO_PAID`).set({
    id: 'CO_PAID',
    employeeId: 'E_LEG',
    status: 'Paid',
    grossSalary: 30000,
    payoutAmount: 1000.33,
  });
  await db.doc(`companies/${REHEARSAL_CID}/comp_off_payouts/PAYOUT_2026_12`).set({
    id: 'PAYOUT_2026_12',
    totalPayoutAmount: 1000.33,
    items: [{ employeeId: 'E_LEG', grossSalary: 30000, payoutAmount: 1000.33 }],
  });

  // 3. Claims Settings (legacy-only + nullable caps)
  await db.doc(`companies/${REHEARSAL_CID}/claims_settings/config`).set({
    companyId: REHEARSAL_CID,
    ownBikeRatePerKm: 4,
    mealReceiptRequiredAbove: 350,
    categories: [
      { key: 'meals', label: 'Meals', hasCap: true, localCap: 350, outstationCap: 600 },
      { key: 'parking', label: 'Parking', hasCap: false, localCap: null, outstationCap: null },
    ],
    designationCaps: [
      { designation: 'Engineer', mealLocalDailyCap: 350, mealOutstationDailyCap: 500, lodgeLocalDailyCap: 1200, lodgeOutstationDailyCap: 2000 },
    ],
    employeeSiteAllowance: {
      E_LEG: { employeeId: 'E_LEG', enabled: true, dailyRate: 50 },
    },
  });

  // 4. Advances with nested adjustments, cashReturns, shortfallReimbursements
  await db.doc(`companies/${REHEARSAL_CID}/advances/ADV_LEG`).set({
    id: 'ADV_LEG',
    employeeId: 'E_LEG',
    issuedAmount: 500.5,
    expensesAdjustedAmount: 200.25,
    cashReturnedAmount: 100.25,
    outstandingBalance: 200,
    adjustments: [{ id: 'ADJ1', amount: 200.25 }],
    cashReturns: [{ id: 'RET1', amount: 100.25 }],
    shortfallReimbursements: [{ id: 'SR1', amount: 15.5 }],
  });

  // 5. Claim Payments & Site Allowance Runs
  await db.doc(`companies/${REHEARSAL_CID}/claim_payments/PAY_1`).set({
    id: 'PAY_1',
    claimId: 'CLM_LEG',
    employeeId: 'E_LEG',
    amountPaid: 100.25,
  });
  await db.doc(`companies/${REHEARSAL_CID}/site_allowance_runs/SA_1`).set({
    id: 'SA_1',
    employeeId: 'E_LEG',
    dailyRate: 50,
    generatedAmount: 100,
  });

  // 6. Claims: legacy-only with nested expenses + siteAllowance + revisions + audit_logs, plus legacy C1 claim
  await db.doc(`companies/${REHEARSAL_CID}/claims/CLM_LEG`).set({
    id: 'CLM_LEG',
    companyId: REHEARSAL_CID,
    employeeId: 'E_LEG',
    claimMonthKey: '2026-11',
    status: 'Partially Paid',
    totalClaimed: 250.5,
    personalClaimed: 250.5,
    advanceClaimed: 0,
    totalApproved: 250.5,
    totalPaid: 100.25,
    outstandingPayable: 150.25,
    visits: [{
      id: 'V1',
      expenses: [
        { id: 'EXP1', category: 'own_bike', claimedAmount: 40, ratePerKm: 4, approvedAmount: 40 },
        { id: 'EXP2', category: 'meals', claimedAmount: 110.5, approvedAmount: 110.5 },
      ],
    }],
    siteAllowance: {
      eligiblePresentDays: 2,
      dailyRate: 50,
      generatedAmount: 100,
      approvedAmount: 100,
      status: 'Generated',
    },
  });
  await db.doc(`companies/${REHEARSAL_CID}/claims/CLM_LEG/revisions/v1`).set({
    version: 1,
    snapshot: { totalClaimed: 250.5, totalApproved: 250.5 },
  });
  await db.doc(`companies/${REHEARSAL_CID}/claims/CLM_LEG/audit_logs/LOG1`).set({
    action: 'Payment Recorded',
    amount: 100.25,
  });

  // Legacy C1 test-schema claim (must remain 100% untouched)
  const legacyC1Payload = {
    id: 'CLM_C1_OLD',
    companyId: REHEARSAL_CID,
    employeeId: 'E_LEG',
    claimMonth: '2026-10',
    status: 'Pending Manager Approval',
    visits: [{ id: 'v1', expenses: [{ id: 'e1', category: 'parking', amountPaise: 12000 }] }],
    siteAllowanceLineItem: null,
    totalClaimedPaise: 12000,
  };
  await db.doc(`companies/${REHEARSAL_CID}/claims/CLM_C1_OLD`).set(legacyC1Payload);

  // Null-corrupt claim check
  await db.doc(`companies/${REHEARSAL_CID}/claims/CLM_NULL`).set({
    id: 'CLM_NULL',
    companyId: REHEARSAL_CID,
    employeeId: 'E_LEG',
    claimMonthKey: '2026-12',
    status: 'Draft',
    totalClaimed: null,
    personalClaimed: 0,
    advanceClaimed: 0,
    totalApproved: 0,
    totalPaid: 0,
    outstandingPayable: 0,
    visits: [],
  });

  const beforeTotals = await computeTenantFinancialTotalsPaise(db, REHEARSAL_CID);

  await t.test('1. Dry-run produces accurate counts with zero Firestore writes', async () => {
    const dryStats = await migrateCompanyMoneyPrecision({
      db,
      companyId: REHEARSAL_CID,
      dryRun: true,
    });
    console.log('[Rehearsal Dry-Run Stats]', JSON.stringify(dryStats));
    assert.ok(dryStats.docsUpdated > 0);
    assert.equal(dryStats.batchesCommitted, 0);
    assert.equal(dryStats.docsSkippedLegacyC1, 1);
    assert.ok(dryStats.mismatched.length >= 1);
    assert.ok(dryStats.corrupt.length >= 2); // E_CORRUPT + CLM_NULL

    // Confirm E_LEG still has no grossSalaryPaise after dry-run
    const eLegSnap = await db.doc(`companies/${REHEARSAL_CID}/employees/E_LEG`).get();
    assert.equal(eLegSnap.data().grossSalaryPaise, undefined);
  });

  await t.test('2. Simulated mid-migration batch failure & safe resume leaves zero partial corruption', async () => {
    await assert.rejects(
      () =>
        migrateCompanyMoneyPrecision({
          db,
          companyId: REHEARSAL_CID,
          dryRun: false,
          maxBatchSize: 3,
          failAtBatchIndex: 1,
        }),
      /Simulated batch failure at batch index 1/
    );

    // Resume from interruption cleanly
    const resumeStats = await migrateCompanyMoneyPrecision({
      db,
      companyId: REHEARSAL_CID,
      dryRun: false,
      maxBatchSize: 3,
    });
    assert.ok(resumeStats.batchesCommitted >= 1);
    assert.equal(resumeStats.docsSkippedLegacyC1, 1);
  });

  await t.test('3. Second run is 100% idempotent (zero additional writes) & preserves reconciliation parity', async () => {
    const secondStats = await migrateCompanyMoneyPrecision({
      db,
      companyId: REHEARSAL_CID,
      dryRun: false,
    });
    assert.equal(secondStats.docsUpdated, 0);
    assert.equal(secondStats.backfilledPaiseFromLegacy, 0);
    assert.equal(secondStats.backfilledLegacyFromPaise, 0);
    assert.equal(secondStats.batchesCommitted, 0);

    const afterTotals = await computeTenantFinancialTotalsPaise(db, REHEARSAL_CID);
    console.log('[Rehearsal Reconciliation Totals]', JSON.stringify({ beforeTotals, afterTotals }));
    assert.deepEqual(afterTotals, beforeTotals);

    // Exact unambiguous employee salary total = 3,250,050 + 4,100,025 + 5,000,000 = 12,350,075 paise (₹1,23,500.75)
    // E_MISMATCH (2,500,000p) and E_CORRUPT (15000.75) MUST be excluded!
    assert.equal(afterTotals.employeeGrossSalaryPaise, 12350075);
    assert.equal(afterTotals.excludedMismatchedCount, 1);
    assert.equal(afterTotals.excludedCorruptCount, 2);
    assert.equal(afterTotals.mismatchedIssues.length, 1);
    assert.ok(afterTotals.mismatchedIssues[0].docPath.endsWith('/employees/E_MISMATCH'));
    assert.equal(afterTotals.mismatchedIssues[0].classification, 'mismatch');
    assert.equal(afterTotals.corruptIssues.length, 2);
    assert.ok(afterTotals.corruptIssues.some((i) => i.docPath.endsWith('/employees/E_CORRUPT')));
    assert.ok(afterTotals.corruptIssues.some((i) => i.docPath.endsWith('/claims/CLM_NULL')));

    // Additional reconciliation sections & zero double-counting of nested advance arrays
    assert.equal(afterTotals.compOffPayoutRunsTotalPaise, 100033);
    assert.equal(afterTotals.revisionsApprovedPaise, 25050);
    assert.equal(afterTotals.advanceNestedAdjustmentsPaise, afterTotals.advancesAdjustedPaise);
    assert.equal(afterTotals.advanceNestedCashReturnsPaise, afterTotals.advancesReturnedPaise);
    assert.equal(afterTotals.advanceNestedShortfallReimbursementsPaise, 1550);
    assert.equal(afterTotals.advancesOutstandingPaise, 20000);
  });

  await t.test('4. Verify mismatch untouched, corrupt untouched, missing optional absent, C1 untouched, sentinel untouched', async () => {
    // Mismatched employee untouched & no moneyPrecisionVersion
    const mismatchEmp = (await db.doc(`companies/${REHEARSAL_CID}/employees/E_MISMATCH`).get()).data();
    assert.equal(mismatchEmp.grossSalary, 20000);
    assert.equal(mismatchEmp.grossSalaryPaise, 2500000);
    assert.equal(mismatchEmp.moneyPrecisionVersion, undefined);

    // Corrupt employee untouched & no moneyPrecisionVersion
    const corruptEmp = (await db.doc(`companies/${REHEARSAL_CID}/employees/E_CORRUPT`).get()).data();
    assert.equal(corruptEmp.grossSalaryPaise, 15000.75);
    assert.equal(corruptEmp.moneyPrecisionVersion, undefined);

    // Missing optional salary & available Comp Off stay absent
    const missingEmp = (await db.doc(`companies/${REHEARSAL_CID}/employees/E_MISSING`).get()).data();
    assert.equal(missingEmp.grossSalaryPaise, undefined);
    const coAvail = (await db.doc(`companies/${REHEARSAL_CID}/comp_off_ledger/CO_AVAIL`).get()).data();
    assert.equal(coAvail.payoutPaise, undefined);
    assert.equal(coAvail.grossSalaryPaise, undefined);

    // Cleanly migrated records have authoritative paise + synchronized rupees + moneyPrecisionVersion: 1
    const eLeg = (await db.doc(`companies/${REHEARSAL_CID}/employees/E_LEG`).get()).data();
    assert.equal(eLeg.grossSalaryPaise, 3250050);
    assert.equal(eLeg.moneyPrecisionVersion, 1);

    const ePaise = (await db.doc(`companies/${REHEARSAL_CID}/employees/E_PAISE`).get()).data();
    assert.equal(ePaise.grossSalary, 41000.25);
    assert.equal(ePaise.moneyPrecisionVersion, 1);

    // Legacy C1 claim 100% unchanged
    const c1After = (await db.doc(`companies/${REHEARSAL_CID}/claims/CLM_C1_OLD`).get()).data();
    assert.deepEqual(c1After, legacyC1Payload);

    // Sentinel tenant 100% untouched
    const sentinelEmp = (await db.doc(`companies/${SENTINEL_CID}/employees/EMP_S1`).get()).data();
    assert.equal(sentinelEmp.grossSalaryPaise, undefined);
    assert.equal(sentinelEmp.moneyPrecisionVersion, undefined);
  });
});
