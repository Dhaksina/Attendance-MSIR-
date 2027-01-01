import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  getCompanyNowParts,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import { resolveTenantAuthoritativeTimezone } from './_attendanceFoundation.js';
import {
  LeaveCategoryPolicyConfig,
  LeaveLedgerEntry,
  LeavePolicyConfig,
  LeavePolicyVersionSnapshot,
} from '../../src/types/index.js';
import {
  computeLeaveYearBounds,
  normalizeLeaveCategoryPolicyConfig,
  reconcileLeaveCategoryBalance,
  resolveLeaveYearStart,
  validateLeavePolicyConfig,
} from '../../src/utils/leavePolicyEngine.js';
import { normalizeToIsoDateString } from '../../src/utils/dateUtils.js';

function stripUndefined<T extends Record<string, any>>(obj: T): T {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

export type CompanyLeaveLockOperation =
  | 'leave_credit'
  | 'leave_cutover'
  | 'leave_rollback'
  | 'leave_allocation'
  | 'leave_settlement'
  | 'leave_manual_adjustment';

export function getCompanyLeaveLockRef(db: Firestore, companyId: string) {
  return db.doc(`companies/${companyId}/leave_credit_runs/_lock_company`);
}

/**
 * Shared mutually exclusive company lock across leave-credit scheduling,
 * Option A cutover execution, and compensating rollback.
 */
export async function acquireCompanyLeaveLock(
  db: Firestore,
  params: {
    companyId: string;
    runId: string;
    ownerExecId: string;
    operationType: CompanyLeaveLockOperation;
    lockTtlMs?: number;
  }
): Promise<{
  acquired: boolean;
  activeOperationType?: string;
  activeRunId?: string;
}> {
  const { companyId, runId, ownerExecId, operationType, lockTtlMs = 60_000 } = params;
  const lockRef = getCompanyLeaveLockRef(db, companyId);
  return db.runTransaction(async (tx) => {
    const lockSnap = await tx.get(lockRef);
    const lockData = lockSnap.exists ? lockSnap.data() || {} : null;
    const nowMs = Date.now();
    if (
      lockData &&
      lockData.status === 'running' &&
      Number(lockData.lockedUntilMs || 0) > nowMs
    ) {
      const activeOperationType = String(lockData.operationType || 'leave_credit');
      const activeRunId = String(lockData.runId || '');
      const isIdempotentReacquire =
        String(lockData.ownerExecId || '') === ownerExecId &&
        activeRunId === runId &&
        activeOperationType === operationType;
      if (!isIdempotentReacquire) {
        return {
          acquired: false,
          activeOperationType,
          activeRunId,
        };
      }
    }
    tx.set(lockRef, {
      id: '_lock_company',
      companyId,
      runId,
      ownerExecId,
      operationType,
      status: 'running',
      lockedAt: new Date(nowMs).toISOString(),
      lockedUntilMs: nowMs + Math.max(10, lockTtlMs),
    });
    return { acquired: true };
  });
}

/**
 * Verifies inside a Firestore transaction that the shared company lock
 * is still active, unexpired, and owned by ownerExecId (stale execution fencing).
 */
export async function verifyCompanyLeaveLockOwner(
  tx: Transaction,
  db: Firestore,
  companyId: string,
  ownerExecId: string
): Promise<boolean> {
  const lockRef = getCompanyLeaveLockRef(db, companyId);
  const lockSnap = await tx.get(lockRef);
  if (!lockSnap.exists) return false;
  const data = lockSnap.data() || {};
  return (
    data.status === 'running' &&
    String(data.ownerExecId || '') === ownerExecId &&
    Number(data.lockedUntilMs || 0) > Date.now()
  );
}

/**
 * Extends the shared company lock TTL only if ownerExecId still owns it.
 */
export async function renewCompanyLeaveLock(
  db: Firestore,
  companyId: string,
  ownerExecId: string,
  lockTtlMs = 60_000
): Promise<boolean> {
  const lockRef = getCompanyLeaveLockRef(db, companyId);
  return db.runTransaction(async (tx) => {
    const lockSnap = await tx.get(lockRef);
    if (!lockSnap.exists) return false;
    const data = lockSnap.data() || {};
    const nowMs = Date.now();
    if (
      data.status !== 'running' ||
      String(data.ownerExecId || '') !== ownerExecId ||
      Number(data.lockedUntilMs || 0) <= nowMs
    ) {
      return false;
    }
    tx.set(
      lockRef,
      {
        lockedUntilMs: nowMs + Math.max(10, lockTtlMs),
        renewedAt: new Date(nowMs).toISOString(),
      },
      { merge: true }
    );
    return true;
  });
}

/**
 * Releases the shared company lock only if ownerExecId still owns it.
 */
export async function releaseCompanyLeaveLock(
  db: Firestore,
  companyId: string,
  ownerExecId: string
): Promise<void> {
  const lockRef = getCompanyLeaveLockRef(db, companyId);
  await db
    .runTransaction(async (tx) => {
      const lockSnap = await tx.get(lockRef);
      if (lockSnap.exists && String(lockSnap.data()?.ownerExecId || '') === ownerExecId) {
        tx.set(
          lockRef,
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

/**
 * Atomically appends a deterministic leave_ledger entry and reconciles the employee's
 * materialised leave_balances/{employeeId} document inside the same Firestore transaction.
 */
export async function appendLeaveLedgerEntryInTx(
  tx: Transaction,
  db: Firestore,
  params: {
    companyId: string;
    entry: LeaveLedgerEntry;
    categoryName: string;
    annualEntitlement: number;
  }
): Promise<{ entry: LeaveLedgerEntry }> {
  const { companyId, entry, categoryName, annualEntitlement } = params;
  if (!entry.id || !entry.employeeId || !entry.categoryCode) {
    const err: any = new Error('Ledger entry requires id, employeeId, and categoryCode.');
    err.statusCode = 400;
    throw err;
  }
  if (entry.companyId !== companyId) {
    const err: any = new Error('Forbidden: ledger entry companyId mismatch.');
    err.statusCode = 403;
    throw err;
  }

  const ledgerRef = db.doc(`companies/${companyId}/leave_ledger/${entry.id}`);
  const balRef = db.doc(`companies/${companyId}/leave_balances/${entry.employeeId}`);
  const catLedgerQuery = db
    .collection(`companies/${companyId}/leave_ledger`)
    .where('employeeId', '==', entry.employeeId)
    .where('categoryCode', '==', entry.categoryCode);

  const [existingSnap, balSnap, catLedgerSnap] = await Promise.all([
    tx.get(ledgerRef),
    tx.get(balRef),
    tx.get(catLedgerQuery),
  ]);

  if (existingSnap.exists) {
    const err: any = new Error(`Duplicate leave ledger transaction blocked: ${entry.id}`);
    err.statusCode = 409;
    throw err;
  }

  const priorEntries = catLedgerSnap.docs.map((d) => d.data() as LeaveLedgerEntry);
  const reconciled = reconcileLeaveCategoryBalance({
    categoryCode: entry.categoryCode,
    categoryName,
    annualEntitlement,
    entries: [...priorEntries, entry],
  });

  const existingBal = (balSnap.exists ? balSnap.data() : {}) || {};
  const nextCategories = {
    ...(existingBal.categories || {}),
    [entry.categoryCode]: {
      ...reconciled,
      activePolicyVersionId: entry.policyVersionId,
      leaveYearKey: entry.leaveYearKey,
    },
  };

  const legacyFieldMap: Record<string, 'casualLeave' | 'sickLeave' | 'earnedLeave'> = {
    CL: 'casualLeave',
    SL: 'sickLeave',
    EL: 'earnedLeave',
  };
  const legacyPatch: Record<string, any> = {};
  const legacyKey = legacyFieldMap[entry.categoryCode];
  if (legacyKey) {
    legacyPatch[legacyKey] = {
      available: reconciled.available,
      total: reconciled.creditedTotal,
      used: reconciled.used,
    };
  }

  tx.create(ledgerRef, stripUndefined(entry));
  tx.set(
    balRef,
    {
      ...existingBal,
      companyId,
      employeeId: entry.employeeId,
      categories: nextCategories,
      activePolicyVersionId: entry.policyVersionId,
      leaveYearKey: entry.leaveYearKey,
      ...legacyPatch,
      updatedAt: entry.createdAt,
    },
    { merge: true }
  );

  return { entry };
}

/**
 * Resolves the currently effective LeavePolicyConfig (effectiveFrom <= targetDate)
 * and the earliest upcoming scheduled LeavePolicyConfig (effectiveFrom > targetDate)
 * from immutable policy versions and the settings/leave_policy pointer.
 */
export function resolveEffectiveAndUpcomingPolicy(
  versions: LeavePolicyVersionSnapshot[],
  activePointer: LeavePolicyConfig | null,
  targetDate: string
): {
  effectivePolicy: LeavePolicyConfig | null;
  upcomingPolicy: LeavePolicyConfig | null;
} {
  const normTarget = normalizeToIsoDateString(targetDate);
  if (!normTarget) {
    return { effectivePolicy: activePointer, upcomingPolicy: null };
  }

  const normalizedVersions = (versions || []).filter(
    (v) => Boolean(v?.policy && normalizeToIsoDateString(v.effectiveFrom))
  );

  const effectiveMatches = normalizedVersions
    .filter((v) => normalizeToIsoDateString(v.effectiveFrom) <= normTarget)
    .sort((a, b) => {
      const effCmp = normalizeToIsoDateString(b.effectiveFrom).localeCompare(
        normalizeToIsoDateString(a.effectiveFrom)
      );
      if (effCmp !== 0) return effCmp;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });

  const upcomingMatches = normalizedVersions
    .filter((v) => normalizeToIsoDateString(v.effectiveFrom) > normTarget)
    .sort((a, b) => {
      const effCmp = normalizeToIsoDateString(a.effectiveFrom).localeCompare(
        normalizeToIsoDateString(b.effectiveFrom)
      );
      if (effCmp !== 0) return effCmp;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });

  let effectivePolicy: LeavePolicyConfig | null = null;
  if (effectiveMatches.length > 0) {
    const chosen = effectiveMatches[0];
    effectivePolicy = {
      ...chosen.policy,
      activeVersionId: chosen.versionId || chosen.policy.activeVersionId,
      effectiveFrom: chosen.effectiveFrom || chosen.policy.effectiveFrom,
    };
  } else if (
    activePointer?.effectiveFrom &&
    normalizeToIsoDateString(activePointer.effectiveFrom) <= normTarget
  ) {
    effectivePolicy = activePointer;
  }

  let upcomingPolicy: LeavePolicyConfig | null = null;
  if (upcomingMatches.length > 0) {
    const next = upcomingMatches[0];
    upcomingPolicy = {
      ...next.policy,
      activeVersionId: next.versionId || next.policy.activeVersionId,
      effectiveFrom: next.effectiveFrom || next.policy.effectiveFrom,
    };
  } else if (
    activePointer?.effectiveFrom &&
    normalizeToIsoDateString(activePointer.effectiveFrom) > normTarget
  ) {
    upcomingPolicy = activePointer;
  }

  return { effectivePolicy, upcomingPolicy };
}

/**
 * Loads the effective LeavePolicyConfig for a company on targetDate inside a transaction.
 */
export async function loadEffectiveLeavePolicyInTx(
  tx: Transaction,
  db: Firestore,
  companyId: string,
  targetDate: string
): Promise<LeavePolicyConfig | null> {
  const normTarget = normalizeToIsoDateString(targetDate);
  if (!normTarget) return null;

  const [policySnap, versionsSnap] = await Promise.all([
    tx.get(db.doc(`companies/${companyId}/settings/leave_policy`)),
    tx.get(
      db
        .collection(`companies/${companyId}/settings/leave_policy/versions`)
        .orderBy('createdAt', 'desc')
        .limit(50)
    ),
  ]);

  const versions = versionsSnap.docs.map((d) => d.data() as LeavePolicyVersionSnapshot);
  const activePolicy = policySnap.exists ? (policySnap.data() as LeavePolicyConfig) : null;
  return resolveEffectiveAndUpcomingPolicy(versions, activePolicy, normTarget).effectivePolicy;
}

/**
 * Resolves a leave category from an active tenant LeavePolicyConfig by explicit categoryCode or leaveType label.
 */
export function resolvePolicyCategoryForLeave(
  policy: LeavePolicyConfig,
  params: { categoryCode?: string; leaveType?: string }
): LeaveCategoryPolicyConfig | null {
  const categories = Array.isArray(policy.categories) ? policy.categories : [];
  const rawCode = String(params.categoryCode || '').trim().toUpperCase();
  if (rawCode) {
    const byCode = categories.find(
      (c) => c.enabled && String(c.code || '').trim().toUpperCase() === rawCode
    );
    if (byCode) return byCode;
  }

  const rawType = String(params.leaveType || '').trim().toLowerCase();
  if (!rawType) return null;

  // Strip "(Half Day)" / "Half Day -" suffixes when matching category name/code
  const cleanedType = rawType
    .replace(/\(\s*half\s*day\s*\)/gi, '')
    .replace(/^half\s*day\s*[-–:]?\s*/gi, '')
    .trim();

  const exact = categories.find(
    (c) =>
      c.enabled &&
      (String(c.code || '').trim().toLowerCase() === cleanedType ||
        String(c.name || '').trim().toLowerCase() === cleanedType)
  );
  if (exact) return exact;

  if (cleanedType.includes('casual')) {
    return categories.find((c) => c.enabled && c.code.toUpperCase() === 'CL') || null;
  }
  if (cleanedType.includes('sick')) {
    return categories.find((c) => c.enabled && c.code.toUpperCase() === 'SL') || null;
  }
  if (cleanedType.includes('earned')) {
    return categories.find((c) => c.enabled && c.code.toUpperCase() === 'EL') || null;
  }
  if (cleanedType === 'half day leave' || cleanedType === 'half day') {
    return categories.find((c) => c.enabled && c.code.toUpperCase() === 'CL') || null;
  }

  return null;
}

/**
 * Builds the initial leave_balances/{employeeId} document inside a transaction.
 * If the tenant has an active B5.2 leave_policy, initializes policy categories at 0
 * (to be credited by the leave credit engine) rather than hardcoded 12/8/18.
 * Preserves legacy 12/8/18 defaults only for tenants without a B5.2 leave_policy.
 */
export async function buildInitialLeaveBalanceInTx(
  tx: Transaction,
  db: Firestore,
  params: { companyId: string; employeeId: string; targetDate: string; nowIso: string }
): Promise<Record<string, any>> {
  const { companyId, employeeId, targetDate, nowIso } = params;
  const policy = await loadEffectiveLeavePolicyInTx(tx, db, companyId, targetDate);
  if (!policy) {
    return {
      companyId,
      employeeId,
      casualLeave: { available: 12, total: 12, used: 0 },
      sickLeave: { available: 8, total: 8, used: 0 },
      earnedLeave: { available: 18, total: 18, used: 0 },
      permissionsRemaining: 2,
      permissionsTotal: 2,
      updatedAt: nowIso,
    };
  }

  const leaveYearKey = computeLeaveYearBounds(
    policy.leaveYearType,
    policy.leaveYearStartMonth,
    policy.leaveYearStartDay,
    targetDate
  ).leaveYearKey;
  const categories: Record<string, any> = {};
  for (const cat of policy.categories || []) {
    if (!cat.enabled) continue;
    const catCode = String(cat.code || '').trim().toUpperCase();
    if (!catCode) continue;
    categories[catCode] = {
      ...reconcileLeaveCategoryBalance({
        categoryCode: catCode,
        categoryName: cat.name || catCode,
        annualEntitlement: Number(cat.annualEntitlement || 0),
        entries: [],
      }),
      activePolicyVersionId: policy.activeVersionId,
      leaveYearKey,
    };
  }

  const cl = categories.CL || { available: 0, creditedTotal: 0, used: 0 };
  const sl = categories.SL || { available: 0, creditedTotal: 0, used: 0 };
  const el = categories.EL || { available: 0, creditedTotal: 0, used: 0 };

  return {
    companyId,
    employeeId,
    categories,
    activePolicyVersionId: policy.activeVersionId,
    leaveYearKey,
    casualLeave: { available: cl.available, total: cl.creditedTotal, used: cl.used },
    sickLeave: { available: sl.available, total: sl.creditedTotal, used: sl.used },
    earnedLeave: { available: el.available, total: el.creditedTotal, used: el.used },
    permissionsRemaining: 2,
    permissionsTotal: 2,
    updatedAt: nowIso,
  };
}

/**
 * Multiplexed handler for /api/admin/settings?op=leave-policy (and /api/admin/leave-policy rewrite).
 * Supports GET (tenant members) and POST (Company Admin only, immutable version snapshots).
 */
export async function handleLeavePolicyRequest(req: VercelRequest, res: VercelResponse) {
  const db = getAdminDb();

  if (req.method === 'GET') {
    let caller;
    try {
      caller = await requireVerifiedCaller(req, ['admin', 'manager', 'employee']);
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 401, { error: err?.message || 'Unauthorized.' });
    }

    const reqCompanyId = String((req.query as Record<string, any>)?.companyId || '').trim();
    if (reqCompanyId && reqCompanyId !== caller.companyId) {
      return sendJson(res, 403, { error: 'Forbidden: cross-company leave policy access denied.' });
    }

    const policyRef = db.doc(`companies/${caller.companyId}/settings/leave_policy`);
    const versionsRef = db
      .collection(`companies/${caller.companyId}/settings/leave_policy/versions`)
      .orderBy('createdAt', 'desc')
      .limit(50);

    const [policySnap, versionsSnap, tenantTz] = await Promise.all([
      policyRef.get(),
      versionsRef.get(),
      resolveTenantAuthoritativeTimezone(db, caller.companyId),
    ]);
    const companyToday = getCompanyNowParts(tenantTz).dateStr;
    const pointerPolicy = policySnap.exists ? (policySnap.data() as LeavePolicyConfig) : null;
    const versions = versionsSnap.docs.map((d) => d.data() as LeavePolicyVersionSnapshot);
    const { effectivePolicy, upcomingPolicy } = resolveEffectiveAndUpcomingPolicy(
      versions,
      pointerPolicy,
      companyToday
    );
    return sendJson(res, 200, {
      policy: effectivePolicy || pointerPolicy,
      effectivePolicy,
      upcomingPolicy,
      companyToday,
      versions,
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

  const body = (req.body || {}) as Record<string, any>;
  if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company leave policy update denied.' });
  }

  const payload = (body.policy && typeof body.policy === 'object' ? body.policy : body) as Record<string, any>;
  const leaveYearType = (payload.leaveYearType || 'jan_dec') as LeavePolicyConfig['leaveYearType'];
  const resolvedStart = resolveLeaveYearStart(
    leaveYearType,
    Number(payload.leaveYearStartMonth ?? 1),
    Number(payload.leaveYearStartDay ?? 1)
  );

  const rawCategories = Array.isArray(payload.categories) ? payload.categories : [];
  const normalizedCategories: LeaveCategoryPolicyConfig[] = rawCategories.map((c: any) =>
    normalizeLeaveCategoryPolicyConfig({
      ...c,
      code: String(c?.code || ''),
      name: String(c?.name || c?.code || ''),
    })
  );

  const nowIso = new Date().toISOString();
  const tenantTz = await resolveTenantAuthoritativeTimezone(db, caller.companyId);
  const companyToday = getCompanyNowParts(tenantTz).dateStr;
  const versionId = String(payload.versionId || `v_${Date.now()}`).trim();
  const actorLabel = `${String(caller.employeeDoc.fullName || caller.employeeId)} (${caller.employeeId})`;
  const changeReason = String(payload.changeReason || 'Updated leave policy configuration').trim().slice(0, 300);

  const policyConfig: LeavePolicyConfig = {
    companyId: caller.companyId,
    activeVersionId: versionId,
    effectiveFrom: String(payload.effectiveFrom || companyToday).trim(),
    leaveYearType,
    leaveYearStartMonth: resolvedStart.startMonth,
    leaveYearStartDay: resolvedStart.startDay,
    sandwichLeaveEnabled: Boolean(payload.sandwichLeaveEnabled),
    probationPolicy: {
      enabled: payload.probationPolicy?.enabled !== undefined ? Boolean(payload.probationPolicy.enabled) : true,
      durationMonths: Math.max(0, Math.trunc(Number(payload.probationPolicy?.durationMonths ?? 3))),
      blockPaidLeaveDuringProbation:
        payload.probationPolicy?.blockPaidLeaveDuringProbation !== undefined
          ? Boolean(payload.probationPolicy.blockPaidLeaveDuringProbation)
          : true,
      roundingUnit: 0.5,
      roundingMode: 'half_up',
    },
    resignationPolicy: {
      settlementEnabled:
        payload.resignationPolicy?.settlementEnabled !== undefined
          ? Boolean(payload.resignationPolicy.settlementEnabled)
          : true,
      excludeUnearnedAdvanceFromSettlement:
        payload.resignationPolicy?.excludeUnearnedAdvanceFromSettlement !== undefined
          ? Boolean(payload.resignationPolicy.excludeUnearnedAdvanceFromSettlement)
          : true,
      flagExcessUsedForPayrollReview:
        payload.resignationPolicy?.flagExcessUsedForPayrollReview !== undefined
          ? Boolean(payload.resignationPolicy.flagExcessUsedForPayrollReview)
          : true,
      requireAdminApproval: true,
    },
    categories: normalizedCategories,
    updatedAt: nowIso,
    updatedBy: actorLabel,
  };

  const validationErrors = validateLeavePolicyConfig(policyConfig);
  if (validationErrors.length > 0) {
    return sendJson(res, 400, { error: validationErrors[0], errors: validationErrors });
  }

  const policyRef = db.doc(`companies/${caller.companyId}/settings/leave_policy`);
  const versionRef = db.doc(`companies/${caller.companyId}/settings/leave_policy/versions/${versionId}`);
  const versionsQuery = db
    .collection(`companies/${caller.companyId}/settings/leave_policy/versions`)
    .orderBy('createdAt', 'desc')
    .limit(50);
  const normEffectiveFrom = normalizeToIsoDateString(policyConfig.effectiveFrom);
  const isScheduledFuture = Boolean(normEffectiveFrom && normEffectiveFrom > companyToday);

  try {
    const result = await db.runTransaction(async (tx) => {
      const [prevPolicySnap, existingVersionSnap, existingVersionsSnap] = await Promise.all([
        tx.get(policyRef),
        tx.get(versionRef),
        tx.get(versionsQuery),
      ]);
      if (existingVersionSnap.exists) {
        const err: any = new Error(`Leave policy version ${versionId} already exists and is immutable.`);
        err.statusCode = 409;
        throw err;
      }

      const versionSnapshot: LeavePolicyVersionSnapshot = {
        versionId,
        companyId: caller.companyId,
        effectiveFrom: policyConfig.effectiveFrom,
        changeReason,
        policy: policyConfig,
        createdAt: nowIso,
        createdBy: actorLabel,
      };

      const prevPolicy = prevPolicySnap.exists ? (prevPolicySnap.data() as LeavePolicyConfig) : null;
      const existingVersions = existingVersionsSnap.docs.map(
        (d) => d.data() as LeavePolicyVersionSnapshot
      );
      const { effectivePolicy, upcomingPolicy } = resolveEffectiveAndUpcomingPolicy(
        [...existingVersions, versionSnapshot],
        prevPolicy,
        companyToday
      );

      tx.create(versionRef, versionSnapshot);

      let storedPointerPolicy: LeavePolicyConfig;
      if (effectivePolicy) {
        // Keep/advance pointer to the true currently effective policy and attach earliest upcoming metadata.
        storedPointerPolicy = {
          ...effectivePolicy,
          upcomingVersionId: upcomingPolicy?.activeVersionId || null,
          upcomingEffectiveFrom: upcomingPolicy?.effectiveFrom || null,
          updatedAt: nowIso,
          updatedBy: actorLabel,
        };
      } else {
        // Brand-new tenant scheduling initial future policy (e.g. pre-cutover); earliest upcoming becomes pointer.
        const chosenFuture = upcomingPolicy || policyConfig;
        storedPointerPolicy = {
          ...chosenFuture,
          upcomingVersionId: chosenFuture.activeVersionId,
          upcomingEffectiveFrom: chosenFuture.effectiveFrom,
          updatedAt: nowIso,
          updatedBy: actorLabel,
        };
      }
      tx.set(policyRef, storedPointerPolicy);

      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: 'admin',
        action: 'LEAVE_POLICY_VERSION_CREATED',
        targetType: 'leave_policy',
        targetId: versionId,
        ipAddress: getClientIp(req),
        before: prevPolicy
          ? { activeVersionId: prevPolicy.activeVersionId, effectiveFrom: prevPolicy.effectiveFrom }
          : null,
        after: {
          versionId,
          activeVersionId: storedPointerPolicy.activeVersionId,
          upcomingVersionId: storedPointerPolicy.upcomingVersionId || null,
          effectiveFrom: policyConfig.effectiveFrom,
          scheduledFuture: isScheduledFuture,
          leaveYearType: policyConfig.leaveYearType,
          categoryCodes: policyConfig.categories.map((c) => `${c.code}:${c.enabled ? 'on' : 'off'}`),
        },
      });

      return {
        policy: storedPointerPolicy,
        effectivePolicy,
        upcomingPolicy,
        version: versionSnapshot,
        scheduledFuture: isScheduledFuture,
        companyToday,
      };
    });

    return sendJson(res, 200, { success: true, ...result });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Failed to save leave policy version.',
    });
  }
}
