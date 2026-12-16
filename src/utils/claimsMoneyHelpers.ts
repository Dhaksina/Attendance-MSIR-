import {
  ClaimPayment,
  CompanyClaimsSettings,
  ExpenseEntry,
  MonthlyClaim,
  SiteAdvance,
  SiteAllowanceLineItem,
  SiteAllowanceRun,
} from '../types/claims';
import {
  ExactMoneyInputOptions,
  fromPaise,
  inspectDualMoneyField,
  MAX_SINGLE_MONEY_PAISE,
  MoneyMismatchDiagnostic,
  sumPaise,
  toPaise,
  tryParseExactInputPaise,
} from './claimsCurrency';

export interface ClaimsMoneyWarningCollector {
  diagnostics: MoneyMismatchDiagnostic[];
  corruptErrors: string[];
}

export function createMoneyWarningCollector(): ClaimsMoneyWarningCollector {
  return { diagnostics: [], corruptErrors: [] };
}

/**
 * Safely reads an authoritative integer-paise field with dual-field inspection.
 * Never throws on corrupt records; instead logs diagnostic/corrupt details and returns 0.
 */
export function readClaimAmountPaise(
  record: Record<string, any> | null | undefined,
  paiseKey: string,
  rupeeKey: string,
  contextLabel?: string,
  collector?: ClaimsMoneyWarningCollector
): number {
  if (!record || typeof record !== 'object') return 0;
  const inspection = inspectDualMoneyField(record, paiseKey, rupeeKey, {
    contextLabel,
  });
  if (!inspection.ok) {
    collector?.corruptErrors.push(
      contextLabel ? `${contextLabel}: ${inspection.error}` : inspection.error
    );
    return 0;
  }
  if (inspection.status === 'mismatch' && inspection.mismatch) {
    collector?.diagnostics.push(inspection.mismatch);
  }
  return inspection.paise ?? 0;
}

/**
 * Safely reads an optional integer-paise field; returns undefined if both fields are absent.
 */
export function readOptionalClaimAmountPaise(
  record: Record<string, any> | null | undefined,
  paiseKey: string,
  rupeeKey: string,
  contextLabel?: string,
  collector?: ClaimsMoneyWarningCollector
): number | undefined {
  if (!record || typeof record !== 'object') return undefined;
  if (record[paiseKey] === undefined && record[rupeeKey] === undefined) {
    return undefined;
  }
  const inspection = inspectDualMoneyField(record, paiseKey, rupeeKey, {
    contextLabel,
  });
  if (!inspection.ok) {
    collector?.corruptErrors.push(
      contextLabel ? `${contextLabel}: ${inspection.error}` : inspection.error
    );
    return undefined;
  }
  if (inspection.status === 'mismatch' && inspection.mismatch) {
    collector?.diagnostics.push(inspection.mismatch);
  }
  return inspection.paise;
}

/**
 * Matches backend `isAdvanceFunded` classification in `api/claims/_shared.ts`.
 */
export function isAdvanceFundedExpense(exp: Pick<ExpenseEntry, 'paymentSource' | 'settledViaAdvanceId'>): boolean {
  return exp.paymentSource === 'advance' || Boolean(exp.settledViaAdvanceId);
}

export function getExpenseClaimedPaise(
  exp: ExpenseEntry,
  collector?: ClaimsMoneyWarningCollector,
  contextLabel?: string
): number {
  return readClaimAmountPaise(exp as Record<string, any>, 'claimedPaise', 'claimedAmount', contextLabel, collector);
}

export function getExpenseApprovedPaise(
  exp: ExpenseEntry,
  claimStatus?: string,
  collector?: ClaimsMoneyWarningCollector,
  contextLabel?: string
): number {
  const explicit = readOptionalClaimAmountPaise(
    exp as Record<string, any>,
    'approvedPaise',
    'approvedAmount',
    contextLabel,
    collector
  );
  if (explicit !== undefined) return explicit;
  const approvedStatuses = new Set([
    'Manager Approved',
    'Approved',
    'Partially Approved',
    'Awaiting Payment',
    'Partially Paid',
    'Paid',
  ]);
  if (claimStatus && approvedStatuses.has(claimStatus)) {
    return getExpenseClaimedPaise(exp, collector, contextLabel);
  }
  return 0;
}

