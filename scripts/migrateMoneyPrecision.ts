import type { Firestore } from 'firebase-admin/firestore';
import {
  fromPaise,
  inspectDualMoneyField,
  MONEY_PRECISION_VERSION,
  tryParseRupeesToPaise,
} from '../src/utils/moneyEngine.js';

export interface MigrationFieldIssue {
  docPath: string;
  paiseKey: string;
  rupeeKey: string;
  paiseValue?: unknown;
  rupeeValue?: unknown;
  reason: string;
}

export interface MigrationStats {
  companyId: string;
  dryRun: boolean;
  docsExamined: number;
  docsUpdated: number;
  docsSkippedLegacyC1: number;
  fieldsExamined: number;
  backfilledPaiseFromLegacy: number;
  backfilledLegacyFromPaise: number;
  alreadyMatched: number;
  skippedMissingOptional: number;
  mismatched: MigrationFieldIssue[];
  corrupt: MigrationFieldIssue[];
  batchesCommitted: number;
  collectionsTouched: Record<string, number>;
}

export interface ReconciliationIssue {
  docPath: string;
  paiseKey: string;
  rupeeKey: string;
  classification: 'mismatch' | 'corrupt';
  paiseValue?: unknown;
  rupeeValue?: unknown;
  reason: string;
}

export interface TenantReconciliationTotals {
  employeeGrossSalaryPaise: number;
  compOffPayoutPaise: number;
  compOffPayoutRunsTotalPaise: number;
  claimsTotalClaimedPaise: number;
  claimsPersonalClaimedPaise: number;
  claimsAdvanceClaimedPaise: number;
  claimsTotalApprovedPaise: number;
  claimsTotalPaidPaise: number;
  claimsOutstandingPayablePaise: number;
  claimExpensesClaimedPaise: number;
  claimExpensesApprovedPaise: number;
  siteAllowanceGeneratedPaise: number;
  siteAllowanceApprovedPaise: number;
  siteAllowanceRunsGeneratedPaise: number;
  siteAllowanceRunsApprovedPaise: number;
  advancesIssuedPaise: number;
  advancesAdjustedPaise: number;
  advancesReturnedPaise: number;
  advancesReimbursedPaise: number;
  advancesOutstandingPaise: number;
  advanceNestedAdjustmentsPaise: number;
  advanceNestedCashReturnsPaise: number;
  advanceNestedShortfallReimbursementsPaise: number;
  paymentsTotalPaidPaise: number;
  revisionsClaimedPaise: number;
  revisionsApprovedPaise: number;
  revisionsSiteAllowanceGeneratedPaise: number;
  revisionsSiteAllowanceApprovedPaise: number;
  auditLogsAmountPaise: number;
  excludedMismatchedCount: number;
  excludedCorruptCount: number;
  mismatchedIssues: ReconciliationIssue[];
  corruptIssues: ReconciliationIssue[];
  docCounts: Record<string, number>;
}

interface PendingWrite {
  ref: FirebaseFirestore.DocumentReference;
  data: Record<string, any>;
  collectionKey: string;
}

