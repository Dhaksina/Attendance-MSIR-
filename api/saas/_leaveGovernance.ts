import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldPath } from 'firebase-admin/firestore';
import { getAdminDb, getCompanyNowParts, sendJson, SuperAdminCaller } from '../_lib/firebaseAdmin.js';
import type { LeavePolicyConfig, LeavePolicyVersionSnapshot } from '../../src/types/index.js';
import { resolveTenantAuthoritativeTimezone } from '../admin/_attendanceFoundation.js';
import { resolveEffectiveAndUpcomingPolicy } from '../admin/_leaveFoundation.js';

export interface LeaveGovernanceCategoryMeta {
  code: string;
  name: string;
  enabled: boolean;
  isCustom: boolean;
}

export interface LeaveGovernanceCreditRunSummary {
  runId: string;
  runType: string | null;
  status: string;
  periodKey: string | null;
  leaveYearKey: string | null;
  processedCount: number;
  creditedCount: number;
  skippedCount: number;
  failedCount: number;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface LeaveGovernanceCronSweepSummary {
  sweepKey: string;
  status: string;
  lastRunId: string | null;
  targetDate: string | null;
  processedCompaniesTotal: number;
  lastProcessedCount: number;
  pausedCount: number;
  failedCount: number;
  lockedCount: number;
  deferredReason: string | null;
  lastError: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  deferredAt: string | null;
}

export interface LeaveGovernanceMigrationSummary {
  batchId: string;
  strategy: string | null;
  status: string;
  effectiveFrom: string | null;
  processedCount: number;
  skippedCount: number;
  blockedCount: number;
  createdAt: string | null;
  completedAt: string | null;
}

export interface LeaveGovernanceSettlementCounts {
  pendingAdmin: number;
  postponedPendingLeave: number;
  approved: number;
  rejected: number;
  reversed: number;
  total: number;
}

export interface CompanyLeaveGovernanceSummary {
  companyId: string;
  companyName: string;
  companyStatus: string;
  policyConfigured: boolean;
  activeVersionId: string | null;
  effectiveFrom: string | null;
  leaveYearType: string | null;
  enabledCategories: LeaveGovernanceCategoryMeta[];
  latestCreditRun: LeaveGovernanceCreditRunSummary | null;
  latestMigrationRun: LeaveGovernanceMigrationSummary | null;
  settlementCounts: LeaveGovernanceSettlementCounts;
  healthStatus: 'Healthy' | 'Needs Attention';
  healthIssues: string[];
}

const CREDIT_RUN_TYPES = new Set([
  'SCHEDULED_CREDIT',
  'PROBATION_CATCHUP',
  'JOINING_PRORATED',
  'CARRY_FORWARD',
]);

const MAX_COMPANIES_PER_PAGE = 50;
const VALID_LIMIT_REGEX = /^[1-9]\d*$/;
const VALID_CURSOR_ID_REGEX = /^[A-Za-z0-9_-]{2,64}$/;

export async function getLeaveGovernance(
  req: VercelRequest,
  res: VercelResponse,
  _caller: SuperAdminCaller
): Promise<void> {
  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: 'Method not allowed. Leave governance is read-only.' });
  }

  const q = (req.query || {}) as Record<string, any>;

  let pageSize = 25;
  if ('limit' in q && q.limit !== undefined) {
    const rawLimitStr = String(q.limit).trim();
    if (!VALID_LIMIT_REGEX.test(rawLimitStr)) {
      return sendJson(res, 400, { error: 'Invalid limit parameter. Expected an integer between 1 and 50.' });
    }
    const parsedLimit = Number(rawLimitStr);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_COMPANIES_PER_PAGE) {
      return sendJson(res, 400, { error: 'Invalid limit parameter. Expected an integer between 1 and 50.' });
    }
    pageSize = parsedLimit;
  }

  let cursor = '';
  if ('cursor' in q && q.cursor !== undefined) {
    const rawCursor = String(q.cursor).trim();
    if (
      !rawCursor ||
      rawCursor.includes('/') ||
      rawCursor.includes('\\') ||
      rawCursor.includes('..') ||
      !VALID_CURSOR_ID_REGEX.test(rawCursor)
    ) {
      return sendJson(res, 400, { error: 'Invalid pagination cursor.' });
    }
    cursor = rawCursor;
  }

  try {
    const db = getAdminDb();
    let compQuery = db.collection('companies').orderBy(FieldPath.documentId()).limit(pageSize);
    if (cursor) {
      compQuery = db
        .collection('companies')
        .orderBy(FieldPath.documentId())
        .startAfter(cursor)
        .limit(pageSize);
    }

    const compSnap = await compQuery.get();
  const summaries: CompanyLeaveGovernanceSummary[] = await Promise.all(
    compSnap.docs.map(async (compDoc) => {
      const cid = compDoc.id;
      const cData = compDoc.data() || {};
      const companyName = String(cData.companyName || cData.name || cid);
      const companyStatus =
        cData.status === 'Suspended' ||
        cData.status === 'Pending Payment' ||
        cData.status === 'Expired'
          ? String(cData.status)
          : 'Active';

      const policyRef = db.doc(`companies/${cid}/settings/leave_policy`);
      const policyVersionsQuery = db
        .collection(`companies/${cid}/settings/leave_policy/versions`)
        .orderBy('createdAt', 'desc')
        .limit(50);
      const creditRunsQuery = db
        .collection(`companies/${cid}/leave_credit_runs`)
        .orderBy('startedAt', 'desc')
        .limit(15);
      const migrationRunsQuery = db
        .collection(`companies/${cid}/leave_migration_runs`)
        .orderBy('createdAt', 'desc')
        .limit(10);
      const proposalsCol = db.collection(`companies/${cid}/leave_settlement_proposals`);

      const [
        policySnap,
        policyVersionsSnap,
        tenantTz,
        creditSnap,
        migrationSnap,
        pendingAdminCountSnap,
        postponedCountSnap,
        approvedCountSnap,
        rejectedCountSnap,
        reversedCountSnap,
      ] = await Promise.all([
        policyRef.get(),
        policyVersionsQuery.get(),
        resolveTenantAuthoritativeTimezone(db, cid),
        creditRunsQuery.get(),
        migrationRunsQuery.get(),
        proposalsCol.where('status', '==', 'Pending_Admin').count().get(),
        proposalsCol.where('status', '==', 'Postponed_PendingLeave').count().get(),
        proposalsCol.where('status', '==', 'Approved').count().get(),
        proposalsCol.where('status', '==', 'Rejected').count().get(),
        proposalsCol.where('status', '==', 'Reversed').count().get(),
      ]);

      const companyToday = getCompanyNowParts(tenantTz).dateStr;
      const pointerPolicy = policySnap.exists ? (policySnap.data() as LeavePolicyConfig) : null;
      const policyVersions = policyVersionsSnap.docs.map((d) => d.data() as LeavePolicyVersionSnapshot);
      const { effectivePolicy } = resolveEffectiveAndUpcomingPolicy(
        policyVersions,
        pointerPolicy,
        companyToday
      );
      const policyData: Record<string, any> | null = (effectivePolicy || pointerPolicy) as Record<string, any> | null;
      const rawCats = Array.isArray(policyData?.categories) ? policyData.categories : [];
      const enabledCategories: LeaveGovernanceCategoryMeta[] = rawCats
        .filter((c: any) => Boolean(c && c.enabled !== false))
        .map((c: any) => ({
          code: String(c.code || ''),
          name: String(c.name || c.code || ''),
          enabled: true,
          isCustom: Boolean(c.isCustom),
        }));

      const policyConfigured = Boolean(policyData && (policyData.activeVersionId || policyData.versionId));

      let latestCreditRun: LeaveGovernanceCreditRunSummary | null = null;
      const creditRunDoc = creditSnap.docs.find((d) => {
        if (d.id === '_lock_company') return false;
        const rt = String(d.data()?.runType || '').trim();
        return !rt || CREDIT_RUN_TYPES.has(rt);
      });
      if (creditRunDoc) {
        const cr = creditRunDoc.data() || {};
        const failedCount = Number.isFinite(Number(cr.failedCount))
          ? Number(cr.failedCount)
          : Array.isArray(cr.failedEmployeeIds)
          ? cr.failedEmployeeIds.length
          : 0;
        latestCreditRun = {
          runId: creditRunDoc.id,
          runType: cr.runType ? String(cr.runType) : null,
          status: String(cr.status || 'unknown'),
          periodKey: cr.periodKey ? String(cr.periodKey) : cr.cycleKey ? String(cr.cycleKey) : null,
          leaveYearKey: cr.leaveYearKey ? String(cr.leaveYearKey) : null,
          processedCount: Number(cr.processedCount || 0),
          creditedCount: Number(cr.creditedCount || 0),
          skippedCount: Number(cr.skippedCount || 0),
          failedCount,
          startedAt: cr.startedAt ? String(cr.startedAt) : null,
          finishedAt: cr.finishedAt ? String(cr.finishedAt) : cr.completedAt ? String(cr.completedAt) : null,
        };
      }

      let latestMigrationRun: LeaveGovernanceMigrationSummary | null = null;
      const migrationDoc =
        migrationSnap.docs.find((d) => String(d.data()?.status || '') !== 'DryRun') ||
        migrationSnap.docs[0];
      if (migrationDoc) {
        const mr = migrationDoc.data() || {};
        const blockedCount = Number.isFinite(Number(mr.blockedCount))
          ? Number(mr.blockedCount)
          : Array.isArray(mr.blockedEmployeeIds)
          ? mr.blockedEmployeeIds.length
          : Array.isArray(mr.blockedEmployees)
          ? mr.blockedEmployees.length
          : 0;
        const skippedCount = Number.isFinite(Number(mr.skippedCount))
          ? Number(mr.skippedCount)
          : Array.isArray(mr.skippedAlreadyMigratedTxIds)
          ? mr.skippedAlreadyMigratedTxIds.length
          : 0;
        const processedCount = Number.isFinite(Number(mr.processedCount))
          ? Number(mr.processedCount)
          : Array.isArray(mr.affectedEmployees)
          ? mr.affectedEmployees.length
          : 0;
        latestMigrationRun = {
          batchId: migrationDoc.id,
          strategy: mr.strategy ? String(mr.strategy) : null,
          status: String(mr.status || 'unknown'),
          effectiveFrom: mr.effectiveFrom ? String(mr.effectiveFrom) : null,
          processedCount,
          skippedCount,
          blockedCount,
          createdAt: mr.createdAt ? String(mr.createdAt) : null,
          completedAt: mr.completedAt ? String(mr.completedAt) : null,
        };
      }

      const pendingAdmin = Number(pendingAdminCountSnap.data().count || 0);
      const postponedPendingLeave = Number(postponedCountSnap.data().count || 0);
      const approved = Number(approvedCountSnap.data().count || 0);
      const rejected = Number(rejectedCountSnap.data().count || 0);
      const reversed = Number(reversedCountSnap.data().count || 0);

      const settlementCounts: LeaveGovernanceSettlementCounts = {
        pendingAdmin,
        postponedPendingLeave,
        approved,
        rejected,
        reversed,
        total: pendingAdmin + postponedPendingLeave + approved + rejected + reversed,
      };

      const healthIssues: string[] = [];
      if (companyStatus === 'Active' && !policyConfigured) {
        healthIssues.push('Missing leave policy configuration');
      }
      if (latestCreditRun) {
        if (latestCreditRun.status === 'failed' || latestCreditRun.status === 'partial_failure') {
          healthIssues.push(`Credit run ${latestCreditRun.status} (${latestCreditRun.failedCount} failed)`);
        } else if (latestCreditRun.failedCount > 0) {
          healthIssues.push(`Credit run reported ${latestCreditRun.failedCount} failure(s)`);
        }
      }
      if (
        latestMigrationRun &&
        (latestMigrationRun.status === 'Blocked_NeedsReconciliation' ||
          latestMigrationRun.status === 'Failed' ||
          latestMigrationRun.status === 'Partial' ||
          latestMigrationRun.status === 'RollingBack' ||
          latestMigrationRun.blockedCount > 0)
      ) {
        healthIssues.push(`Migration ${latestMigrationRun.status} (${latestMigrationRun.blockedCount} blocked)`);
      }

      return {
        companyId: cid,
        companyName,
        companyStatus,
        policyConfigured,
        activeVersionId: policyData?.activeVersionId
          ? String(policyData.activeVersionId)
          : policyData?.versionId
          ? String(policyData.versionId)
          : null,
        effectiveFrom: policyData?.effectiveFrom ? String(policyData.effectiveFrom) : null,
        leaveYearType: policyData?.leaveYearType ? String(policyData.leaveYearType) : null,
        enabledCategories,
        latestCreditRun,
        latestMigrationRun,
        settlementCounts,
        healthStatus: healthIssues.length > 0 ? 'Needs Attention' : 'Healthy',
        healthIssues,
      };
    })
  );

  const hasMore = compSnap.docs.length === pageSize;
  const nextCursor = hasMore ? compSnap.docs[compSnap.docs.length - 1].id : null;

  return sendJson(res, 200, {
    success: true,
    companies: summaries,
    hasMore,
    nextCursor,
  });
  } catch {
    return sendJson(res, 500, { error: 'Unable to load leave governance summary.' });
  }
}