export function getSiteAllowancePaise(
  sa: SiteAllowanceLineItem | null | undefined,
  collector?: ClaimsMoneyWarningCollector,
  contextLabel?: string
): {
  dailyRatePaise: number;
  generatedPaise: number;
  approvedPaise: number;
  isActive: boolean;
} {
  if (!sa) {
    return { dailyRatePaise: 0, generatedPaise: 0, approvedPaise: 0, isActive: false };
  }
  const rec = sa as Record<string, any>;
  const isActive = sa.status !== 'Rejected';
  const dailyRatePaise = readClaimAmountPaise(rec, 'dailyRatePaise', 'dailyRate', contextLabel, collector);
  const generatedPaise = readClaimAmountPaise(rec, 'generatedPaise', 'generatedAmount', contextLabel, collector);
  const approvedOptPaise = readOptionalClaimAmountPaise(
    rec,
    'approvedPaise',
    'approvedAmount',
    contextLabel,
    collector
  );
  return {
    dailyRatePaise,
    generatedPaise,
    approvedPaise: isActive ? approvedOptPaise ?? generatedPaise : 0,
    isActive,
  };
}

export function getClaimTotalsPaise(
  claim: MonthlyClaim,
  collector?: ClaimsMoneyWarningCollector
): {
  totalClaimedPaise: number;
  personalClaimedPaise: number;
  advanceClaimedPaise: number;
  totalApprovedPaise: number;
  advanceApprovedPaise: number;
  grossApprovedPaise: number;
  totalPaidPaise: number;
  outstandingPayablePaise: number;
} {
  const rec = claim as Record<string, any>;
  const ctx = `claim:${claim.id || claim.claimMonthKey}`;
  const totalClaimedPaise = readClaimAmountPaise(rec, 'totalClaimedPaise', 'totalClaimed', ctx, collector);
  const personalClaimedPaise = readClaimAmountPaise(rec, 'personalClaimedPaise', 'personalClaimed', ctx, collector);
  const advanceClaimedPaise = readClaimAmountPaise(rec, 'advanceClaimedPaise', 'advanceClaimed', ctx, collector);
  const totalApprovedPaise = readClaimAmountPaise(rec, 'totalApprovedPaise', 'totalApproved', ctx, collector);
  const advanceApprovedPaise = readOptionalClaimAmountPaise(rec, 'advanceApprovedPaise', 'advanceApproved', ctx, collector) ?? 0;
  const grossApprovedExplicit = readOptionalClaimAmountPaise(rec, 'grossApprovedPaise', 'grossApproved', ctx, collector);
  const grossApprovedPaise =
    grossApprovedExplicit !== undefined
      ? grossApprovedExplicit
      : sumPaise([totalApprovedPaise, advanceApprovedPaise]);
  const totalPaidPaise = readClaimAmountPaise(rec, 'totalPaidPaise', 'totalPaid', ctx, collector);
  const outstandingPayablePaise = readClaimAmountPaise(
    rec,
    'outstandingPayablePaise',
    'outstandingPayable',
    ctx,
    collector
  );

  return {
    totalClaimedPaise,
    personalClaimedPaise,
    advanceClaimedPaise,
    totalApprovedPaise,
    advanceApprovedPaise,
    grossApprovedPaise,
    totalPaidPaise,
    outstandingPayablePaise,
  };
}

export function getAdvanceTotalsPaise(
  adv: SiteAdvance,
  collector?: ClaimsMoneyWarningCollector
): {
  issuedPaise: number;
  expensesAdjustedPaise: number;
  cashReturnedPaise: number;
  excessReimbursedPaise: number;
  shortfallDuePaise: number;
  outstandingPaise: number;
} {
  const rec = adv as Record<string, any>;
  const ctx = `advance:${adv.id}`;
  return {
    issuedPaise: readClaimAmountPaise(rec, 'issuedPaise', 'issuedAmount', ctx, collector),
    expensesAdjustedPaise: readClaimAmountPaise(rec, 'expensesAdjustedPaise', 'expensesAdjustedAmount', ctx, collector),
    cashReturnedPaise: readClaimAmountPaise(rec, 'cashReturnedPaise', 'cashReturnedAmount', ctx, collector),
    excessReimbursedPaise: readClaimAmountPaise(rec, 'excessReimbursedPaise', 'excessReimbursedAmount', ctx, collector),
    shortfallDuePaise: readClaimAmountPaise(rec, 'shortfallDuePaise', 'shortfallDueAmount', ctx, collector),
    outstandingPaise: readClaimAmountPaise(rec, 'outstandingPaise', 'outstandingBalance', ctx, collector),
  };
}

