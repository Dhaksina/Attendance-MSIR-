import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldPath } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  getCompanyNowParts,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import { verifyCronAuthorization } from '../_lib/cronAuth.js';
import {
  dispatchNotificationSafely,
  resolveCompanyAdminRecipients,
  resolveSuperAdminRecipients,
  retryFailedNotifications,
} from '../_lib/notificationService.js';
import {
  EmployeeDirectoryItem,
  LeaveCategoryPolicyConfig,
  LeaveCreditRunRecord,
  LeaveLedgerEntry,
  LeaveLedgerTxType,
  LeavePolicyConfig,
  LeavePolicyVersionSnapshot,
} from '../../src/types/index.js';
import {
  computeCycleProratedEntitlement,
  getCycleBoundsForDate,
  roundHalfUpToNearestHalf,
} from '../../src/utils/leavePolicyEngine.js';
import { normalizeToIsoDateString } from '../../src/utils/dateUtils.js';
import {
  acquireCompanyLeaveLock,
  appendLeaveLedgerEntryInTx,
  getCompanyLeaveLockRef,
  releaseCompanyLeaveLock,
  renewCompanyLeaveLock,
  verifyCompanyLeaveLockOwner,
} from './_leaveFoundation.js';
import { resolveTenantAuthoritativeTimezone } from './_attendanceFoundation.js';

export const LEAVE_CREDIT_ENGINE_CONFIG = {
  EMPLOYEE_BATCH_SIZE: 50,
  MAX_EXECUTION_MS: 25_000,
  CRON_COMPANY_PAGE_SIZE: 25,
  CRON_MAX_EXECUTION_MS: 25_000,
  LOCK_TTL_MS: 60_000,
  MAX_CYCLE_LOOKBACK: 24,
} as const;

export interface EvaluatedEmployeeCategoryCredit {
  employeeId: string;
  categoryCode: string;
  categoryName: string;
  cycleKey: string;
  leaveYearKey: string;
  periodStartDate: string;
  periodEndDate: string;
  txId: string;
  txType: LeaveLedgerTxType;
  days: number;
  isProrated: boolean;
  eligibleMonths: number;
  probationEndDate: string | null;
  firstEligibleDate: string | null;
  policyVersionId: string;
  annualEntitlement: number;
  reason: string;
}

export interface LeaveCreditCompanyRunResult {
  runId: string;
  companyId: string;
  runType: LeaveCreditRunRecord['runType'];
  cycleKey: string;
  targetDate: string;
  status: LeaveCreditRunRecord['status'] | 'skipped_no_policy' | 'skipped_not_effective' | 'locked';
  policyVersionId?: string;
  processedCount: number;
  creditedCount: number;
  skippedCount: number;
  duplicateSkippedCount: number;
  failedEmployeeIds: string[];
  cursorEmpId: string | null;
  cycleCursorDate?: string | null;
  hasMoreCycles?: boolean;
  hasMore: boolean;
  fencedByNewerExecution?: boolean;
}

function getCyclesPerYear(freq: LeaveCategoryPolicyConfig['creditFrequency']): number {
  switch (freq) {
    case 'monthly':
      return 12;
    case 'quarterly':
      return 4;
    case 'half_yearly':
      return 2;
    case 'yearly':
    case 'manual':
    default:
      return 1;
  }
}

/**
 * Pure evaluator for a single (employee, category, targetDate) against a resolved LeavePolicyConfig.
 * Determines whether the employee is due for a scheduled or catch-up credit on targetDate,
 * applying v2.4 probation date semantics, joining proration, creditTiming, and half-day rounding.
 */
