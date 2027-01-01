import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldPath } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import {
  EmployeeDirectoryItem,
  EmployeeLeaveBalanceBreakdown,
  LeaveLedgerEntry,
  LeaveMigrationRunManifest,
  LeavePolicyConfig,
  LeavePolicyVersionSnapshot,
} from '../../src/types/index.js';
import {
  computeLeaveYearBounds,
  reconcileLeaveCategoryBalance,
  validateLeavePolicyConfig,
} from '../../src/utils/leavePolicyEngine.js';
import { normalizeToIsoDateString } from '../../src/utils/dateUtils.js';
import {
  buildOptionACutoverDryRunPlan,
  evaluateCompensatingRollbackForEmployee,
} from '../../src/utils/leaveMigration.js';
import {
  acquireCompanyLeaveLock,
  getCompanyLeaveLockRef,
  releaseCompanyLeaveLock,
  verifyCompanyLeaveLockOwner,
} from './_leaveFoundation.js';

export const LEAVE_MIGRATION_CONFIG = {
  BATCH_SIZE: 25,
  MAX_EXECUTION_MS: 20_000,
  LOCK_TTL_MS: 60_000,
} as const;

const PENDING_LEAVE_STATUSES = new Set(['Pending', 'Pending_Manager', 'Pending_Admin']);
const MAX_INLINE_DRYRUN_ITEMS = 100;

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

const LEGACY_CUTOVER_CATEGORIES: Array<{
  field: 'casualLeave' | 'sickLeave' | 'earnedLeave';
  code: 'CL' | 'SL' | 'EL';
  name: string;
}> = [
  { field: 'casualLeave', code: 'CL', name: 'Casual Leave' },
  { field: 'sickLeave', code: 'SL', name: 'Sick Leave' },
  { field: 'earnedLeave', code: 'EL', name: 'Earned Leave' },
];

