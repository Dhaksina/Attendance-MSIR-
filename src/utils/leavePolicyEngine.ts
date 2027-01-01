import {
  LeaveAllocationFrequency,
  LeaveAllocationTreatment,
  LeaveCategoryEntitlementBalance,
  LeaveCategoryPolicyConfig,
  LeaveCreditFrequency,
  LeaveLedgerEntry,
  LeavePolicyConfig,
  LeaveYearType,
} from '../types';
import { normalizeToIsoDateString, parseIsoDateParts } from './dateUtils';

export interface LeaveCycleBounds {
  leaveYearKey: string;
  leaveYearStart: string;
  leaveYearEnd: string;
  cycleKey: string;
  periodStartDate: string;
  periodEndDate: string;
  totalMonthsInPeriod: number;
}

export interface ProbationDatesResult {
  probationEndDate: string;
  firstEligibleDate: string;
}

function formatYmd(year: number, month1: number, day: number): string {
  return `${year}-${String(month1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function daysInMonthUtc(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

function addDaysIso(iso: string, deltaDays: number): string {
  const parts = parseIsoDateParts(iso);
  if (!parts) return '';
  const dt = new Date(Date.UTC(parts.year, parts.month0, parts.day + deltaDays));
  return formatYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function addCalendarMonthsMinusOneDay(iso: string, months: number): string {
  const parts = parseIsoDateParts(iso);
  if (!parts || months <= 0) return '';
  const targetMonthIndex = parts.month0 + months;
  const targetYear = parts.year + Math.floor(targetMonthIndex / 12);
  const targetMonth0 = ((targetMonthIndex % 12) + 12) % 12;
  const maxDay = daysInMonthUtc(targetYear, targetMonth0 + 1);
  const clampedDay = Math.min(parts.day, maxDay);
  const anniversary = new Date(Date.UTC(targetYear, targetMonth0, clampedDay));
  anniversary.setUTCDate(anniversary.getUTCDate() - 1);
  return formatYmd(
    anniversary.getUTCFullYear(),
    anniversary.getUTCMonth() + 1,
    anniversary.getUTCDate()
  );
}

/**
 * Nearest 0.5-day half-up rounding rule for probation & joining-date proration:
 * e.g. 2.45 -> 2.5, 2.65 -> 2.5, 2.75 -> 3.0, 1.333 -> 1.5, 0.667 -> 0.5
 */
export function roundHalfUpToNearestHalf(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 2) / 2;
}

/**
 * Computes unambiguous probation dates:
 * - probationEndDate: last calendar day of probation
 * - firstEligibleDate: calendar day immediately after probationEndDate
 */
export function computeProbationDates(
  joiningDate: string,
  durationMonths: number
): ProbationDatesResult | null {
  const normJoin = normalizeToIsoDateString(joiningDate);
  if (!normJoin) return null;
  if (!Number.isFinite(durationMonths) || durationMonths <= 0) {
    return { probationEndDate: normJoin, firstEligibleDate: normJoin };
  }
  const probationEndDate = addCalendarMonthsMinusOneDay(normJoin, durationMonths);
  const firstEligibleDate = addDaysIso(probationEndDate, 1);
  return { probationEndDate, firstEligibleDate };
}

export function resolveLeaveYearStart(
  leaveYearType: LeaveYearType,
  customStartMonth = 1,
  customStartDay = 1
): { startMonth: number; startDay: number } {
  if (leaveYearType === 'jan_dec') return { startMonth: 1, startDay: 1 };
  if (leaveYearType === 'apr_mar') return { startMonth: 4, startDay: 1 };
  return {
    startMonth: Math.min(12, Math.max(1, Math.trunc(customStartMonth))),
    startDay: Math.min(28, Math.max(1, Math.trunc(customStartDay))),
  };
}

export function computeLeaveYearBounds(
  leaveYearType: LeaveYearType,
  startMonth: number,
  startDay: number,
  referenceDate: string
): { leaveYearKey: string; leaveYearStart: string; leaveYearEnd: string; startYear: number } {
  const normRef = normalizeToIsoDateString(referenceDate);
  const parts = parseIsoDateParts(normRef);
  if (!parts) {
    throw new Error(`Invalid referenceDate: ${referenceDate}`);
  }
  const resolved = resolveLeaveYearStart(leaveYearType, startMonth, startDay);
  const candidateThisYear = formatYmd(parts.year, resolved.startMonth, resolved.startDay);
  const startYear = normRef >= candidateThisYear ? parts.year : parts.year - 1;
  const leaveYearStart = formatYmd(startYear, resolved.startMonth, resolved.startDay);
  const nextYearStart = formatYmd(startYear + 1, resolved.startMonth, resolved.startDay);
  const leaveYearEnd = addDaysIso(nextYearStart, -1);
  const leaveYearKey =
    resolved.startMonth === 1 && resolved.startDay === 1
      ? `CY${startYear}`
      : `FY${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
  return { leaveYearKey, leaveYearStart, leaveYearEnd, startYear };
}

function getMonthsPerCycle(frequency: LeaveCreditFrequency): number {
  switch (frequency) {
    case 'monthly':
      return 1;
    case 'quarterly':
      return 3;
    case 'half_yearly':
      return 6;
    case 'yearly':
    case 'manual':
    default:
      return 12;
  }
}

export function getCycleBoundsForDate(params: {
  leaveYearType: LeaveYearType;
  leaveYearStartMonth?: number;
  leaveYearStartDay?: number;
  creditFrequency: LeaveCreditFrequency;
  referenceDate: string;
}): LeaveCycleBounds {
  const {
    leaveYearType,
    leaveYearStartMonth = 1,
    leaveYearStartDay = 1,
    creditFrequency,
    referenceDate,
  } = params;
  const ly = computeLeaveYearBounds(
    leaveYearType,
    leaveYearStartMonth,
    leaveYearStartDay,
    referenceDate
  );
  const lyStartParts = parseIsoDateParts(ly.leaveYearStart)!;
  const monthsPerCycle = getMonthsPerCycle(creditFrequency);
  const totalCycles = Math.floor(12 / monthsPerCycle);
  const normRef = normalizeToIsoDateString(referenceDate);

  for (let idx = 0; idx < totalCycles; idx++) {
    const mStartIndex = lyStartParts.month0 + idx * monthsPerCycle;
    const yStart = lyStartParts.year + Math.floor(mStartIndex / 12);
    const mStart0 = ((mStartIndex % 12) + 12) % 12;
    const periodStartDate = formatYmd(yStart, mStart0 + 1, lyStartParts.day);

    const mNextIndex = mStartIndex + monthsPerCycle;
    const yNext = lyStartParts.year + Math.floor(mNextIndex / 12);
    const mNext0 = ((mNextIndex % 12) + 12) % 12;
    const nextStart = formatYmd(yNext, mNext0 + 1, lyStartParts.day);
    const periodEndDate = addDaysIso(nextStart, -1);

    if (normRef >= periodStartDate && normRef <= periodEndDate) {
      const suffix =
        creditFrequency === 'monthly'
          ? `M${String(idx + 1).padStart(2, '0')}`
          : creditFrequency === 'quarterly'
            ? `Q${idx + 1}`
            : creditFrequency === 'half_yearly'
              ? `H${idx + 1}`
              : 'Y1';
      return {
        leaveYearKey: ly.leaveYearKey,
        leaveYearStart: ly.leaveYearStart,
        leaveYearEnd: ly.leaveYearEnd,
        cycleKey: `${ly.leaveYearKey}-${suffix}`,
        periodStartDate,
        periodEndDate,
        totalMonthsInPeriod: monthsPerCycle,
      };
    }
  }

  return {
    leaveYearKey: ly.leaveYearKey,
    leaveYearStart: ly.leaveYearStart,
    leaveYearEnd: ly.leaveYearEnd,
    cycleKey: `${ly.leaveYearKey}-Y1`,
    periodStartDate: ly.leaveYearStart,
    periodEndDate: ly.leaveYearEnd,
    totalMonthsInPeriod: 12,
  };
}

/**
 * Counts complete calendar months strictly after `monthOfEligibility` up to `periodEndDate`.
 */
function countCompleteMonthsAfterEligibilityMonth(
  firstEligibleDate: string,
  periodEndDate: string
): number {
  const eligParts = parseIsoDateParts(firstEligibleDate);
  const endParts = parseIsoDateParts(periodEndDate);
  if (!eligParts || !endParts) return 0;
  // First day of the month immediately following firstEligibleDate's month
  const nextMonthIndex = eligParts.year * 12 + eligParts.month0 + 1;
  const endMonthIndex = endParts.year * 12 + endParts.month0;
  if (endMonthIndex < nextMonthIndex) return 0;
  return endMonthIndex - nextMonthIndex + 1;
}

/**
 * Computes cycle entitlement using v2.4 firstEligibleDate semantics:
 * - With probation:
 *   1. firstEligibleDate <= periodStartDate -> full cycle entitlement
 *   2. periodStartDate < firstEligibleDate <= periodEndDate -> exclude month of firstEligibleDate,
 *      count complete calendar months after it, round half-up to nearest 0.5
 *   3. firstEligibleDate > periodEndDate -> 0
 * - Without probation (joining proration):
 *   1. joiningDate <= periodStartDate -> full cycle entitlement
 *   2. periodStartDate < joiningDate <= periodEndDate -> joining on day 1 counts that month;
 *      joining on day > 1 excludes joining month and counts remaining complete months; round half-up to nearest 0.5
 *   3. joiningDate > periodEndDate -> 0
 */
export function computeCycleProratedEntitlement(params: {
  periodEntitlement: number;
  periodStartDate: string;
  periodEndDate: string;
  totalMonthsInPeriod: number;
  joiningDate: string;
  applyProbation: boolean;
  probationDurationMonths: number;
  applyJoiningProration: boolean;
}): {
  entitlement: number;
  isProrated: boolean;
  eligibleMonths: number;
  probationEndDate: string | null;
  firstEligibleDate: string | null;
} {
  const {
    periodEntitlement,
    periodStartDate,
    periodEndDate,
    totalMonthsInPeriod,
    joiningDate,
    applyProbation,
    probationDurationMonths,
    applyJoiningProration,
  } = params;

  const normJoin = normalizeToIsoDateString(joiningDate);
  if (!normJoin || periodEntitlement <= 0 || totalMonthsInPeriod <= 0) {
    return {
      entitlement: 0,
      isProrated: false,
      eligibleMonths: 0,
      probationEndDate: null,
      firstEligibleDate: null,
    };
  }

  if (applyProbation && probationDurationMonths > 0) {
    const prob = computeProbationDates(normJoin, probationDurationMonths)!;
    if (prob.firstEligibleDate <= periodStartDate) {
      return {
        entitlement: periodEntitlement,
        isProrated: false,
        eligibleMonths: totalMonthsInPeriod,
        probationEndDate: prob.probationEndDate,
        firstEligibleDate: prob.firstEligibleDate,
      };
    }
    if (prob.firstEligibleDate > periodEndDate) {
      return {
        entitlement: 0,
        isProrated: true,
        eligibleMonths: 0,
        probationEndDate: prob.probationEndDate,
        firstEligibleDate: prob.firstEligibleDate,
      };
    }
    const eligibleMonths = countCompleteMonthsAfterEligibilityMonth(
      prob.firstEligibleDate,
      periodEndDate
    );
    const raw = (periodEntitlement * eligibleMonths) / totalMonthsInPeriod;
    return {
      entitlement: roundHalfUpToNearestHalf(raw),
      isProrated: true,
      eligibleMonths,
      probationEndDate: prob.probationEndDate,
      firstEligibleDate: prob.firstEligibleDate,
    };
  }

  // No probation: apply joining-date proration
  if (!applyJoiningProration || normJoin <= periodStartDate) {
    return {
      entitlement: periodEntitlement,
      isProrated: false,
      eligibleMonths: totalMonthsInPeriod,
      probationEndDate: null,
      firstEligibleDate: normJoin,
    };
  }
  if (normJoin > periodEndDate) {
    return {
      entitlement: 0,
      isProrated: true,
      eligibleMonths: 0,
      probationEndDate: null,
      firstEligibleDate: normJoin,
    };
  }

  const joinParts = parseIsoDateParts(normJoin)!;
  const endParts = parseIsoDateParts(periodEndDate)!;
  const startMonthIndex =
    joinParts.day === 1
      ? joinParts.year * 12 + joinParts.month0
      : joinParts.year * 12 + joinParts.month0 + 1;
  const endMonthIndex = endParts.year * 12 + endParts.month0;
  const eligibleMonths = Math.max(0, endMonthIndex - startMonthIndex + 1);
  const raw = (periodEntitlement * eligibleMonths) / totalMonthsInPeriod;
  return {
    entitlement: roundHalfUpToNearestHalf(raw),
    isProrated: true,
    eligibleMonths,
    probationEndDate: null,
    firstEligibleDate: normJoin,
  };
}

/**
 * Deterministic end-of-allocation-cycle split ensuring zero double allocation
 * across carry-forward, settlement proposal, and expiry.
 */
export function allocateUnusedLeaveDays(
  unusedEligibleDays: number,
  category: Pick<
    LeaveCategoryPolicyConfig,
    | 'carryForwardEnabled'
    | 'maxCarryForwardDays'
    | 'encashable'
    | 'excessExpires'
    | 'allocationPriority'
  >
): { carryForwardDays: number; settlementDays: number; expiredDays: number; remainingUnallocated: number } {
  let remaining = Math.max(0, Number(unusedEligibleDays.toFixed(4)));
  let carryForwardDays = 0;
  let settlementDays = 0;
  let expiredDays = 0;

  const priority: LeaveAllocationTreatment[] =
    Array.isArray(category.allocationPriority) && category.allocationPriority.length > 0
      ? category.allocationPriority
      : ['carry_forward', 'settlement', 'expiry'];

  const seen = new Set<LeaveAllocationTreatment>();
  for (const step of priority) {
    if (seen.has(step) || remaining <= 0) continue;
    seen.add(step);

    if (step === 'carry_forward' && category.carryForwardEnabled) {
      const cap = Math.max(0, Number(category.maxCarryForwardDays || 0));
      const cf = Math.min(remaining, cap);
      carryForwardDays = Number((carryForwardDays + cf).toFixed(4));
      remaining = Number((remaining - cf).toFixed(4));
    } else if (step === 'settlement' && category.encashable) {
      settlementDays = Number((settlementDays + remaining).toFixed(4));
      remaining = 0;
    } else if (step === 'expiry' && category.excessExpires) {
      expiredDays = Number((expiredDays + remaining).toFixed(4));
      remaining = 0;
    }
  }

  return {
    carryForwardDays,
    settlementDays,
    expiredDays,
    remainingUnallocated: remaining,
  };
}

/**
 * Authoritative signed-delta ledger reconciliation for a single (employeeId, categoryCode).
 * Formula: available = sum(tx.daysDelta) - pendingReserved - settlementReserved
 */
export function reconcileLeaveCategoryBalance(params: {
  categoryCode: string;
  categoryName: string;
  annualEntitlement: number;
  entries: LeaveLedgerEntry[];
}): LeaveCategoryEntitlementBalance {
  const { categoryCode, categoryName, annualEntitlement, entries } = params;
  let ledgerNetDays = 0;
  let creditedTotal = 0;
  let earnedToDate = 0;
  let advancedUnearned = 0;
  let used = 0;
  let pendingReserved = 0;
  let settlementReserved = 0;
  let allocationReserved = 0;
  let suspended = 0;
  let carriedForwardIn = 0;
  let carriedForwardOut = 0;
  let expired = 0;
  let settledDays = 0;
  let lopDays = 0;
  const creditedCycles: Record<string, boolean> = {};

  for (const tx of entries) {
    if (tx.categoryCode !== categoryCode) continue;
    const d = Number(tx.daysDelta || 0);
    ledgerNetDays += d;
    pendingReserved += Number(tx.reservedDelta || 0);
    settlementReserved += Number(tx.settlementReservedDelta || 0);
    allocationReserved += Number(tx.allocationReservedDelta || 0);
    lopDays += Number(tx.lopDelta || 0);
    earnedToDate += Number(tx.earnedDelta || 0);
    advancedUnearned += Number(tx.advancedDelta || 0);
    suspended += Number(tx.suspendedDelta || 0);

    switch (tx.txType) {
      case 'OPENING_BALANCE':
      case 'AUTO_CREDIT':
      case 'PROBATION_PRORATED_CREDIT':
      case 'JOINING_PRORATED_CREDIT':
        creditedTotal += d;
        if (tx.periodKey) creditedCycles[tx.periodKey] = true;
        break;
      case 'MANUAL_ADJUSTMENT_ADD':
      case 'MANUAL_ADJUSTMENT_DEDUCT':
        creditedTotal += d;
        break;
      case 'CARRY_FORWARD_IN':
        creditedTotal += d;
        carriedForwardIn += d;
        break;
      case 'CARRY_FORWARD_OUT':
        carriedForwardOut += Math.abs(d);
        break;
      case 'LEAVE_USAGE':
        used += Math.abs(d);
        break;
      case 'LEAVE_REVERSAL':
      case 'CANCELLATION_REVERSAL':
        if (d > 0) used -= d;
        break;
      case 'EXPIRY':
        expired += Math.abs(d);
        break;
      case 'APPROVED_SETTLEMENT':
        settledDays += Math.abs(d);
        break;
      case 'SETTLEMENT_REVERSAL':
        settledDays -= d;
        break;
      default:
        break;
    }
  }

  const available = Number(
    (ledgerNetDays - pendingReserved - settlementReserved - allocationReserved).toFixed(4)
  );
  return {
    categoryCode,
    categoryName,
    annualEntitlement,
    creditedTotal: Number(Math.max(0, creditedTotal).toFixed(4)),
    earnedToDate: Number(earnedToDate.toFixed(4)),
    advancedUnearned: Number(advancedUnearned.toFixed(4)),
    used: Number(Math.max(0, used).toFixed(4)),
    pendingReserved: Number(pendingReserved.toFixed(4)),
    settlementReserved: Number(settlementReserved.toFixed(4)),
    allocationReserved: Number(allocationReserved.toFixed(4)),
    suspended: Number(suspended.toFixed(4)),
    carriedForwardIn: Number(carriedForwardIn.toFixed(4)),
    carriedForwardOut: Number(carriedForwardOut.toFixed(4)),
    expired: Number(expired.toFixed(4)),
    settledDays: Number(Math.max(0, settledDays).toFixed(4)),
    available,
    lopDays: Number(lopDays.toFixed(4)),
    fractionalCarryRemainder: 0,
    creditedCycles,
  };
}

/**
 * Normalizes a category policy config, applying the v2.2+ default:
 * When both carryForwardEnabled and encashable are true and allocationFrequency is omitted,
 * default allocationFrequency to 'annual' without overriding any explicitly configured value.
 */
export function normalizeLeaveCategoryPolicyConfig(
  input: Partial<LeaveCategoryPolicyConfig> & { code: string; name: string }
): LeaveCategoryPolicyConfig {
  const carryForwardEnabled = Boolean(input.carryForwardEnabled);
  const encashable = Boolean(input.encashable);
  const allocationFrequency: LeaveAllocationFrequency =
    input.allocationFrequency ?? (carryForwardEnabled && encashable ? 'annual' : 'quarterly');

  return {
    code: input.code.trim().toUpperCase(),
    name: input.name.trim(),
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : true,
    isPaid: input.isPaid !== undefined ? Boolean(input.isPaid) : true,
    annualEntitlement: Math.max(0, Number(input.annualEntitlement ?? 0)),
    creditFrequency: input.creditFrequency ?? 'quarterly',
    creditTiming: input.creditTiming ?? 'cycle_start',
    allocationFrequency,
    applyProbation: input.applyProbation !== undefined ? Boolean(input.applyProbation) : true,
    applyJoiningProration:
      input.applyJoiningProration !== undefined ? Boolean(input.applyJoiningProration) : true,
    allowHalfDay: input.allowHalfDay !== undefined ? Boolean(input.allowHalfDay) : true,
    allowBackdated: input.allowBackdated !== undefined ? Boolean(input.allowBackdated) : true,
    requiresApproval: input.requiresApproval !== undefined ? Boolean(input.requiresApproval) : true,
    carryForwardEnabled,
    maxCarryForwardDays: Math.max(0, Number(input.maxCarryForwardDays ?? 0)),
    carryForwardExpiryDays:
      input.carryForwardExpiryDays !== undefined && input.carryForwardExpiryDays !== null
        ? Math.max(1, Number(input.carryForwardExpiryDays))
        : null,
    maxCarryForwardHops: Math.max(1, Math.trunc(Number(input.maxCarryForwardHops ?? 1))),
    excessExpires: input.excessExpires !== undefined ? Boolean(input.excessExpires) : !encashable,
    encashable,
    allocationPriority:
      Array.isArray(input.allocationPriority) && input.allocationPriority.length > 0
        ? input.allocationPriority
        : ['carry_forward', 'settlement', 'expiry'],
    maxBalance: input.maxBalance ?? null,
  };
}

export function validateLeavePolicyConfig(policy: LeavePolicyConfig): string[] {
  const errors: string[] = [];
  if (!policy.companyId) errors.push('companyId is required.');
  if (!parseIsoDateParts(policy.effectiveFrom)) {
    errors.push('effectiveFrom must be a valid YYYY-MM-DD date.');
  }
  const seenCodes = new Set<string>();
  for (const cat of policy.categories || []) {
    if (!cat.code) {
      errors.push('Leave category code is required.');
      continue;
    }
    if (seenCodes.has(cat.code)) {
      errors.push(`Duplicate leave category code: ${cat.code}.`);
    }
    seenCodes.add(cat.code);
    if (cat.annualEntitlement < 0) {
      errors.push(`${cat.code}: annualEntitlement cannot be negative.`);
    }
    if (cat.requiresApproval === false) {
      errors.push(`${cat.code}: requiresApproval must be true. All leave categories require human approval.`);
    }
    const prioSet = new Set(cat.allocationPriority || []);
    if (prioSet.size !== (cat.allocationPriority || []).length) {
      errors.push(`${cat.code}: allocationPriority must not contain duplicate treatments.`);
    }
  }
  return errors;
}

/**
 * Expands every calendar ISO date (YYYY-MM-DD) inclusively between fromDate and toDate.
 */
export function expandCalendarDatesBetween(fromDate: string, toDate: string): string[] {
  const start = parseIsoDateParts(fromDate);
  const end = parseIsoDateParts(toDate);
  if (!start || !end) return [];
  const startMs = Date.UTC(start.year, start.month - 1, start.day);
  const endMs = Date.UTC(end.year, end.month - 1, end.day);
  if (endMs < startMs) return [];
  const dates: string[] = [];
  for (let ms = startMs; ms <= endMs; ms += 86_400_000) {
    const d = new Date(ms);
    dates.push(
      `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
    );
  }
  return dates;
}

export interface LeaveDaysAndDatesResult {
  days: number;
  activeDates: string[];
  sandwichApplied: boolean;
}

/**
 * Single source of truth for calculating leave request days and active dates
 * across frontend apply/cancellation UIs and backend submit_leave/cancellation APIs.
 *
 * Confirmed sandwich rule: inclusive calendar-day counting whenever
 * sandwichLeaveEnabled === true, fromDate < toDate, not half-day/permission,
 * and at least one working day exists in the range (e.g. Fri–Mon = 4, Sat–Mon = 3).
 */
export function calculateLeaveDaysAndDates(params: {
  fromDate: string;
  toDate: string;
  isHalfDay?: boolean;
  isPermission?: boolean;
  sandwichLeaveEnabled?: boolean;
  workingDates: string[];
}): LeaveDaysAndDatesResult {
  const {
    fromDate,
    toDate,
    isHalfDay = false,
    isPermission = false,
    sandwichLeaveEnabled = false,
    workingDates,
  } = params;

  if (isPermission) {
    return {
      days: 0.25,
      activeDates: fromDate ? [fromDate] : [],
      sandwichApplied: false,
    };
  }

  if (!Array.isArray(workingDates) || workingDates.length === 0) {
    return {
      days: 0,
      activeDates: [],
      sandwichApplied: false,
    };
  }

  if (isHalfDay) {
    return {
      days: 0.5,
      activeDates: [fromDate],
      sandwichApplied: false,
    };
  }

  if (sandwichLeaveEnabled && fromDate && toDate && fromDate < toDate) {
    const calendarDates = expandCalendarDatesBetween(fromDate, toDate);
    if (calendarDates.length > 0) {
      return {
        days: calendarDates.length,
        activeDates: calendarDates,
        sandwichApplied: calendarDates.length > workingDates.length,
      };
    }
  }

  return {
    days: workingDates.length,
    activeDates: [...workingDates],
    sandwichApplied: false,
  };
}

export interface LeaveBalancePreviewResult {
  isQuotaTracked: boolean;
  categoryCode: string;
  categoryName: string;
  available: number;
  pendingReserved: number;
  afterApproval: number;
  isSufficient: boolean;
  unit: 'Days' | 'Slots';
  wasReservedOnSubmit: boolean;
}

/**
 * Shared single source of truth for Manager and Company Admin leave approval balance previews.
 * Never maps Unpaid/LOP or Maternity/Paternity to Casual Leave.
 */
export function resolveLeaveCategoryBalancePreview(params: {
  leaveType: string;
  category?: 'Leave' | 'Permission';
  categoryCode?: string;
  isPaid?: boolean;
  policyVersionId?: string;
  leaveYearKey?: string;
  days: number;
  status: string;
  empBalances: {
    casualLeave: { available: number };
    sickLeave: { available: number };
    earnedLeave: { available: number };
    permissionsRemaining: number;
    permissionsTotal: number;
    categories?: Record<string, { categoryName?: string; available?: number; pendingReserved?: number }>;
  };
  effectivePolicy?: LeavePolicyConfig | null;
  compOffAvailableCount?: number;
}): LeaveBalancePreviewResult {
  const {
    leaveType,
    category,
    categoryCode,
    isPaid,
    policyVersionId,
    leaveYearKey,
    days,
    status,
    empBalances,
    effectivePolicy,
    compOffAvailableCount = 0,
  } = params;

  const ltLower = String(leaveType || '').toLowerCase();
  const isPermission = category === 'Permission' || ltLower.includes('permission');
  if (isPermission) {
    const avail = Number(empBalances.permissionsRemaining ?? 0);
    return {
      isQuotaTracked: true,
      categoryCode: 'PERM',
      categoryName: 'Short Permission',
      available: avail,
      pendingReserved: 0,
      afterApproval: Math.max(0, avail - 1),
      isSufficient: avail >= 1,
      unit: 'Slots',
      wasReservedOnSubmit: false,
    };
  }

  if (ltLower.includes('comp')) {
    return {
      isQuotaTracked: true,
      categoryCode: 'COMP_OFF',
      categoryName: 'Compensatory Off',
      available: compOffAvailableCount,
      pendingReserved: 0,
      afterApproval: Math.max(0, compOffAvailableCount - days),
      isSufficient: compOffAvailableCount >= days,
      unit: 'Days',
      wasReservedOnSubmit: false,
    };
  }

  if (ltLower.includes('unpaid') || ltLower.includes('lop') || ltLower.includes('maternity') || ltLower.includes('paternity')) {
    return {
      isQuotaTracked: false,
      categoryCode: ltLower.includes('unpaid') || ltLower.includes('lop') ? 'LOP' : 'SPECIAL',
      categoryName: leaveType,
      available: 0,
      pendingReserved: 0,
      afterApproval: 0,
      isSufficient: true,
      unit: 'Days',
      wasReservedOnSubmit: false,
    };
  }

  const cleanedType = ltLower
    .replace(/\(\s*half\s*day\s*\)/gi, '')
    .replace(/^half\s*day\s*[-–:]?\s*/gi, '')
    .trim();

  const policyCats = Array.isArray(effectivePolicy?.categories) ? effectivePolicy!.categories : [];
  const matchedPolicyCat =
    (categoryCode
      ? policyCats.find((c) => c.code.toUpperCase() === categoryCode.toUpperCase())
      : undefined) ||
    policyCats.find(
      (c) => c.code.toLowerCase() === cleanedType || c.name.toLowerCase() === cleanedType
    ) ||
    (cleanedType.includes('sick')
      ? policyCats.find((c) => c.code.toUpperCase() === 'SL')
      : cleanedType.includes('earned')
        ? policyCats.find((c) => c.code.toUpperCase() === 'EL')
        : cleanedType.includes('casual') || cleanedType === 'half day leave' || cleanedType === 'half day'
          ? policyCats.find((c) => c.code.toUpperCase() === 'CL')
          : undefined);

  const effectiveIsPaid =
    typeof isPaid === 'boolean'
      ? isPaid
      : matchedPolicyCat
        ? matchedPolicyCat.isPaid
        : true;

  if (!effectiveIsPaid) {
    return {
      isQuotaTracked: false,
      categoryCode: matchedPolicyCat?.code || categoryCode || 'LOP',
      categoryName: matchedPolicyCat?.name || leaveType || 'Unpaid Leave',
      available: 0,
      pendingReserved: 0,
      afterApproval: 0,
      isSufficient: true,
      unit: 'Days',
      wasReservedOnSubmit: false,
    };
  }

  const resolvedCode = (
    categoryCode ||
    matchedPolicyCat?.code ||
    (cleanedType.includes('sick') ? 'SL' : cleanedType.includes('earned') ? 'EL' : 'CL')
  ).toUpperCase();

  const catBal = empBalances.categories?.[resolvedCode];
  const legacyBal =
    resolvedCode === 'SL'
      ? empBalances.sickLeave
      : resolvedCode === 'EL'
        ? empBalances.earnedLeave
        : resolvedCode === 'CL'
          ? empBalances.casualLeave
          : undefined;

  const available = Number(catBal?.available ?? legacyBal?.available ?? 0);
  const pendingReserved = Number(catBal?.pendingReserved ?? 0);
  // Note: unpaid leaves (isPaid === false or matchedPolicyCat.isPaid === false) returned early above.
  const wasReservedOnSubmit = Boolean(
    status === 'Pending' && categoryCode && policyVersionId && leaveYearKey
  );
  const effectiveUsable = available + (wasReservedOnSubmit ? Math.min(days, pendingReserved) : 0);

  return {
    isQuotaTracked: true,
    categoryCode: resolvedCode,
    categoryName: matchedPolicyCat?.name || catBal?.categoryName || resolvedCode,
    available,
    pendingReserved,
    afterApproval: wasReservedOnSubmit ? available : Math.max(0, available - days),
    isSufficient: effectiveUsable >= days,
    unit: 'Days',
    wasReservedOnSubmit,
  };
}