/**
 * Super Admin read-only visibility into global leave credit cron sweep runs.
 * Strictly whitelists aggregate counts and sweep metadata (zero employee PII).
 */
export async function getLeaveSchedulerStatus(
  req: VercelRequest,
  res: VercelResponse,
  _caller: SuperAdminCaller
): Promise<void> {
  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: 'Method not allowed. Leave scheduler status is read-only.' });
  }

  try {
    const db = getAdminDb();
    const runsSnap = await db
      .collection('system_jobs/leave_credit_cron/runs')
      .orderBy('updatedAt', 'desc')
      .limit(15)
      .get();

    const sweeps: LeaveGovernanceCronSweepSummary[] = runsSnap.docs.map((doc) => {
      const d = doc.data() || {};
      return {
        sweepKey: String(d.sweepKey || doc.id),
        status: String(d.status || 'unknown'),
        lastRunId: d.lastRunId ? String(d.lastRunId) : null,
        targetDate: d.targetDate ? String(d.targetDate) : null,
        processedCompaniesTotal: Number(d.processedCompaniesTotal || 0),
        lastProcessedCount: Number(d.lastProcessedCount || 0),
        pausedCount: Array.isArray(d.pausedCompanyIds) ? d.pausedCompanyIds.length : 0,
        failedCount: Array.isArray(d.failedCompanyIds) ? d.failedCompanyIds.length : 0,
        lockedCount: Array.isArray(d.lockedCompanyIds) ? d.lockedCompanyIds.length : 0,
        deferredReason: d.deferredReason ? String(d.deferredReason) : null,
        lastError: d.lastError ? String(d.lastError).slice(0, 200) : null,
        startedAt: d.startedAt ? String(d.startedAt) : null,
        updatedAt: d.updatedAt ? String(d.updatedAt) : null,
        completedAt: d.completedAt ? String(d.completedAt) : null,
        deferredAt: d.deferredAt ? String(d.deferredAt) : null,
      };
    });

    return sendJson(res, 200, {
      success: true,
      sweeps,
    });
  } catch {
    return sendJson(res, 500, { error: 'Unable to load leave scheduler status.' });
  }
}