export function getPaymentAmountPaise(
  pay: ClaimPayment,
  collector?: ClaimsMoneyWarningCollector
): number {
  return readClaimAmountPaise(
    pay as Record<string, any>,
    'amountPaidPaise',
    'amountPaid',
    `payment:${pay.id}`,
    collector
  );
}

export function getSiteAllowanceRunPaise(
  run: SiteAllowanceRun,
  collector?: ClaimsMoneyWarningCollector
): {
  dailyRatePaise: number;
  generatedPaise: number;
  approvedPaise: number;
} {
  const rec = run as Record<string, any>;
  const ctx = `siteAllowanceRun:${run.id}`;
  return {
    dailyRatePaise: readClaimAmountPaise(rec, 'dailyRatePaise', 'dailyRate', ctx, collector),
    generatedPaise: readClaimAmountPaise(rec, 'generatedPaise', 'generatedAmount', ctx, collector),
    approvedPaise: readClaimAmountPaise(rec, 'approvedPaise', 'approvedAmount', ctx, collector),
  };
}

export function getClaimsSettingsPaise(
  settings: CompanyClaimsSettings,
  collector?: ClaimsMoneyWarningCollector
): {
  ownBikeRatePerKmPaise: number;
  mealReceiptRequiredAbovePaise: number;
} {
  const rec = settings as Record<string, any>;
  const ctx = `claimsSettings:${settings.companyId}`;
  return {
    ownBikeRatePerKmPaise: readClaimAmountPaise(rec, 'ownBikeRatePerKmPaise', 'ownBikeRatePerKm', ctx, collector),
    mealReceiptRequiredAbovePaise: readClaimAmountPaise(
      rec,
      'mealReceiptRequiredAbovePaise',
      'mealReceiptRequiredAbove',
      ctx,
      collector
    ),
  };
}

/**
 * Synchronizes all monetary `*Paise` fields on CompanyClaimsSettings from the edited rupee fields
 * so stale `*Paise` values from Firestore cannot override admin edits.
 */
export function syncClaimsSettingsMoneyFields(settings: CompanyClaimsSettings): CompanyClaimsSettings {
  const ownBikeRatePerKmPaise = toPaise(settings.ownBikeRatePerKm);
  const mealReceiptRequiredAbovePaise = toPaise(settings.mealReceiptRequiredAbove);

  const categories = settings.categories.map((cat) => {
    const localCapPaise =
      cat.localCap !== null && cat.localCap !== undefined ? toPaise(cat.localCap) : null;
    const outstationCapPaise =
      cat.outstationCap !== null && cat.outstationCap !== undefined ? toPaise(cat.outstationCap) : null;
    return {
      ...cat,
      localCap: localCapPaise !== null ? fromPaise(localCapPaise) : null,
      localCapPaise,
      outstationCap: outstationCapPaise !== null ? fromPaise(outstationCapPaise) : null,
      outstationCapPaise,
    };
  });

  const designationCaps = settings.designationCaps.map((d) => {
    const mealLocalDailyCapPaise = toPaise(d.mealLocalDailyCap);
    const mealOutstationDailyCapPaise = toPaise(d.mealOutstationDailyCap);
    const lodgeLocalDailyCapPaise = toPaise(d.lodgeLocalDailyCap);
    const lodgeOutstationDailyCapPaise = toPaise(d.lodgeOutstationDailyCap);
    return {
      ...d,
      mealLocalDailyCap: fromPaise(mealLocalDailyCapPaise),
      mealLocalDailyCapPaise,
      mealOutstationDailyCap: fromPaise(mealOutstationDailyCapPaise),
      mealOutstationDailyCapPaise,
      lodgeLocalDailyCap: fromPaise(lodgeLocalDailyCapPaise),
      lodgeLocalDailyCapPaise,
      lodgeOutstationDailyCap: fromPaise(lodgeOutstationDailyCapPaise),
      lodgeOutstationDailyCapPaise,
    };
  });

  const employeeSiteAllowance: CompanyClaimsSettings['employeeSiteAllowance'] = {};
  Object.entries(settings.employeeSiteAllowance || {}).forEach(([empId, cfg]) => {
    const dailyRatePaise = toPaise(cfg.dailyRate);
    employeeSiteAllowance[empId] = {
      ...cfg,
      dailyRate: fromPaise(dailyRatePaise),
      dailyRatePaise,
    };
  });

  return {
    ...settings,
    ownBikeRatePerKm: fromPaise(ownBikeRatePerKmPaise),
    ownBikeRatePerKmPaise,
    mealReceiptRequiredAbove: fromPaise(mealReceiptRequiredAbovePaise),
    mealReceiptRequiredAbovePaise,
    categories,
    designationCaps,
    employeeSiteAllowance,
  };
}