export function evaluateCategoryCreditForEmployee(params: {
  policy: LeavePolicyConfig;
  category: LeaveCategoryPolicyConfig;
  employee: Pick<EmployeeDirectoryItem, 'employeeId' | 'joiningDate' | 'relievingDate' | 'status'>;
  targetDate: string;
}): { eligible: true; credit: EvaluatedEmployeeCategoryCredit } | { eligible: false; skipReason: string } {
  const { policy, category, employee, targetDate } = params;
  const normTarget = normalizeToIsoDateString(targetDate);
  if (!normTarget) {
    return { eligible: false, skipReason: 'invalid_target_date' };
  }

  if (!category.enabled || category.annualEntitlement <= 0 || category.creditFrequency === 'manual') {
    return { eligible: false, skipReason: 'category_disabled_or_manual' };
  }

  if (!policy.effectiveFrom || normTarget < normalizeToIsoDateString(policy.effectiveFrom)) {
    return { eligible: false, skipReason: 'before_policy_effective_date' };
  }

  if (employee.status === 'Inactive') {
    return { eligible: false, skipReason: 'employee_inactive' };
  }

  const normJoin = normalizeToIsoDateString(employee.joiningDate || '');
  if (!normJoin) {
    return { eligible: false, skipReason: 'missing_joining_date' };
  }
  if (normJoin > normTarget) {
    return { eligible: false, skipReason: 'not_yet_joined' };
  }

  const normRelieving = employee.relievingDate ? normalizeToIsoDateString(employee.relievingDate) : '';
  if (normRelieving && normRelieving < normTarget) {
    return { eligible: false, skipReason: 'employee_relieved' };
  }

  const cycle = getCycleBoundsForDate({
    leaveYearType: policy.leaveYearType,
    leaveYearStartMonth: policy.leaveYearStartMonth,
    leaveYearStartDay: policy.leaveYearStartDay,
    creditFrequency: category.creditFrequency,
    referenceDate: normTarget,
  });

  // Respect creditTiming: 'cycle_start' is due from periodStartDate; 'cycle_end' is due from periodEndDate
  if (category.creditTiming === 'cycle_end' && normTarget < cycle.periodEndDate) {
    return { eligible: false, skipReason: 'waiting_for_cycle_end' };
  }
  if (category.creditTiming === 'cycle_start' && normTarget < cycle.periodStartDate) {
    return { eligible: false, skipReason: 'before_cycle_start' };
  }

  const cyclesPerYear = getCyclesPerYear(category.creditFrequency);
  const rawPeriodEntitlement = Number((category.annualEntitlement / cyclesPerYear).toFixed(6));
  const applyProbation =
    Boolean(policy.probationPolicy?.enabled) &&
    Boolean(policy.probationPolicy?.blockPaidLeaveDuringProbation) &&
    Boolean(category.applyProbation) &&
    Number(policy.probationPolicy?.durationMonths || 0) > 0;

  const proration = computeCycleProratedEntitlement({
    periodEntitlement: rawPeriodEntitlement,
    periodStartDate: cycle.periodStartDate,
    periodEndDate: cycle.periodEndDate,
    totalMonthsInPeriod: cycle.totalMonthsInPeriod,
    joiningDate: normJoin,
    applyProbation,
    probationDurationMonths: Number(policy.probationPolicy?.durationMonths || 0),
    applyJoiningProration: Boolean(category.applyJoiningProration),
  });

  // Employees still in probation on normTarget (firstEligibleDate > normTarget) receive 0 paid leave until catch-up on firstEligibleDate
  if (applyProbation && proration.firstEligibleDate && normTarget < proration.firstEligibleDate) {
    return { eligible: false, skipReason: 'in_probation_until_' + proration.firstEligibleDate };
  }

  const finalDays = roundHalfUpToNearestHalf(proration.entitlement);
  if (finalDays <= 0) {
    return { eligible: false, skipReason: 'zero_entitlement' };
  }

  const txType: LeaveLedgerTxType = !proration.isProrated
    ? 'AUTO_CREDIT'
    : applyProbation && proration.firstEligibleDate && proration.firstEligibleDate > cycle.periodStartDate
      ? 'PROBATION_PRORATED_CREDIT'
      : 'JOINING_PRORATED_CREDIT';

  const txId = `CREDIT_${cycle.cycleKey}_${employee.employeeId}_${category.code}`;
  const reason =
    txType === 'AUTO_CREDIT'
      ? `Scheduled ${category.creditFrequency} credit for ${cycle.cycleKey}`
      : txType === 'PROBATION_PRORATED_CREDIT'
        ? `Probation catch-up prorated credit for ${cycle.cycleKey} (eligible ${proration.firstEligibleDate})`
        : `Joining prorated credit for ${cycle.cycleKey} (joined ${normJoin})`;

  return {
    eligible: true,
    credit: {
      employeeId: employee.employeeId,
      categoryCode: category.code,
      categoryName: category.name,
      cycleKey: cycle.cycleKey,
      leaveYearKey: cycle.leaveYearKey,
      periodStartDate: cycle.periodStartDate,
      periodEndDate: cycle.periodEndDate,
      txId,
      txType,
      days: finalDays,
      isProrated: proration.isProrated,
      eligibleMonths: proration.eligibleMonths,
      probationEndDate: proration.probationEndDate,
      firstEligibleDate: proration.firstEligibleDate,
      policyVersionId: policy.activeVersionId,
      annualEntitlement: category.annualEntitlement,
      reason,
    },
  };
}

