import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldPath } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  getCompanyNowParts,
  normalizeOptionalEmployeeId,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import {
  EmployeeDirectoryItem,
  EmployeeLeaveBalanceBreakdown,
  LeaveCategoryPolicyConfig,
  LeaveCreditRunRecord,
  LeaveLedgerEntry,
  LeavePolicyConfig,
  LeavePolicyVersionSnapshot,
  LeaveSettlementProposal,
} from '../../src/types/index.js';
import {
  allocateUnusedLeaveDays,
  getCycleBoundsForDate,
  reconcileLeaveCategoryBalance,
} from '../../src/utils/leavePolicyEngine.js';
import { normalizeToIsoDateString } from '../../src/utils/dateUtils.js';
import { resolveTenantAuthoritativeTimezone } from './_attendanceFoundation.js';
import {
  dispatchNotificationSafely,
  resolveCompanyAdminRecipients,
  resolveEmployeeRecipient,
} from '../_lib/notificationService.js';
import {
  acquireCompanyLeaveLock,
  releaseCompanyLeaveLock,
  renewCompanyLeaveLock,
  verifyCompanyLeaveLockOwner,
} from './_leaveFoundation.js';

export const LEAVE_ALLOCATION_CONFIG = {
  BATCH_SIZE: 25,
  MAX_EXECUTION_MS: 20_000,
  LOCK_TTL_MS: 60_000,
} as const;

const PENDING_LEAVE_STATUSES = new Set(['Pending', 'Pending_Manager', 'Pending_Admin']);

function stripUndefined<T extends Record<string, any>>(obj: T): T {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

function mapAllocationToCycleFrequency(
  freq: LeaveCategoryPolicyConfig['allocationFrequency']
): 'quarterly' | 'half_yearly' | 'yearly' {
  if (freq === 'quarterly') return 'quarterly';
  if (freq === 'half_yearly') return 'half_yearly';
  return 'yearly';
}

function pickEffectivePolicyForDate(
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
    const picked = matching[0];
    return {
      ...picked.policy,
      activeVersionId: picked.versionId || picked.policy.activeVersionId,
      effectiveFrom: picked.effectiveFrom,
    };
  }

  if (
    activePolicy &&
    activePolicy.effectiveFrom &&
    normalizeToIsoDateString(activePolicy.effectiveFrom) <= normTarget
  ) {
    return activePolicy;
  }

  return null;
}

function datesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  const s1 = normalizeToIsoDateString(aStart);
  const e1 = normalizeToIsoDateString(aEnd) || s1;
  const s2 = normalizeToIsoDateString(bStart);
  const e2 = normalizeToIsoDateString(bEnd) || s2;
  if (!s1 || !s2) return false;
  return s1 <= e2 && e1 >= s2;
}

function addCalendarDaysIso(dateStr: string, days: number): string | null {
  const norm = normalizeToIsoDateString(dateStr);
  if (!norm) return null;
  const [y, m, d] = norm.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Math.trunc(days)));
  return dt.toISOString().slice(0, 10);
}

export interface AllocationCycleRunResult {
  runId: string;
  companyId: string;
  targetDate: string;
  status:
    | 'completed'
    | 'paused_for_continuation'
    | 'partial_failure'
    | 'locked'
    | 'skipped_no_policy'
    | 'skipped_pre_effective'
    | 'skipped_cycle_not_closed';
  policyVersionId?: string;
  processedCount: number;
  draftCreatedCount: number;
  postponedCount: number;
  skippedCount: number;
  failedEmployeeIds: string[];
  cursorEmpId: string | null;
  hasMore: boolean;
  fencedByNewerExecution?: boolean;
}

/**
 * Company Admin-initiated quarter-end / allocation-cycle draft calculation.
 * Posts ONLY reversible reservations (ALLOCATION_RESERVATION for carry-forward/expiry,
 * SETTLEMENT_RESERVATION for encashment) and Pending_Admin / Postponed_PendingLeave drafts.
 * NEVER posts final CARRY_FORWARD_OUT/IN, EXPIRY, or APPROVED_SETTLEMENT before Admin approval.
 */