/**
 * Parses a UI rupee input string strictly (at most 2 decimal places, non-negative, within safe bounds).
 */
export function parseExactRupeeInputToPaise(
  rawValue: string | number,
  options: ExactMoneyInputOptions = {}
): { ok: true; paise: number; rupees: number } | { ok: false; error: string } {
  const parsed = tryParseExactInputPaise(rawValue, {
    maxPaise: MAX_SINGLE_MONEY_PAISE,
    ...options,
  });
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }
  return {
    ok: true,
    paise: parsed.paise,
    rupees: fromPaise(parsed.paise),
  };
}

export function generateClientIdempotencyKey(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${rand}`;
}

/**
 * Scans loaded claims records for dual-field mismatches or corrupt paise values without mutating data.
 */
export function inspectClaimsDataIntegrity(params: {
  settings: CompanyClaimsSettings;
  claims: MonthlyClaim[];
  advances: SiteAdvance[];
  payments: ClaimPayment[];
  siteAllowanceRuns: SiteAllowanceRun[];
}): string[] {
  const collector = createMoneyWarningCollector();
  getClaimsSettingsPaise(params.settings, collector);
  params.claims.forEach((c) => {
    getClaimTotalsPaise(c, collector);
    if (c.siteAllowance) {
      getSiteAllowancePaise(c.siteAllowance, collector, `claim:${c.id}:siteAllowance`);
    }
    (c.visits || []).forEach((v) =>
      (v.expenses || []).forEach((e) => {
        getExpenseClaimedPaise(e, collector, `claim:${c.id}:expense:${e.id}`);
        if (e.approvedPaise !== undefined || e.approvedAmount !== undefined) {
          getExpenseApprovedPaise(e, c.status, collector, `claim:${c.id}:expense:${e.id}`);
        }
      })
    );
  });
  params.advances.forEach((a) => getAdvanceTotalsPaise(a, collector));
  params.payments.forEach((p) => getPaymentAmountPaise(p, collector));
  params.siteAllowanceRuns.forEach((r) => getSiteAllowanceRunPaise(r, collector));

  const warnings: string[] = [];
  const seen = new Set<string>();
  collector.diagnostics.forEach((d) => {
    const msg = `${d.contextLabel ? `[${d.contextLabel}] ` : ''}${d.paiseKey} (${fromPaise(d.paiseValue).toFixed(2)}) differs from legacy ${d.legacyKey} (${String(d.legacyRupeeValue)}); displaying authoritative paise value.`;
    if (!seen.has(msg)) {
      seen.add(msg);
      warnings.push(msg);
    }
  });
  collector.corruptErrors.forEach((err) => {
    const msg = `Corrupt monetary field detected (${err}); safely defaulted to ₹0.00.`;
    if (!seen.has(msg)) {
      seen.add(msg);
      warnings.push(msg);
    }
  });
  return warnings;
}