function addDaysIso(isoDate: string, deltaDays: number): string {
  const norm = normalizeToIsoDateString(isoDate);
  if (!norm) return '';
  const [y, m, d] = norm.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate()
  ).padStart(2, '0')}`;
}

export function pickEffectivePolicyForDate(
  versions: LeavePolicyVersionSnapshot[],
  activePolicy: LeavePolicyConfig | null,
  targetDate: string
): LeavePolicyConfig | null {
  const normTarget = normalizeToIsoDateString(targetDate);
  if (!normTarget) return null;

  const matching = versions
    .filter((v) => v?.policy && normalizeToIsoDateString(v.effectiveFrom) <= normTarget)
    .sort((a, b) => {
      const effCmp = normalizeToIsoDateString(b.effectiveFrom).localeCompare(
        normalizeToIsoDateString(a.effectiveFrom)
      );
      if (effCmp !== 0) return effCmp;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });

  if (matching.length > 0) {
    return matching[0].policy;
  }
  if (activePolicy?.effectiveFrom && normalizeToIsoDateString(activePolicy.effectiveFrom) <= normTarget) {
    return activePolicy;
  }
  return null;
}

/**
 * Enumerates all historical and current cycles from earliestEffectiveFrom through targetDate
 * for each unique creditFrequency, respecting each cycle's effective policy version.
 */
function buildEligibleCycleEvaluations(params: {
  versions: LeavePolicyVersionSnapshot[];
  activePolicy: LeavePolicyConfig | null;
  targetDate: string;
  cycleStartCursorDate?: string | null;
}): {
  evaluations: Array<{ policy: LeavePolicyConfig; category: LeaveCategoryPolicyConfig; evalDate: string }>;
  hasMoreCycles: boolean;
  nextCycleCursorDate: string | null;
} {
  const { versions, activePolicy, targetDate, cycleStartCursorDate } = params;
  const effectiveDates: string[] = [];
  for (const v of versions) {
    const eff = normalizeToIsoDateString(v?.effectiveFrom || '');
    if (eff) effectiveDates.push(eff);
  }
  if (activePolicy?.effectiveFrom) {
    const eff = normalizeToIsoDateString(activePolicy.effectiveFrom);
    if (eff) effectiveDates.push(eff);
  }
  effectiveDates.sort();
  const earliestEffective = effectiveDates[0] || '';
  if (!earliestEffective || earliestEffective > targetDate) {
    return { evaluations: [], hasMoreCycles: false, nextCycleCursorDate: null };
  }

  const startFrom =
    cycleStartCursorDate && normalizeToIsoDateString(cycleStartCursorDate) > earliestEffective
      ? normalizeToIsoDateString(cycleStartCursorDate)
      : earliestEffective;

  const allPolicies: LeavePolicyConfig[] = [
    ...versions.map((v) => v.policy).filter(Boolean),
    ...(activePolicy ? [activePolicy] : []),
  ];
  const frequencies = new Set<LeaveCategoryPolicyConfig['creditFrequency']>();
  for (const p of allPolicies) {
    for (const c of p.categories || []) {
      if (c.enabled && c.annualEntitlement > 0 && c.creditFrequency !== 'manual') {
        frequencies.add(c.creditFrequency);
      }
    }
  }

  const out: Array<{ policy: LeavePolicyConfig; category: LeaveCategoryPolicyConfig; evalDate: string }> = [];
  const seenKeys = new Set<string>();
  let minNextCursor: string | null = null;

  for (const freq of frequencies) {
    let cursor = startFrom;
    let steps = 0;
    while (cursor && cursor <= targetDate && steps < LEAVE_CREDIT_ENGINE_CONFIG.MAX_CYCLE_LOOKBACK) {
      steps += 1;
      const refPolicy =
        pickEffectivePolicyForDate(versions, activePolicy, cursor) ||
        pickEffectivePolicyForDate(versions, activePolicy, targetDate);
      if (!refPolicy) break;

      const cycle = getCycleBoundsForDate({
        leaveYearType: refPolicy.leaveYearType,
        leaveYearStartMonth: refPolicy.leaveYearStartMonth,
        leaveYearStartDay: refPolicy.leaveYearStartDay,
        creditFrequency: freq,
        referenceDate: cursor,
      });

      const cycleStartEvalDate =
        cycle.periodStartDate < earliestEffective ? earliestEffective : cycle.periodStartDate;
      const cycleEndEvalDate = cycle.periodEndDate <= targetDate ? cycle.periodEndDate : targetDate;

      const policyForStart = pickEffectivePolicyForDate(versions, activePolicy, cycleStartEvalDate);
      const policyForEnd =
        cycle.periodEndDate <= targetDate
          ? pickEffectivePolicyForDate(versions, activePolicy, cycle.periodEndDate)
          : null;

      if (policyForStart) {
        for (const cat of policyForStart.categories || []) {
          if (
            cat.enabled &&
            cat.annualEntitlement > 0 &&
            cat.creditFrequency === freq &&
            cat.creditTiming === 'cycle_start'
          ) {
            const k = `${cycle.cycleKey}::${cat.code}`;
            if (!seenKeys.has(k)) {
              seenKeys.add(k);
              out.push({ policy: policyForStart, category: cat, evalDate: cycleEndEvalDate });
            }
          }
        }
      }

      if (policyForEnd) {
        for (const cat of policyForEnd.categories || []) {
          if (
            cat.enabled &&
            cat.annualEntitlement > 0 &&
            cat.creditFrequency === freq &&
            cat.creditTiming === 'cycle_end'
          ) {
            const k = `${cycle.cycleKey}::${cat.code}`;
            if (!seenKeys.has(k)) {
              seenKeys.add(k);
              out.push({ policy: policyForEnd, category: cat, evalDate: cycle.periodEndDate });
            }
          }
        }
      }

      const nextCursor = addDaysIso(cycle.periodEndDate, 1);
      if (!nextCursor || nextCursor <= cursor) break;
      cursor = nextCursor;
    }

    if (cursor && cursor <= targetDate && steps >= LEAVE_CREDIT_ENGINE_CONFIG.MAX_CYCLE_LOOKBACK) {
      if (!minNextCursor || cursor < minNextCursor) {
        minNextCursor = cursor;
      }
    }
  }

  return {
    evaluations: out,
    hasMoreCycles: Boolean(minNextCursor),
    nextCycleCursorDate: minNextCursor,
  };
}

/**
 * Resolves the effective LeavePolicyConfig for a company on targetDate from immutable versions first,
 * falling back to settings/leave_policy only when effectiveFrom <= targetDate.
 */
export async function resolveEffectiveLeavePolicyForDate(
  db: Firestore,
  companyId: string,
  targetDate: string
): Promise<LeavePolicyConfig | null> {
  const normTarget = normalizeToIsoDateString(targetDate);
  if (!normTarget) return null;

  const [policySnap, versionsSnap] = await Promise.all([
    db.doc(`companies/${companyId}/settings/leave_policy`).get(),
    db
      .collection(`companies/${companyId}/settings/leave_policy/versions`)
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get(),
  ]);

  const versions = versionsSnap.docs.map((d) => d.data() as LeavePolicyVersionSnapshot);
  const activePolicy = policySnap.exists ? (policySnap.data() as LeavePolicyConfig) : null;
  return pickEffectivePolicyForDate(versions, activePolicy, normTarget);
}

export async function processCompanyLeaveCredits(params: {
  companyId: string;
  targetDate?: string;
  runType?: LeaveCreditRunRecord['runType'];
  runId?: string;
  executedBy: string;
  actorRole: 'admin' | 'system';
  ipAddress?: string;
  batchSize?: number;
  maxExecutionMs?: number;
  maxEmployeesPerRun?: number;
  cursorEmpId?: string | null;
  cycleCursorDate?: string | null;
  retryFailedOnly?: boolean;
  lockTtlMs?: number;
}): Promise<LeaveCreditCompanyRunResult> {
  const db = getAdminDb();
  const {
    companyId,
    executedBy,
    actorRole,
    ipAddress = 'server',
    batchSize = LEAVE_CREDIT_ENGINE_CONFIG.EMPLOYEE_BATCH_SIZE,
    maxExecutionMs = LEAVE_CREDIT_ENGINE_CONFIG.MAX_EXECUTION_MS,
    maxEmployeesPerRun,
    retryFailedOnly = false,
    lockTtlMs = LEAVE_CREDIT_ENGINE_CONFIG.LOCK_TTL_MS,
  } = params;

  const startMs = Date.now();
  const tz = await resolveTenantAuthoritativeTimezone(db, companyId);
  const targetDate = normalizeToIsoDateString(params.targetDate || '') || getCompanyNowParts(tz).dateStr;

  const [policySnap, versionsSnap] = await Promise.all([
    db.doc(`companies/${companyId}/settings/leave_policy`).get(),
    db
      .collection(`companies/${companyId}/settings/leave_policy/versions`)
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get(),
  ]);
  const versions = versionsSnap.docs.map((d) => d.data() as LeavePolicyVersionSnapshot);
  const activePolicy = policySnap.exists ? (policySnap.data() as LeavePolicyConfig) : null;
  const policy = pickEffectivePolicyForDate(versions, activePolicy, targetDate);

  if (!policy) {
    return {
      runId: `NO_POLICY_${targetDate}`,
      companyId,
      runType: params.runType || 'SCHEDULED_CREDIT',
      cycleKey: targetDate.slice(0, 7),
      targetDate,
      status: 'skipped_no_policy',
      processedCount: 0,
      creditedCount: 0,
      skippedCount: 0,
      duplicateSkippedCount: 0,
      failedEmployeeIds: [],
      cursorEmpId: null,
      hasMore: false,
    };
  }

  const enabledCats = (policy.categories || []).filter(
    (c) => c.enabled && c.annualEntitlement > 0 && c.creditFrequency !== 'manual'
  );
  const representativeCycle =
    enabledCats.length > 0
      ? getCycleBoundsForDate({
          leaveYearType: policy.leaveYearType,
          leaveYearStartMonth: policy.leaveYearStartMonth,
          leaveYearStartDay: policy.leaveYearStartDay,
          creditFrequency: enabledCats[0].creditFrequency,
          referenceDate: targetDate,
        }).cycleKey
      : targetDate.slice(0, 7);

  const runType: LeaveCreditRunRecord['runType'] = params.runType || 'SCHEDULED_CREDIT';
  const runId = String(params.runId || `${runType}_${representativeCycle}`).trim();
  const runRef = db.doc(`companies/${companyId}/leave_credit_runs/${runId}`);
  const lockRef = getCompanyLeaveLockRef(db, companyId);
  const ownerExecId = `${runId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const lockOutcome = await acquireCompanyLeaveLock(db, {
    companyId,
    runId,
    ownerExecId,
    operationType: 'leave_credit',
    lockTtlMs,
  });

  if (!lockOutcome.acquired) {
    return {
      runId,
      companyId,
      runType,
      cycleKey: representativeCycle,
      targetDate,
      status: 'locked',
      policyVersionId: policy.activeVersionId,
      processedCount: 0,
      creditedCount: 0,
      skippedCount: 0,
      duplicateSkippedCount: 0,
      failedEmployeeIds: [],
      cursorEmpId: null,
      hasMore: false,
    };
  }

  try {
    const existingRunSnap = await runRef.get();
    const existingRunData = existingRunSnap.exists
      ? (existingRunSnap.data() as LeaveCreditRunRecord & {
          cycleCursorDate?: string | null;
          creditedCount?: number;
          skippedCount?: number;
          duplicateSkippedCount?: number;
        })
      : null;
    const isResumingPaused = existingRunData?.status === 'paused_for_continuation';
    const isRetryingFailed = Boolean(retryFailedOnly);
    let cursorEmpId: string | null =
      params.cursorEmpId !== undefined
        ? params.cursorEmpId
        : isResumingPaused
          ? existingRunData.cursorEmpId || null
          : null;
    const activeCycleCursorDate: string | null =
      params.cycleCursorDate !== undefined
        ? params.cycleCursorDate
        : isResumingPaused
          ? existingRunData.cycleCursorDate || null
          : null;

    const {
      evaluations: cycleEvaluations,
      hasMoreCycles,
      nextCycleCursorDate,
    } = buildEligibleCycleEvaluations({
      versions,
      activePolicy,
      targetDate,
      cycleStartCursorDate: activeCycleCursorDate,
    });

    const hasExistingSameRun = Boolean(existingRunData);
    let processedCount =
      isResumingPaused || isRetryingFailed ? Number(existingRunData?.processedCount || 0) : 0;
    const baseCreditedCount = hasExistingSameRun ? Number(existingRunData?.creditedCount || 0) : 0;
    const baseSkippedCount = hasExistingSameRun ? Number(existingRunData?.skippedCount || 0) : 0;
    const baseDuplicateSkippedCount = hasExistingSameRun
      ? Number(existingRunData?.duplicateSkippedCount || 0)
      : 0;
    let creditedCount = 0;
    let skippedCount = 0;
    let duplicateSkippedCount = 0;
    const failedSet = new Set<string>(
      isResumingPaused || isRetryingFailed ? existingRunData?.failedEmployeeIds || [] : []
    );

    const startedAt = existingRunData?.startedAt || new Date().toISOString();
    await runRef.set(
      {
        id: runId,
        companyId,
        runType,
        cycleKey: representativeCycle,
        targetDate,
        status: 'running',
        cursorEmpId,
        cycleCursorDate: activeCycleCursorDate,
        processedCount,
        failedEmployeeIds: Array.from(failedSet),
        startedAt,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );

    let hasMore = !isRetryingFailed;
    let timedOut = Date.now() - startMs >= maxExecutionMs;
    let employeesThisRun = 0;
    let lastLockRenewMs = Date.now();
    let lockFenced = false;
    const lockRenewIntervalMs = Math.max(20, Math.floor(lockTtlMs / 3));
    const safeBatchSize = Math.max(1, Math.min(200, Math.trunc(batchSize)));

    const maybeRenewCompanyLock = async (): Promise<boolean> => {
      if (Date.now() - lastLockRenewMs < lockRenewIntervalMs) return true;
      const renewed = await renewCompanyLeaveLock(db, companyId, ownerExecId, lockTtlMs);
      if (!renewed) {
        lockFenced = true;
        return false;
      }
      lastLockRenewMs = Date.now();
      return true;
    };

    const runEvaluationsForEmployee = async (empId: string, emp: EmployeeDirectoryItem) => {
      for (const item of cycleEvaluations) {
        if (!(await maybeRenewCompanyLock())) {
          return;
        }
        const evalRes = evaluateCategoryCreditForEmployee({
          policy: item.policy,
          category: item.category,
          employee: {
            employeeId: empId,
            joiningDate: emp.joiningDate,
            relievingDate: emp.relievingDate,
            status: emp.status,
          },
          targetDate: item.evalDate,
        });

        if (!evalRes.eligible) {
          skippedCount += 1;
          continue;
        }

        const c = evalRes.credit;
        const nowIso = new Date().toISOString();
        const ledgerEntry: LeaveLedgerEntry = {
          id: c.txId,
          companyId,
          employeeId: empId,
          categoryCode: c.categoryCode,
          leaveYearKey: c.leaveYearKey,
          periodKey: c.cycleKey,
          txType: c.txType,
          daysDelta: c.days,
          earnedDelta: c.days,
          advancedDelta: 0,
          policyVersionId: c.policyVersionId,
          referenceId: runId,
          reason: c.reason,
          actorId: executedBy,
          createdAt: nowIso,
        };

        const txResult = await db.runTransaction(async (tx) => {
          const isOwner = await verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId);
          if (!isOwner) {
            return { status: 'fenced' as const };
          }
          const ledgerRef = db.doc(`companies/${companyId}/leave_ledger/${c.txId}`);
          const existingLedger = await tx.get(ledgerRef);
          if (existingLedger.exists) {
            return { status: 'duplicate' as const };
          }
          await appendLeaveLedgerEntryInTx(tx, db, {
            companyId,
            entry: ledgerEntry,
            categoryName: c.categoryName,
            annualEntitlement: c.annualEntitlement,
          });
          return { status: 'credited' as const };
        });

        if (txResult.status === 'fenced') {
          lockFenced = true;
          return;
        }
        if (txResult.status === 'duplicate') {
          duplicateSkippedCount += 1;
        } else {
          creditedCount += 1;
        }
      }
    };

    if (isRetryingFailed) {
      const retryIds = Array.from(failedSet);
      for (const retryEmpId of retryIds) {
        if (
          Date.now() - startMs >= maxExecutionMs ||
          (typeof maxEmployeesPerRun === 'number' && employeesThisRun >= maxEmployeesPerRun)
        ) {
          timedOut = true;
          hasMore = true;
          break;
        }
        try {
          const empDoc = await db.doc(`companies/${companyId}/employees/${retryEmpId}`).get();
          if (!empDoc.exists) {
            failedSet.delete(retryEmpId);
            skippedCount += 1;
          } else {
            const emp = empDoc.data() as EmployeeDirectoryItem;
            const empId = String(emp.employeeId || empDoc.id).trim();
            await runEvaluationsForEmployee(empId, emp);
            failedSet.delete(retryEmpId);
          }
        } catch (empErr: any) {
          failedSet.add(retryEmpId);
          console.warn(
            `[leave-credit] retry failed employee ${retryEmpId} in ${companyId}: ${String(empErr?.message || 'unknown').slice(0, 140)}`
          );
        }
        employeesThisRun += 1;
      }
    }

    while (!isRetryingFailed && hasMore && !timedOut) {
      if (
        Date.now() - startMs >= maxExecutionMs ||
        (typeof maxEmployeesPerRun === 'number' && employeesThisRun >= maxEmployeesPerRun)
      ) {
        timedOut = true;
        break;
      }

      let empQuery = db
        .collection(`companies/${companyId}/employees`)
        .orderBy(FieldPath.documentId())
        .limit(safeBatchSize);
      if (cursorEmpId) {
        empQuery = db
          .collection(`companies/${companyId}/employees`)
          .orderBy(FieldPath.documentId())
          .startAfter(cursorEmpId)
          .limit(safeBatchSize);
      }

      const empSnap = await empQuery.get();
      if (empSnap.empty) {
        hasMore = false;
        break;
      }

      for (const empDoc of empSnap.docs) {
        if (
          Date.now() - startMs >= maxExecutionMs ||
          (typeof maxEmployeesPerRun === 'number' && employeesThisRun >= maxEmployeesPerRun)
        ) {
          timedOut = true;
          break;
        }
        const emp = empDoc.data() as EmployeeDirectoryItem;
        const empId = String(emp.employeeId || empDoc.id).trim();

        try {
          await runEvaluationsForEmployee(empId, emp);
          if (lockFenced) {
            timedOut = true;
            break;
          }
          failedSet.delete(empId);
        } catch (empErr: any) {
          failedSet.add(empId);
          console.warn(
            `[leave-credit] failed employee ${empId} in ${companyId}: ${String(empErr?.message || 'unknown').slice(0, 140)}`
          );
        }

        cursorEmpId = empDoc.id;
        processedCount += 1;
        employeesThisRun += 1;
      }

      if (!timedOut && empSnap.docs.length < safeBatchSize) {
        hasMore = false;
      }
    }

    const failedEmployeeIds = Array.from(failedSet);
    const hasMoreEmployees = hasMore;
    const overallHasMore = hasMoreEmployees || hasMoreCycles;
    const nextPersistedEmpCursor = hasMoreEmployees ? cursorEmpId : null;
    const nextPersistedCycleCursor = hasMoreEmployees
      ? activeCycleCursorDate
      : hasMoreCycles
        ? nextCycleCursorDate
        : null;

    const finalStatus: LeaveCreditRunRecord['status'] = overallHasMore
      ? 'paused_for_continuation'
      : failedEmployeeIds.length > 0
        ? 'partial_failure'
        : 'completed';
    const finishedIso = new Date().toISOString();

    const finalizeOutcome = await db.runTransaction(async (tx) => {
      const isOwner = await verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId);
      if (!isOwner) {
        return { fenced: true };
      }

      const totalCreditedCount = baseCreditedCount + creditedCount;
      const totalSkippedCount = baseSkippedCount + skippedCount;
      const totalDuplicateSkippedCount = baseDuplicateSkippedCount + duplicateSkippedCount;

      tx.set(
        runRef,
        {
          id: runId,
          companyId,
          runType,
          cycleKey: representativeCycle,
          targetDate,
          status: finalStatus,
          cursorEmpId: nextPersistedEmpCursor,
          cycleCursorDate: nextPersistedCycleCursor,
          hasMoreCycles,
          processedCount,
          creditedCount: totalCreditedCount,
          skippedCount: totalSkippedCount,
          duplicateSkippedCount: totalDuplicateSkippedCount,
          failedEmployeeIds,
          startedAt,
          updatedAt: finishedIso,
          ...(finalStatus === 'completed' || finalStatus === 'partial_failure' ? { completedAt: finishedIso } : {}),
        },
        { merge: true }
      );

      if (creditedCount > 0 || finalStatus !== 'paused_for_continuation') {
        appendAuditLogInTx(tx, db, {
          companyId,
          actorEmployeeId: executedBy,
          actorRole,
          action: 'LEAVE_CREDIT_RUN_EXECUTED',
          targetType: 'leave_credit_run',
          targetId: runId,
          ipAddress,
          after: {
            runType,
            cycleKey: representativeCycle,
            targetDate,
            status: finalStatus,
            processedCount,
            creditedCount,
            duplicateSkippedCount,
            hasMoreCycles,
            failedCount: failedEmployeeIds.length,
          },
        });
      }
      return { fenced: false };
    });

    if (!finalizeOutcome.fenced && finalStatus === 'partial_failure') {
      const adminRecipients = await resolveCompanyAdminRecipients(db, companyId);
      if (adminRecipients.length > 0) {
        await dispatchNotificationSafely(
          {
            eventType: 'LEAVE_CREDIT_RUN_PARTIAL_FAILURE',
            companyId,
            category: 'leave',
            priority: 'important',
            title: 'Leave Credit Run Partial Failure',
            message: `Leave credit run ${runId} (${representativeCycle}) completed with ${failedEmployeeIds.length} failed employee(s).`,
            entityType: 'leave_credit_run',
            entityId: runId,
            actionUrl: '/settings?tab=leave-policy',
            idempotencyKey: `leave_credit_fail:${companyId}:${runId}:${failedEmployeeIds.length}`,
          },
          adminRecipients,
          { db }
        );
      }
    }

    if (!finalizeOutcome.fenced && Date.now() - startMs < maxExecutionMs - 500) {
      try {
        await retryFailedNotifications(db, companyId, 10, {
          maxExecutionMs: Math.max(250, Math.min(1500, maxExecutionMs - (Date.now() - startMs))),
        });
      } catch (dlqErr: any) {
        console.warn(
          `[leave-credit] tenant DLQ retry skipped for ${companyId}: ${String(dlqErr?.message || 'unknown').slice(0, 120)}`
        );
      }
    }

    return {
      runId,
      companyId,
      runType,
      cycleKey: representativeCycle,
      targetDate,
      status: finalStatus,
      policyVersionId: policy.activeVersionId,
      processedCount,
      creditedCount,
      skippedCount,
      duplicateSkippedCount,
      failedEmployeeIds,
      cursorEmpId: nextPersistedEmpCursor,
      cycleCursorDate: nextPersistedCycleCursor,
      hasMoreCycles,
      hasMore: overallHasMore,
      ...(finalizeOutcome.fenced ? { fencedByNewerExecution: true } : {}),
    };
  } finally {
    await releaseCompanyLeaveLock(db, companyId, ownerExecId);
  }
}