function stripUndefined<T extends Record<string, any>>(obj: T): T {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

export interface ReadinessCheckItem {
  key: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface OptionAReadinessReport {
  ready: boolean;
  companyId: string;
  expectedEffectiveFrom: string;
  policyVersionId: string | null;
  leaveYearKey: string | null;
  checks: ReadinessCheckItem[];
  effectivePolicy: LeavePolicyConfig | null;
}

function pickPolicyForCutover(
  versions: LeavePolicyVersionSnapshot[],
  activePolicy: LeavePolicyConfig | null,
  expectedEffectiveFrom: string
): LeavePolicyConfig | null {
  const normExpected = normalizeToIsoDateString(expectedEffectiveFrom);
  if (normExpected) {
    const exactVersion = versions
      .filter((v) => v?.policy && normalizeToIsoDateString(v.effectiveFrom) === normExpected)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];
    if (exactVersion?.policy) {
      return {
        ...exactVersion.policy,
        activeVersionId: exactVersion.versionId || exactVersion.policy.activeVersionId,
        effectiveFrom: exactVersion.effectiveFrom,
      };
    }
  }
  if (activePolicy && (!normExpected || normalizeToIsoDateString(activePolicy.effectiveFrom) === normExpected)) {
    return activePolicy;
  }
  return null;
}

export function evaluateOptionAReadinessFromDocs(params: {
  companyId: string;
  activePolicy: LeavePolicyConfig | null;
  versions: LeavePolicyVersionSnapshot[];
  expectedEffectiveFrom?: string;
}): OptionAReadinessReport {
  const { companyId, activePolicy, versions } = params;
  const latestVersionEffectiveFrom = (versions || [])
    .filter((v) => Boolean(v?.policy && normalizeToIsoDateString(v.effectiveFrom)))
    .sort((a, b) => {
      const effCmp = normalizeToIsoDateString(b.effectiveFrom).localeCompare(
        normalizeToIsoDateString(a.effectiveFrom)
      );
      if (effCmp !== 0) return effCmp;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    })[0]?.effectiveFrom;

  const expectedEffectiveFrom =
    normalizeToIsoDateString(params.expectedEffectiveFrom || '') ||
    normalizeToIsoDateString(activePolicy?.upcomingEffectiveFrom || '') ||
    normalizeToIsoDateString(latestVersionEffectiveFrom || '') ||
    normalizeToIsoDateString(activePolicy?.effectiveFrom || '') ||
    '';

  const policy = expectedEffectiveFrom
    ? pickPolicyForCutover(versions, activePolicy, expectedEffectiveFrom)
    : null;
  const checks: ReadinessCheckItem[] = [];

  checks.push({
    key: 'policy_exists',
    label: 'Versioned leave policy exists for target effective date',
    passed: Boolean(policy && policy.activeVersionId),
    detail: policy
      ? `Version ${policy.activeVersionId} effective ${policy.effectiveFrom}`
      : expectedEffectiveFrom
        ? `No leave policy version found for effectiveFrom=${expectedEffectiveFrom}.`
        : 'No target effective date or leave policy version configured.',
  });

  if (!policy) {
    return {
      ready: false,
      companyId,
      expectedEffectiveFrom,
      policyVersionId: null,
      leaveYearKey: null,
      checks,
      effectivePolicy: null,
    };
  }

  const normEff = normalizeToIsoDateString(policy.effectiveFrom);
  checks.push({
    key: 'effective_date',
    label: 'Policy effectiveFrom matches target cutover date',
    passed: Boolean(normEff && normEff === expectedEffectiveFrom),
    detail: `Configured effectiveFrom=${normEff || 'missing'}, expected=${expectedEffectiveFrom}`,
  });

  const policyValidationErrors = validateLeavePolicyConfig(policy);
  checks.push({
    key: 'policy_valid',
    label: 'Leave policy configuration passes schema and governance validation',
    passed: policyValidationErrors.length === 0,
    detail:
      policyValidationErrors.length === 0
        ? `Policy ${policy.activeVersionId} validated with zero errors`
        : policyValidationErrors.join(' | '),
  });

  let leaveYearKey: string | null = null;
  try {
    leaveYearKey = computeLeaveYearBounds(
      policy.leaveYearType,
      policy.leaveYearStartMonth,
      policy.leaveYearStartDay,
      normEff
    ).leaveYearKey;
  } catch {
    leaveYearKey = null;
  }

  checks.push({
    key: 'leave_year_valid',
    label: 'Leave year boundaries resolve cleanly for target effective date',
    passed: Boolean(leaveYearKey),
    detail: leaveYearKey
      ? `leaveYearType=${policy.leaveYearType}, start=${policy.leaveYearStartMonth}/${policy.leaveYearStartDay}, key=${leaveYearKey}`
      : `Invalid leave year configuration (${policy.leaveYearType}, ${policy.leaveYearStartMonth}/${policy.leaveYearStartDay})`,
  });

  const enabledCategories = (policy.categories || []).filter((c) => Boolean(c && c.enabled));
  const paidCategoriesValid = enabledCategories
    .filter((c) => c.isPaid)
    .every(
      (c) =>
        Number(c.annualEntitlement) >= 0 &&
        Boolean(c.creditFrequency) &&
        Boolean(c.creditTiming) &&
        Boolean(c.allocationFrequency)
    );
  checks.push({
    key: 'active_categories_configured',
    label: 'At least one enabled leave category is properly configured',
    passed: enabledCategories.length > 0 && paidCategoriesValid,
    detail:
      enabledCategories.length > 0
        ? `Enabled categories: ${enabledCategories.map((c) => c.code).join(', ')}`
        : 'No enabled leave categories configured in target policy',
  });

  const prob = policy.probationPolicy;
  const probOk = Boolean(
    !prob?.enabled ||
      (Number(prob.durationMonths) > 0 &&
        prob.roundingUnit === 0.5 &&
        prob.roundingMode === 'half_up')
  );
  checks.push({
    key: 'probation_config_valid',
    label: 'Probation policy configuration is valid (when enabled)',
    passed: probOk,
    detail: prob?.enabled
      ? `enabled=true, months=${prob.durationMonths}, blockPaid=${prob.blockPaidLeaveDuringProbation}, rounding=${prob.roundingUnit}/${prob.roundingMode}`
      : 'Probation policy disabled',
  });

  return {
    ready: checks.every((c) => c.passed) && Boolean(leaveYearKey),
    companyId,
    expectedEffectiveFrom,
    policyVersionId: policy.activeVersionId,
    leaveYearKey,
    checks,
    effectivePolicy: policy,
  };
}

function getEffectiveCategoryAvailableFromDocs(
  cat: (typeof LEGACY_CUTOVER_CATEGORIES)[number],
  balData: Partial<EmployeeLeaveBalanceBreakdown> | undefined,
  catLedgerEntries: LeaveLedgerEntry[]
): number {
  if (catLedgerEntries.length > 0) {
    const rec = reconcileLeaveCategoryBalance({
      categoryCode: cat.code,
      categoryName: cat.name,
      annualEntitlement: Number(balData?.categories?.[cat.code]?.annualEntitlement ?? 0),
      entries: catLedgerEntries,
    });
    return Math.max(0, Number(rec.available || 0));
  }
  const catBal = balData?.categories?.[cat.code]?.available;
  const legacyBal = balData?.[cat.field]?.available;
  const resolved = typeof catBal === 'number' ? catBal : typeof legacyBal === 'number' ? legacyBal : 0;
  return Math.max(0, Number(resolved || 0));
}

export async function runLeaveMigrationDryRun(params: {
  db?: Firestore;
  companyId: string;
  actorId: string;
  expectedEffectiveFrom?: string;
  batchId?: string;
  cursorEmpId?: string | null;
  batchSize?: number;
  maxExecutionMs?: number;
  maxEmployeesPerRun?: number;
}): Promise<{
  readiness: OptionAReadinessReport;
  manifest: LeaveMigrationRunManifest;
  dryRunReport: ReturnType<typeof buildOptionACutoverDryRunPlan>;
}> {
  const db = params.db || getAdminDb();
  const {
    companyId,
    actorId,
    batchSize = LEAVE_MIGRATION_CONFIG.BATCH_SIZE,
    maxExecutionMs = LEAVE_MIGRATION_CONFIG.MAX_EXECUTION_MS,
    maxEmployeesPerRun,
  } = params;
  const startMs = Date.now();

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
  const readiness = evaluateOptionAReadinessFromDocs({
    companyId,
    activePolicy,
    versions,
    expectedEffectiveFrom: params.expectedEffectiveFrom,
  });

  if (!readiness.ready || !readiness.effectivePolicy || !readiness.policyVersionId || !readiness.leaveYearKey) {
    const err: any = new Error('Company leave policy is not ready for Option A cutover.');
    err.statusCode = 400;
    err.readiness = readiness;
    throw err;
  }

  const batchId = String(
    params.batchId || `MIG_DRY_${readiness.expectedEffectiveFrom}_${Date.now()}`
  ).trim();
  const runRef = db.doc(`companies/${companyId}/leave_migration_runs/${batchId}`);
  const existingSnap = params.batchId ? await runRef.get() : null;
  const existingManifest = existingSnap?.exists
    ? (existingSnap.data() as LeaveMigrationRunManifest & {
        blockedCount?: number;
        skippedCount?: number;
        plannedItemCount?: number;
        plannedDaysTotal?: number;
        itemsTruncated?: boolean;
      })
    : null;
  if (existingManifest && existingManifest.status !== 'DryRun') {
    const err: any = new Error('Cannot resume a non-DryRun manifest with dry_run.');
    err.statusCode = 400;
    throw err;
  }

  const isResuming = Boolean(existingManifest);
  let cursorEmpId: string | null =
    params.cursorEmpId !== undefined
      ? params.cursorEmpId
      : isResuming
        ? existingManifest?.cursorEmpId || null
        : null;

  let processedCount = isResuming ? Number(existingManifest?.processedCount || 0) : 0;
  let blockedCount = isResuming ? Number(existingManifest?.blockedCount ?? existingManifest?.blockedEmployeeIds?.length ?? 0) : 0;
  let skippedCount = isResuming ? Number(existingManifest?.skippedCount ?? existingManifest?.skippedAlreadyMigratedTxIds?.length ?? 0) : 0;
  let plannedItemCount = isResuming ? Number(existingManifest?.plannedItemCount ?? existingManifest?.txIds?.length ?? 0) : 0;
  let plannedDaysTotal = isResuming ? Number(existingManifest?.plannedDaysTotal ?? 0) : 0;

  const txIdsPreview: string[] = isResuming ? [...(existingManifest?.txIds || [])] : [];
  const blockedIdsPreview: string[] = isResuming ? [...(existingManifest?.blockedEmployeeIds || [])] : [];
  const skippedIdsPreview: string[] = isResuming ? [...(existingManifest?.skippedAlreadyMigratedTxIds || [])] : [];
  const blockedReasonsPreview: Record<string, string[]> = isResuming
    ? { ...(existingManifest?.blockedReasons || {}) }
    : {};
  const affectedPreview: Array<{
    employeeId: string;
    categoryCode: string;
    priorAvailable: number;
    txId: string;
  }> = isResuming ? [...(existingManifest?.affectedEmployees || [])] : [];
  let itemsTruncated = Boolean(existingManifest?.itemsTruncated);

  const batchItemsAll: ReturnType<typeof buildOptionACutoverDryRunPlan>['items'] = [];
  const batchSkippedAll: string[] = [];

  const safeBatchSize = Math.max(1, Math.min(100, Math.trunc(batchSize)));
  let hasMore = true;
  let timedOut = Date.now() - startMs >= maxExecutionMs;
  let processedThisRun = 0;

  while (hasMore && !timedOut) {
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

    const empsSnap = await empQuery.get();
    if (empsSnap.empty) {
      hasMore = false;
      break;
    }

    const batchEmps: Array<{ docId: string; empId: string }> = [];
    for (const empDoc of empsSnap.docs) {
      const emp = empDoc.data() as EmployeeDirectoryItem;
      const empId = String(emp.employeeId || empDoc.id).trim();
      batchEmps.push({ docId: empDoc.id, empId });
    }

    const uniqueEmpIds = Array.from(new Set(batchEmps.map((e) => e.empId).filter(Boolean)));
    const balByEmp = new Map<string, EmployeeLeaveBalanceBreakdown>();
    const existingLedgerTxIds = new Set<string>();
    const ledgerByEmp = new Map<string, LeaveLedgerEntry[]>();
    const pendingByEmp = new Map<string, number>();

    if (uniqueEmpIds.length > 0) {
      const balRefs = uniqueEmpIds.map((id) => db.doc(`companies/${companyId}/leave_balances/${id}`));
      const balSnaps = await db.getAll(...balRefs);
      for (const snap of balSnaps) {
        if (snap.exists) {
          balByEmp.set(snap.id, snap.data() as EmployeeLeaveBalanceBreakdown);
        }
      }

      for (const idChunk of chunkArray(uniqueEmpIds, 30)) {
        const [ledgerSnap, reqsSnap] = await Promise.all([
          db
            .collection(`companies/${companyId}/leave_ledger`)
            .where('employeeId', 'in', idChunk)
            .get(),
          db
            .collection(`companies/${companyId}/leave_requests`)
            .where('employeeId', 'in', idChunk)
            .get(),
        ]);

        for (const d of ledgerSnap.docs) {
          const entry = d.data() as LeaveLedgerEntry;
          existingLedgerTxIds.add(d.id);
          const list = ledgerByEmp.get(entry.employeeId) || [];
          list.push(entry);
          ledgerByEmp.set(entry.employeeId, list);
        }

        for (const d of reqsSnap.docs) {
          const r = d.data() || {};
          if (PENDING_LEAVE_STATUSES.has(String(r.status || ''))) {
            const empId = String(r.employeeId || '').trim();
            if (empId) pendingByEmp.set(empId, (pendingByEmp.get(empId) || 0) + 1);
          }
        }
      }
    }

    const employeeSnapshots: Array<{ employeeId: string; balance: EmployeeLeaveBalanceBreakdown }> = [];
    for (const { docId, empId } of batchEmps) {
      const pendingCount = pendingByEmp.get(empId) || 0;
      if (pendingCount > 0) {
        blockedCount += 1;
        if (blockedIdsPreview.length < MAX_INLINE_DRYRUN_ITEMS) {
          blockedIdsPreview.push(empId);
          blockedReasonsPreview[empId] = [`${pendingCount} pending leave request(s) must be resolved before cutover.`];
        } else {
          itemsTruncated = true;
        }
      }

      const rawBal = balByEmp.get(empId);
      const empEntries = ledgerByEmp.get(empId) || [];
      const effectiveBalance: EmployeeLeaveBalanceBreakdown = {
        casualLeave: {
          available: getEffectiveCategoryAvailableFromDocs(
            LEGACY_CUTOVER_CATEGORIES[0],
            rawBal,
            empEntries.filter((e) => e.categoryCode === 'CL')
          ),
          total: Number(rawBal?.casualLeave?.total ?? 0),
          used: Number(rawBal?.casualLeave?.used ?? 0),
        },
        sickLeave: {
          available: getEffectiveCategoryAvailableFromDocs(
            LEGACY_CUTOVER_CATEGORIES[1],
            rawBal,
            empEntries.filter((e) => e.categoryCode === 'SL')
          ),
          total: Number(rawBal?.sickLeave?.total ?? 0),
          used: Number(rawBal?.sickLeave?.used ?? 0),
        },
        earnedLeave: {
          available: getEffectiveCategoryAvailableFromDocs(
            LEGACY_CUTOVER_CATEGORIES[2],
            rawBal,
            empEntries.filter((e) => e.categoryCode === 'EL')
          ),
          total: Number(rawBal?.earnedLeave?.total ?? 0),
          used: Number(rawBal?.earnedLeave?.used ?? 0),
        },
        permissionsRemaining: Number(rawBal?.permissionsRemaining ?? 0),
        permissionsTotal: Number(rawBal?.permissionsTotal ?? 0),
      };

      employeeSnapshots.push({ employeeId: empId, balance: effectiveBalance });
      cursorEmpId = docId;
      processedCount += 1;
      processedThisRun += 1;
    }

    const batchPlan = buildOptionACutoverDryRunPlan({
      batchId,
      companyId,
      effectiveFrom: readiness.expectedEffectiveFrom,
      leaveYearKey: readiness.leaveYearKey,
      policyVersionId: readiness.policyVersionId,
      actorId,
      createdAt: existingManifest?.createdAt || new Date().toISOString(),
      employeeBalances: employeeSnapshots,
      existingLedgerTxIds,
    });

    // Store dry-run items in a subcollection so the manifest document stays well below 1 MiB.
    for (const itemChunk of chunkArray(batchPlan.items, 400)) {
      const wb = db.batch();
      for (const item of itemChunk) {
        wb.set(
          db.doc(`companies/${companyId}/leave_migration_runs/${batchId}/items/${item.txId}`),
          stripUndefined(item)
        );
      }
      await wb.commit();
    }

    plannedItemCount += batchPlan.items.length;
    const batchDays = batchPlan.items.reduce((acc, i) => acc + Number(i.priorAvailable || 0), 0);
    plannedDaysTotal = Number((plannedDaysTotal + batchDays).toFixed(4));
    skippedCount += batchPlan.skippedAlreadyMigratedTxIds.length;

    for (const item of batchPlan.items) {
      if (batchItemsAll.length < MAX_INLINE_DRYRUN_ITEMS) {
        batchItemsAll.push(item);
      }
      if (txIdsPreview.length < MAX_INLINE_DRYRUN_ITEMS) {
        txIdsPreview.push(item.txId);
        affectedPreview.push({
          employeeId: item.employeeId,
          categoryCode: item.categoryCode,
          priorAvailable: item.priorAvailable,
          txId: item.txId,
        });
      } else {
        itemsTruncated = true;
      }
    }

    for (const skippedId of batchPlan.skippedAlreadyMigratedTxIds) {
      if (batchSkippedAll.length < MAX_INLINE_DRYRUN_ITEMS) {
        batchSkippedAll.push(skippedId);
      }
      if (skippedIdsPreview.length < MAX_INLINE_DRYRUN_ITEMS) {
        skippedIdsPreview.push(skippedId);
      } else {
        itemsTruncated = true;
      }
    }

    if (empsSnap.docs.length < remainingLimit) {
      hasMore = false;
    }
  }

  const nowIso = new Date().toISOString();
  const dryRunReport: ReturnType<typeof buildOptionACutoverDryRunPlan> = {
    batchId,
    companyId,
    strategy: 'OPTION_A_CLEAN_CUTOVER',
    effectiveFrom: readiness.expectedEffectiveFrom,
    leaveYearKey: readiness.leaveYearKey,
    totalEmployeesScanned: processedCount,
    items: batchItemsAll,
    skippedAlreadyMigratedTxIds: batchSkippedAll,
  };

  const manifest: LeaveMigrationRunManifest & {
    blockedCount: number;
    skippedCount: number;
    plannedItemCount: number;
    plannedDaysTotal: number;
    itemsTruncated: boolean;
  } = {
    id: batchId,
    companyId,
    strategy: 'OPTION_A_CLEAN_CUTOVER',
    effectiveFrom: readiness.expectedEffectiveFrom,
    status: 'DryRun',
    policyVersionId: readiness.policyVersionId,
    leaveYearKey: readiness.leaveYearKey,
    cursorEmpId: hasMore ? cursorEmpId : null,
    processedCount,
    totalEmployees: hasMore ? undefined : processedCount,
    hasMore,
    txIds: txIdsPreview,
    rollbackTxIds: [],
    blockedEmployeeIds: blockedIdsPreview,
    skippedAlreadyMigratedTxIds: skippedIdsPreview,
    blockedCount,
    skippedCount,
    plannedItemCount,
    plannedDaysTotal,
    itemsTruncated,
    ...(Object.keys(blockedReasonsPreview).length > 0 ? { blockedReasons: blockedReasonsPreview } : {}),
    affectedEmployees: affectedPreview,
    createdBy: existingManifest?.createdBy || actorId,
    createdAt: existingManifest?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  await runRef.set(stripUndefined(manifest), { merge: true });

  return { readiness, manifest, dryRunReport };
}

export async function executeOptionACutover(params: {
  db?: Firestore;
  companyId: string;
  actorId: string;
  ipAddress?: string;
  confirmExecute: boolean;
  expectedEffectiveFrom: string;
  batchId?: string;
  cursorEmpId?: string | null;
  batchSize?: number;
  maxExecutionMs?: number;
  maxEmployeesPerRun?: number;
  lockTtlMs?: number;
}): Promise<{
  status: LeaveMigrationRunManifest['status'] | 'locked';
  fencedByNewerExecution?: boolean;
  manifest?: LeaveMigrationRunManifest;
  error?: string;
}> {
  const db = params.db || getAdminDb();
  const {
    companyId,
    actorId,
    ipAddress = 'server',
    confirmExecute,
    expectedEffectiveFrom,
    batchSize = LEAVE_MIGRATION_CONFIG.BATCH_SIZE,
    maxExecutionMs = LEAVE_MIGRATION_CONFIG.MAX_EXECUTION_MS,
    maxEmployeesPerRun,
    lockTtlMs = LEAVE_MIGRATION_CONFIG.LOCK_TTL_MS,
  } = params;

  const normExpected = normalizeToIsoDateString(expectedEffectiveFrom);
  if (confirmExecute !== true || !normExpected) {
    const err: any = new Error(
      'Explicit confirmExecute=true and valid expectedEffectiveFrom (YYYY-MM-DD) are required.'
    );
    err.statusCode = 400;
    throw err;
  }

  const startMs = Date.now();
  const batchId = String(params.batchId || `MIG_EXEC_${normExpected}_${Date.now()}`).trim();
  const runRef = db.doc(`companies/${companyId}/leave_migration_runs/${batchId}`);
  const ownerExecId = `${batchId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const lockOutcome = await acquireCompanyLeaveLock(db, {
    companyId,
    runId: batchId,
    ownerExecId,
    operationType: 'leave_cutover',
    lockTtlMs,
  });

  if (!lockOutcome.acquired) {
    return {
      status: 'locked',
      error: `Company leave lock is currently held by ${lockOutcome.activeOperationType} (${lockOutcome.activeRunId}).`,
    };
  }

  try {
    const [policySnap, versionsSnap, existingManifestSnap] = await Promise.all([
      db.doc(`companies/${companyId}/settings/leave_policy`).get(),
      db
        .collection(`companies/${companyId}/settings/leave_policy/versions`)
        .orderBy('createdAt', 'desc')
        .limit(50)
        .get(),
      runRef.get(),
    ]);

    const activePolicy = policySnap.exists ? (policySnap.data() as LeavePolicyConfig) : null;
    const versions = versionsSnap.docs.map((d) => d.data() as LeavePolicyVersionSnapshot);
    const readiness = evaluateOptionAReadinessFromDocs({
      companyId,
      activePolicy,
      versions,
      expectedEffectiveFrom: normExpected,
    });

    if (!readiness.ready || !readiness.policyVersionId || !readiness.leaveYearKey) {
      const err: any = new Error('Leave policy failed Option A readiness validation.');
      err.statusCode = 400;
      throw err;
    }

    const existingManifest = existingManifestSnap.exists
      ? (existingManifestSnap.data() as LeaveMigrationRunManifest)
      : null;
    if (existingManifest && existingManifest.status === 'DryRun') {
      const err: any = new Error('Cannot execute directly on a DryRun manifest; create or resume an execution batchId.');
      err.statusCode = 400;
      throw err;
    }

    const isResuming =
      Boolean(existingManifest) && existingManifest?.status !== 'DryRun';
    let cursorEmpId: string | null =
      params.cursorEmpId !== undefined
        ? params.cursorEmpId
        : existingManifest?.status === 'Paused' || existingManifest?.status === 'Running'
          ? existingManifest?.cursorEmpId || null
          : null;

    const txIdsSet = new Set<string>(isResuming ? existingManifest?.txIds || [] : []);
    const blockedSet = new Set<string>(isResuming ? existingManifest?.blockedEmployeeIds || [] : []);
    const failedSet = new Set<string>(isResuming ? existingManifest?.failedEmployeeIds || [] : []);
    const skippedSet = new Set<string>(
      isResuming ? existingManifest?.skippedAlreadyMigratedTxIds || [] : []
    );
    const blockedReasons: Record<string, string[]> = isResuming
      ? { ...(existingManifest?.blockedReasons || {}) }
      : {};
    const affectedMap = new Map<
      string,
      { employeeId: string; categoryCode: string; priorAvailable: number; txId: string }
    >();
    if (isResuming) {
      for (const item of existingManifest?.affectedEmployees || []) {
        affectedMap.set(item.txId, item);
      }
    }

    let processedCount = isResuming ? Number(existingManifest?.processedCount || 0) : 0;
    const createdAt = existingManifest?.createdAt || new Date().toISOString();

    await runRef.set(
      stripUndefined({
        id: batchId,
        companyId,
        strategy: 'OPTION_A_CLEAN_CUTOVER',
        effectiveFrom: normExpected,
        status: 'Running',
        policyVersionId: readiness.policyVersionId,
        leaveYearKey: readiness.leaveYearKey,
        cursorEmpId,
        processedCount,
        hasMore: true,
        txIds: Array.from(txIdsSet),
        rollbackTxIds: existingManifest?.rollbackTxIds || [],
        blockedEmployeeIds: Array.from(blockedSet),
        failedEmployeeIds: Array.from(failedSet),
        skippedAlreadyMigratedTxIds: Array.from(skippedSet),
        affectedEmployees: Array.from(affectedMap.values()),
        createdBy: existingManifest?.createdBy || actorId,
        createdAt,
        updatedAt: new Date().toISOString(),
      }),
      { merge: true }
    );

    const safeBatchSize = Math.max(1, Math.min(100, Math.trunc(batchSize)));
    let hasMore = true;
    let timedOut = Date.now() - startMs >= maxExecutionMs;
    let processedThisRun = 0;

    while (hasMore && !timedOut) {
      if (
        Date.now() - startMs >= maxExecutionMs ||
        (typeof maxEmployeesPerRun === 'number' && processedThisRun >= maxEmployeesPerRun)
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
          (typeof maxEmployeesPerRun === 'number' && processedThisRun >= maxEmployeesPerRun)
        ) {
          timedOut = true;
          break;
        }

        const emp = empDoc.data() as EmployeeDirectoryItem;
        const empId = String(emp.employeeId || empDoc.id).trim();

        try {
          const empTxOutcome = await db.runTransaction(async (tx) => {
            // STRICT READ-BEFORE-WRITE ORDERING
            const empRef = db.doc(`companies/${companyId}/employees/${empDoc.id}`);
            const balRef = db.doc(`companies/${companyId}/leave_balances/${empId}`);
            const policyRef = db.doc(`companies/${companyId}/settings/leave_policy`);
            const versionsQuery = db
              .collection(`companies/${companyId}/settings/leave_policy/versions`)
              .orderBy('createdAt', 'desc')
              .limit(50);
            const empReqsQuery = db
              .collection(`companies/${companyId}/leave_requests`)
              .where('employeeId', '==', empId);
            const empLedgerQuery = db
              .collection(`companies/${companyId}/leave_ledger`)
              .where('employeeId', '==', empId);

            const [lockOwned, freshPolicySnap, freshVersionsSnap, freshEmpSnap, balSnap, empReqsSnap, empLedgerSnap] =
              await Promise.all([
                verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId),
                tx.get(policyRef),
                tx.get(versionsQuery),
                tx.get(empRef),
                tx.get(balRef),
                tx.get(empReqsQuery),
                tx.get(empLedgerQuery),
              ]);

            if (!lockOwned) {
              return { kind: 'fenced' as const };
            }

            const freshReadiness = evaluateOptionAReadinessFromDocs({
              companyId,
              activePolicy: freshPolicySnap.exists ? (freshPolicySnap.data() as LeavePolicyConfig) : null,
              versions: freshVersionsSnap.docs.map((d) => d.data() as LeavePolicyVersionSnapshot),
              expectedEffectiveFrom: normExpected,
            });
            if (
              !freshReadiness.ready ||
              !freshReadiness.policyVersionId ||
              !freshReadiness.leaveYearKey ||
              freshReadiness.policyVersionId !== readiness.policyVersionId
            ) {
              return {
                kind: 'blocked' as const,
                reason: 'Policy version changed or became invalid during cutover execution.',
              };
            }

            if (!freshEmpSnap.exists) {
              return { kind: 'skipped_missing' as const };
            }
            // Note: Inactive/relieved employees with pre-cutover balances also have their
            // remaining CL/SL/EL balances lapsed under Option A clean cutover (zero balance post-cutover).

            const pendingReqs = empReqsSnap.docs.filter((d) =>
              PENDING_LEAVE_STATUSES.has(String(d.data()?.status || ''))
            );
            if (pendingReqs.length > 0) {
              return {
                kind: 'blocked' as const,
                reason: `${pendingReqs.length} pending leave request(s) must be resolved before cutover.`,
              };
            }

            const existingBal = (balSnap.exists ? balSnap.data() : {}) as Partial<EmployeeLeaveBalanceBreakdown>;
            const allEmpLedger = empLedgerSnap.docs.map((d) => d.data() as LeaveLedgerEntry);
            const existingIds = new Set(empLedgerSnap.docs.map((d) => d.id));

            const nowMs = Date.now();
            const openingIso = new Date(nowMs - 1).toISOString();
            const cutoverIso = new Date(nowMs).toISOString();

            const entriesToCreate: LeaveLedgerEntry[] = [];
            const skippedIds: string[] = [];
            const postedItems: Array<{
              employeeId: string;
              categoryCode: string;
              priorAvailable: number;
              txId: string;
            }> = [];

            const nextCategories = { ...(existingBal.categories || {}) };
            const legacyPatch: Record<string, any> = {};

            for (const cat of LEGACY_CUTOVER_CATEGORIES) {
              const txId = `CUTOVER_${empId}_${cat.code}`;
              if (existingIds.has(txId)) {
                skippedIds.push(txId);
                continue;
              }

              const catEntries = allEmpLedger.filter((e) => e.categoryCode === cat.code);
              const liveAvailable = getEffectiveCategoryAvailableFromDocs(cat, existingBal, catEntries);
              if (liveAvailable <= 0) {
                continue;
              }

              const appendedForCat: LeaveLedgerEntry[] = [];
              if (catEntries.length === 0) {
                const openingEntry: LeaveLedgerEntry = {
                  id: `OPENING_${empId}_${cat.code}`,
                  companyId,
                  employeeId: empId,
                  categoryCode: cat.code,
                  leaveYearKey: freshReadiness.leaveYearKey,
                  periodKey: normExpected.slice(0, 7),
                  txType: 'OPENING_BALANCE',
                  daysDelta: liveAvailable,
                  earnedDelta: liveAvailable,
                  advancedDelta: 0,
                  policyVersionId: freshReadiness.policyVersionId,
                  referenceId: batchId,
                  reason: `Pre-cutover legacy balance snapshot for ${normExpected}`,
                  actorId,
                  createdAt: openingIso,
                };
                if (!existingIds.has(openingEntry.id)) {
                  entriesToCreate.push(openingEntry);
                  appendedForCat.push(openingEntry);
                }
              }

              const cutoverEntry: LeaveLedgerEntry = {
                id: txId,
                companyId,
                employeeId: empId,
                categoryCode: cat.code,
                leaveYearKey: freshReadiness.leaveYearKey,
                periodKey: normExpected.slice(0, 7),
                txType: 'CUTOVER_LAPSE',
                daysDelta: -liveAvailable,
                policyVersionId: freshReadiness.policyVersionId,
                referenceId: batchId,
                reason: `Option A policy cutover effective ${normExpected}`,
                actorId,
                createdAt: cutoverIso,
              };
              entriesToCreate.push(cutoverEntry);
              appendedForCat.push(cutoverEntry);

              const reconciled = reconcileLeaveCategoryBalance({
                categoryCode: cat.code,
                categoryName: cat.name,
                annualEntitlement: 0,
                entries: [...catEntries, ...appendedForCat],
              });
              nextCategories[cat.code] = {
                ...reconciled,
                activePolicyVersionId: freshReadiness.policyVersionId,
                leaveYearKey: freshReadiness.leaveYearKey,
              };
              legacyPatch[cat.field] = {
                available: reconciled.available,
                total: reconciled.creditedTotal,
                used: reconciled.used,
              };
              postedItems.push({
                employeeId: empId,
                categoryCode: cat.code,
                priorAvailable: liveAvailable,
                txId,
              });
            }

            // WRITES ONLY AFTER ALL READS & VALIDATIONS SUCCEED
            for (const entry of entriesToCreate) {
              tx.create(db.doc(`companies/${companyId}/leave_ledger/${entry.id}`), stripUndefined(entry));
            }
            if (entriesToCreate.length > 0) {
              tx.set(
                balRef,
                {
                  ...existingBal,
                  companyId,
                  employeeId: empId,
                  categories: nextCategories,
                  activePolicyVersionId: freshReadiness.policyVersionId,
                  leaveYearKey: freshReadiness.leaveYearKey,
                  ...legacyPatch,
                  updatedAt: cutoverIso,
                },
                { merge: true }
              );
            }

            return {
              kind: 'ok' as const,
              skippedIds,
              postedItems,
            };
          });

          if (empTxOutcome.kind === 'fenced') {
            return {
              status: 'Paused',
              fencedByNewerExecution: true,
              error: 'Cutover lock expired or was taken over by another execution.',
            };
          }
          if (empTxOutcome.kind === 'blocked') {
            blockedSet.add(empId);
            blockedReasons[empId] = [empTxOutcome.reason];
          } else if (empTxOutcome.kind === 'ok') {
            blockedSet.delete(empId);
            delete blockedReasons[empId];
            failedSet.delete(empId);
            for (const sId of empTxOutcome.skippedIds) skippedSet.add(sId);
            for (const item of empTxOutcome.postedItems) {
              txIdsSet.add(item.txId);
              affectedMap.set(item.txId, item);
            }
          }
        } catch (empErr: any) {
          failedSet.add(empId);
          console.warn(`[leave-migration] cutover failed for ${empId}: ${String(empErr?.message || 'unknown').slice(0, 120)}`);
        }

        cursorEmpId = empDoc.id;
        processedCount += 1;
        processedThisRun += 1;
      }

      if (!timedOut && empSnap.docs.length < safeBatchSize) {
        hasMore = false;
      }
    }

    const finalStatus: LeaveMigrationRunManifest['status'] = hasMore
      ? 'Paused'
      : failedSet.size > 0
        ? 'Partial'
        : blockedSet.size > 0
          ? 'Blocked_NeedsReconciliation'
          : 'Completed';
    const finishedIso = new Date().toISOString();

    const finalManifest: LeaveMigrationRunManifest = {
      id: batchId,
      companyId,
      strategy: 'OPTION_A_CLEAN_CUTOVER',
      effectiveFrom: normExpected,
      status: finalStatus,
      policyVersionId: readiness.policyVersionId,
      leaveYearKey: readiness.leaveYearKey,
      cursorEmpId: hasMore ? cursorEmpId : null,
      processedCount,
      hasMore,
      txIds: Array.from(txIdsSet),
      rollbackTxIds: existingManifest?.rollbackTxIds || [],
      blockedEmployeeIds: Array.from(blockedSet),
      failedEmployeeIds: Array.from(failedSet),
      skippedAlreadyMigratedTxIds: Array.from(skippedSet),
      ...(Object.keys(blockedReasons).length > 0 ? { blockedReasons } : {}),
      affectedEmployees: Array.from(affectedMap.values()),
      createdBy: existingManifest?.createdBy || actorId,
      createdAt,
      updatedAt: finishedIso,
      ...(finalStatus === 'Completed' ? { completedAt: finishedIso } : {}),
    };

    const finalizeFenced = await db.runTransaction(async (tx) => {
      const lockOwned = await verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId);
      if (!lockOwned) return true;
      tx.set(runRef, stripUndefined(finalManifest), { merge: true });
      appendAuditLogInTx(tx, db, {
        companyId,
        actorEmployeeId: actorId,
        actorRole: 'admin',
        action: 'LEAVE_MIGRATION_CUTOVER_EXECUTED',
        targetType: 'leave_migration_run',
        targetId: batchId,
        ipAddress,
        after: {
          status: finalStatus,
          effectiveFrom: normExpected,
          processedCount,
          txCount: finalManifest.txIds.length,
          blockedCount: finalManifest.blockedEmployeeIds.length,
          hasMore,
        },
      });
      return false;
    });

    if (finalizeFenced) {
      return {
        status: finalStatus,
        fencedByNewerExecution: true,
        manifest: finalManifest,
      };
    }

    return { status: finalStatus, manifest: finalManifest };
  } finally {
    await releaseCompanyLeaveLock(db, companyId, ownerExecId);
  }
}

export async function rollbackOptionACutover(params: {
  db?: Firestore;
  companyId: string;
  batchId: string;
  actorId: string;
  ipAddress?: string;
  confirmRollback: boolean;
  cursorEmpId?: string | null;
  batchSize?: number;
  maxExecutionMs?: number;
  maxEmployeesPerRun?: number;
  lockTtlMs?: number;
}): Promise<{
  status: LeaveMigrationRunManifest['status'] | 'locked';
  fencedByNewerExecution?: boolean;
  manifest?: LeaveMigrationRunManifest;
  error?: string;
}> {
  const db = params.db || getAdminDb();
  const {
    companyId,
    batchId,
    actorId,
    ipAddress = 'server',
    confirmRollback,
    maxExecutionMs = LEAVE_MIGRATION_CONFIG.MAX_EXECUTION_MS,
    maxEmployeesPerRun,
    lockTtlMs = LEAVE_MIGRATION_CONFIG.LOCK_TTL_MS,
  } = params;

  if (confirmRollback !== true || !String(batchId || '').trim()) {
    const err: any = new Error('Explicit confirmRollback=true and batchId are required.');
    err.statusCode = 400;
    throw err;
  }

  const startMs = Date.now();
  const runRef = db.doc(`companies/${companyId}/leave_migration_runs/${batchId}`);
  const ownerExecId = `RB_${batchId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const lockOutcome = await acquireCompanyLeaveLock(db, {
    companyId,
    runId: batchId,
    ownerExecId,
    operationType: 'leave_rollback',
    lockTtlMs,
  });

  if (!lockOutcome.acquired) {
    return {
      status: 'locked',
      error: `Company leave lock is currently held by ${lockOutcome.activeOperationType} (${lockOutcome.activeRunId}).`,
    };
  }

  try {
    const manifestSnap = await runRef.get();
    if (!manifestSnap.exists) {
      const err: any = new Error(`Migration batch ${batchId} not found.`);
      err.statusCode = 404;
      throw err;
    }
    const manifest = manifestSnap.data() as LeaveMigrationRunManifest;
    if (manifest.status === 'DryRun') {
      const err: any = new Error('Cannot roll back a DryRun manifest.');
      err.statusCode = 400;
      throw err;
    }

    const isResumingRollback = manifest.status === 'RollingBack';
    const startAfterCursor =
      params.cursorEmpId !== undefined
        ? params.cursorEmpId
        : isResumingRollback
          ? manifest.cursorEmpId || null
          : null;

    const rollbackTxSet = new Set<string>(manifest.rollbackTxIds || []);
    const blockedSet = new Set<string>(isResumingRollback ? manifest.blockedEmployeeIds || [] : []);
    const blockedReasons: Record<string, string[]> = isResumingRollback
      ? { ...(manifest.blockedReasons || {}) }
      : {};
    const uniqueEmpIds = Array.from(new Set((manifest.affectedEmployees || []).map((a) => a.employeeId))).sort();
    const startIdx = startAfterCursor
      ? Math.max(0, uniqueEmpIds.findIndex((id) => id > startAfterCursor))
      : 0;
    const remainingEmpIds =
      startAfterCursor && uniqueEmpIds.every((id) => id <= startAfterCursor)
        ? []
        : uniqueEmpIds.slice(startIdx);

    const rolledBackAt = new Date().toISOString();
    let lastCursorEmpId: string | null = startAfterCursor;
    let processedThisRun = 0;
    let timedOut = false;

    for (const empId of remainingEmpIds) {
      if (
        Date.now() - startMs >= maxExecutionMs ||
        (typeof maxEmployeesPerRun === 'number' && processedThisRun >= maxEmployeesPerRun)
      ) {
        timedOut = true;
        break;
      }

      const empOutcome = await db.runTransaction(async (tx) => {
        const balRef = db.doc(`companies/${companyId}/leave_balances/${empId}`);
        const empLedgerQuery = db
          .collection(`companies/${companyId}/leave_ledger`)
          .where('employeeId', '==', empId);

        const [lockOwned, balSnap, empLedgerSnap] = await Promise.all([
          verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId),
          tx.get(balRef),
          tx.get(empLedgerQuery),
        ]);

        if (!lockOwned) {
          return { kind: 'fenced' as const };
        }

        const allEntries = empLedgerSnap.docs.map((d) => d.data() as LeaveLedgerEntry);
        const evalRes = evaluateCompensatingRollbackForEmployee({
          batchId,
          companyId,
          employeeId: empId,
          manifest,
          allEmployeeLedgerEntries: allEntries,
          policyVersionId: manifest.policyVersionId || 'rollback',
          actorId,
          rolledBackAt,
        });

        if (!evalRes.canRollback) {
          return { kind: 'blocked' as const, reasons: evalRes.blockedReasons };
        }

        const existingBal = (balSnap.exists ? balSnap.data() : {}) as Partial<EmployeeLeaveBalanceBreakdown>;
        const nextCategories = { ...(existingBal.categories || {}) };
        const legacyPatch: Record<string, any> = {};
        const legacyMap: Record<string, 'casualLeave' | 'sickLeave' | 'earnedLeave'> = {
          CL: 'casualLeave',
          SL: 'sickLeave',
          EL: 'earnedLeave',
        };

        for (const [code, bal] of Object.entries(evalRes.recalculatedBalances)) {
          nextCategories[code] = {
            ...(existingBal.categories?.[code] || {}),
            ...bal,
          };
          const legacyField = legacyMap[code];
          if (legacyField) {
            legacyPatch[legacyField] = {
              available: bal.available,
              total: bal.creditedTotal,
              used: bal.used,
            };
          }
        }

        // WRITES ONLY AFTER ALL READS & RECONCILIATION SUCCEED
        for (const compEntry of evalRes.compensatingEntries) {
          tx.create(
            db.doc(`companies/${companyId}/leave_ledger/${compEntry.id}`),
            stripUndefined(compEntry)
          );
        }
        tx.set(
          balRef,
          {
            ...existingBal,
            companyId,
            employeeId: empId,
            categories: nextCategories,
            ...legacyPatch,
            updatedAt: rolledBackAt,
          },
          { merge: true }
        );

        return {
          kind: 'ok' as const,
          rollbackTxIds: evalRes.compensatingEntries.map((c) => c.id),
        };
      });

      if (empOutcome.kind === 'fenced') {
        return {
          status: 'RollingBack',
          fencedByNewerExecution: true,
          error: 'Rollback lock expired or was taken over by another execution.',
        };
      }
      if (empOutcome.kind === 'blocked') {
        blockedSet.add(empId);
        blockedReasons[empId] = empOutcome.reasons;
      } else {
        blockedSet.delete(empId);
        delete blockedReasons[empId];
        for (const txId of empOutcome.rollbackTxIds) rollbackTxSet.add(txId);
      }

      lastCursorEmpId = empId;
      processedThisRun += 1;
    }

    const hasMore = timedOut && lastCursorEmpId !== uniqueEmpIds[uniqueEmpIds.length - 1];
    const finalStatus: LeaveMigrationRunManifest['status'] = hasMore
      ? 'RollingBack'
      : blockedSet.size > 0
        ? 'Blocked_NeedsReconciliation'
        : 'RolledBack';
    const nextManifest: LeaveMigrationRunManifest = {
      ...manifest,
      status: finalStatus,
      cursorEmpId: hasMore ? lastCursorEmpId : null,
      hasMore,
      rollbackTxIds: Array.from(rollbackTxSet),
      blockedEmployeeIds: Array.from(blockedSet),
      ...(Object.keys(blockedReasons).length > 0 ? { blockedReasons } : {}),
      rolledBackAt,
      rolledBackBy: actorId,
      updatedAt: rolledBackAt,
    };

    const fenced = await db.runTransaction(async (tx) => {
      const lockOwned = await verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId);
      if (!lockOwned) return true;
      tx.set(runRef, stripUndefined(nextManifest), { merge: true });
      appendAuditLogInTx(tx, db, {
        companyId,
        actorEmployeeId: actorId,
        actorRole: 'admin',
        action: 'LEAVE_MIGRATION_CUTOVER_ROLLED_BACK',
        targetType: 'leave_migration_run',
        targetId: batchId,
        ipAddress,
        after: {
          status: finalStatus,
          rollbackTxCount: nextManifest.rollbackTxIds.length,
          blockedCount: nextManifest.blockedEmployeeIds.length,
          hasMore,
        },
      });
      return false;
    });

    if (fenced) {
      return { status: finalStatus, fencedByNewerExecution: true, manifest: nextManifest };
    }
    return { status: finalStatus, manifest: nextManifest };
  } finally {
    await releaseCompanyLeaveLock(db, companyId, ownerExecId);
  }
}

/**
 * Multiplexed handler for /api/admin/settings?op=leave-migration.
 */
export async function handleLeaveMigrationRequest(req: VercelRequest, res: VercelResponse) {
  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden: Company Admin access required.',
    });
  }

  const q = (req.query || {}) as Record<string, any>;
  const b = (req.body || {}) as Record<string, any>;
  const reqCompanyId = String(b.companyId || q.companyId || '').trim();
  if (reqCompanyId && reqCompanyId !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company leave migration access denied.' });
  }

  const db = getAdminDb();

  if (req.method === 'GET') {
    const expectedEffectiveFrom = String(q.expectedEffectiveFrom || '').trim() || undefined;
    const [policySnap, versionsSnap, runsSnap] = await Promise.all([
      db.doc(`companies/${caller.companyId}/settings/leave_policy`).get(),
      db
        .collection(`companies/${caller.companyId}/settings/leave_policy/versions`)
        .orderBy('createdAt', 'desc')
        .limit(50)
        .get(),
      db
        .collection(`companies/${caller.companyId}/leave_migration_runs`)
        .orderBy('createdAt', 'desc')
        .limit(20)
        .get(),
    ]);

    const readiness = evaluateOptionAReadinessFromDocs({
      companyId: caller.companyId,
      activePolicy: policySnap.exists ? (policySnap.data() as LeavePolicyConfig) : null,
      versions: versionsSnap.docs.map((d) => d.data() as LeavePolicyVersionSnapshot),
      expectedEffectiveFrom,
    });

    return sendJson(res, 200, {
      success: true,
      readiness,
      runs: runsSnap.docs.map((d) => d.data()),
    });
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  const action = String(b.action || '').trim();
  try {
    if (action === 'dry_run') {
      const outcome = await runLeaveMigrationDryRun({
        db,
        companyId: caller.companyId,
        actorId: caller.employeeId,
        expectedEffectiveFrom: b.expectedEffectiveFrom ? String(b.expectedEffectiveFrom).trim() : undefined,
        batchId: b.batchId ? String(b.batchId).trim() : undefined,
        cursorEmpId: b.cursorEmpId !== undefined ? b.cursorEmpId : undefined,
        batchSize: typeof b.batchSize === 'number' ? b.batchSize : undefined,
        maxExecutionMs: typeof b.maxExecutionMs === 'number' ? b.maxExecutionMs : undefined,
      });
      return sendJson(res, 200, { success: true, ...outcome });
    }

    if (action === 'execute_cutover') {
      const outcome = await executeOptionACutover({
        db,
        companyId: caller.companyId,
        actorId: caller.employeeId,
        ipAddress: getClientIp(req),
        confirmExecute: b.confirmExecute === true,
        expectedEffectiveFrom: String(b.expectedEffectiveFrom || '').trim(),
        batchId: b.batchId ? String(b.batchId).trim() : undefined,
        cursorEmpId: b.cursorEmpId !== undefined ? b.cursorEmpId : undefined,
        batchSize: typeof b.batchSize === 'number' ? b.batchSize : undefined,
        maxExecutionMs: typeof b.maxExecutionMs === 'number' ? b.maxExecutionMs : undefined,
      });
      return sendJson(res, outcome.status === 'locked' ? 409 : 200, {
        success: outcome.status !== 'locked',
        ...outcome,
      });
    }

    if (action === 'rollback_cutover') {
      const outcome = await rollbackOptionACutover({
        db,
        companyId: caller.companyId,
        batchId: String(b.batchId || '').trim(),
        actorId: caller.employeeId,
        ipAddress: getClientIp(req),
        confirmRollback: b.confirmRollback === true,
        cursorEmpId: b.cursorEmpId !== undefined ? b.cursorEmpId : undefined,
        batchSize: typeof b.batchSize === 'number' ? b.batchSize : undefined,
        maxExecutionMs: typeof b.maxExecutionMs === 'number' ? b.maxExecutionMs : undefined,
      });
      return sendJson(res, outcome.status === 'locked' ? 409 : 200, {
        success: outcome.status !== 'locked',
        ...outcome,
      });
    }

    return sendJson(res, 400, {
      error: 'Invalid action. Expected dry_run, execute_cutover, or rollback_cutover.',
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      success: false,
      error: err?.message || 'Leave migration operation failed.',
      ...(err?.readiness ? { readiness: err.readiness } : {}),
    });
  }
}