function isLegacyC1ClaimDoc(data: Record<string, any>): boolean {
  if ('claimMonth' in data && !('claimMonthKey' in data)) return true;
  if ('siteAllowanceLineItem' in data) return true;
  if (Array.isArray(data.visits)) {
    for (const v of data.visits) {
      if (Array.isArray(v?.expenses)) {
        for (const e of v.expenses) {
          if (e && 'amountPaise' in e && !('claimedAmount' in e) && !('claimedPaise' in e)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

interface SyncFieldContext {
  docPath: string;
  stats: MigrationStats;
  hasIssues: boolean;
  changed: boolean;
}

function syncDualFieldInPlace(
  target: Record<string, any>,
  paiseKey: string,
  rupeeKey: string,
  ctx: SyncFieldContext,
  opts: { allowNullRupee?: boolean } = {}
): void {
  ctx.stats.fieldsExamined += 1;
  const rawPaise = target[paiseKey];
  const rawRupee = target[rupeeKey];

  if (rawPaise === undefined && (rawRupee === undefined || (opts.allowNullRupee && rawRupee === null))) {
    ctx.stats.skippedMissingOptional += 1;
    return;
  }

  if (rawPaise === null || (rawRupee === null && !opts.allowNullRupee)) {
    ctx.hasIssues = true;
    ctx.stats.corrupt.push({
      docPath: ctx.docPath,
      paiseKey,
      rupeeKey,
      paiseValue: rawPaise,
      rupeeValue: rawRupee,
      reason: 'Unexpected null monetary field',
    });
    return;
  }

  const inspection = inspectDualMoneyField(target, paiseKey, rupeeKey, {
    contextLabel: ctx.docPath,
  });

  if (!inspection.ok) {
    ctx.hasIssues = true;
    ctx.stats.corrupt.push({
      docPath: ctx.docPath,
      paiseKey,
      rupeeKey,
      paiseValue: rawPaise,
      rupeeValue: rawRupee,
      reason: inspection.error,
    });
    return;
  }

  if (inspection.status === 'mismatch') {
    ctx.hasIssues = true;
    ctx.stats.mismatched.push({
      docPath: ctx.docPath,
      paiseKey,
      rupeeKey,
      paiseValue: rawPaise,
      rupeeValue: rawRupee,
      reason: inspection.mismatch?.message || 'Dual money mismatch',
    });
    return;
  }

  if (inspection.status === 'matched') {
    ctx.stats.alreadyMatched += 1;
    return;
  }

  if (inspection.status === 'legacy_only' && inspection.paise !== undefined) {
    target[paiseKey] = inspection.paise;
    ctx.changed = true;
    ctx.stats.backfilledPaiseFromLegacy += 1;
    return;
  }

  if (inspection.status === 'paise_only' && inspection.paise !== undefined) {
    if (Number.isSafeInteger(inspection.paise)) {
      target[rupeeKey] = fromPaise(inspection.paise);
      ctx.changed = true;
      ctx.stats.backfilledLegacyFromPaise += 1;
    } else {
      ctx.hasIssues = true;
      ctx.stats.corrupt.push({
        docPath: ctx.docPath,
        paiseKey,
        rupeeKey,
        paiseValue: rawPaise,
        rupeeValue: rawRupee,
        reason: 'Unsafe paise integer cannot backfill rupee field',
      });
    }
  }
}

function clonePlain<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

function markPrecisionIfClean(doc: Record<string, any>, ctx: SyncFieldContext): void {
  if (!ctx.hasIssues && doc.moneyPrecisionVersion !== MONEY_PRECISION_VERSION) {
    // Only mark version if at least one monetary field was present/synchronized
    doc.moneyPrecisionVersion = MONEY_PRECISION_VERSION;
    ctx.changed = true;
  }
}

/**
 * Computes integer-paise financial totals for a single tenant without mutating any data.
 */
export async function computeTenantFinancialTotalsPaise(
  db: Firestore,
  companyId: string
): Promise<TenantReconciliationTotals> {
  const totals: TenantReconciliationTotals = {
    employeeGrossSalaryPaise: 0,
    compOffPayoutPaise: 0,
    compOffPayoutRunsTotalPaise: 0,
    claimsTotalClaimedPaise: 0,
    claimsPersonalClaimedPaise: 0,
    claimsAdvanceClaimedPaise: 0,
    claimsTotalApprovedPaise: 0,
    claimsTotalPaidPaise: 0,
    claimsOutstandingPayablePaise: 0,
    claimExpensesClaimedPaise: 0,
    claimExpensesApprovedPaise: 0,
    siteAllowanceGeneratedPaise: 0,
    siteAllowanceApprovedPaise: 0,
    siteAllowanceRunsGeneratedPaise: 0,
    siteAllowanceRunsApprovedPaise: 0,
    advancesIssuedPaise: 0,
    advancesAdjustedPaise: 0,
    advancesReturnedPaise: 0,
    advancesReimbursedPaise: 0,
    advancesOutstandingPaise: 0,
    advanceNestedAdjustmentsPaise: 0,
    advanceNestedCashReturnsPaise: 0,
    advanceNestedShortfallReimbursementsPaise: 0,
    paymentsTotalPaidPaise: 0,
    revisionsClaimedPaise: 0,
    revisionsApprovedPaise: 0,
    revisionsSiteAllowanceGeneratedPaise: 0,
    revisionsSiteAllowanceApprovedPaise: 0,
    auditLogsAmountPaise: 0,
    excludedMismatchedCount: 0,
    excludedCorruptCount: 0,
    mismatchedIssues: [],
    corruptIssues: [],
    docCounts: {},
  };

  const readSafePaise = (
    obj: Record<string, any> | undefined,
    pKey: string,
    rKey: string,
    docPath: string
  ): number => {
    if (!obj) return 0;
    const rawPaise = obj[pKey];
    const rawRupee = obj[rKey];
    if (rawPaise === undefined && rawRupee === undefined) {
      return 0;
    }
    if (rawPaise === null || rawRupee === null) {
      totals.excludedCorruptCount += 1;
      totals.corruptIssues.push({
        docPath,
        paiseKey: pKey,
        rupeeKey: rKey,
        classification: 'corrupt',
        paiseValue: rawPaise,
        rupeeValue: rawRupee,
        reason: 'Unexpected null monetary field',
      });
      return 0;
    }
    const res = inspectDualMoneyField(obj, pKey, rKey, { contextLabel: docPath });
    if (!res.ok) {
      totals.excludedCorruptCount += 1;
      totals.corruptIssues.push({
        docPath,
        paiseKey: pKey,
        rupeeKey: rKey,
        classification: 'corrupt',
        paiseValue: rawPaise,
        rupeeValue: rawRupee,
        reason: res.error,
      });
      return 0;
    }
    if (res.status === 'mismatch') {
      totals.excludedMismatchedCount += 1;
      totals.mismatchedIssues.push({
        docPath,
        paiseKey: pKey,
        rupeeKey: rKey,
        classification: 'mismatch',
        paiseValue: rawPaise,
        rupeeValue: rawRupee,
        reason: res.mismatch?.message || 'Dual money mismatch',
      });
      return 0;
    }
    if (res.status === 'legacy_only' || res.status === 'paise_only' || res.status === 'matched') {
      return res.paise ?? 0;
    }
    return 0;
  };

  const empSnap = await db.collection(`companies/${companyId}/employees`).get();
  totals.docCounts.employees = empSnap.size;
  empSnap.docs.forEach((d) => {
    totals.employeeGrossSalaryPaise += readSafePaise(
      d.data(),
      'grossSalaryPaise',
      'grossSalary',
      `companies/${companyId}/employees/${d.id}`
    );
  });

  const coSnap = await db.collection(`companies/${companyId}/comp_off_ledger`).get();
  totals.docCounts.comp_off_ledger = coSnap.size;
  coSnap.docs.forEach((d) => {
    totals.compOffPayoutPaise += readSafePaise(
      d.data(),
      'payoutPaise',
      'payoutAmount',
      `companies/${companyId}/comp_off_ledger/${d.id}`
    );
  });

  const coPaySnap = await db.collection(`companies/${companyId}/comp_off_payouts`).get();
  totals.docCounts.comp_off_payouts = coPaySnap.size;
  coPaySnap.docs.forEach((d) => {
    totals.compOffPayoutRunsTotalPaise += readSafePaise(
      d.data(),
      'totalPayoutPaise',
      'totalPayoutAmount',
      `companies/${companyId}/comp_off_payouts/${d.id}`
    );
  });

  const settingsDoc = await db.doc(`companies/${companyId}/claims_settings/config`).get();
  totals.docCounts.claims_settings = settingsDoc.exists ? 1 : 0;

  const advSnap = await db.collection(`companies/${companyId}/advances`).get();
  totals.docCounts.advances = advSnap.size;
  advSnap.docs.forEach((d) => {
    const a = d.data();
    const ap = `companies/${companyId}/advances/${d.id}`;
    totals.advancesIssuedPaise += readSafePaise(a, 'issuedPaise', 'issuedAmount', ap);
    totals.advancesAdjustedPaise += readSafePaise(a, 'expensesAdjustedPaise', 'expensesAdjustedAmount', ap);
    totals.advancesReturnedPaise += readSafePaise(a, 'cashReturnedPaise', 'cashReturnedAmount', ap);
    totals.advancesReimbursedPaise += readSafePaise(a, 'excessReimbursedPaise', 'excessReimbursedAmount', ap);
    totals.advancesOutstandingPaise += readSafePaise(a, 'outstandingPaise', 'outstandingBalance', ap);

    if (Array.isArray(a.adjustments)) {
      a.adjustments.forEach((adj: any, idx: number) => {
        totals.advanceNestedAdjustmentsPaise += readSafePaise(adj, 'amountPaise', 'amount', `${ap}.adjustments[${idx}]`);
      });
    }
    if (Array.isArray(a.cashReturns)) {
      a.cashReturns.forEach((ret: any, idx: number) => {
        totals.advanceNestedCashReturnsPaise += readSafePaise(ret, 'amountPaise', 'amount', `${ap}.cashReturns[${idx}]`);
      });
    }
    if (Array.isArray(a.shortfallReimbursements)) {
      a.shortfallReimbursements.forEach((sr: any, idx: number) => {
        totals.advanceNestedShortfallReimbursementsPaise += readSafePaise(
          sr,
          'amountPaise',
          'amount',
          `${ap}.shortfallReimbursements[${idx}]`
        );
      });
    }
  });

  const paySnap = await db.collection(`companies/${companyId}/claim_payments`).get();
  totals.docCounts.claim_payments = paySnap.size;
  paySnap.docs.forEach((d) => {
    totals.paymentsTotalPaidPaise += readSafePaise(
      d.data(),
      'amountPaidPaise',
      'amountPaid',
      `companies/${companyId}/claim_payments/${d.id}`
    );
  });

  const saSnap = await db.collection(`companies/${companyId}/site_allowance_runs`).get();
  totals.docCounts.site_allowance_runs = saSnap.size;
  saSnap.docs.forEach((d) => {
    const s = d.data();
    const sp = `companies/${companyId}/site_allowance_runs/${d.id}`;
    totals.siteAllowanceRunsGeneratedPaise += readSafePaise(s, 'generatedPaise', 'generatedAmount', sp);
    totals.siteAllowanceRunsApprovedPaise += readSafePaise(s, 'approvedPaise', 'approvedAmount', sp);
  });

  const claimsSnap = await db.collection(`companies/${companyId}/claims`).get();
  totals.docCounts.claims = claimsSnap.size;
  let revCount = 0;
  let logCount = 0;
  for (const d of claimsSnap.docs) {
    const c = d.data();
    const cp = `companies/${companyId}/claims/${d.id}`;
    if (!isLegacyC1ClaimDoc(c)) {
      totals.claimsTotalClaimedPaise += readSafePaise(c, 'totalClaimedPaise', 'totalClaimed', cp);
      totals.claimsPersonalClaimedPaise += readSafePaise(c, 'personalClaimedPaise', 'personalClaimed', cp);
      totals.claimsAdvanceClaimedPaise += readSafePaise(c, 'advanceClaimedPaise', 'advanceClaimed', cp);
      totals.claimsTotalApprovedPaise += readSafePaise(c, 'totalApprovedPaise', 'totalApproved', cp);
      totals.claimsTotalPaidPaise += readSafePaise(c, 'totalPaidPaise', 'totalPaid', cp);
      totals.claimsOutstandingPayablePaise += readSafePaise(c, 'outstandingPayablePaise', 'outstandingPayable', cp);

      if (Array.isArray(c.visits)) {
        c.visits.forEach((v: any, vIdx: number) => {
          if (Array.isArray(v?.expenses)) {
            v.expenses.forEach((e: any, eIdx: number) => {
              const ep = `${cp}.visits[${vIdx}].expenses[${eIdx}]`;
              totals.claimExpensesClaimedPaise += readSafePaise(e, 'claimedPaise', 'claimedAmount', ep);
              totals.claimExpensesApprovedPaise += readSafePaise(e, 'approvedPaise', 'approvedAmount', ep);
            });
          }
        });
      }
      if (c.siteAllowance && typeof c.siteAllowance === 'object') {
        const sap = `${cp}.siteAllowance`;
        totals.siteAllowanceGeneratedPaise += readSafePaise(c.siteAllowance, 'generatedPaise', 'generatedAmount', sap);
        totals.siteAllowanceApprovedPaise += readSafePaise(c.siteAllowance, 'approvedPaise', 'approvedAmount', sap);
      }
    }

    const revSnap = await db.collection(`companies/${companyId}/claims/${d.id}/revisions`).get();
    revCount += revSnap.size;
    revSnap.docs.forEach((rd) => {
      const snap = rd.data()?.snapshot;
      const rp = `${cp}/revisions/${rd.id}`;
      if (snap) {
        totals.revisionsClaimedPaise += readSafePaise(snap, 'totalClaimedPaise', 'totalClaimed', rp);
        totals.revisionsApprovedPaise += readSafePaise(snap, 'totalApprovedPaise', 'totalApproved', rp);
        if (snap.siteAllowance && typeof snap.siteAllowance === 'object') {
          totals.revisionsSiteAllowanceGeneratedPaise += readSafePaise(
            snap.siteAllowance,
            'generatedPaise',
            'generatedAmount',
            `${rp}.siteAllowance`
          );
          totals.revisionsSiteAllowanceApprovedPaise += readSafePaise(
            snap.siteAllowance,
            'approvedPaise',
            'approvedAmount',
            `${rp}.siteAllowance`
          );
        }
      }
    });

    const logSnap = await db.collection(`companies/${companyId}/claims/${d.id}/audit_logs`).get();
    logCount += logSnap.size;
    logSnap.docs.forEach((ld) => {
      const l = ld.data();
      totals.auditLogsAmountPaise += readSafePaise(l, 'amountPaise', 'amount', `${cp}/audit_logs/${ld.id}`);
    });
  }
  totals.docCounts.claim_revisions = revCount;
  totals.docCounts.claim_audit_logs = logCount;

  return totals;
}

/**
 * Idempotently migrates a single isolated company's financial records to dual-storage integer paise.
 */
export async function migrateCompanyMoneyPrecision(params: {
  db: Firestore;
  companyId: string;
  dryRun?: boolean;
  maxBatchSize?: number;
  failAtBatchIndex?: number;
}): Promise<MigrationStats> {
  const { db, companyId, dryRun = false, maxBatchSize = 400, failAtBatchIndex } = params;
  if (!companyId || !companyId.trim()) {
    throw new Error('companyId is required for tenant-scoped migration.');
  }
  const safeBatchSize = Math.min(450, Math.max(1, maxBatchSize));

  const stats: MigrationStats = {
    companyId,
    dryRun,
    docsExamined: 0,
    docsUpdated: 0,
    docsSkippedLegacyC1: 0,
    fieldsExamined: 0,
    backfilledPaiseFromLegacy: 0,
    backfilledLegacyFromPaise: 0,
    alreadyMatched: 0,
    skippedMissingOptional: 0,
    mismatched: [],
    corrupt: [],
    batchesCommitted: 0,
    collectionsTouched: {},
  };

  const pendingWrites: PendingWrite[] = [];
  const queueWrite = (ref: FirebaseFirestore.DocumentReference, data: Record<string, any>, collectionKey: string) => {
    pendingWrites.push({ ref, data, collectionKey });
    stats.docsUpdated += 1;
    stats.collectionsTouched[collectionKey] = (stats.collectionsTouched[collectionKey] || 0) + 1;
  };

  // 1. Employees (salary)
  const empSnap = await db.collection(`companies/${companyId}/employees`).get();
  for (const d of empSnap.docs) {
    stats.docsExamined += 1;
    const raw = d.data();
    const next = clonePlain(raw);
    const ctx: SyncFieldContext = { docPath: `companies/${companyId}/employees/${d.id}`, stats, hasIssues: false, changed: false };
    syncDualFieldInPlace(next, 'grossSalaryPaise', 'grossSalary', ctx);
    if (next.grossSalaryPaise !== undefined || next.grossSalary !== undefined) {
      markPrecisionIfClean(next, ctx);
    }
    if (ctx.changed) queueWrite(d.ref, next, 'employees');
  }

  // 2. Comp Off Ledger
  const coSnap = await db.collection(`companies/${companyId}/comp_off_ledger`).get();
  for (const d of coSnap.docs) {
    stats.docsExamined += 1;
    const next = clonePlain(d.data());
    const ctx: SyncFieldContext = { docPath: `companies/${companyId}/comp_off_ledger/${d.id}`, stats, hasIssues: false, changed: false };
    syncDualFieldInPlace(next, 'grossSalaryPaise', 'grossSalary', ctx);
    syncDualFieldInPlace(next, 'payoutPaise', 'payoutAmount', ctx);
    if (next.payoutPaise !== undefined || next.payoutAmount !== undefined) {
      markPrecisionIfClean(next, ctx);
    }
    if (ctx.changed) queueWrite(d.ref, next, 'comp_off_ledger');
  }

  // 3. Comp Off Payouts
  const coPaySnap = await db.collection(`companies/${companyId}/comp_off_payouts`).get();
  for (const d of coPaySnap.docs) {
    stats.docsExamined += 1;
    const next = clonePlain(d.data());
    const ctx: SyncFieldContext = { docPath: `companies/${companyId}/comp_off_payouts/${d.id}`, stats, hasIssues: false, changed: false };
    syncDualFieldInPlace(next, 'totalPayoutPaise', 'totalPayoutAmount', ctx);
    if (Array.isArray(next.items)) {
      next.items.forEach((item: any, idx: number) => {
        const itemCtx: SyncFieldContext = { ...ctx, docPath: `${ctx.docPath}.items[${idx}]` };
        syncDualFieldInPlace(item, 'grossSalaryPaise', 'grossSalary', itemCtx);
        syncDualFieldInPlace(item, 'payoutPaise', 'payoutAmount', itemCtx);
        ctx.hasIssues = ctx.hasIssues || itemCtx.hasIssues;
        ctx.changed = ctx.changed || itemCtx.changed;
      });
    }
    markPrecisionIfClean(next, ctx);
    if (ctx.changed) queueWrite(d.ref, next, 'comp_off_payouts');
  }

  // 4. Claims Settings
  const settingsRef = db.doc(`companies/${companyId}/claims_settings/config`);
  const settingsDoc = await settingsRef.get();
  if (settingsDoc.exists) {
    stats.docsExamined += 1;
    const next = clonePlain(settingsDoc.data() as Record<string, any>);
    const ctx: SyncFieldContext = { docPath: `companies/${companyId}/claims_settings/config`, stats, hasIssues: false, changed: false };
    syncDualFieldInPlace(next, 'ownBikeRatePerKmPaise', 'ownBikeRatePerKm', ctx);
    syncDualFieldInPlace(next, 'mealReceiptRequiredAbovePaise', 'mealReceiptRequiredAbove', ctx);
    if (Array.isArray(next.categories)) {
      next.categories.forEach((cat: any, idx: number) => {
        const cCtx: SyncFieldContext = { ...ctx, docPath: `${ctx.docPath}.categories[${idx}]` };
        syncDualFieldInPlace(cat, 'localCapPaise', 'localCap', cCtx, { allowNullRupee: true });
        syncDualFieldInPlace(cat, 'outstationCapPaise', 'outstationCap', cCtx, { allowNullRupee: true });
        ctx.hasIssues = ctx.hasIssues || cCtx.hasIssues;
        ctx.changed = ctx.changed || cCtx.changed;
      });
    }
    if (Array.isArray(next.designationCaps)) {
      next.designationCaps.forEach((dc: any, idx: number) => {
        const dCtx: SyncFieldContext = { ...ctx, docPath: `${ctx.docPath}.designationCaps[${idx}]` };
        syncDualFieldInPlace(dc, 'mealLocalDailyCapPaise', 'mealLocalDailyCap', dCtx);
        syncDualFieldInPlace(dc, 'mealOutstationDailyCapPaise', 'mealOutstationDailyCap', dCtx);
        syncDualFieldInPlace(dc, 'lodgeLocalDailyCapPaise', 'lodgeLocalDailyCap', dCtx);
        syncDualFieldInPlace(dc, 'lodgeOutstationDailyCapPaise', 'lodgeOutstationDailyCap', dCtx);
        ctx.hasIssues = ctx.hasIssues || dCtx.hasIssues;
        ctx.changed = ctx.changed || dCtx.changed;
      });
    }
    if (next.employeeSiteAllowance && typeof next.employeeSiteAllowance === 'object') {
      Object.entries(next.employeeSiteAllowance).forEach(([empId, cfg]: [string, any]) => {
        if (cfg && typeof cfg === 'object') {
          const eCtx: SyncFieldContext = { ...ctx, docPath: `${ctx.docPath}.employeeSiteAllowance[${empId}]` };
          syncDualFieldInPlace(cfg, 'dailyRatePaise', 'dailyRate', eCtx);
          ctx.hasIssues = ctx.hasIssues || eCtx.hasIssues;
          ctx.changed = ctx.changed || eCtx.changed;
        }
      });
    }
    markPrecisionIfClean(next, ctx);
    if (ctx.changed) queueWrite(settingsRef, next, 'claims_settings');
  }

  // 5. Advances & nested arrays
  const advSnap = await db.collection(`companies/${companyId}/advances`).get();
  for (const d of advSnap.docs) {
    stats.docsExamined += 1;
    const next = clonePlain(d.data());
    const ctx: SyncFieldContext = { docPath: `companies/${companyId}/advances/${d.id}`, stats, hasIssues: false, changed: false };
    syncDualFieldInPlace(next, 'issuedPaise', 'issuedAmount', ctx);
    syncDualFieldInPlace(next, 'expensesAdjustedPaise', 'expensesAdjustedAmount', ctx);
    syncDualFieldInPlace(next, 'cashReturnedPaise', 'cashReturnedAmount', ctx);
    syncDualFieldInPlace(next, 'excessReimbursedPaise', 'excessReimbursedAmount', ctx);
    syncDualFieldInPlace(next, 'shortfallDuePaise', 'shortfallDueAmount', ctx);
    syncDualFieldInPlace(next, 'outstandingPaise', 'outstandingBalance', ctx);

    for (const arrKey of ['adjustments', 'cashReturns', 'shortfallReimbursements']) {
      if (Array.isArray(next[arrKey])) {
        next[arrKey].forEach((entry: any, idx: number) => {
          if (entry && typeof entry === 'object') {
            const eCtx: SyncFieldContext = { ...ctx, docPath: `${ctx.docPath}.${arrKey}[${idx}]` };
            syncDualFieldInPlace(entry, 'amountPaise', 'amount', eCtx);
            ctx.hasIssues = ctx.hasIssues || eCtx.hasIssues;
            ctx.changed = ctx.changed || eCtx.changed;
          }
        });
      }
    }
    markPrecisionIfClean(next, ctx);
    if (ctx.changed) queueWrite(d.ref, next, 'advances');
  }

  // 6. Claim Payments
  const paySnap = await db.collection(`companies/${companyId}/claim_payments`).get();
  for (const d of paySnap.docs) {
    stats.docsExamined += 1;
    const next = clonePlain(d.data());
    const ctx: SyncFieldContext = { docPath: `companies/${companyId}/claim_payments/${d.id}`, stats, hasIssues: false, changed: false };
    syncDualFieldInPlace(next, 'amountPaidPaise', 'amountPaid', ctx);
    markPrecisionIfClean(next, ctx);
    if (ctx.changed) queueWrite(d.ref, next, 'claim_payments');
  }

  // 7. Site Allowance Runs
  const saSnap = await db.collection(`companies/${companyId}/site_allowance_runs`).get();
  for (const d of saSnap.docs) {
    stats.docsExamined += 1;
    const next = clonePlain(d.data());
    const ctx: SyncFieldContext = { docPath: `companies/${companyId}/site_allowance_runs/${d.id}`, stats, hasIssues: false, changed: false };
    syncDualFieldInPlace(next, 'dailyRatePaise', 'dailyRate', ctx);
    syncDualFieldInPlace(next, 'generatedPaise', 'generatedAmount', ctx);
    syncDualFieldInPlace(next, 'approvedPaise', 'approvedAmount', ctx);
    markPrecisionIfClean(next, ctx);
    if (ctx.changed) queueWrite(d.ref, next, 'site_allowance_runs');
  }

  // 8. Claims + nested expenses + siteAllowance + revisions + audit_logs
  const claimsSnap = await db.collection(`companies/${companyId}/claims`).get();
  for (const d of claimsSnap.docs) {
    stats.docsExamined += 1;
    const raw = d.data();
    if (isLegacyC1ClaimDoc(raw)) {
      stats.docsSkippedLegacyC1 += 1;
      continue;
    }

    const next = clonePlain(raw);
    const ctx: SyncFieldContext = { docPath: `companies/${companyId}/claims/${d.id}`, stats, hasIssues: false, changed: false };
    syncDualFieldInPlace(next, 'totalClaimedPaise', 'totalClaimed', ctx);
    syncDualFieldInPlace(next, 'personalClaimedPaise', 'personalClaimed', ctx);
    syncDualFieldInPlace(next, 'advanceClaimedPaise', 'advanceClaimed', ctx);
    syncDualFieldInPlace(next, 'totalApprovedPaise', 'totalApproved', ctx);
    syncDualFieldInPlace(next, 'advanceApprovedPaise', 'advanceApproved', ctx);
    syncDualFieldInPlace(next, 'grossApprovedPaise', 'grossApproved', ctx);
    syncDualFieldInPlace(next, 'totalPaidPaise', 'totalPaid', ctx);
    syncDualFieldInPlace(next, 'outstandingPayablePaise', 'outstandingPayable', ctx);

    if (Array.isArray(next.visits)) {
      next.visits.forEach((v: any, vIdx: number) => {
        if (Array.isArray(v?.expenses)) {
          v.expenses.forEach((exp: any, eIdx: number) => {
            const eCtx: SyncFieldContext = { ...ctx, docPath: `${ctx.docPath}.visits[${vIdx}].expenses[${eIdx}]` };
            syncDualFieldInPlace(exp, 'claimedPaise', 'claimedAmount', eCtx);
            syncDualFieldInPlace(exp, 'approvedPaise', 'approvedAmount', eCtx);
            syncDualFieldInPlace(exp, 'ratePerKmPaise', 'ratePerKm', eCtx);
            syncDualFieldInPlace(exp, 'capLimitAppliedPaise', 'capLimitApplied', eCtx);
            syncDualFieldInPlace(exp, 'excessPaise', 'excessAmount', eCtx);
            ctx.hasIssues = ctx.hasIssues || eCtx.hasIssues;
            ctx.changed = ctx.changed || eCtx.changed;
          });
        }
      });
    }

    if (next.siteAllowance && typeof next.siteAllowance === 'object') {
      const sCtx: SyncFieldContext = { ...ctx, docPath: `${ctx.docPath}.siteAllowance` };
      syncDualFieldInPlace(next.siteAllowance, 'dailyRatePaise', 'dailyRate', sCtx);
      syncDualFieldInPlace(next.siteAllowance, 'generatedPaise', 'generatedAmount', sCtx);
      syncDualFieldInPlace(next.siteAllowance, 'approvedPaise', 'approvedAmount', sCtx);
      ctx.hasIssues = ctx.hasIssues || sCtx.hasIssues;
      ctx.changed = ctx.changed || sCtx.changed;
    }

    markPrecisionIfClean(next, ctx);
    if (ctx.changed) queueWrite(d.ref, next, 'claims');

    // Revisions subcollection
    const revSnap = await db.collection(`companies/${companyId}/claims/${d.id}/revisions`).get();
    for (const rd of revSnap.docs) {
      stats.docsExamined += 1;
      const rNext = clonePlain(rd.data());
      const rCtx: SyncFieldContext = { docPath: `${ctx.docPath}/revisions/${rd.id}`, stats, hasIssues: false, changed: false };
      if (rNext.snapshot && typeof rNext.snapshot === 'object') {
        syncDualFieldInPlace(rNext.snapshot, 'totalClaimedPaise', 'totalClaimed', rCtx);
        syncDualFieldInPlace(rNext.snapshot, 'totalApprovedPaise', 'totalApproved', rCtx);
        if (rNext.snapshot.siteAllowance && typeof rNext.snapshot.siteAllowance === 'object') {
          syncDualFieldInPlace(rNext.snapshot.siteAllowance, 'dailyRatePaise', 'dailyRate', rCtx);
          syncDualFieldInPlace(rNext.snapshot.siteAllowance, 'generatedPaise', 'generatedAmount', rCtx);
          syncDualFieldInPlace(rNext.snapshot.siteAllowance, 'approvedPaise', 'approvedAmount', rCtx);
        }
      }
      if (rNext.snapshot?.totalClaimedPaise !== undefined || rNext.snapshot?.totalClaimed !== undefined) {
        markPrecisionIfClean(rNext, rCtx);
      }
      if (rCtx.changed) queueWrite(rd.ref, rNext, 'claim_revisions');
    }

    // Audit logs subcollection
    const logSnap = await db.collection(`companies/${companyId}/claims/${d.id}/audit_logs`).get();
    for (const ld of logSnap.docs) {
      stats.docsExamined += 1;
      const lNext = clonePlain(ld.data());
      const lCtx: SyncFieldContext = { docPath: `${ctx.docPath}/audit_logs/${ld.id}`, stats, hasIssues: false, changed: false };
      syncDualFieldInPlace(lNext, 'amountPaise', 'amount', lCtx);
      syncDualFieldInPlace(lNext, 'totalClaimedPaise', 'totalClaimed', lCtx);
      syncDualFieldInPlace(lNext, 'totalApprovedPaise', 'totalApproved', lCtx);
      if (lCtx.changed) queueWrite(ld.ref, lNext, 'claim_audit_logs');
    }
  }

  if (!dryRun && pendingWrites.length > 0) {
    for (let i = 0; i < pendingWrites.length; i += safeBatchSize) {
      const batchIndex = Math.floor(i / safeBatchSize);
      if (failAtBatchIndex !== undefined && batchIndex === failAtBatchIndex) {
        throw new Error(`Simulated batch failure at batch index ${batchIndex}`);
      }
      const chunk = pendingWrites.slice(i, i + safeBatchSize);
      const batch = db.batch();
      chunk.forEach((w) => batch.set(w.ref, w.data));
      await batch.commit();
      stats.batchesCommitted += 1;
    }
  }

  void tryParseRupeesToPaise;
  return stats;
}