export async function runCronLeaveCredits(options: {
  requestedCompanyId?: string;
  targetDate?: string;
  runType?: LeaveCreditRunRecord['runType'];
  companyCursor?: string | null;
  companyPageSize?: number;
  maxExecutionMs?: number;
  forceRestart?: boolean;
  retryFailedOnly?: boolean;
  sweepKey?: string;
  ipAddress?: string;
} = {}): Promise<{
  success: boolean;
  status: 'completed' | 'paused_for_continuation' | 'partial_failure' | 'locked';
  sweepKey?: string;
  processedCompanies: number;
  processedCompaniesTotal?: number;
  hasMoreCompanies: boolean;
  nextCompanyCursor: string | null;
  pausedCompanyIds?: string[];
  failedCompanyIds?: string[];
  lockedCompanyIds?: string[];
  results: LeaveCreditCompanyRunResult[];
}> {
  const db = getAdminDb();
  const startMs = Date.now();
  const maxExecutionMs =
    typeof options.maxExecutionMs === 'number' && options.maxExecutionMs > 0
      ? options.maxExecutionMs
      : LEAVE_CREDIT_ENGINE_CONFIG.CRON_MAX_EXECUTION_MS;

  if (options.requestedCompanyId) {
    const res = await processCompanyLeaveCredits({
      companyId: options.requestedCompanyId,
      targetDate: options.targetDate,
      runType: options.runType,
      retryFailedOnly: options.retryFailedOnly,
      executedBy: 'system-cron',
      actorRole: 'system',
      ipAddress: options.ipAddress,
      maxExecutionMs,
    });
    const status =
      res.status === 'locked'
        ? 'locked'
        : res.status === 'paused_for_continuation'
          ? 'paused_for_continuation'
          : res.status === 'partial_failure'
            ? 'partial_failure'
            : 'completed';
    return {
      success: status === 'completed' || status === 'paused_for_continuation',
      status,
      processedCompanies: 1,
      hasMoreCompanies: res.hasMore,
      nextCompanyCursor: null,
      results: [res],
    };
  }

  const sweepKey =
    normalizeToIsoDateString(options.sweepKey || options.targetDate || '') ||
    new Date().toISOString().slice(0, 10);
  const cronRunId = `CRON_LC_${sweepKey}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const cronLockRef = db.doc(`system_jobs/leave_credit_cron/locks/${sweepKey}`);
  const cronStateRef = db.doc(`system_jobs/leave_credit_cron/runs/${sweepKey}`);

  const acquired = await db.runTransaction(async (tx) => {
    const lockSnap = await tx.get(cronLockRef);
    const lockData = lockSnap.exists ? lockSnap.data() || {} : {};
    const nowMs = Date.now();
    if (lockData.status === 'running' && Number(lockData.lockedUntilMs || 0) > nowMs) {
      return false;
    }
    tx.set(cronLockRef, {
      sweepKey,
      status: 'running',
      runId: cronRunId,
      lockedAt: new Date(nowMs).toISOString(),
      lockedUntilMs: nowMs + LEAVE_CREDIT_ENGINE_CONFIG.LOCK_TTL_MS,
    });
    return true;
  });

  if (!acquired) {
    return {
      success: false,
      status: 'locked',
      sweepKey,
      processedCompanies: 0,
      hasMoreCompanies: false,
      nextCompanyCursor: null,
      results: [],
    };
  }

  try {
    const stateSnap = await cronStateRef.get();
    const existing = stateSnap.exists ? stateSnap.data() || {} : {};
    const shouldResume =
      !options.forceRestart &&
      (existing.status === 'paused_for_continuation' || existing.status === 'partial_failure');

    let companyCursor: string | null =
      options.companyCursor !== undefined
        ? options.companyCursor
        : shouldResume
          ? existing.companyCursor || null
          : null;
    let companiesPageDone = shouldResume ? Boolean(existing.companiesPageDone) : false;
    const pausedSet = new Set<string>(
      shouldResume && Array.isArray(existing.pausedCompanyIds) ? existing.pausedCompanyIds : []
    );
    const failedSet = new Set<string>(
      shouldResume && Array.isArray(existing.failedCompanyIds) ? existing.failedCompanyIds : []
    );
    const lockedSet = new Set<string>(
      shouldResume && Array.isArray(existing.lockedCompanyIds) ? existing.lockedCompanyIds : []
    );
    let processedCompaniesTotal = shouldResume ? Number(existing.processedCompaniesTotal || 0) : 0;

    const results: LeaveCreditCompanyRunResult[] = [];

    const runForCompany = async (cid: string, retryFailed: boolean) => {
      const remainingMs = Math.max(1500, maxExecutionMs - (Date.now() - startMs));
      try {
        const res = await processCompanyLeaveCredits({
          companyId: cid,
          targetDate: options.targetDate,
          runType: options.runType,
          retryFailedOnly: retryFailed,
          executedBy: 'system-cron',
          actorRole: 'system',
          ipAddress: options.ipAddress,
          maxExecutionMs: remainingMs,
        });
        results.push(res);
        processedCompaniesTotal += 1;

        if (res.status === 'paused_for_continuation') {
          pausedSet.add(cid);
          lockedSet.delete(cid);
        } else if (res.status === 'locked') {
          lockedSet.add(cid);
          pausedSet.delete(cid);
        } else {
          pausedSet.delete(cid);
          lockedSet.delete(cid);
        }
        if (res.status === 'partial_failure') {
          failedSet.add(cid);
        } else if (res.status === 'completed') {
          failedSet.delete(cid);
        }
      } catch (compErr: any) {
        pausedSet.delete(cid);
        failedSet.add(cid);
        processedCompaniesTotal += 1;
        console.warn(
          `[leave-cron] company ${cid} failed: ${String(compErr?.message || 'unknown').slice(0, 140)}`
        );
        results.push({
          runId: `ERR_${cid}_${sweepKey}`,
          companyId: cid,
          runType: options.runType || 'SCHEDULED_CREDIT',
          cycleKey: sweepKey.slice(0, 7),
          targetDate: options.targetDate || sweepKey,
          status: 'partial_failure',
          processedCount: 0,
          creditedCount: 0,
          skippedCount: 0,
          duplicateSkippedCount: 0,
          failedEmployeeIds: [],
          cursorEmpId: null,
          hasMore: false,
        });
      }
    };

    // 1. Resume previously paused or locked companies first
    for (const pausedCid of Array.from(new Set([...pausedSet, ...lockedSet]))) {
      if (Date.now() - startMs >= maxExecutionMs) break;
      await runForCompany(pausedCid, false);
    }

    // 2. Retry previously failed companies when requested (or if sweep already finished scanning)
    if (options.retryFailedOnly || (shouldResume && companiesPageDone && failedSet.size > 0)) {
      for (const failedCid of Array.from(failedSet)) {
        if (Date.now() - startMs >= maxExecutionMs) break;
        await runForCompany(failedCid, Boolean(options.retryFailedOnly));
      }
    }

    // 3. Scan remaining companies from companyCursor
    const pageSize = Math.max(
      1,
      Math.min(50, Math.trunc(options.companyPageSize || LEAVE_CREDIT_ENGINE_CONFIG.CRON_COMPANY_PAGE_SIZE))
    );
    if (!options.retryFailedOnly && !companiesPageDone && Date.now() - startMs < maxExecutionMs) {
      let query = db.collection('companies').orderBy(FieldPath.documentId()).limit(pageSize);
      if (companyCursor) {
        query = db
          .collection('companies')
          .orderBy(FieldPath.documentId())
          .startAfter(companyCursor)
          .limit(pageSize);
      }

      const companiesSnap = await query.get();
      let stoppedEarly = false;

      for (const docSnap of companiesSnap.docs) {
        if (Date.now() - startMs >= maxExecutionMs) {
          stoppedEarly = true;
          break;
        }
        const compData = docSnap.data() || {};
        if (['Suspended', 'Pending Payment', 'Expired'].includes(String(compData.status || 'Active'))) {
          companyCursor = docSnap.id;
          continue;
        }
        await runForCompany(docSnap.id, false);
        companyCursor = docSnap.id;
      }

      if (!stoppedEarly && companiesSnap.docs.length < pageSize) {
        companiesPageDone = true;
      }
    } else if (options.retryFailedOnly) {
      companiesPageDone = true;
    }

    const hasMoreCompanies = !companiesPageDone || pausedSet.size > 0 || lockedSet.size > 0;
    const pausedCompanyIds = Array.from(pausedSet);
    const failedCompanyIds = Array.from(failedSet);
    const lockedCompanyIds = Array.from(lockedSet);
    const status: 'completed' | 'paused_for_continuation' | 'partial_failure' = hasMoreCompanies
      ? 'paused_for_continuation'
      : failedCompanyIds.length > 0
        ? 'partial_failure'
        : 'completed';
    const finishedIso = new Date().toISOString();
    const priorHistory = Array.isArray(existing.history) ? existing.history.slice(-9) : [];

    await db.runTransaction(async (tx) => {
      const lockSnap = await tx.get(cronLockRef);
      if (!lockSnap.exists || String(lockSnap.data()?.runId || '') !== cronRunId) {
        return;
      }
      tx.set(
        cronStateRef,
        {
          sweepKey,
          targetDate: options.targetDate || null,
          status,
          lastRunId: cronRunId,
          startedAt: shouldResume && existing.startedAt ? existing.startedAt : new Date(startMs).toISOString(),
          updatedAt: finishedIso,
          ...(status === 'completed' || status === 'partial_failure' ? { completedAt: finishedIso } : {}),
          ...(status === 'completed'
            ? { deferredReason: null, lastError: null, deferredAt: null }
            : {}),
          companyCursor: companiesPageDone ? null : companyCursor,
          companiesPageDone,
          pausedCompanyIds,
          failedCompanyIds,
          lockedCompanyIds,
          processedCompaniesTotal,
          lastProcessedCount: results.length,
          history: [
            ...priorHistory,
            {
              runId: cronRunId,
              status,
              processedCompanies: results.length,
              creditedTotal: results.reduce((acc, r) => acc + r.creditedCount, 0),
              pausedCompanyIds,
              failedCompanyIds,
              lockedCompanyIds,
              finishedAt: finishedIso,
            },
          ],
        },
        { merge: true }
      );
    });

    for (const lockedCid of lockedCompanyIds) {
      const adminRecipients = await resolveCompanyAdminRecipients(db, lockedCid);
      if (adminRecipients.length > 0) {
        await dispatchNotificationSafely(
          {
            eventType: 'LEAVE_CREDIT_RUN_DEFERRED',
            companyId: lockedCid,
            category: 'leave',
            priority: 'important',
            title: 'Leave Credit Run Deferred',
            message: `Scheduled leave credit run for ${sweepKey} was deferred because another leave operation lock was active.`,
            entityType: 'leave_credit_run',
            entityId: sweepKey,
            actionUrl: '/settings?tab=leave-policy',
            idempotencyKey: `leave_credit_deferred:${lockedCid}:${sweepKey}`,
          },
          adminRecipients,
          { db }
        );
      }
    }

    if (status === 'partial_failure' || failedCompanyIds.length > 0) {
      const saRecipients = await resolveSuperAdminRecipients(db);
      if (saRecipients.length > 0) {
        await dispatchNotificationSafely(
          {
            eventType: 'LEAVE_CREDIT_CRON_ISSUES',
            companyId: 'PLATFORM',
            scope: 'platform',
            category: 'leave',
            priority: 'important',
            title: 'Platform Leave Credit Sweep Partial Failure',
            message: `Leave credit cron sweep ${sweepKey} reported ${failedCompanyIds.length} failed tenant(s) and ${pausedCompanyIds.length} paused tenant(s).`,
            entityType: 'leave_credit_cron',
            entityId: sweepKey,
            actionUrl: '/super-admin-dashboard?tab=leave-governance',
            idempotencyKey: `leave_credit_cron_fail:${sweepKey}:${failedCompanyIds.length}`,
          },
          saRecipients,
          { db }
        );
      }
    }

    if (Date.now() - startMs < maxExecutionMs - 500) {
      try {
        await retryFailedNotifications(db, 'PLATFORM', 10, {
          maxExecutionMs: Math.max(250, Math.min(1500, maxExecutionMs - (Date.now() - startMs))),
        });
      } catch (dlqErr: any) {
        console.warn(
          `[leave-cron] PLATFORM DLQ retry skipped: ${String(dlqErr?.message || 'unknown').slice(0, 120)}`
        );
      }
    }

    return {
      success: status !== 'partial_failure',
      status,
      sweepKey,
      processedCompanies: results.length,
      processedCompaniesTotal,
      hasMoreCompanies,
      nextCompanyCursor: companiesPageDone ? null : companyCursor,
      pausedCompanyIds,
      failedCompanyIds,
      lockedCompanyIds,
      results,
    };
  } finally {
    await db
      .runTransaction(async (tx) => {
        const lockSnap = await tx.get(cronLockRef);
        if (lockSnap.exists && String(lockSnap.data()?.runId || '') === cronRunId) {
          tx.set(
            cronLockRef,
            {
              status: 'released',
              lockedUntilMs: 0,
              releasedAt: new Date().toISOString(),
            },
            { merge: true }
          );
        }
      })
      .catch(() => {});
  }
}

/**
 * Multiplexed handler for /api/approvals/action?op=leave-scheduler (or action: 'run_leave_credits').
 * Supports CRON_SECRET bearer auth and Company Admin authenticated execution.
 */
export async function handleLeaveSchedulerRequest(req: VercelRequest, res: VercelResponse) {
  const db = getAdminDb();
  const cronAuth = verifyCronAuthorization(req);

  if (cronAuth.authorized) {
    const q = (req.query || {}) as Record<string, any>;
    const b = (req.body || {}) as Record<string, any>;
    try {
      const cronResult = await runCronLeaveCredits({
        requestedCompanyId: String(q.companyId || b.companyId || '').trim() || undefined,
        targetDate: String(q.targetDate || b.targetDate || '').trim() || undefined,
        runType: (String(q.runType || b.runType || '').trim() as LeaveCreditRunRecord['runType']) || undefined,
        companyCursor:
          q.companyCursor !== undefined
            ? String(q.companyCursor || '').trim() || null
            : b.companyCursor !== undefined
              ? String(b.companyCursor || '').trim() || null
              : undefined,
        forceRestart: q.forceRestart === 'true' || b.forceRestart === true,
        retryFailedOnly: q.retryFailedOnly === 'true' || b.retryFailedOnly === true,
        ipAddress: getClientIp(req),
      });
      return sendJson(res, cronResult.status === 'locked' ? 409 : 200, cronResult);
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        success: false,
        error: err?.message || 'Leave scheduler cron execution failed.',
      });
    }
  }

  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden: Company Admin or valid CRON_SECRET required.',
    });
  }

  const q = (req.query || {}) as Record<string, any>;
  const b = (req.body || {}) as Record<string, any>;
  const reqCompanyId = String(b.companyId || q.companyId || '').trim();
  if (reqCompanyId && reqCompanyId !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company leave credit access denied.' });
  }

  if (req.method === 'GET' || String(b.action || '').trim() === 'get_leave_credit_runs') {
    const snap = await db
      .collection(`companies/${caller.companyId}/leave_credit_runs`)
      .orderBy('startedAt', 'desc')
      .limit(20)
      .get();
    return sendJson(res, 200, {
      success: true,
      runs: snap.docs.map((d) => d.data()),
    });
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  try {
    const result = await processCompanyLeaveCredits({
      companyId: caller.companyId,
      targetDate: b.targetDate ? String(b.targetDate).trim() : undefined,
      runType: b.runType ? (String(b.runType).trim() as LeaveCreditRunRecord['runType']) : undefined,
      runId: b.runId ? String(b.runId).trim() : undefined,
      executedBy: caller.employeeId,
      actorRole: 'admin',
      ipAddress: getClientIp(req),
      batchSize: typeof b.batchSize === 'number' ? b.batchSize : undefined,
      maxExecutionMs: typeof b.maxExecutionMs === 'number' ? b.maxExecutionMs : undefined,
      cursorEmpId: b.cursorEmpId !== undefined ? b.cursorEmpId : undefined,
      cycleCursorDate: b.cycleCursorDate !== undefined ? b.cycleCursorDate : undefined,
      retryFailedOnly: b.retryFailedOnly === true,
    });
    return sendJson(res, result.status === 'locked' ? 409 : 200, {
      success: result.status !== 'locked',
      ...(result.status === 'locked'
        ? { error: 'A leave-credit run is already in progress for this company. Please wait and try again.' }
        : {}),
      result,
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to execute leave credit run.',
    });
  }
}