export async function initiateCompanyAllocationCycle(params: {
  db?: Firestore;
  companyId: string;
  targetDate?: string;
  runId?: string;
  executedBy: string;
  ipAddress?: string;
  cursorEmpId?: string | null;
  batchSize?: number;
  maxExecutionMs?: number;
  maxEmployeesPerRun?: number;
  lockTtlMs?: number;
}): Promise<AllocationCycleRunResult> {
  const db = params.db || getAdminDb();
  const {
    companyId,
    executedBy,
    ipAddress = 'server',
    batchSize = LEAVE_ALLOCATION_CONFIG.BATCH_SIZE,
    maxExecutionMs = LEAVE_ALLOCATION_CONFIG.MAX_EXECUTION_MS,
    maxEmployeesPerRun,
    lockTtlMs = LEAVE_ALLOCATION_CONFIG.LOCK_TTL_MS,
  } = params;

  const startMs = Date.now();
  const tz = await resolveTenantAuthoritativeTimezone(db, companyId);
  const targetDate =
    normalizeToIsoDateString(params.targetDate || '') || getCompanyNowParts(tz).dateStr;

  const [policySnap, versionsSnap] = await Promise.all([
    db.doc(`companies/${companyId}/settings/leave_policy`).get(),
    db
      .collection(`companies/${companyId}/settings/leave_policy/versions`)
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get(),
  ]);

  const activePolicy = policySnap.exists ? (policySnap.data() as LeavePolicyConfig) : null;
  const versions = versionsSnap.docs.map((d) => d.data() as LeavePolicyVersionSnapshot);
  const policy = pickEffectivePolicyForDate(versions, activePolicy, targetDate);

  if (!policy) {
    return {
      runId: `ALLOC_NO_POLICY_${targetDate}`,
      companyId,
      targetDate,
      status: 'skipped_no_policy',
      processedCount: 0,
      draftCreatedCount: 0,
      postponedCount: 0,
      skippedCount: 0,
      failedEmployeeIds: [],
      cursorEmpId: null,
      hasMore: false,
    };
  }

  const normEffFrom = normalizeToIsoDateString(policy.effectiveFrom);
  const eligibleCategories = (policy.categories || []).filter((cat) => {
    if (!cat.enabled) return false;
    if (!cat.carryForwardEnabled && !cat.encashable && !cat.excessExpires) return false;
    return true;
  });

  const cycleChecks = eligibleCategories
    .map((cat) => {
      const bounds = getCycleBoundsForDate({
        leaveYearType: policy.leaveYearType,
        leaveYearStartMonth: policy.leaveYearStartMonth,
        leaveYearStartDay: policy.leaveYearStartDay,
        creditFrequency: mapAllocationToCycleFrequency(cat.allocationFrequency),
        referenceDate: targetDate,
      });
      return { cat, bounds };
    })
    .filter(({ bounds }) => bounds.periodEndDate >= normEffFrom && targetDate >= bounds.periodEndDate);

  if (cycleChecks.length === 0) {
    const anyBeforeEffective = eligibleCategories.some((cat) => {
      const bounds = getCycleBoundsForDate({
        leaveYearType: policy.leaveYearType,
        leaveYearStartMonth: policy.leaveYearStartMonth,
        leaveYearStartDay: policy.leaveYearStartDay,
        creditFrequency: mapAllocationToCycleFrequency(cat.allocationFrequency),
        referenceDate: targetDate,
      });
      return bounds.periodEndDate < normEffFrom;
    });
    return {
      runId: `ALLOC_SKIP_${targetDate}`,
      companyId,
      targetDate,
      status: anyBeforeEffective ? 'skipped_pre_effective' : 'skipped_cycle_not_closed',
      policyVersionId: policy.activeVersionId,
      processedCount: 0,
      draftCreatedCount: 0,
      postponedCount: 0,
      skippedCount: 0,
      failedEmployeeIds: [],
      cursorEmpId: null,
      hasMore: false,
    };
  }

  const repCycleKey = cycleChecks[0].bounds.cycleKey;
  const runId = String(params.runId || `ALLOC_${repCycleKey}_${targetDate}`).trim();
  const runRef = db.doc(`companies/${companyId}/leave_credit_runs/${runId}`);
  const ownerExecId = `${runId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const lockOutcome = await acquireCompanyLeaveLock(db, {
    companyId,
    runId,
    ownerExecId,
    operationType: 'leave_allocation',
    lockTtlMs,
  });

  if (!lockOutcome.acquired) {
    return {
      runId,
      companyId,
      targetDate,
      status: 'locked',
      policyVersionId: policy.activeVersionId,
      processedCount: 0,
      draftCreatedCount: 0,
      postponedCount: 0,
      skippedCount: 0,
      failedEmployeeIds: [],
      cursorEmpId: null,
      hasMore: false,
    };
  }

  try {
    const existingRunSnap = await runRef.get();
    const existingRun = existingRunSnap.exists
      ? (existingRunSnap.data() as LeaveCreditRunRecord)
      : null;
    const isResuming = existingRun?.status === 'paused_for_continuation';
    let cursorEmpId: string | null =
      params.cursorEmpId !== undefined
        ? params.cursorEmpId
        : isResuming
          ? existingRun?.cursorEmpId || null
          : null;

    let processedCount = isResuming ? Number(existingRun?.processedCount || 0) : 0;
    let draftCreatedCount = isResuming ? Number(existingRun?.draftCreatedCount || 0) : 0;
    let postponedCount = isResuming ? Number(existingRun?.postponedCount || 0) : 0;
    let skippedCount = isResuming ? Number(existingRun?.skippedCount || 0) : 0;
    const failedSet = new Set<string>(isResuming ? existingRun?.failedEmployeeIds || [] : []);

    const startedAt = existingRun?.startedAt || new Date().toISOString();
    await runRef.set(
      {
        id: runId,
        companyId,
        runType: 'SETTLEMENT_PROPOSAL',
        cycleKey: repCycleKey,
        targetDate,
        status: 'running',
        cursorEmpId,
        processedCount,
        failedEmployeeIds: Array.from(failedSet),
        startedAt,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );

    const safeBatchSize = Math.max(1, Math.min(100, Math.trunc(batchSize)));
    let hasMore = true;
    let timedOut = Date.now() - startMs >= maxExecutionMs;
    let employeesThisRun = 0;

    while (hasMore && !timedOut) {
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
        const empName = String(emp.fullName || empId).trim();

        try {
          const empTxRes = await db.runTransaction(async (tx) => {
            // STRICT READ-BEFORE-WRITE ORDERING
            const empRef = db.doc(`companies/${companyId}/employees/${empDoc.id}`);
            const balRef = db.doc(`companies/${companyId}/leave_balances/${empId}`);
            const empReqsQuery = db
              .collection(`companies/${companyId}/leave_requests`)
              .where('employeeId', '==', empId);
            const empLedgerQuery = db
              .collection(`companies/${companyId}/leave_ledger`)
              .where('employeeId', '==', empId);
            const proposalRefs = cycleChecks.map(({ cat, bounds }) =>
              db.doc(`companies/${companyId}/leave_settlement_proposals/SETTLE_${bounds.cycleKey}_${empId}_${cat.code}`)
            );

            const [lockOwned, freshEmpSnap, balSnap, empReqsSnap, empLedgerSnap, ...proposalSnaps] =
              await Promise.all([
                verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId),
                tx.get(empRef),
                tx.get(balRef),
                tx.get(empReqsQuery),
                tx.get(empLedgerQuery),
                ...proposalRefs.map((ref) => tx.get(ref)),
              ]);

            if (!lockOwned) {
              return { fenced: true as const, drafted: 0, postponed: 0, skipped: 0 };
            }
            if (!freshEmpSnap.exists || freshEmpSnap.data()?.status === 'Inactive') {
              return { fenced: false as const, drafted: 0, postponed: 0, skipped: cycleChecks.length };
            }

            const existingBal = (balSnap.exists ? balSnap.data() : {}) as Partial<EmployeeLeaveBalanceBreakdown>;
            const allEmpLedger = empLedgerSnap.docs.map((d) => d.data() as LeaveLedgerEntry);
            const pendingReqs = empReqsSnap.docs
              .map((d) => d.data() || {})
              .filter((r) => PENDING_LEAVE_STATUSES.has(String(r.status || '')));

            const ledgerCreates: LeaveLedgerEntry[] = [];
            const proposalWrites: Array<{ ref: FirebaseFirestore.DocumentReference; data: LeaveSettlementProposal }> = [];
            const nextCategories = { ...(existingBal.categories || {}) };
            const legacyPatch: Record<string, any> = {};
            const legacyMap: Record<string, 'casualLeave' | 'sickLeave' | 'earnedLeave'> = {
              CL: 'casualLeave',
              SL: 'sickLeave',
              EL: 'earnedLeave',
            };

            const nowIso = new Date().toISOString();
            let drafted = 0;
            let postponed = 0;
            let skipped = 0;

            for (let i = 0; i < cycleChecks.length; i += 1) {
              const { cat, bounds } = cycleChecks[i];
              const propRef = proposalRefs[i];
              const propSnap = proposalSnaps[i];
              const existingProp = propSnap.exists ? (propSnap.data() as LeaveSettlementProposal) : null;

              if (
                existingProp &&
                (existingProp.status === 'Pending_Admin' ||
                  existingProp.status === 'Approved' ||
                  existingProp.status === 'Rejected')
              ) {
                skipped += 1;
                continue;
              }

              const hasOverlappingPending = pendingReqs.some((r) => {
                const reqCat = String(r.categoryCode || '').trim();
                const matchesCat = !reqCat || reqCat === cat.code;
                return (
                  matchesCat &&
                  datesOverlap(
                    String(r.fromDate || ''),
                    String(r.toDate || r.fromDate || ''),
                    bounds.periodStartDate,
                    bounds.periodEndDate
                  )
                );
              });

              if (hasOverlappingPending) {
                const postponedProp: LeaveSettlementProposal = {
                  id: propRef.id,
                  companyId,
                  employeeId: empId,
                  employeeName: empName,
                  managerEmployeeId: normalizeOptionalEmployeeId(freshEmpSnap.data()?.managerEmployeeId),
                  categoryCode: cat.code,
                  categoryName: cat.name,
                  leaveYearKey: bounds.leaveYearKey,
                  periodKey: bounds.cycleKey,
                  periodStart: bounds.periodStartDate,
                  periodEnd: bounds.periodEndDate,
                  unusedDays: 0,
                  payableDays: 0,
                  carryForwardDays: 0,
                  expiredDays: 0,
                  allocationReservedDays: 0,
                  settlementReservedDays: 0,
                  revision: Number(existingProp?.revision || 0),
                  processingDate: targetDate,
                  status: 'Postponed_PendingLeave',
                  policyVersionId: policy.activeVersionId,
                  createdAt: existingProp?.createdAt || nowIso,
                  updatedAt: nowIso,
                };
                proposalWrites.push({ ref: propRef, data: postponedProp });
                postponed += 1;
                continue;
              }

              const catEntries = allEmpLedger.filter((e) => e.categoryCode === cat.code);
              const currentBal = reconcileLeaveCategoryBalance({
                categoryCode: cat.code,
                categoryName: cat.name,
                annualEntitlement: cat.annualEntitlement,
                entries: catEntries,
              });

              const unusedEligibleDays = Math.max(
                0,
                Number((currentBal.available - currentBal.advancedUnearned).toFixed(4))
              );
              const split = allocateUnusedLeaveDays(unusedEligibleDays, cat);
              const allocResDays = Number((split.carryForwardDays + split.expiredDays).toFixed(4));
              const settleResDays = Number(split.settlementDays.toFixed(4));
              const totalAllocated = Number((allocResDays + settleResDays).toFixed(4));

              if (totalAllocated <= 0) {
                skipped += 1;
                continue;
              }

              const nextRev = Number(existingProp?.revision || 0) + 1;
              const appendedEntries: LeaveLedgerEntry[] = [];

              if (allocResDays > 0) {
                const allocResEntry: LeaveLedgerEntry = {
                  id: `ALLOC_RES_${bounds.cycleKey}_${empId}_${cat.code}_r${nextRev}`,
                  companyId,
                  employeeId: empId,
                  categoryCode: cat.code,
                  leaveYearKey: bounds.leaveYearKey,
                  periodKey: bounds.cycleKey,
                  txType: 'ALLOCATION_RESERVATION',
                  daysDelta: 0,
                  allocationReservedDelta: allocResDays,
                  policyVersionId: policy.activeVersionId,
                  referenceId: propRef.id,
                  reason: `Draft allocation reservation (CF=${split.carryForwardDays}d, Expiry=${split.expiredDays}d) awaiting Company Admin approval`,
                  actorId: executedBy,
                  createdAt: nowIso,
                };
                ledgerCreates.push(allocResEntry);
                appendedEntries.push(allocResEntry);
              }

              if (settleResDays > 0) {
                const settleResEntry: LeaveLedgerEntry = {
                  id: `SETTLE_RES_${bounds.cycleKey}_${empId}_${cat.code}_r${nextRev}`,
                  companyId,
                  employeeId: empId,
                  categoryCode: cat.code,
                  leaveYearKey: bounds.leaveYearKey,
                  periodKey: bounds.cycleKey,
                  txType: 'SETTLEMENT_RESERVATION',
                  daysDelta: 0,
                  settlementReservedDelta: settleResDays,
                  policyVersionId: policy.activeVersionId,
                  referenceId: propRef.id,
                  reason: `Draft encashment reservation (${settleResDays}d) awaiting Company Admin approval`,
                  actorId: executedBy,
                  createdAt: nowIso,
                };
                ledgerCreates.push(settleResEntry);
                appendedEntries.push(settleResEntry);
              }

              const reconciled = reconcileLeaveCategoryBalance({
                categoryCode: cat.code,
                categoryName: cat.name,
                annualEntitlement: cat.annualEntitlement,
                entries: [...catEntries, ...appendedEntries],
              });
              nextCategories[cat.code] = {
                ...reconciled,
                activePolicyVersionId: policy.activeVersionId,
                leaveYearKey: bounds.leaveYearKey,
              };
              const legacyField = legacyMap[cat.code];
              if (legacyField) {
                legacyPatch[legacyField] = {
                  available: reconciled.available,
                  total: reconciled.creditedTotal,
                  used: reconciled.used,
                };
              }

              const draftProp: LeaveSettlementProposal = {
                id: propRef.id,
                companyId,
                employeeId: empId,
                employeeName: empName,
                managerEmployeeId: normalizeOptionalEmployeeId(freshEmpSnap.data()?.managerEmployeeId),
                categoryCode: cat.code,
                categoryName: cat.name,
                leaveYearKey: bounds.leaveYearKey,
                periodKey: bounds.cycleKey,
                periodStart: bounds.periodStartDate,
                periodEnd: bounds.periodEndDate,
                unusedDays: unusedEligibleDays,
                payableDays: settleResDays,
                carryForwardDays: split.carryForwardDays,
                expiredDays: split.expiredDays,
                allocationReservedDays: allocResDays,
                settlementReservedDays: settleResDays,
                revision: nextRev,
                calculationSnapshot: {
                  availableBeforeDraft: currentBal.available,
                  advancedUnearnedExcluded: currentBal.advancedUnearned,
                  allocationPriority: cat.allocationPriority,
                },
                processingDate: targetDate,
                status: 'Pending_Admin',
                policyVersionId: policy.activeVersionId,
                createdAt: existingProp?.createdAt || nowIso,
                updatedAt: nowIso,
              };
              proposalWrites.push({ ref: propRef, data: draftProp });
              drafted += 1;
            }

            // WRITES STRICTLY AFTER ALL READS
            for (const entry of ledgerCreates) {
              tx.create(db.doc(`companies/${companyId}/leave_ledger/${entry.id}`), stripUndefined(entry));
            }
            for (const pw of proposalWrites) {
              tx.set(pw.ref, stripUndefined(pw.data), { merge: true });
            }
            if (ledgerCreates.length > 0) {
              tx.set(
                balRef,
                {
                  ...existingBal,
                  companyId,
                  employeeId: empId,
                  categories: nextCategories,
                  activePolicyVersionId: policy.activeVersionId,
                  leaveYearKey: cycleChecks[0].bounds.leaveYearKey,
                  ...legacyPatch,
                  updatedAt: nowIso,
                },
                { merge: true }
              );
            }

            return { fenced: false as const, drafted, postponed, skipped };
          });

          if (empTxRes.fenced) {
            return {
              runId,
              companyId,
              targetDate,
              status: 'paused_for_continuation',
              policyVersionId: policy.activeVersionId,
              processedCount,
              draftCreatedCount,
              postponedCount,
              skippedCount,
              failedEmployeeIds: Array.from(failedSet),
              cursorEmpId,
              hasMore: true,
              fencedByNewerExecution: true,
            };
          }

          draftCreatedCount += empTxRes.drafted;
          postponedCount += empTxRes.postponed;
          skippedCount += empTxRes.skipped;
          failedSet.delete(empId);
        } catch (empErr: any) {
          failedSet.add(empId);
          console.warn(
            `[leave-allocation] failed employee ${empId} in ${companyId}: ${String(empErr?.message || 'unknown').slice(0, 140)}`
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
    const finalStatus: AllocationCycleRunResult['status'] = hasMore
      ? 'paused_for_continuation'
      : failedEmployeeIds.length > 0
        ? 'partial_failure'
        : 'completed';
    const finishedIso = new Date().toISOString();

    const fenced = await db.runTransaction(async (tx) => {
      const lockOwned = await verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId);
      if (!lockOwned) return true;
      tx.set(
        runRef,
        {
          id: runId,
          companyId,
          runType: 'SETTLEMENT_PROPOSAL',
          cycleKey: repCycleKey,
          targetDate,
          status: finalStatus,
          cursorEmpId: hasMore ? cursorEmpId : null,
          processedCount,
          draftCreatedCount,
          postponedCount,
          skippedCount,
          failedEmployeeIds,
          startedAt,
          updatedAt: finishedIso,
          ...(finalStatus !== 'paused_for_continuation' ? { completedAt: finishedIso } : {}),
        },
        { merge: true }
      );
      appendAuditLogInTx(tx, db, {
        companyId,
        actorEmployeeId: executedBy,
        actorRole: 'admin',
        action: 'LEAVE_ALLOCATION_CYCLE_INITIATED',
        targetType: 'leave_credit_run',
        targetId: runId,
        ipAddress,
        after: {
          status: finalStatus,
          targetDate,
          processedCount,
          draftCreatedCount,
          postponedCount,
          hasMore,
        },
      });
      return false;
    });

    if (
      !fenced &&
      (finalStatus === 'partial_failure' ||
        finalStatus === 'paused_for_continuation' ||
        draftCreatedCount > 0)
    ) {
      const adminRecipients = await resolveCompanyAdminRecipients(db, companyId);
      if (adminRecipients.length > 0) {
        await dispatchNotificationSafely(
          {
            eventType: 'LEAVE_SETTLEMENT_CYCLE_STATUS',
            companyId,
            category: 'leave',
            priority: finalStatus === 'partial_failure' ? 'important' : 'normal',
            title:
              finalStatus === 'partial_failure'
                ? 'Leave Settlement Cycle Partial Failure'
                : finalStatus === 'paused_for_continuation'
                  ? 'Leave Settlement Cycle Paused'
                  : 'Leave Settlement Proposals Ready',
            message: `Cycle ${runId} (${targetDate}) ${finalStatus}: ${draftCreatedCount} draft(s) created, ${postponedCount} postponed, ${failedEmployeeIds.length} failed.`,
            entityType: 'leave_credit_run',
            entityId: runId,
            actionUrl: '/settings?tab=leave-policy',
            idempotencyKey: `leave_alloc_cycle:${companyId}:${runId}:${finalStatus}:${draftCreatedCount}:${failedEmployeeIds.length}`,
          },
          adminRecipients,
          { db }
        );
      }
    }

    return {
      runId,
      companyId,
      targetDate,
      status: finalStatus,
      policyVersionId: policy.activeVersionId,
      processedCount,
      draftCreatedCount,
      postponedCount,
      skippedCount,
      failedEmployeeIds,
      cursorEmpId: hasMore ? cursorEmpId : null,
      hasMore,
      ...(fenced ? { fencedByNewerExecution: true } : {}),
    };
  } finally {
    await releaseCompanyLeaveLock(db, companyId, ownerExecId);
  }
}

/**
 * Company Admin approval of a Pending_Admin allocation/settlement draft.
 * Releases ALLOCATION_RESERVATION / SETTLEMENT_RESERVATION and posts final
 * CARRY_FORWARD_OUT/IN, APPROVED_SETTLEMENT (decimal days only), and EXPIRY entries.
 * Enforces self-approval restriction (actorId !== proposal.employeeId) and read-before-write.
 */
export async function approveAllocationProposal(params: {
  db?: Firestore;
  companyId: string;
  proposalId: string;
  actorId: string;
  reviewRemarks?: string;
  ipAddress?: string;
  lockTtlMs?: number;
}): Promise<{
  status: 'Approved' | 'locked';
  proposal?: LeaveSettlementProposal;
  approvedLedgerTxIds?: string[];
  error?: string;
}> {
  const db = params.db || getAdminDb();
  const {
    companyId,
    proposalId,
    actorId,
    reviewRemarks = '',
    ipAddress = 'server',
    lockTtlMs = LEAVE_ALLOCATION_CONFIG.LOCK_TTL_MS,
  } = params;

  if (!String(proposalId || '').trim()) {
    const err: any = new Error('proposalId is required.');
    err.statusCode = 400;
    throw err;
  }

  const ownerExecId = `APR_${proposalId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const lockOutcome = await acquireCompanyLeaveLock(db, {
    companyId,
    runId: proposalId,
    ownerExecId,
    operationType: 'leave_settlement',
    lockTtlMs,
  });
  if (!lockOutcome.acquired) {
    return {
      status: 'locked',
      error: `Company leave lock is currently held by ${lockOutcome.activeOperationType} (${lockOutcome.activeRunId}).`,
    };
  }

  try {
    const outcome = await db.runTransaction(async (tx) => {
      const propRef = db.doc(`companies/${companyId}/leave_settlement_proposals/${proposalId}`);
      const policyRef = db.doc(`companies/${companyId}/settings/leave_policy`);
      const versionsQuery = db
        .collection(`companies/${companyId}/settings/leave_policy/versions`)
        .orderBy('createdAt', 'desc')
        .limit(50);

      const [lockOwned, propSnap, policySnap, versionsSnap] = await Promise.all([
        verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId),
        tx.get(propRef),
        tx.get(policyRef),
        tx.get(versionsQuery),
      ]);

      if (!lockOwned) {
        const err: any = new Error('Lock expired or was taken over before approval commit.');
        err.statusCode = 409;
        throw err;
      }
      if (!propSnap.exists) {
        const err: any = new Error(`Allocation proposal ${proposalId} not found.`);
        err.statusCode = 404;
        throw err;
      }

      const prop = propSnap.data() as LeaveSettlementProposal;
      if (prop.companyId !== companyId) {
        const err: any = new Error('Forbidden: cross-company proposal access denied.');
        err.statusCode = 403;
        throw err;
      }
      if (prop.employeeId === actorId) {
        const err: any = new Error('Forbidden: Company Admin cannot approve their own allocation/settlement proposal.');
        err.statusCode = 403;
        throw err;
      }
      if (prop.status !== 'Pending_Admin') {
        const err: any = new Error(`Proposal ${proposalId} cannot be approved from status ${prop.status}.`);
        err.statusCode = 409;
        throw err;
      }

      const balRef = db.doc(`companies/${companyId}/leave_balances/${prop.employeeId}`);
      const empLedgerQuery = db
        .collection(`companies/${companyId}/leave_ledger`)
        .where('employeeId', '==', prop.employeeId);

      const [balSnap, empLedgerSnap] = await Promise.all([tx.get(balRef), tx.get(empLedgerQuery)]);

      const activePolicy = policySnap.exists ? (policySnap.data() as LeavePolicyConfig) : null;
      const versions = versionsSnap.docs.map((d) => d.data() as LeavePolicyVersionSnapshot);
      const effPolicy = pickEffectivePolicyForDate(versions, activePolicy, prop.periodEnd || prop.processingDate);
      const catConfig = (effPolicy?.categories || []).find((c) => c.code === prop.categoryCode);

      const rev = Number(prop.revision || 1);
      const allocResDays = Number(prop.allocationReservedDays || 0);
      const settleResDays = Number(prop.settlementReservedDays ?? prop.payableDays ?? 0);
      const carryForwardDays = Number(prop.carryForwardDays || 0);
      const payableDays = Number(prop.payableDays || 0);
      const expiredDays = Number(prop.expiredDays || 0);
      const nowIso = new Date().toISOString();

      const entriesToCreate: LeaveLedgerEntry[] = [];
      const approvedLedgerTxIds: string[] = [];

      if (allocResDays > 0) {
        const relAlloc: LeaveLedgerEntry = {
          id: `ALLOC_REL_${prop.id}_r${rev}`,
          companyId,
          employeeId: prop.employeeId,
          categoryCode: prop.categoryCode,
          leaveYearKey: prop.leaveYearKey,
          periodKey: prop.periodKey,
          txType: 'ALLOCATION_RESERVATION_RELEASE',
          daysDelta: 0,
          allocationReservedDelta: -allocResDays,
          policyVersionId: prop.policyVersionId,
          referenceId: prop.id,
          reason: `Release draft allocation reservation on approval (${prop.id})`,
          actorId,
          createdAt: nowIso,
        };
        entriesToCreate.push(relAlloc);
      }

      if (settleResDays > 0) {
        const relSettle: LeaveLedgerEntry = {
          id: `SETTLE_REL_${prop.id}_r${rev}`,
          companyId,
          employeeId: prop.employeeId,
          categoryCode: prop.categoryCode,
          leaveYearKey: prop.leaveYearKey,
          periodKey: prop.periodKey,
          txType: 'SETTLEMENT_RESERVATION_RELEASE',
          daysDelta: 0,
          settlementReservedDelta: -settleResDays,
          policyVersionId: prop.policyVersionId,
          referenceId: prop.id,
          reason: `Release draft settlement reservation on approval (${prop.id})`,
          actorId,
          createdAt: nowIso,
        };
        entriesToCreate.push(relSettle);
      }

      if (carryForwardDays > 0) {
        const transferId = `CF_XFER_${prop.periodKey}_${prop.employeeId}_${prop.categoryCode}_r${rev}`;
        const expiryDays = Number(catConfig?.carryForwardExpiryDays || 0);
        const expiryDate =
          expiryDays > 0 && prop.periodEnd ? addCalendarDaysIso(prop.periodEnd, expiryDays) : null;

        const cfOut: LeaveLedgerEntry = {
          id: `CF_OUT_${prop.periodKey}_${prop.employeeId}_${prop.categoryCode}_r${rev}`,
          companyId,
          employeeId: prop.employeeId,
          categoryCode: prop.categoryCode,
          leaveYearKey: prop.leaveYearKey,
          periodKey: prop.periodKey,
          txType: 'CARRY_FORWARD_OUT',
          daysDelta: -carryForwardDays,
          transferId,
          originPeriodKey: prop.periodKey,
          expiryDate,
          policyVersionId: prop.policyVersionId,
          referenceId: prop.id,
          reason: `Approved carry-forward out from ${prop.periodKey}`,
          actorId,
          createdAt: nowIso,
        };
        const cfIn: LeaveLedgerEntry = {
          id: `CF_IN_${prop.periodKey}_${prop.employeeId}_${prop.categoryCode}_r${rev}`,
          companyId,
          employeeId: prop.employeeId,
          categoryCode: prop.categoryCode,
          leaveYearKey: prop.leaveYearKey,
          periodKey: prop.periodKey,
          txType: 'CARRY_FORWARD_IN',
          daysDelta: carryForwardDays,
          transferId,
          originPeriodKey: prop.periodKey,
          expiryDate,
          policyVersionId: prop.policyVersionId,
          referenceId: prop.id,
          reason: `Approved carry-forward in from ${prop.periodKey}`,
          actorId,
          createdAt: nowIso,
        };
        entriesToCreate.push(cfOut, cfIn);
        approvedLedgerTxIds.push(cfOut.id, cfIn.id);
      }

      if (payableDays > 0) {
        const settleApr: LeaveLedgerEntry = {
          id: `SETTLE_APR_${prop.periodKey}_${prop.employeeId}_${prop.categoryCode}_r${rev}`,
          companyId,
          employeeId: prop.employeeId,
          categoryCode: prop.categoryCode,
          leaveYearKey: prop.leaveYearKey,
          periodKey: prop.periodKey,
          txType: 'APPROVED_SETTLEMENT',
          daysDelta: -payableDays,
          policyVersionId: prop.policyVersionId,
          referenceId: prop.id,
          reason: `Approved encashment settlement (${payableDays}d) for ${prop.periodKey}`,
          actorId,
          createdAt: nowIso,
        };
        entriesToCreate.push(settleApr);
        approvedLedgerTxIds.push(settleApr.id);
      }

      if (expiredDays > 0) {
        const expEntry: LeaveLedgerEntry = {
          id: `EXPIRY_${prop.periodKey}_${prop.employeeId}_${prop.categoryCode}_r${rev}`,
          companyId,
          employeeId: prop.employeeId,
          categoryCode: prop.categoryCode,
          leaveYearKey: prop.leaveYearKey,
          periodKey: prop.periodKey,
          txType: 'EXPIRY',
          daysDelta: -expiredDays,
          policyVersionId: prop.policyVersionId,
          referenceId: prop.id,
          reason: `Approved excess expiry (${expiredDays}d) for ${prop.periodKey}`,
          actorId,
          createdAt: nowIso,
        };
        entriesToCreate.push(expEntry);
        approvedLedgerTxIds.push(expEntry.id);
      }

      const existingBal = (balSnap.exists ? balSnap.data() : {}) as Partial<EmployeeLeaveBalanceBreakdown>;
      const allEmpLedger = empLedgerSnap.docs.map((d) => d.data() as LeaveLedgerEntry);
      const catEntries = allEmpLedger.filter((e) => e.categoryCode === prop.categoryCode);
      const reconciled = reconcileLeaveCategoryBalance({
        categoryCode: prop.categoryCode,
        categoryName: prop.categoryName,
        annualEntitlement: Number(catConfig?.annualEntitlement ?? existingBal.categories?.[prop.categoryCode]?.annualEntitlement ?? 0),
        entries: [...catEntries, ...entriesToCreate],
      });

      const nextCategories = {
        ...(existingBal.categories || {}),
        [prop.categoryCode]: {
          ...reconciled,
          activePolicyVersionId: prop.policyVersionId,
          leaveYearKey: prop.leaveYearKey,
        },
      };
      const legacyMap: Record<string, 'casualLeave' | 'sickLeave' | 'earnedLeave'> = {
        CL: 'casualLeave',
        SL: 'sickLeave',
        EL: 'earnedLeave',
      };
      const legacyPatch: Record<string, any> = {};
      const legacyField = legacyMap[prop.categoryCode];
      if (legacyField) {
        legacyPatch[legacyField] = {
          available: reconciled.available,
          total: reconciled.creditedTotal,
          used: reconciled.used,
        };
      }

      const updatedProp: LeaveSettlementProposal = {
        ...prop,
        status: 'Approved',
        reviewedBy: actorId,
        reviewedAt: nowIso,
        ...(reviewRemarks ? { reviewRemarks } : {}),
        approvedLedgerTxIds,
        updatedAt: nowIso,
      };

      // WRITES STRICTLY AFTER ALL READS
      for (const entry of entriesToCreate) {
        tx.create(db.doc(`companies/${companyId}/leave_ledger/${entry.id}`), stripUndefined(entry));
      }
      tx.set(
        balRef,
        {
          ...existingBal,
          companyId,
          employeeId: prop.employeeId,
          categories: nextCategories,
          ...legacyPatch,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      tx.set(propRef, stripUndefined(updatedProp), { merge: true });
      appendAuditLogInTx(tx, db, {
        companyId,
        actorEmployeeId: actorId,
        actorRole: 'admin',
        action: 'LEAVE_ALLOCATION_APPROVED',
        targetType: 'leave_settlement_proposal',
        targetId: prop.id,
        ipAddress,
        after: {
          employeeId: prop.employeeId,
          categoryCode: prop.categoryCode,
          periodKey: prop.periodKey,
          carryForwardDays,
          payableDays,
          expiredDays,
          approvedLedgerTxIds,
        },
      });

      return { proposal: updatedProp, approvedLedgerTxIds };
    });

    const empRecipient = await resolveEmployeeRecipient(db, companyId, outcome.proposal.employeeId);
    if (empRecipient) {
      await dispatchNotificationSafely(
        {
          eventType: 'LEAVE_SETTLEMENT_APPROVED',
          companyId,
          category: 'leave',
          title: 'Leave Settlement Approved',
          message: `Your ${outcome.proposal.categoryCode} settlement for ${outcome.proposal.periodKey} has been approved (${outcome.proposal.carryForwardDays ?? 0}d carry-forward, ${outcome.proposal.payableDays ?? 0}d payable).`,
          entityType: 'leave_settlement_proposal',
          entityId: outcome.proposal.id,
          actionUrl: '/leave',
          idempotencyKey: `leave_settlement_approved:${companyId}:${outcome.proposal.id}:rev${outcome.proposal.revision ?? 1}`,
        },
        [empRecipient],
        { db }
      );
    }

    return { status: 'Approved', ...outcome };
  } finally {
    await releaseCompanyLeaveLock(db, companyId, ownerExecId);
  }
}

/**
 * Company Admin rejection of a Pending_Admin allocation/settlement draft.
 * Releases ALLOCATION_RESERVATION / SETTLEMENT_RESERVATION exact-once back to available.
 * Zero final ledger allocations are posted.
 */
export async function rejectAllocationProposal(params: {
  db?: Firestore;
  companyId: string;
  proposalId: string;
  actorId: string;
  reviewRemarks: string;
  ipAddress?: string;
  lockTtlMs?: number;
}): Promise<{
  status: 'Rejected' | 'locked';
  proposal?: LeaveSettlementProposal;
  error?: string;
}> {
  const db = params.db || getAdminDb();
  const {
    companyId,
    proposalId,
    actorId,
    reviewRemarks,
    ipAddress = 'server',
    lockTtlMs = LEAVE_ALLOCATION_CONFIG.LOCK_TTL_MS,
  } = params;

  if (!String(proposalId || '').trim() || !String(reviewRemarks || '').trim()) {
    const err: any = new Error('proposalId and non-empty reviewRemarks are required.');
    err.statusCode = 400;
    throw err;
  }

  const ownerExecId = `REJ_${proposalId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const lockOutcome = await acquireCompanyLeaveLock(db, {
    companyId,
    runId: proposalId,
    ownerExecId,
    operationType: 'leave_settlement',
    lockTtlMs,
  });
  if (!lockOutcome.acquired) {
    return {
      status: 'locked',
      error: `Company leave lock is currently held by ${lockOutcome.activeOperationType} (${lockOutcome.activeRunId}).`,
    };
  }

  try {
    const updatedProp = await db.runTransaction(async (tx) => {
      const propRef = db.doc(`companies/${companyId}/leave_settlement_proposals/${proposalId}`);
      const [lockOwned, propSnap] = await Promise.all([
        verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId),
        tx.get(propRef),
      ]);

      if (!lockOwned) {
        const err: any = new Error('Lock expired or was taken over before rejection commit.');
        err.statusCode = 409;
        throw err;
      }
      if (!propSnap.exists) {
        const err: any = new Error(`Allocation proposal ${proposalId} not found.`);
        err.statusCode = 404;
        throw err;
      }

      const prop = propSnap.data() as LeaveSettlementProposal;
      if (prop.companyId !== companyId) {
        const err: any = new Error('Forbidden: cross-company proposal access denied.');
        err.statusCode = 403;
        throw err;
      }
      if (prop.employeeId === actorId) {
        const err: any = new Error('Forbidden: Company Admin cannot reject their own allocation/settlement proposal.');
        err.statusCode = 403;
        throw err;
      }
      if (prop.status !== 'Pending_Admin') {
        const err: any = new Error(`Proposal ${proposalId} cannot be rejected from status ${prop.status}.`);
        err.statusCode = 409;
        throw err;
      }

      const balRef = db.doc(`companies/${companyId}/leave_balances/${prop.employeeId}`);
      const empLedgerQuery = db
        .collection(`companies/${companyId}/leave_ledger`)
        .where('employeeId', '==', prop.employeeId);
      const [balSnap, empLedgerSnap] = await Promise.all([tx.get(balRef), tx.get(empLedgerQuery)]);

      const rev = Number(prop.revision || 1);
      const allocResDays = Number(prop.allocationReservedDays || 0);
      const settleResDays = Number(prop.settlementReservedDays ?? prop.payableDays ?? 0);
      const nowIso = new Date().toISOString();
      const entriesToCreate: LeaveLedgerEntry[] = [];

      if (allocResDays > 0) {
        entriesToCreate.push({
          id: `ALLOC_REL_${prop.id}_r${rev}`,
          companyId,
          employeeId: prop.employeeId,
          categoryCode: prop.categoryCode,
          leaveYearKey: prop.leaveYearKey,
          periodKey: prop.periodKey,
          txType: 'ALLOCATION_RESERVATION_RELEASE',
          daysDelta: 0,
          allocationReservedDelta: -allocResDays,
          policyVersionId: prop.policyVersionId,
          referenceId: prop.id,
          reason: `Release draft allocation reservation on rejection: ${reviewRemarks}`,
          actorId,
          createdAt: nowIso,
        });
      }
      if (settleResDays > 0) {
        entriesToCreate.push({
          id: `SETTLE_REL_${prop.id}_r${rev}`,
          companyId,
          employeeId: prop.employeeId,
          categoryCode: prop.categoryCode,
          leaveYearKey: prop.leaveYearKey,
          periodKey: prop.periodKey,
          txType: 'SETTLEMENT_RESERVATION_RELEASE',
          daysDelta: 0,
          settlementReservedDelta: -settleResDays,
          policyVersionId: prop.policyVersionId,
          referenceId: prop.id,
          reason: `Release draft settlement reservation on rejection: ${reviewRemarks}`,
          actorId,
          createdAt: nowIso,
        });
      }

      const existingBal = (balSnap.exists ? balSnap.data() : {}) as Partial<EmployeeLeaveBalanceBreakdown>;
      const allEmpLedger = empLedgerSnap.docs.map((d) => d.data() as LeaveLedgerEntry);
      const catEntries = allEmpLedger.filter((e) => e.categoryCode === prop.categoryCode);
      const reconciled = reconcileLeaveCategoryBalance({
        categoryCode: prop.categoryCode,
        categoryName: prop.categoryName,
        annualEntitlement: Number(existingBal.categories?.[prop.categoryCode]?.annualEntitlement ?? 0),
        entries: [...catEntries, ...entriesToCreate],
      });
      const nextCategories = {
        ...(existingBal.categories || {}),
        [prop.categoryCode]: {
          ...reconciled,
          activePolicyVersionId: prop.policyVersionId,
          leaveYearKey: prop.leaveYearKey,
        },
      };
      const legacyMap: Record<string, 'casualLeave' | 'sickLeave' | 'earnedLeave'> = {
        CL: 'casualLeave',
        SL: 'sickLeave',
        EL: 'earnedLeave',
      };
      const legacyPatch: Record<string, any> = {};
      const legacyField = legacyMap[prop.categoryCode];
      if (legacyField) {
        legacyPatch[legacyField] = {
          available: reconciled.available,
          total: reconciled.creditedTotal,
          used: reconciled.used,
        };
      }

      const nextProp: LeaveSettlementProposal = {
        ...prop,
        status: 'Rejected',
        reviewedBy: actorId,
        reviewedAt: nowIso,
        reviewRemarks: reviewRemarks.trim(),
        updatedAt: nowIso,
      };

      // WRITES STRICTLY AFTER ALL READS
      for (const entry of entriesToCreate) {
        tx.create(db.doc(`companies/${companyId}/leave_ledger/${entry.id}`), stripUndefined(entry));
      }
      tx.set(
        balRef,
        {
          ...existingBal,
          companyId,
          employeeId: prop.employeeId,
          categories: nextCategories,
          ...legacyPatch,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      tx.set(propRef, stripUndefined(nextProp), { merge: true });
      appendAuditLogInTx(tx, db, {
        companyId,
        actorEmployeeId: actorId,
        actorRole: 'admin',
        action: 'LEAVE_ALLOCATION_REJECTED',
        targetType: 'leave_settlement_proposal',
        targetId: prop.id,
        ipAddress,
        after: {
          employeeId: prop.employeeId,
          categoryCode: prop.categoryCode,
          periodKey: prop.periodKey,
          reviewRemarks: reviewRemarks.trim(),
        },
      });

      return nextProp;
    });

    const empRecipient = await resolveEmployeeRecipient(db, companyId, updatedProp.employeeId);
    if (empRecipient) {
      await dispatchNotificationSafely(
        {
          eventType: 'LEAVE_SETTLEMENT_REJECTED',
          companyId,
          category: 'leave',
          priority: 'important',
          title: 'Leave Settlement Proposal Rejected',
          message: `Your ${updatedProp.categoryCode} settlement proposal for ${updatedProp.periodKey} was rejected.`,
          entityType: 'leave_settlement_proposal',
          entityId: updatedProp.id,
          actionUrl: '/leave',
          idempotencyKey: `leave_settlement_rejected:${companyId}:${updatedProp.id}:rev${updatedProp.revision ?? 1}`,
        },
        [empRecipient],
        { db }
      );
    }

    return { status: 'Rejected', proposal: updatedProp };
  } finally {
    await releaseCompanyLeaveLock(db, companyId, ownerExecId);
  }
}

/**
 * Explicit recalculation of a Pending_Admin, Rejected, or Postponed_PendingLeave proposal
 * using live leave_ledger and leave_requests data.
 */
export async function recalculateAllocationProposal(params: {
  db?: Firestore;
  companyId: string;
  proposalId: string;
  actorId: string;
  ipAddress?: string;
  lockTtlMs?: number;
}): Promise<{
  status: LeaveSettlementProposal['status'] | 'locked';
  proposal?: LeaveSettlementProposal;
  error?: string;
}> {
  const db = params.db || getAdminDb();
  const {
    companyId,
    proposalId,
    actorId,
    ipAddress = 'server',
    lockTtlMs = LEAVE_ALLOCATION_CONFIG.LOCK_TTL_MS,
  } = params;

  if (!String(proposalId || '').trim()) {
    const err: any = new Error('proposalId is required.');
    err.statusCode = 400;
    throw err;
  }

  const ownerExecId = `RECALC_${proposalId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const lockOutcome = await acquireCompanyLeaveLock(db, {
    companyId,
    runId: proposalId,
    ownerExecId,
    operationType: 'leave_settlement',
    lockTtlMs,
  });
  if (!lockOutcome.acquired) {
    return {
      status: 'locked',
      error: `Company leave lock is currently held by ${lockOutcome.activeOperationType} (${lockOutcome.activeRunId}).`,
    };
  }

  try {
    const nextProp = await db.runTransaction(async (tx) => {
      const propRef = db.doc(`companies/${companyId}/leave_settlement_proposals/${proposalId}`);
      const policyRef = db.doc(`companies/${companyId}/settings/leave_policy`);
      const versionsQuery = db
        .collection(`companies/${companyId}/settings/leave_policy/versions`)
        .orderBy('createdAt', 'desc')
        .limit(50);

      const [lockOwned, propSnap, policySnap, versionsSnap] = await Promise.all([
        verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId),
        tx.get(propRef),
        tx.get(policyRef),
        tx.get(versionsQuery),
      ]);

      if (!lockOwned) {
        const err: any = new Error('Lock expired or was taken over before recalculation commit.');
        err.statusCode = 409;
        throw err;
      }
      if (!propSnap.exists) {
        const err: any = new Error(`Allocation proposal ${proposalId} not found.`);
        err.statusCode = 404;
        throw err;
      }

      const prop = propSnap.data() as LeaveSettlementProposal;
      if (prop.companyId !== companyId) {
        const err: any = new Error('Forbidden: cross-company proposal access denied.');
        err.statusCode = 403;
        throw err;
      }
      if (prop.status === 'Approved' || prop.status === 'Reversed') {
        const err: any = new Error(`Cannot recalculate proposal in ${prop.status} status.`);
        err.statusCode = 409;
        throw err;
      }

      const balRef = db.doc(`companies/${companyId}/leave_balances/${prop.employeeId}`);
      const empReqsQuery = db
        .collection(`companies/${companyId}/leave_requests`)
        .where('employeeId', '==', prop.employeeId);
      const empLedgerQuery = db
        .collection(`companies/${companyId}/leave_ledger`)
        .where('employeeId', '==', prop.employeeId);

      const [balSnap, empSnap, empReqsSnap, empLedgerSnap] = await Promise.all([
        tx.get(balRef),
        tx.get(db.doc(`companies/${companyId}/employees/${prop.employeeId}`)),
        tx.get(empReqsQuery),
        tx.get(empLedgerQuery),
      ]);

      const activePolicy = policySnap.exists ? (policySnap.data() as LeavePolicyConfig) : null;
      const versions = versionsSnap.docs.map((d) => d.data() as LeavePolicyVersionSnapshot);
      const effPolicy = pickEffectivePolicyForDate(versions, activePolicy, prop.periodEnd || prop.processingDate);
      const cat = (effPolicy?.categories || []).find((c) => c.code === prop.categoryCode);
      if (!effPolicy || !cat || !cat.enabled) {
        const err: any = new Error(`Category ${prop.categoryCode} is no longer enabled in effective policy.`);
        err.statusCode = 400;
        throw err;
      }

      const nowIso = new Date().toISOString();
      const oldRev = Number(prop.revision || 1);
      const entriesToCreate: LeaveLedgerEntry[] = [];

      if (prop.status === 'Pending_Admin') {
        const oldAlloc = Number(prop.allocationReservedDays || 0);
        const oldSettle = Number(prop.settlementReservedDays ?? prop.payableDays ?? 0);
        if (oldAlloc > 0) {
          entriesToCreate.push({
            id: `ALLOC_REL_${prop.id}_r${oldRev}`,
            companyId,
            employeeId: prop.employeeId,
            categoryCode: prop.categoryCode,
            leaveYearKey: prop.leaveYearKey,
            periodKey: prop.periodKey,
            txType: 'ALLOCATION_RESERVATION_RELEASE',
            daysDelta: 0,
            allocationReservedDelta: -oldAlloc,
            policyVersionId: prop.policyVersionId,
            referenceId: prop.id,
            reason: `Release prior draft allocation reservation for recalculation (${prop.id})`,
            actorId,
            createdAt: nowIso,
          });
        }
        if (oldSettle > 0) {
          entriesToCreate.push({
            id: `SETTLE_REL_${prop.id}_r${oldRev}`,
            companyId,
            employeeId: prop.employeeId,
            categoryCode: prop.categoryCode,
            leaveYearKey: prop.leaveYearKey,
            periodKey: prop.periodKey,
            txType: 'SETTLEMENT_RESERVATION_RELEASE',
            daysDelta: 0,
            settlementReservedDelta: -oldSettle,
            policyVersionId: prop.policyVersionId,
            referenceId: prop.id,
            reason: `Release prior draft settlement reservation for recalculation (${prop.id})`,
            actorId,
            createdAt: nowIso,
          });
        }
      }

      const allEmpLedger = empLedgerSnap.docs.map((d) => d.data() as LeaveLedgerEntry);
      const catEntriesAfterRelease = [
        ...allEmpLedger.filter((e) => e.categoryCode === prop.categoryCode),
        ...entriesToCreate,
      ];

      const pendingReqs = empReqsSnap.docs
        .map((d) => d.data() || {})
        .filter((r) => PENDING_LEAVE_STATUSES.has(String(r.status || '')));
      const hasOverlappingPending = pendingReqs.some((r) => {
        const reqCat = String(r.categoryCode || '').trim();
        const matchesCat = !reqCat || reqCat === prop.categoryCode;
        return (
          matchesCat &&
          datesOverlap(
            String(r.fromDate || ''),
            String(r.toDate || r.fromDate || ''),
            prop.periodStart,
            prop.periodEnd
          )
        );
      });

      const nextRev = oldRev + 1;
      let updatedProp: LeaveSettlementProposal;

      if (hasOverlappingPending) {
        updatedProp = {
          ...prop,
          managerEmployeeId: empSnap.exists
            ? normalizeOptionalEmployeeId(empSnap.data()?.managerEmployeeId)
            : prop.managerEmployeeId !== undefined
              ? normalizeOptionalEmployeeId(prop.managerEmployeeId)
              : null,
          unusedDays: 0,
          payableDays: 0,
          carryForwardDays: 0,
          expiredDays: 0,
          allocationReservedDays: 0,
          settlementReservedDays: 0,
          revision: nextRev,
          status: 'Postponed_PendingLeave',
          policyVersionId: effPolicy.activeVersionId,
          updatedAt: nowIso,
        };
      } else {
        const liveBal = reconcileLeaveCategoryBalance({
          categoryCode: prop.categoryCode,
          categoryName: prop.categoryName,
          annualEntitlement: cat.annualEntitlement,
          entries: catEntriesAfterRelease,
        });
        const unusedEligibleDays = Math.max(
          0,
          Number((liveBal.available - liveBal.advancedUnearned).toFixed(4))
        );
        const split = allocateUnusedLeaveDays(unusedEligibleDays, cat);
        const allocResDays = Number((split.carryForwardDays + split.expiredDays).toFixed(4));
        const settleResDays = Number(split.settlementDays.toFixed(4));

        if (allocResDays > 0) {
          entriesToCreate.push({
            id: `ALLOC_RES_${prop.periodKey}_${prop.employeeId}_${prop.categoryCode}_r${nextRev}`,
            companyId,
            employeeId: prop.employeeId,
            categoryCode: prop.categoryCode,
            leaveYearKey: prop.leaveYearKey,
            periodKey: prop.periodKey,
            txType: 'ALLOCATION_RESERVATION',
            daysDelta: 0,
            allocationReservedDelta: allocResDays,
            policyVersionId: effPolicy.activeVersionId,
            referenceId: prop.id,
            reason: `Recalculated draft allocation reservation (CF=${split.carryForwardDays}d, Expiry=${split.expiredDays}d)`,
            actorId,
            createdAt: nowIso,
          });
        }
        if (settleResDays > 0) {
          entriesToCreate.push({
            id: `SETTLE_RES_${prop.periodKey}_${prop.employeeId}_${prop.categoryCode}_r${nextRev}`,
            companyId,
            employeeId: prop.employeeId,
            categoryCode: prop.categoryCode,
            leaveYearKey: prop.leaveYearKey,
            periodKey: prop.periodKey,
            txType: 'SETTLEMENT_RESERVATION',
            daysDelta: 0,
            settlementReservedDelta: settleResDays,
            policyVersionId: effPolicy.activeVersionId,
            referenceId: prop.id,
            reason: `Recalculated draft settlement reservation (${settleResDays}d)`,
            actorId,
            createdAt: nowIso,
          });
        }

        updatedProp = {
          ...prop,
          managerEmployeeId: empSnap.exists
            ? normalizeOptionalEmployeeId(empSnap.data()?.managerEmployeeId)
            : prop.managerEmployeeId !== undefined
              ? normalizeOptionalEmployeeId(prop.managerEmployeeId)
              : null,
          unusedDays: unusedEligibleDays,
          payableDays: settleResDays,
          carryForwardDays: split.carryForwardDays,
          expiredDays: split.expiredDays,
          allocationReservedDays: allocResDays,
          settlementReservedDays: settleResDays,
          revision: nextRev,
          status: 'Pending_Admin',
          policyVersionId: effPolicy.activeVersionId,
          calculationSnapshot: {
            availableBeforeDraft: liveBal.available,
            advancedUnearnedExcluded: liveBal.advancedUnearned,
            allocationPriority: cat.allocationPriority,
          },
          updatedAt: nowIso,
        };
      }

      const existingBal = (balSnap.exists ? balSnap.data() : {}) as Partial<EmployeeLeaveBalanceBreakdown>;
      const reconciled = reconcileLeaveCategoryBalance({
        categoryCode: prop.categoryCode,
        categoryName: prop.categoryName,
        annualEntitlement: cat.annualEntitlement,
        entries: [...allEmpLedger.filter((e) => e.categoryCode === prop.categoryCode), ...entriesToCreate],
      });
      const nextCategories = {
        ...(existingBal.categories || {}),
        [prop.categoryCode]: {
          ...reconciled,
          activePolicyVersionId: effPolicy.activeVersionId,
          leaveYearKey: prop.leaveYearKey,
        },
      };
      const legacyMap: Record<string, 'casualLeave' | 'sickLeave' | 'earnedLeave'> = {
        CL: 'casualLeave',
        SL: 'sickLeave',
        EL: 'earnedLeave',
      };
      const legacyPatch: Record<string, any> = {};
      const legacyField = legacyMap[prop.categoryCode];
      if (legacyField) {
        legacyPatch[legacyField] = {
          available: reconciled.available,
          total: reconciled.creditedTotal,
          used: reconciled.used,
        };
      }

      // WRITES STRICTLY AFTER ALL READS
      for (const entry of entriesToCreate) {
        tx.create(db.doc(`companies/${companyId}/leave_ledger/${entry.id}`), stripUndefined(entry));
      }
      if (entriesToCreate.length > 0) {
        tx.set(
          balRef,
          {
            ...existingBal,
            companyId,
            employeeId: prop.employeeId,
            categories: nextCategories,
            ...legacyPatch,
            updatedAt: nowIso,
          },
          { merge: true }
        );
      }
      tx.set(propRef, stripUndefined(updatedProp), { merge: true });
      appendAuditLogInTx(tx, db, {
        companyId,
        actorEmployeeId: actorId,
        actorRole: 'admin',
        action: 'LEAVE_ALLOCATION_RECALCULATED',
        targetType: 'leave_settlement_proposal',
        targetId: prop.id,
        ipAddress,
        after: {
          status: updatedProp.status,
          revision: updatedProp.revision,
          carryForwardDays: updatedProp.carryForwardDays,
          payableDays: updatedProp.payableDays,
          expiredDays: updatedProp.expiredDays,
        },
      });

      return updatedProp;
    });

    return { status: nextProp.status, proposal: nextProp };
  } finally {
    await releaseCompanyLeaveLock(db, companyId, ownerExecId);
  }
}

/**
 * Processes expired CARRY_FORWARD_IN entries where entry.expiryDate < targetDate.
 * Deterministic CF_EXPIRY_${cfInId} prevents duplicate expiry deductions.
 */
export async function processCarryForwardExpiry(params: {
  db?: Firestore;
  companyId: string;
  targetDate?: string;
  runId?: string;
  executedBy: string;
  ipAddress?: string;
  lockTtlMs?: number;
  batchSize?: number;
  maxExecutionMs?: number;
  maxEmployeesPerRun?: number;
  cursorEmpId?: string | null;
  retryFailedOnly?: boolean;
}): Promise<{
  status: 'completed' | 'paused_for_continuation' | 'partial_failure' | 'locked';
  runId: string;
  targetDate: string;
  expiredCount: number;
  expiredDaysTotal: number;
  processedCount: number;
  failedEmployeeIds: string[];
  cursorEmpId: string | null;
  hasMore: boolean;
  fencedByNewerExecution?: boolean;
}> {
  const db = params.db || getAdminDb();
  const {
    companyId,
    executedBy,
    ipAddress = 'server',
    lockTtlMs = LEAVE_ALLOCATION_CONFIG.LOCK_TTL_MS,
    batchSize = LEAVE_ALLOCATION_CONFIG.BATCH_SIZE,
    maxExecutionMs = LEAVE_ALLOCATION_CONFIG.MAX_EXECUTION_MS,
    maxEmployeesPerRun,
    retryFailedOnly = false,
  } = params;

  const startMs = Date.now();
  const tz = await resolveTenantAuthoritativeTimezone(db, companyId);
  const targetDate =
    normalizeToIsoDateString(params.targetDate || '') || getCompanyNowParts(tz).dateStr;

  const runId = String(params.runId || `CF_EXP_${targetDate.slice(0, 7)}`).trim();
  const runRef = db.doc(`companies/${companyId}/leave_credit_runs/${runId}`);
  const ownerExecId = `${runId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const lockOutcome = await acquireCompanyLeaveLock(db, {
    companyId,
    runId,
    ownerExecId,
    operationType: 'leave_allocation',
    lockTtlMs,
  });

  if (!lockOutcome.acquired) {
    return {
      status: 'locked',
      runId,
      targetDate,
      expiredCount: 0,
      expiredDaysTotal: 0,
      processedCount: 0,
      failedEmployeeIds: [],
      cursorEmpId: null,
      hasMore: false,
    };
  }

  try {
    const existingRunSnap = await runRef.get();
    const existingRunData = existingRunSnap.exists ? (existingRunSnap.data() as Record<string, any>) : null;
    const isResumingPaused = existingRunData?.status === 'paused_for_continuation';
    const isRetryingFailed = Boolean(retryFailedOnly);

    let cursorEmpId: string | null =
      params.cursorEmpId !== undefined
        ? params.cursorEmpId
        : isResumingPaused
          ? existingRunData?.cursorEmpId || null
          : null;

    let processedCount =
      isResumingPaused || isRetryingFailed ? Number(existingRunData?.processedCount || 0) : 0;
    let expiredCount =
      isResumingPaused || isRetryingFailed ? Number(existingRunData?.expiredCount || 0) : 0;
    let expiredDaysTotal =
      isResumingPaused || isRetryingFailed ? Number(existingRunData?.expiredDaysTotal || 0) : 0;
    const failedSet = new Set<string>(
      isResumingPaused || isRetryingFailed && Array.isArray(existingRunData?.failedEmployeeIds)
        ? existingRunData.failedEmployeeIds
        : []
    );

    const startedAt = existingRunData?.startedAt || new Date().toISOString();
    await runRef.set(
      {
        id: runId,
        companyId,
        runType: 'CARRY_FORWARD_EXPIRY',
        cycleKey: targetDate.slice(0, 7),
        targetDate,
        status: 'running',
        cursorEmpId,
        processedCount,
        expiredCount,
        expiredDaysTotal,
        failedEmployeeIds: Array.from(failedSet),
        startedAt,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );

    let lastLockRenewMs = Date.now();
    let lockFenced = false;
    const lockRenewIntervalMs = Math.max(20, Math.floor(lockTtlMs / 3));
    const maybeRenewLock = async (): Promise<boolean> => {
      if (Date.now() - lastLockRenewMs < lockRenewIntervalMs) return true;
      const ok = await renewCompanyLeaveLock(db, companyId, ownerExecId, lockTtlMs);
      if (!ok) {
        lockFenced = true;
        return false;
      }
      lastLockRenewMs = Date.now();
      return true;
    };

    const expireForEmployee = async (empId: string) => {
      if (!(await maybeRenewLock())) return;
      const res = await db.runTransaction(async (tx) => {
        const balRef = db.doc(`companies/${companyId}/leave_balances/${empId}`);
        const empLedgerQuery = db
          .collection(`companies/${companyId}/leave_ledger`)
          .where('employeeId', '==', empId);

        const [lockOwned, balSnap, empLedgerSnap] = await Promise.all([
          verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId),
          tx.get(balRef),
          tx.get(empLedgerQuery),
        ]);
        if (!lockOwned) return { fenced: true as const, count: 0, days: 0 };

        const existingIds = new Set(empLedgerSnap.docs.map((d) => d.id));
        const allEmpLedger = empLedgerSnap.docs.map((d) => d.data() as LeaveLedgerEntry);
        const cfEntries = allEmpLedger.filter((entry) => {
          if (entry.txType !== 'CARRY_FORWARD_IN') return false;
          const expDate = entry.expiryDate ? normalizeToIsoDateString(entry.expiryDate) : '';
          return Boolean(expDate && expDate < targetDate && Number(entry.daysDelta || 0) > 0);
        });
        if (cfEntries.length === 0) return { fenced: false as const, count: 0, days: 0 };

        const existingBal = (balSnap.exists ? balSnap.data() : {}) as Partial<EmployeeLeaveBalanceBreakdown>;
        const nextCategories = { ...(existingBal.categories || {}) };
        const legacyPatch: Record<string, any> = {};
        const legacyMap: Record<string, 'casualLeave' | 'sickLeave' | 'earnedLeave'> = {
          CL: 'casualLeave',
          SL: 'sickLeave',
          EL: 'earnedLeave',
        };

        const nowIso = new Date().toISOString();
        const creates: LeaveLedgerEntry[] = [];
        let count = 0;
        let days = 0;

        for (const cfIn of cfEntries) {
          const expTxId = `CF_EXPIRY_${cfIn.id}`;
          if (existingIds.has(expTxId)) continue;

          const catEntries = [
            ...allEmpLedger.filter((e) => e.categoryCode === cfIn.categoryCode),
            ...creates.filter((e) => e.categoryCode === cfIn.categoryCode),
          ];
          const curBal = reconcileLeaveCategoryBalance({
            categoryCode: cfIn.categoryCode,
            categoryName: cfIn.categoryCode,
            annualEntitlement: Number(existingBal.categories?.[cfIn.categoryCode]?.annualEntitlement ?? 0),
            entries: catEntries,
          });
          const expirable = Number(
            Math.min(Number(cfIn.daysDelta || 0), Math.max(0, curBal.available)).toFixed(4)
          );
          if (expirable <= 0) continue;

          const expEntry: LeaveLedgerEntry = {
            id: expTxId,
            companyId,
            employeeId: empId,
            categoryCode: cfIn.categoryCode,
            leaveYearKey: cfIn.leaveYearKey,
            periodKey: cfIn.periodKey,
            txType: 'EXPIRY',
            daysDelta: -expirable,
            originPeriodKey: cfIn.originPeriodKey,
            transferId: cfIn.transferId,
            expiryDate: cfIn.expiryDate,
            policyVersionId: cfIn.policyVersionId,
            referenceId: cfIn.id,
            reason: `Carry-forward expired after ${cfIn.expiryDate}`,
            actorId: executedBy,
            createdAt: nowIso,
          };
          creates.push(expEntry);
          count += 1;
          days = Number((days + expirable).toFixed(4));

          const updatedBal = reconcileLeaveCategoryBalance({
            categoryCode: cfIn.categoryCode,
            categoryName: cfIn.categoryCode,
            annualEntitlement: Number(existingBal.categories?.[cfIn.categoryCode]?.annualEntitlement ?? 0),
            entries: [...catEntries, expEntry],
          });
          nextCategories[cfIn.categoryCode] = {
            ...updatedBal,
            activePolicyVersionId: cfIn.policyVersionId,
            leaveYearKey: cfIn.leaveYearKey,
          };
          const legacyField = legacyMap[cfIn.categoryCode];
          if (legacyField) {
            legacyPatch[legacyField] = {
              available: updatedBal.available,
              total: updatedBal.creditedTotal,
              used: updatedBal.used,
            };
          }
        }

        for (const entry of creates) {
          tx.create(db.doc(`companies/${companyId}/leave_ledger/${entry.id}`), stripUndefined(entry));
        }
        if (creates.length > 0) {
          tx.set(
            balRef,
            {
              ...existingBal,
              companyId,
              employeeId: empId,
              categories: nextCategories,
              ...legacyPatch,
              updatedAt: nowIso,
            },
            { merge: true }
          );
          appendAuditLogInTx(tx, db, {
            companyId,
            actorEmployeeId: executedBy,
            actorRole: 'admin',
            action: 'LEAVE_CARRY_FORWARD_EXPIRED',
            targetType: 'leave_balance',
            targetId: empId,
            ipAddress,
            after: { targetDate, expiredCount: count, expiredDays: days },
          });
        }
        return { fenced: false as const, count, days };
      });

      if (res.fenced) {
        lockFenced = true;
        return;
      }
      expiredCount += res.count;
      expiredDaysTotal = Number((expiredDaysTotal + res.days).toFixed(4));
      if (res.count > 0) {
        expiredByEmployee.push({ employeeId: empId, count: res.count, days: res.days });
      }
    };

    const expiredByEmployee: Array<{ employeeId: string; count: number; days: number }> = [];

    const safeBatchSize = Math.max(1, Math.min(100, Math.trunc(batchSize)));
    let hasMore = !isRetryingFailed;
    let timedOut = Date.now() - startMs >= maxExecutionMs;
    let processedThisRun = 0;

    if (isRetryingFailed) {
      for (const retryEmpId of Array.from(failedSet)) {
        if (
          Date.now() - startMs >= maxExecutionMs ||
          (typeof maxEmployeesPerRun === 'number' && processedThisRun >= maxEmployeesPerRun)
        ) {
          timedOut = true;
          hasMore = true;
          break;
        }
        try {
          await expireForEmployee(retryEmpId);
          if (lockFenced) {
            timedOut = true;
            hasMore = true;
            break;
          }
          failedSet.delete(retryEmpId);
        } catch (empErr: any) {
          failedSet.add(retryEmpId);
          console.warn(
            `[cf-expiry] retry failed employee ${retryEmpId} in ${companyId}: ${String(empErr?.message || 'unknown').slice(0, 140)}`
          );
        }
        processedThisRun += 1;
      }
    }

    while (!isRetryingFailed && hasMore && !timedOut) {
      if (
        Date.now() - startMs >= maxExecutionMs ||
        (typeof maxEmployeesPerRun === 'number' && processedThisRun >= maxEmployeesPerRun)
      ) {
        timedOut = true;
        break;
      }

      const remainingLimit =
        typeof maxEmployeesPerRun === 'number'
          ? Math.max(1, Math.min(safeBatchSize, maxEmployeesPerRun - processedThisRun))
          : safeBatchSize;

      let empQuery = db
        .collection(`companies/${companyId}/employees`)
        .orderBy(FieldPath.documentId())
        .limit(remainingLimit);
      if (cursorEmpId) {
        empQuery = db
          .collection(`companies/${companyId}/employees`)
          .orderBy(FieldPath.documentId())
          .startAfter(cursorEmpId)
          .limit(remainingLimit);
      }

      const empSnap = await empQuery.get();
      if (empSnap.empty) {
        hasMore = false;
        break;
      }

      for (const empDoc of empSnap.docs) {
        if (
          Date.now() - startMs >= maxExecutionMs ||
          (typeof maxEmployeesPerRun === 'number' && processedThisRun >= maxEmployeesPerRun)
        ) {
          timedOut = true;
          break;
        }

        const emp = empDoc.data() as EmployeeDirectoryItem;
        const empId = String(emp.employeeId || empDoc.id).trim();
        try {
          await expireForEmployee(empId);
          if (lockFenced) {
            timedOut = true;
            break;
          }
          failedSet.delete(empId);
        } catch (empErr: any) {
          failedSet.add(empId);
          console.warn(
            `[cf-expiry] failed employee ${empId} in ${companyId}: ${String(empErr?.message || 'unknown').slice(0, 140)}`
          );
        }

        cursorEmpId = empDoc.id;
        processedCount += 1;
        processedThisRun += 1;
      }

      if (!timedOut && empSnap.docs.length < remainingLimit) {
        hasMore = false;
      }
    }

    const failedEmployeeIds = Array.from(failedSet);
    const finalStatus: 'completed' | 'paused_for_continuation' | 'partial_failure' = hasMore
      ? 'paused_for_continuation'
      : failedEmployeeIds.length > 0
        ? 'partial_failure'
        : 'completed';
    const nextCursor = hasMore ? cursorEmpId : null;
    const finishedIso = new Date().toISOString();

    const finalizeRes = await db.runTransaction(async (tx) => {
      const isOwner = await verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId);
      if (!isOwner) return { fenced: true };
      tx.set(
        runRef,
        {
          id: runId,
          companyId,
          runType: 'CARRY_FORWARD_EXPIRY',
          cycleKey: targetDate.slice(0, 7),
          targetDate,
          status: finalStatus,
          cursorEmpId: nextCursor,
          processedCount,
          expiredCount,
          expiredDaysTotal,
          failedEmployeeIds,
          startedAt,
          updatedAt: finishedIso,
          ...(finalStatus === 'completed' || finalStatus === 'partial_failure' ? { completedAt: finishedIso } : {}),
        },
        { merge: true }
      );
      return { fenced: false };
    });

    if (!finalizeRes.fenced) {
      for (const item of expiredByEmployee) {
        const empRecipient = await resolveEmployeeRecipient(db, companyId, item.employeeId);
        if (empRecipient) {
          await dispatchNotificationSafely(
            {
              eventType: 'LEAVE_CARRY_FORWARD_EXPIRED',
              companyId,
              category: 'leave',
              title: 'Carry-Forward Leave Expired',
              message: `${item.days} carry-forward leave day(s) expired as of ${targetDate}.`,
              entityType: 'leave_balance',
              entityId: item.employeeId,
              actionUrl: '/leave',
              idempotencyKey: `cf_expiry:${companyId}:${item.employeeId}:${targetDate}:${item.count}`,
            },
            [empRecipient],
            { db }
          );
        }
      }
      if (finalStatus === 'partial_failure') {
        const adminRecipients = await resolveCompanyAdminRecipients(db, companyId);
        if (adminRecipients.length > 0) {
          await dispatchNotificationSafely(
            {
              eventType: 'LEAVE_CARRY_FORWARD_EXPIRY_PARTIAL_FAILURE',
              companyId,
              category: 'leave',
              priority: 'important',
              title: 'Carry-Forward Expiry Partial Failure',
              message: `Carry-forward expiry run ${runId} completed with ${failedEmployeeIds.length} failed employee(s).`,
              entityType: 'leave_credit_run',
              entityId: runId,
              actionUrl: '/settings?tab=leave-policy',
              idempotencyKey: `cf_expiry_fail:${companyId}:${runId}:${failedEmployeeIds.length}`,
            },
            adminRecipients,
            { db }
          );
        }
      }
    }

    return {
      status: finalStatus,
      runId,
      targetDate,
      expiredCount,
      expiredDaysTotal,
      processedCount,
      failedEmployeeIds,
      cursorEmpId: nextCursor,
      hasMore,
      ...(lockFenced || finalizeRes.fenced ? { fencedByNewerExecution: true } : {}),
    };
  } finally {
    await releaseCompanyLeaveLock(db, companyId, ownerExecId);
  }
}

/**
 * Multiplexed handler for /api/approvals/action?op=leave-settlement.
 * Enforces Company Admin authorization for mutations, self-approval restriction,
 * and tenant/role-scoped reads (zero Super Admin access).
 */
export async function handleLeaveSettlementRequest(
  req: VercelRequest,
  res: VercelResponse,
  options?: { batchBudgetMs?: number; managerIndexReady?: boolean }
) {
  const q = (req.query || {}) as Record<string, any>;
  const b = (req.body || {}) as Record<string, any>;
  const db = getAdminDb();

  if (req.method === 'GET') {
    let caller;
    try {
      caller = await requireVerifiedCaller(req, ['admin', 'manager', 'employee']);
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 401, {
        error: err?.message || 'Authentication required.',
      });
    }

    const reqCompanyId = String(q.companyId || b.companyId || '').trim();
    if (reqCompanyId && reqCompanyId !== caller.companyId) {
      return sendJson(res, 403, { error: 'Forbidden: cross-company settlement access denied.' });
    }

    const rawLimit = q.limit;
    let pageSize = 50;
    if (rawLimit !== undefined && rawLimit !== null && String(rawLimit).trim() !== '') {
      const s = String(rawLimit).trim();
      if (!/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 50) {
        return sendJson(res, 400, { error: 'Invalid limit. Must be an integer between 1 and 50.' });
      }
      pageSize = Number(s);
    }

    const cursorId = String(q.cursor || '').trim();
    if (cursorId && (!/^[A-Za-z0-9_-]{1,128}$/.test(cursorId) || cursorId.includes('..'))) {
      return sendJson(res, 400, { error: 'Invalid pagination cursor.' });
    }
    let batchOffset = 0;
    if (q.batchOffset !== undefined && q.batchOffset !== null && String(q.batchOffset).trim() !== '') {
      const boStr = String(q.batchOffset).trim();
      if (!/^\d+$/.test(boStr)) {
        return sendJson(res, 400, { error: 'Invalid batchOffset. Must be a non-negative integer.' });
      }
      batchOffset = Number(boStr);
    }
    const statusFilter = String(q.status || '').trim();
    const periodKeyFilter = String(q.periodKey || '').trim();

    let managerTeamIds: Set<string> | null = null;
    let useGlobalManagerQuery = false;
    let normalizedMgrId = '';
    if (caller.role === 'manager') {
      const rawMgrUpper = caller.employeeId.trim().toUpperCase();
      normalizedMgrId = rawMgrUpper;
      if (!rawMgrUpper) {
        return sendJson(res, 200, {
          success: true,
          proposals: [],
          hasMore: false,
          scanPending: false,
          nextCursor: null,
        });
      }
      const migrationSnap = await db.doc(`companies/${caller.companyId}/settings/settlement_manager_id_migration`).get();
      const migrationData = migrationSnap.exists ? (migrationSnap.data() as Record<string, any>) : null;
      const migrationReady =
        migrationData?.status === 'Completed' &&
        migrationData?.verification?.missingOrMismatched === 0;

      let indexReady = false;
      if (typeof options?.managerIndexReady === 'boolean') {
        indexReady = options.managerIndexReady;
      } else if (process.env.SETTLEMENT_MANAGER_INDEX_READY === 'false') {
        indexReady = false;
      } else if (process.env.SETTLEMENT_MANAGER_INDEX_READY === 'true') {
        indexReady = true;
      } else if (migrationReady) {
        const platformIndexSnap = await db.doc('platform_settings/firestore_indexes').get();
        indexReady = platformIndexSnap.data()?.leaveSettlementManagerQueryReady === true;
      }
      useGlobalManagerQuery = migrationReady && indexReady;

      if (useGlobalManagerQuery) {
        if (batchOffset > 0) {
          return sendJson(res, 400, {
            error: 'Invalid batchOffset. Non-zero batchOffset is not supported for globally ordered manager queries.',
          });
        }
      } else {
        const teamSnap = await db
          .collection(`companies/${caller.companyId}/employees`)
          .where('managerEmployeeId', '==', rawMgrUpper)
          .select('employeeId')
          .get();
        managerTeamIds = new Set(
          teamSnap.docs
            .map((d) => String(d.data()?.employeeId || d.id).trim().toUpperCase())
            .filter((eid) => Boolean(eid) && eid !== rawMgrUpper)
        );
        if (managerTeamIds.size === 0) {
          if (batchOffset > 0) {
            return sendJson(res, 400, { error: 'Invalid batchOffset for empty manager team.' });
          }
          if (cursorId) {
            const emptyTeamCursorSnap = await db
              .collection(`companies/${caller.companyId}/leave_settlement_proposals`)
              .doc(cursorId)
              .get();
            if (!emptyTeamCursorSnap.exists) {
              return sendJson(res, 400, { error: 'Pagination cursor document not found.' });
            }
            return sendJson(res, 403, { error: 'Forbidden: pagination cursor outside manager team scope.' });
          }
          return sendJson(res, 200, {
            success: true,
            proposals: [],
            hasMore: false,
            scanPending: false,
            nextCursor: null,
          });
        }
      }
    }

    const propCol = db.collection(`companies/${caller.companyId}/leave_settlement_proposals`);
    let cursorSnap: FirebaseFirestore.DocumentSnapshot | null = null;
    if (cursorId) {
      const cSnap = await propCol.doc(cursorId).get();
      if (!cSnap.exists) {
        return sendJson(res, 400, { error: 'Pagination cursor document not found.' });
      }
      const cData = cSnap.data() as LeaveSettlementProposal;
      if (cData.companyId && cData.companyId !== caller.companyId) {
        return sendJson(res, 403, { error: 'Forbidden: pagination cursor outside tenant scope.' });
      }
      const cEmpUpper = String(cData.employeeId || '').trim().toUpperCase();
      if (caller.role === 'employee' && cEmpUpper !== caller.employeeId.trim().toUpperCase()) {
        return sendJson(res, 403, { error: 'Forbidden: pagination cursor outside caller scope.' });
      }
      if (caller.role === 'manager') {
        if (useGlobalManagerQuery) {
          const cMgrUpper = String(cData.managerEmployeeId || '').trim().toUpperCase();
          if (cMgrUpper !== normalizedMgrId || cEmpUpper === normalizedMgrId) {
            return sendJson(res, 403, { error: 'Forbidden: pagination cursor outside manager team scope.' });
          }
        } else if (managerTeamIds && !managerTeamIds.has(cEmpUpper)) {
          return sendJson(res, 403, { error: 'Forbidden: pagination cursor outside manager team scope.' });
        }
      }
      cursorSnap = cSnap;
    }

    let matched: Array<{ docId: string; prop: LeaveSettlementProposal }> = [];
    let lastScannedSnap: FirebaseFirestore.DocumentSnapshot | null = cursorSnap;
    let exhausted = false;
    let scannedChunks = 0;
    const MAX_CHUNKS = 40;
    const cmpCodePointAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const cmpCodePointDesc = (a: string, b: string) => (a > b ? -1 : a < b ? 1 : 0);
    const managerTeamArray = managerTeamIds ? Array.from(managerTeamIds).sort(cmpCodePointAsc) : null;
    const MAX_BATCHES_PER_REQUEST = 40;
    const BATCH_EXECUTION_BUDGET_MS =
      typeof options?.batchBudgetMs === 'number' && options.batchBudgetMs >= 0
        ? options.batchBudgetMs
        : 5500;
    let nextBatchOffset: number | null = null;

    if (caller.role === 'manager' && useGlobalManagerQuery) {
      while (matched.length < pageSize + 1 && !exhausted && scannedChunks < MAX_CHUNKS) {
        scannedChunks += 1;
        let query: FirebaseFirestore.Query = propCol.where('managerEmployeeId', '==', normalizedMgrId);
        if (statusFilter) {
          query = query.where('status', '==', statusFilter);
        }
        query = query.orderBy('periodKey', 'desc').orderBy(FieldPath.documentId(), 'desc');
        if (lastScannedSnap) {
          query = query.startAfter(lastScannedSnap);
        }
        const chunkLimit = 50;
        const snap = await query.limit(chunkLimit).get();
        if (snap.empty) {
          exhausted = true;
          break;
        }
        for (const doc of snap.docs) {
          lastScannedSnap = doc;
          const prop = doc.data() as LeaveSettlementProposal;
          if (String(prop.employeeId || '').trim().toUpperCase() === normalizedMgrId) {
            continue;
          }
          if (periodKeyFilter && prop.periodKey !== periodKeyFilter) {
            continue;
          }
          matched.push({ docId: doc.id, prop });
          if (matched.length >= pageSize + 1) break;
        }
        if (snap.docs.length < chunkLimit) {
          exhausted = true;
        }
      }
    } else if (caller.role === 'manager' && managerTeamArray && managerTeamArray.length > 30) {
      // Split >30-employee teams into deterministic batches of 30; process at most 40 batches per request
      const allTeamBatches: string[][] = [];
      for (let i = 0; i < managerTeamArray.length; i += 30) {
        allTeamBatches.push(managerTeamArray.slice(i, i + 30));
      }
      if (batchOffset >= allTeamBatches.length) {
        return sendJson(res, 400, {
          error: `Invalid batchOffset ${batchOffset}. Must be less than ${allTeamBatches.length}.`,
        });
      }
      const teamBatches = allTeamBatches.slice(batchOffset, batchOffset + MAX_BATCHES_PER_REQUEST);
      const windowEmpSet = new Set<string>(teamBatches.flat());
      if (cursorSnap) {
        const cursorEmp = String((cursorSnap.data() as LeaveSettlementProposal)?.employeeId || '').trim().toUpperCase();
        if (!windowEmpSet.has(cursorEmp)) {
          return sendJson(res, 403, { error: 'Forbidden: cursor employee is outside the active batchOffset window.' });
        }
      }

      const chunkMatched: Array<Array<{ docId: string; prop: LeaveSettlementProposal }>> = teamBatches.map(() => []);
      const chunkCursors: Array<FirebaseFirestore.DocumentSnapshot | null> = teamBatches.map(() => cursorSnap);
      const chunkExhausted: boolean[] = teamBatches.map(() => false);
      const seenDocIds = new Set<string>();
      const chunkLimit = 50;
      const batchQueryLimit = teamBatches.length > 10 ? Math.max(pageSize + 1, 20) : chunkLimit;
      const batchStartMs = Date.now();

      let progressMade = true;
      let budgetExhausted = false;
      while (progressMade && scannedChunks < MAX_CHUNKS) {
        if (scannedChunks > 0 && Date.now() - batchStartMs >= BATCH_EXECUTION_BUDGET_MS) {
          budgetExhausted = true;
          break;
        }
        progressMade = false;
        const activeBatchIndices: number[] = [];
        for (let b = 0; b < teamBatches.length; b++) {
          if (!chunkExhausted[b] && chunkMatched[b].length < pageSize + 1) {
            activeBatchIndices.push(b);
          }
        }
        if (activeBatchIndices.length === 0) break;
        progressMade = true;

        // Query active batches in bounded parallel groups of 15 (strictly capped at MAX_CHUNKS = 40)
        for (let g = 0; g < activeBatchIndices.length; g += 15) {
          if (scannedChunks >= MAX_CHUNKS) break;
          if (scannedChunks > 0 && Date.now() - batchStartMs >= BATCH_EXECUTION_BUDGET_MS) {
            budgetExhausted = true;
            break;
          }
          const remainingChunks = MAX_CHUNKS - scannedChunks;
          const group = activeBatchIndices.slice(g, g + Math.min(15, remainingChunks));
          const groupSnaps = await Promise.all(
            group.map((b) => {
              scannedChunks += 1;
              let bQuery: FirebaseFirestore.Query = propCol
                .where('employeeId', 'in', teamBatches[b])
                .orderBy('periodKey', 'desc');
              if (chunkCursors[b]) {
                bQuery = bQuery.startAfter(chunkCursors[b]);
              }
              return bQuery.limit(batchQueryLimit).get();
            })
          );
          for (let idx = 0; idx < group.length; idx++) {
            const b = group[idx];
            const bSnap = groupSnaps[idx];
            if (bSnap.empty) {
              chunkExhausted[b] = true;
              continue;
            }
            for (const doc of bSnap.docs) {
              chunkCursors[b] = doc;
              if (seenDocIds.has(doc.id)) continue;
              const prop = doc.data() as LeaveSettlementProposal;
              if (statusFilter && prop.status !== statusFilter) continue;
              if (periodKeyFilter && prop.periodKey !== periodKeyFilter) continue;
              seenDocIds.add(doc.id);
              chunkMatched[b].push({ docId: doc.id, prop });
            }
            if (bSnap.docs.length < batchQueryLimit) {
              chunkExhausted[b] = true;
            }
          }
        }

        if (budgetExhausted) break;
        const allReady = chunkMatched.every((arr, idx) => chunkExhausted[idx] || arr.length >= pageSize + 1);
        if (allReady) {
          break;
        }
      }

      matched = chunkMatched.flat().sort((a, b) => {
        const pkA = String(a.prop.periodKey || '');
        const pkB = String(b.prop.periodKey || '');
        return cmpCodePointDesc(pkA, pkB) || cmpCodePointDesc(a.docId, b.docId);
      });
      const windowExhausted = !budgetExhausted && chunkExhausted.every(Boolean);

      // Least-progressed non-exhausted chunk cursor in DESC order guarantees zero skipped/duplicated records
      let watermarkSnap: FirebaseFirestore.DocumentSnapshot | null = null;
      const hasUnstartedBatch = teamBatches.some((_, b) => !chunkExhausted[b] && !chunkCursors[b]);
      if (hasUnstartedBatch) {
        // An unstarted batch cannot be safely bypassed; hold back partial results and resume cleanly
        matched = [];
        watermarkSnap = cursorSnap;
      } else {
        for (let b = 0; b < teamBatches.length; b++) {
          if (chunkExhausted[b] || !chunkCursors[b]) continue;
          const cSnap = chunkCursors[b]!;
          if (!watermarkSnap) {
            watermarkSnap = cSnap;
          } else {
            const pkC = String((cSnap.data() as LeaveSettlementProposal)?.periodKey || '');
            const pkW = String((watermarkSnap.data() as LeaveSettlementProposal)?.periodKey || '');
            if (pkC > pkW || (pkC === pkW && cSnap.id > watermarkSnap.id)) {
              watermarkSnap = cSnap;
            }
          }
        }
        if (watermarkSnap) {
          const pkW = String((watermarkSnap.data() as LeaveSettlementProposal)?.periodKey || '');
          const idW = watermarkSnap.id;
          matched = matched.filter((m) => {
            const pkM = String(m.prop.periodKey || '');
            return pkM > pkW || (pkM === pkW && m.docId >= idW);
          });
        }
      }

      const moreBatchesRemain = batchOffset + teamBatches.length < allTeamBatches.length;
      if (matched.length > pageSize || !windowExhausted) {
        exhausted = false;
        lastScannedSnap = watermarkSnap;
        nextBatchOffset = batchOffset;
      } else if (moreBatchesRemain) {
        // Current 40-batch window is exhausted and <= pageSize items remain: advance to next window
        exhausted = false;
        lastScannedSnap = null;
        nextBatchOffset = batchOffset + teamBatches.length;
      } else {
        exhausted = true;
        lastScannedSnap = null;
        nextBatchOffset = null;
      }
    } else {
      if (batchOffset > 0) {
        return sendJson(res, 400, { error: 'Invalid batchOffset for current query scope.' });
      }
      const canUseManagerTeamInQuery = Boolean(
        caller.role === 'manager' && managerTeamArray && managerTeamArray.length > 0 && managerTeamArray.length <= 30
      );

      while (matched.length < pageSize + 1 && !exhausted && scannedChunks < MAX_CHUNKS) {
        scannedChunks += 1;
        let query: FirebaseFirestore.Query = propCol;
        if (caller.role === 'employee') {
          query = query.where('employeeId', '==', caller.employeeId).orderBy('periodKey', 'desc');
        } else if (canUseManagerTeamInQuery) {
          query = query.where('employeeId', 'in', managerTeamArray!).orderBy('periodKey', 'desc');
        } else if (statusFilter) {
          query = query.where('status', '==', statusFilter).orderBy('periodKey', 'desc');
        } else {
          query = query.orderBy('createdAt', 'desc');
        }
        if (lastScannedSnap) {
          query = query.startAfter(lastScannedSnap);
        }
        const chunkLimit = 50;
        const snap = await query.limit(chunkLimit).get();
        if (snap.empty) {
          exhausted = true;
          break;
        }
        for (const doc of snap.docs) {
          lastScannedSnap = doc;
          const prop = doc.data() as LeaveSettlementProposal;
          if (
            caller.role === 'manager' &&
            managerTeamIds &&
            !managerTeamIds.has(String(prop.employeeId || '').trim().toUpperCase())
          ) {
            continue;
          }
          if (statusFilter && prop.status !== statusFilter) {
            continue;
          }
          if (periodKeyFilter && prop.periodKey !== periodKeyFilter) {
            continue;
          }
          matched.push({ docId: doc.id, prop });
          if (matched.length >= pageSize + 1) break;
        }
        if (snap.docs.length < chunkLimit) {
          exhausted = true;
        }
      }
    }

    const hasMore = matched.length > pageSize;
    const scanPending = !hasMore && !exhausted;
    const pageMatched = matched.slice(0, pageSize);
    const proposals = pageMatched.map((m) => m.prop);
    const nextCursor = hasMore
      ? pageMatched[pageMatched.length - 1].docId
      : scanPending
        ? lastScannedSnap?.id || null
        : null;

    let runs: LeaveCreditRunRecord[] | undefined;
    let runsHasMore: boolean | undefined;
    let runsScanPending: boolean | undefined;
    let runsNextCursor: string | null | undefined;
    if (caller.role === 'admin') {
      const rawRunsLimit = q.runsLimit;
      let runsPageSize = 20;
      if (rawRunsLimit !== undefined && rawRunsLimit !== null && String(rawRunsLimit).trim() !== '') {
        const s = String(rawRunsLimit).trim();
        if (!/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 50) {
          return sendJson(res, 400, { error: 'Invalid runsLimit. Must be an integer between 1 and 50.' });
        }
        runsPageSize = Number(s);
      }
      const runsCursorId = String(q.runsCursor || '').trim();
      if (runsCursorId && (!/^[A-Za-z0-9_-]{1,128}$/.test(runsCursorId) || runsCursorId.includes('..'))) {
        return sendJson(res, 400, { error: 'Invalid runsCursor.' });
      }
      const runsCol = db.collection(`companies/${caller.companyId}/leave_credit_runs`);
      let lastRunSnap: FirebaseFirestore.DocumentSnapshot | null = null;
      if (runsCursorId) {
        const rcSnap = await runsCol.doc(runsCursorId).get();
        if (!rcSnap.exists) {
          return sendJson(res, 400, { error: 'runsCursor document not found.' });
        }
        const rcData = rcSnap.data() as LeaveCreditRunRecord;
        if (rcData.companyId && rcData.companyId !== caller.companyId) {
          return sendJson(res, 403, { error: 'Forbidden: runsCursor outside tenant scope.' });
        }
        lastRunSnap = rcSnap;
      }

      const matchedRuns: Array<{ docId: string; run: LeaveCreditRunRecord }> = [];
      let runsExhausted = false;
      let runChunks = 0;
      const MAX_RUN_CHUNKS = 8;
      while (matchedRuns.length < runsPageSize + 1 && !runsExhausted && runChunks < MAX_RUN_CHUNKS) {
        runChunks += 1;
        let rq: FirebaseFirestore.Query = runsCol.orderBy('startedAt', 'desc').limit(50);
        if (lastRunSnap) {
          rq = rq.startAfter(lastRunSnap);
        }
        const rSnap = await rq.get();
        if (rSnap.empty) {
          runsExhausted = true;
          break;
        }
        for (const d of rSnap.docs) {
          lastRunSnap = d;
          if (d.id === '_lock_company') continue;
          const r = d.data() as LeaveCreditRunRecord;
          if (r.runType !== 'SETTLEMENT_PROPOSAL') continue;
          matchedRuns.push({ docId: d.id, run: r });
          if (matchedRuns.length >= runsPageSize + 1) break;
        }
        if (rSnap.docs.length < 50) {
          runsExhausted = true;
        }
      }

      runsHasMore = matchedRuns.length > runsPageSize;
      runsScanPending = !runsHasMore && !runsExhausted;
      const pageRuns = matchedRuns.slice(0, runsPageSize);
      runs = pageRuns.map((m) => m.run);
      runsNextCursor = runsHasMore
        ? pageRuns[pageRuns.length - 1].docId
        : runsScanPending
          ? lastRunSnap?.id || null
          : null;
    }

    return sendJson(res, 200, {
      success: true,
      proposals,
      hasMore,
      scanPending,
      nextCursor,
      ...(nextBatchOffset !== null ? { batchOffset: nextBatchOffset } : {}),
      ...(runs ? { runs, runsHasMore, runsScanPending, runsNextCursor } : {}),
    });
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden: Company Admin access required.',
    });
  }

  const reqCompanyId = String(b.companyId || q.companyId || '').trim();
  if (reqCompanyId && reqCompanyId !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company settlement access denied.' });
  }

  const action = String(b.action || '').trim();
  try {
    if (action === 'initiate_cycle_close') {
      const result = await initiateCompanyAllocationCycle({
        db,
        companyId: caller.companyId,
        targetDate: b.targetDate ? String(b.targetDate).trim() : undefined,
        runId: b.runId ? String(b.runId).trim() : undefined,
        executedBy: caller.employeeId,
        ipAddress: getClientIp(req),
        cursorEmpId: b.cursorEmpId !== undefined ? b.cursorEmpId : undefined,
        batchSize: typeof b.batchSize === 'number' ? b.batchSize : undefined,
        maxExecutionMs: typeof b.maxExecutionMs === 'number' ? b.maxExecutionMs : undefined,
      });
      return sendJson(res, result.status === 'locked' ? 409 : 200, {
        success: result.status !== 'locked',
        result,
      });
    }

    if (action === 'approve_proposal') {
      const result = await approveAllocationProposal({
        db,
        companyId: caller.companyId,
        proposalId: String(b.proposalId || '').trim(),
        actorId: caller.employeeId,
        reviewRemarks: b.reviewRemarks ? String(b.reviewRemarks).trim() : undefined,
        ipAddress: getClientIp(req),
      });
      return sendJson(res, result.status === 'locked' ? 409 : 200, {
        success: result.status !== 'locked',
        ...result,
      });
    }

    if (action === 'reject_proposal') {
      const result = await rejectAllocationProposal({
        db,
        companyId: caller.companyId,
        proposalId: String(b.proposalId || '').trim(),
        actorId: caller.employeeId,
        reviewRemarks: String(b.reviewRemarks || '').trim(),
        ipAddress: getClientIp(req),
      });
      return sendJson(res, result.status === 'locked' ? 409 : 200, {
        success: result.status !== 'locked',
        ...result,
      });
    }

    if (action === 'recalculate_proposal') {
      const result = await recalculateAllocationProposal({
        db,
        companyId: caller.companyId,
        proposalId: String(b.proposalId || '').trim(),
        actorId: caller.employeeId,
        ipAddress: getClientIp(req),
      });
      return sendJson(res, result.status === 'locked' ? 409 : 200, {
        success: result.status !== 'locked',
        ...result,
      });
    }

    if (action === 'process_carry_forward_expiry') {
      const result = await processCarryForwardExpiry({
        db,
        companyId: caller.companyId,
        targetDate: b.targetDate ? String(b.targetDate).trim() : undefined,
        runId: b.runId ? String(b.runId).trim() : undefined,
        executedBy: caller.employeeId,
        ipAddress: getClientIp(req),
        cursorEmpId: b.cursorEmpId !== undefined ? b.cursorEmpId : undefined,
        batchSize: typeof b.batchSize === 'number' ? b.batchSize : undefined,
        maxExecutionMs: typeof b.maxExecutionMs === 'number' ? b.maxExecutionMs : undefined,
        retryFailedOnly: b.retryFailedOnly === true,
      });
      return sendJson(res, result.status === 'locked' ? 409 : 200, {
        success: result.status !== 'locked',
        ...result,
      });
    }

    if (action === 'backfill_manager_ids') {
      const result = await runSettlementManagerIdBackfill({
        db,
        companyId: caller.companyId,
        actor: { employeeId: caller.employeeId, role: caller.role, ipAddress: getClientIp(req) },
        batchSize: typeof b.batchSize === 'number' ? b.batchSize : undefined,
        dryRun: b.dryRun !== false,
      });
      return sendJson(res, 200, result);
    }

    return sendJson(res, 400, {
      error:
        'Invalid action. Expected initiate_cycle_close, approve_proposal, reject_proposal, recalculate_proposal, process_carry_forward_expiry, or backfill_manager_ids.',
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      success: false,
      error: err?.message || 'Leave settlement operation failed.',
    });
  }
}

export async function runSettlementManagerIdBackfill(params: {
  db: Firestore;
  companyId: string;
  actor: { employeeId: string; role: string; ipAddress?: string };
  batchSize?: number;
  dryRun?: boolean;
}) {
  const { db, companyId, actor } = params;
  const dryRun = params.dryRun !== false;
  const rawBatch = params.batchSize ?? 50;
  if (!Number.isInteger(rawBatch) || rawBatch < 1 || rawBatch > 50) {
    const err: any = new Error('batchSize must be an integer between 1 and 50.');
    err.statusCode = 400;
    throw err;
  }
  const batchSize = rawBatch;
  const migrationRef = db.doc(`companies/${companyId}/settings/settlement_manager_id_migration`);
  const lockOwner = `${actor.employeeId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const lockTtlMs = 60_000;

  const prevState = await db.runTransaction(async (tx) => {
    const snap = await tx.get(migrationRef);
    const existing = snap.exists ? (snap.data() as Record<string, any>) : null;
    if (!dryRun && existing?.completed === true) {
      return existing;
    }
    const nowMs = Date.now();
    if (existing?.lockOwner && typeof existing.lockExpiresAtMs === 'number' && existing.lockExpiresAtMs > nowMs) {
      const err: any = new Error('Settlement manager ID backfill is already running for this company.');
      err.statusCode = 409;
      throw err;
    }
    tx.set(
      migrationRef,
      {
        companyId,
        lockOwner,
        lockExpiresAtMs: nowMs + lockTtlMs,
      },
      { merge: true }
    );
    return existing;
  });

  if (!dryRun && prevState?.completed === true) {
    return {
      companyId,
      status: 'Completed',
      dryRun: false,
      completed: true,
      hasMore: false,
      proposalsScanned: Number(prevState.proposalsScanned || 0),
      proposalsNeedingUpdate: 0,
      proposalsUpdated: Number(prevState.proposalsUpdated || 0),
    };
  }

  try {
    const cursorKey = dryRun ? 'dryRunCursorId' : 'lastProposalCursorId';
    const currentCursor = prevState?.[cursorKey] ? String(prevState[cursorKey]) : null;
    const propCol = db.collection(`companies/${companyId}/leave_settlement_proposals`);

    let propQ = propCol.orderBy(FieldPath.documentId()).limit(batchSize + 1);
    if (currentCursor) {
      propQ = propQ.startAfter(currentCursor);
    }
    const propSnap = await propQ.get();
    const hasMoreProps = propSnap.docs.length > batchSize;
    const pageDocs = hasMoreProps ? propSnap.docs.slice(0, batchSize) : propSnap.docs;

    // Resolve unique employeeIds in this bounded page in parallel
    const empIds = Array.from(
      new Set(
        pageDocs
          .map((d) => String(d.data()?.employeeId || '').trim())
          .filter(Boolean)
      )
    );
    const empSnaps = await Promise.all(
      empIds.map((eid) => db.doc(`companies/${companyId}/employees/${eid}`).get())
    );
    const empMgrMap = new Map<string, string | null>();
    for (let i = 0; i < empIds.length; i++) {
      const eSnap = empSnaps[i];
      empMgrMap.set(
        empIds[i],
        eSnap.exists ? normalizeOptionalEmployeeId(eSnap.data()?.managerEmployeeId) : null
      );
    }

    let scannedDelta = 0;
    let needingUpdateDelta = 0;
    let updatedDelta = 0;
    let nextCursor = currentCursor;
    const nowIso = new Date().toISOString();

    for (const pDoc of pageDocs) {
      scannedDelta += 1;
      nextCursor = pDoc.id;
      const pData = pDoc.data() as LeaveSettlementProposal;
      const expectedMgr = empMgrMap.has(String(pData.employeeId || '').trim())
        ? empMgrMap.get(String(pData.employeeId || '').trim())!
        : null;
      const currentRaw = pData.managerEmployeeId;
      const isMissing = !Object.prototype.hasOwnProperty.call(pData, 'managerEmployeeId');
      const isTerminal =
        pData.status === 'Approved' || pData.status === 'Rejected' || pData.status === 'Reversed';
      const unnormalizedCurrent =
        typeof currentRaw === 'string' && currentRaw !== normalizeOptionalEmployeeId(currentRaw);
      const needsUpdate = isTerminal
        ? isMissing || unnormalizedCurrent
        : isMissing || currentRaw !== expectedMgr;
      if (!needsUpdate) continue;

      needingUpdateDelta += 1;
      if (!dryRun) {
        const updatedInTx = await db.runTransaction(async (tx) => {
          const freshPropSnap = await tx.get(pDoc.ref);
          if (!freshPropSnap.exists) return false;
          const freshData = freshPropSnap.data() as LeaveSettlementProposal;
          const freshTerminal =
            freshData.status === 'Approved' ||
            freshData.status === 'Rejected' ||
            freshData.status === 'Reversed';
          const freshMissing = !Object.prototype.hasOwnProperty.call(freshData, 'managerEmployeeId');
          const freshUnnormalized =
            typeof freshData.managerEmployeeId === 'string' &&
            freshData.managerEmployeeId !== normalizeOptionalEmployeeId(freshData.managerEmployeeId);
          if (freshTerminal) {
            if (!freshMissing && !freshUnnormalized) return false;
          }
          const freshEmpSnap = await tx.get(
            db.doc(`companies/${companyId}/employees/${String(freshData.employeeId || '').trim()}`)
          );
          const freshExpectedMgr = freshTerminal && freshUnnormalized
            ? normalizeOptionalEmployeeId(freshData.managerEmployeeId)
            : freshEmpSnap.exists
              ? normalizeOptionalEmployeeId(freshEmpSnap.data()?.managerEmployeeId)
              : null;
          if (!freshMissing && freshData.managerEmployeeId === freshExpectedMgr) {
            return false;
          }

          tx.update(pDoc.ref, {
            managerEmployeeId: freshExpectedMgr,
            updatedAt: nowIso,
          });
          appendAuditLogInTx(tx, db, {
            companyId,
            actorEmployeeId: actor.employeeId,
            actorRole: actor.role,
            action: 'SETTLEMENT_MANAGER_ID_BACKFILLED',
            targetType: 'leave_settlement_proposal',
            targetId: pDoc.id,
            ipAddress: actor.ipAddress || 'system',
            before: { managerEmployeeId: freshMissing ? null : freshData.managerEmployeeId, wasMissing: freshMissing },
            after: { managerEmployeeId: freshExpectedMgr },
          });
          return true;
        });
        if (updatedInTx) updatedDelta += 1;
      }
    }

    let completed = false;
    let missingOrMismatchedCount = 0;
    let nextVerifyCursorId: string | null = prevState?.verifyCursorId ? String(prevState.verifyCursorId) : null;
    if (!dryRun && !hasMoreProps) {
      let verifyQ = propCol.orderBy(FieldPath.documentId()).limit(batchSize + 1);
      if (nextVerifyCursorId) {
        verifyQ = verifyQ.startAfter(nextVerifyCursorId);
      }
      const verifySnap = await verifyQ.get();
      const hasMoreVerify = verifySnap.docs.length > batchSize;
      const verifyDocs = hasMoreVerify ? verifySnap.docs.slice(0, batchSize) : verifySnap.docs;

      const verifyEmpIds = Array.from(
        new Set(
          verifyDocs
            .filter((d) => !['Approved', 'Rejected', 'Reversed'].includes(String(d.data()?.status || '')))
            .map((d) => String(d.data()?.employeeId || '').trim())
            .filter(Boolean)
        )
      );
      const verifyEmpSnaps = await Promise.all(
        verifyEmpIds.map((eid) => db.doc(`companies/${companyId}/employees/${eid}`).get())
      );
      const verifyEmpMgrMap = new Map<string, string | null>();
      for (let i = 0; i < verifyEmpIds.length; i++) {
        const eSnap = verifyEmpSnaps[i];
        verifyEmpMgrMap.set(
          verifyEmpIds[i],
          eSnap.exists ? normalizeOptionalEmployeeId(eSnap.data()?.managerEmployeeId) : null
        );
      }

      let unmigratedFound = false;
      let lastVerifyId = nextVerifyCursorId;
      for (const vDoc of verifyDocs) {
        const vData = vDoc.data() as LeaveSettlementProposal;
        const missingField = !Object.prototype.hasOwnProperty.call(vData, 'managerEmployeeId');
        const unnormalized =
          typeof vData.managerEmployeeId === 'string' &&
          vData.managerEmployeeId !== normalizeOptionalEmployeeId(vData.managerEmployeeId);
        const isTerminal = ['Approved', 'Rejected', 'Reversed'].includes(String(vData.status || ''));
        const vEmpId = String(vData.employeeId || '').trim();
        const nonTerminalMismatch =
          !isTerminal &&
          !missingField &&
          !unnormalized &&
          verifyEmpMgrMap.has(vEmpId) &&
          (vData.managerEmployeeId ?? null) !== (verifyEmpMgrMap.get(vEmpId) ?? null);
        if (missingField || unnormalized || nonTerminalMismatch) {
          unmigratedFound = true;
          missingOrMismatchedCount += 1;
        }
        if (!unmigratedFound) {
          lastVerifyId = vDoc.id;
        }
      }

      if (unmigratedFound) {
        nextCursor = null;
        nextVerifyCursorId = null;
        completed = false;
      } else if (hasMoreVerify) {
        nextVerifyCursorId = lastVerifyId;
        completed = false;
      } else {
        nextVerifyCursorId = null;
        completed = true;
      }
    }

    const statePatch: Record<string, any> = dryRun
      ? {
          companyId,
          dryRunCursorId: hasMoreProps ? nextCursor : null,
          lastDryRunAt: nowIso,
          lastDryRunNeedingUpdate: needingUpdateDelta,
          lockOwner: null,
          lockExpiresAtMs: 0,
        }
      : {
          companyId,
          status: completed ? 'Completed' : 'InProgress',
          completed,
          ...(completed || missingOrMismatchedCount > 0
            ? {
                verification: {
                  missingOrMismatched: completed ? 0 : missingOrMismatchedCount,
                  verifiedAt: nowIso,
                },
              }
            : {}),
          lastProposalCursorId: nextCursor,
          verifyCursorId: nextVerifyCursorId,
          proposalsScanned: Number(prevState?.proposalsScanned || 0) + scannedDelta,
          proposalsUpdated: Number(prevState?.proposalsUpdated || 0) + updatedDelta,
          updatedAt: nowIso,
          updatedBy: actor.employeeId,
          lockOwner: null,
          lockExpiresAtMs: 0,
        };

    await migrationRef.set(statePatch, { merge: true });

    return {
      companyId,
      status: dryRun ? 'DryRun' : completed ? 'Completed' : 'InProgress',
      dryRun,
      completed,
      hasMore: dryRun ? hasMoreProps : !completed,
      proposalsScanned: dryRun ? scannedDelta : statePatch.proposalsScanned,
      proposalsNeedingUpdate: needingUpdateDelta,
      proposalsUpdated: dryRun ? 0 : statePatch.proposalsUpdated,
    };
  } finally {
    await db
      .runTransaction(async (tx) => {
        const snap = await tx.get(migrationRef);
        if (snap.exists && snap.data()?.lockOwner === lockOwner) {
          tx.set(migrationRef, { lockOwner: null, lockExpiresAtMs: 0 }, { merge: true });
        }
      })
      .catch(() => {});
  }
}
