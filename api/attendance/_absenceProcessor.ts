import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldPath } from 'firebase-admin/firestore';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  getCompanyNowParts,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import {
  AttendancePolicyVersion,
  getAbsenceCutoffMinutes,
  resolvePolicyForDate,
} from '../../src/utils/attendanceStatusEngine.js';

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const ABSENCE_PROCESSOR_CONFIG = {
  EMPLOYEE_BATCH_SIZE: 100,
  EMPLOYEE_CONCURRENCY: 10,
  MAX_EXECUTION_MS: 45_000,
  MAX_BATCHES_PER_EXECUTION: 50,
  LOCK_TTL_MS: 120_000,
  LOCK_RENEW_INTERVAL_MS: 30_000,
  TRANSIENT_RETRY_LIMIT: 2,
  RETRY_BASE_DELAY_MS: 50,
  CRON_COMPANY_PAGE_SIZE: 50,
  CRON_MAX_EXECUTION_MS: 45_000,
  CRON_LOCK_TTL_MS: 120_000,
  POLICY_ARCHIVE_PAGE_SIZE: 50,
  EXCLUSION_QUERY_PAGE_SIZE: 500,
} as const;

function normalizeIsoDate(raw: unknown): string {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (ISO_DATE_REGEX.test(trimmed)) return trimmed;
  const prefix = trimmed.slice(0, 10);
  return ISO_DATE_REGEX.test(prefix) ? prefix : '';
}

function getWeekdayFromIsoDate(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function isTransientFirestoreError(err: any): boolean {
  if (!err) return false;
  if (err.isTransient === true) return true;
  const code = String(err.code || '').toLowerCase();
  const numCode = Number(err.code);
  if (
    code === 'unavailable' ||
    code === 'aborted' ||
    code === 'deadline-exceeded' ||
    code === 'resource-exhausted' ||
    code === 'internal' ||
    numCode === 14 ||
    numCode === 10 ||
    numCode === 4 ||
    numCode === 8 ||
    numCode === 13
  ) {
    return true;
  }
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('transient') || msg.includes('aborted') || msg.includes('unavailable') || msg.includes('deadline');
}

async function withBoundedTransientRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number,
  baseDelayMs: number,
  onRetry: () => void
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err: any) {
      if (!isTransientFirestoreError(err) || attempt >= maxRetries) {
        throw err;
      }
      attempt += 1;
      onRetry();
      const jitter = Math.floor(Math.random() * Math.max(1, baseDelayMs));
      const delay = baseDelayMs * Math.pow(2, attempt - 1) + jitter;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

async function runWithConcurrency<T, R>(
  items: T[],
  limitCount: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const safeLimit = Math.max(1, Math.floor(limitCount));
  const results: R[] = new Array(items.length);
  let nextIdx = 0;

  async function runWorker(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(safeLimit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

export interface AbsenceProcessingRunResult {
  runId: string;
  companyId: string;
  targetDate: string;
  timezone: string;
  cutoffMinutes: number;
  status: 'completed' | 'partial_failure' | 'paused_for_continuation' | 'skipped_before_cutoff' | 'locked';
  totalEvaluated: number;
  markedAbsentCount: number;
  excludedCount: number;
  alreadyRecordedCount: number;
  failedCount: number;
  markedEmployeeIds: string[];
  failures: Array<{ employeeId: string; error: string }>;
  batchesProcessed: number;
  lastCursorId: string | null;
  resumedFromCursorId: string | null;
  hasMore: boolean;
  continuationStatus: 'complete' | 'has_more' | 'locked' | 'skipped' | 'partial_failure';
  retryCount: number;
  durationMs: number;
  executedBy: string;
  executedAt: string;
}

export interface ProcessCompanyAbsencesOptions {
  companyId: string;
  targetDate?: string;
  executedBy: string;
  actorRole: string;
  ipAddress?: string;
  batchSize?: number;
  concurrencyLimit?: number;
  maxBatchesPerExecution?: number;
  maxExecutionMs?: number;
  resumeFromCheckpoint?: boolean;
  retryFailedOnly?: boolean;
  retryBaseDelayMs?: number;
  /** Optional test hook to simulate permanent per-employee transaction failure */
  simulateFailureForEmployeeId?: string;
  /** Optional test hook to simulate transient failures that succeed on retry */
  simulateTransientFailureByEmployee?: Record<string, number>;
  /** Optional test hook to simulate crash (holds lock without releasing, leaves checkpoint) */
  simulateCrashAfterBatch?: number;
}

async function loadCompanyPolicyWithArchives(
  db: FirebaseFirestore.Firestore,
  companyId: string
): Promise<Record<string, any>> {
  const settingsSnap = await db.doc(`companies/${companyId}/settings/attendance`).get();
  const data = settingsSnap.exists ? settingsSnap.data() || {} : {};
  let policyVersions: AttendancePolicyVersion[] = Array.isArray(data.policyVersions)
    ? [...data.policyVersions]
    : [];

  if (data.hasArchivedPolicyVersions) {
    const archived: AttendancePolicyVersion[] = [];
    const settingsCol = db.collection(`companies/${companyId}/settings`);
    let archiveCursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    while (true) {
      let archiveQuery = settingsCol
        .orderBy(FieldPath.documentId())
        .startAt('attendance_policy_archive_')
        .endAt('attendance_policy_archive_\uf8ff')
        .limit(ABSENCE_PROCESSOR_CONFIG.POLICY_ARCHIVE_PAGE_SIZE);
      if (archiveCursor) {
        archiveQuery = settingsCol
          .orderBy(FieldPath.documentId())
          .startAfter(archiveCursor)
          .endAt('attendance_policy_archive_\uf8ff')
          .limit(ABSENCE_PROCESSOR_CONFIG.POLICY_ARCHIVE_PAGE_SIZE);
      }
      const archiveSnap = await archiveQuery.get();
      if (archiveSnap.empty) break;
      for (const d of archiveSnap.docs) {
        const archData = d.data();
        if (Array.isArray(archData?.versions)) {
          archived.push(...archData.versions);
        }
      }
      if (archiveSnap.docs.length < ABSENCE_PROCESSOR_CONFIG.POLICY_ARCHIVE_PAGE_SIZE) break;
      archiveCursor = archiveSnap.docs[archiveSnap.docs.length - 1];
    }
    if (archived.length > 0) {
      const inlineDates = new Set(policyVersions.map((v) => v.effectiveFrom));
      policyVersions = [
        ...archived.filter((v) => !inlineDates.has(v.effectiveFrom)),
        ...policyVersions,
      ].sort(
        (a, b) =>
          String(a.effectiveFrom || '').localeCompare(String(b.effectiveFrom || '')) ||
          String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
      );
    }
  }

  return {
    ...data,
    policyVersions,
  };
}

async function fetchAllApprovedLeavesForDate(
  db: FirebaseFirestore.Firestore,
  companyId: string,
  targetDate: string,
  pageSize: number = ABSENCE_PROCESSOR_CONFIG.EXCLUSION_QUERY_PAGE_SIZE
): Promise<FirebaseFirestore.QueryDocumentSnapshot[]> {
  const docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  const col = db.collection(`companies/${companyId}/leave_requests`);
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  while (true) {
    let q = col
      .where('status', '==', 'Approved')
      .where('toDate', '>=', targetDate)
      .orderBy('toDate', 'asc')
      .orderBy(FieldPath.documentId(), 'asc')
      .limit(pageSize);
    if (cursor) {
      q = col
        .where('status', '==', 'Approved')
        .where('toDate', '>=', targetDate)
        .orderBy('toDate', 'asc')
        .orderBy(FieldPath.documentId(), 'asc')
        .startAfter(cursor)
        .limit(pageSize);
    }
    const snap = await q.get();
    if (snap.empty) break;
    docs.push(...snap.docs);
    if (snap.docs.length < pageSize) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  return docs;
}

async function fetchAllApprovedRegularizationsForDate(
  db: FirebaseFirestore.Firestore,
  companyId: string,
  targetDate: string,
  pageSize: number = ABSENCE_PROCESSOR_CONFIG.EXCLUSION_QUERY_PAGE_SIZE
): Promise<FirebaseFirestore.QueryDocumentSnapshot[]> {
  const docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  const col = db.collection(`companies/${companyId}/regularization_requests`);
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  while (true) {
    let q = col
      .where('status', '==', 'Approved')
      .where('date', '==', targetDate)
      .orderBy(FieldPath.documentId(), 'asc')
      .limit(pageSize);
    if (cursor) {
      q = col
        .where('status', '==', 'Approved')
        .where('date', '==', targetDate)
        .orderBy(FieldPath.documentId(), 'asc')
        .startAfter(cursor)
        .limit(pageSize);
    }
    const snap = await q.get();
    if (snap.empty) break;
    docs.push(...snap.docs);
    if (snap.docs.length < pageSize) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  return docs;
}

export async function renewCompanyLock(
  db: FirebaseFirestore.Firestore,
  lockRef: FirebaseFirestore.DocumentReference,
  runId: string,
  ttlMs: number = ABSENCE_PROCESSOR_CONFIG.LOCK_TTL_MS
): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    const data = snap.exists ? snap.data() || {} : {};
    if (data.runId !== runId || data.status !== 'running') {
      return false;
    }
    const nowMs = Date.now();
    tx.set(
      lockRef,
      {
        lockedUntilMs: nowMs + ttlMs,
        heartbeatAt: new Date(nowMs).toISOString(),
      },
      { merge: true }
    );
    return true;
  });
}

export async function releaseCompanyLock(
  db: FirebaseFirestore.Firestore,
  lockRef: FirebaseFirestore.DocumentReference,
  runId: string,
  finalStatus: string
): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    if (!snap.exists) return false;
    const data = snap.data() || {};
    // Ownership check: a stale execution can never release a newer execution's lock
    if (data.runId !== runId) {
      return false;
    }
    tx.set(
      lockRef,
      {
        status: finalStatus,
        lockedUntilMs: 0,
        releasedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    return true;
  });
}

export async function saveCheckpointTx(
  db: FirebaseFirestore.Firestore,
  checkpointRef: FirebaseFirestore.DocumentReference,
  runId: string,
  payload: Record<string, any>,
  lockRef?: FirebaseFirestore.DocumentReference
): Promise<void> {
  await db.runTransaction(async (tx) => {
    const [snap, lockSnap] = await Promise.all([
      tx.get(checkpointRef),
      lockRef ? tx.get(lockRef) : Promise.resolve(null),
    ]);
    const existing = snap.exists ? snap.data() || {} : {};
    if (lockSnap) {
      const lockData = lockSnap.exists ? lockSnap.data() || {} : {};
      if (lockData.runId && lockData.runId !== runId) {
        const err: any = new Error('Stale execution rejected from overwriting newer checkpoint.');
        err.statusCode = 409;
        throw err;
      }
      if (!lockSnap.exists && existing.lockRunId && existing.lockRunId !== runId && existing.status === 'running') {
        const err: any = new Error('Stale execution rejected from overwriting newer checkpoint.');
        err.statusCode = 409;
        throw err;
      }
    } else if (existing.lockRunId && existing.lockRunId !== runId && existing.status === 'running') {
      const err: any = new Error('Stale execution rejected from overwriting newer checkpoint.');
      err.statusCode = 409;
      throw err;
    }
    tx.set(
      checkpointRef,
      {
        ...payload,
        lockRunId: runId,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
  });
}

export async function processCompanyAbsences(
  options: ProcessCompanyAbsencesOptions
): Promise<AbsenceProcessingRunResult> {
  const startMs = Date.now();
  const db = getAdminDb();
  const {
    companyId,
    executedBy,
    actorRole,
    ipAddress = 'scheduler',
    simulateFailureForEmployeeId,
    simulateTransientFailureByEmployee,
    simulateCrashAfterBatch,
  } = options;

  const batchSize =
    typeof options.batchSize === 'number' && options.batchSize > 0
      ? Math.floor(options.batchSize)
      : ABSENCE_PROCESSOR_CONFIG.EMPLOYEE_BATCH_SIZE;
  const concurrencyLimit =
    typeof options.concurrencyLimit === 'number' && options.concurrencyLimit > 0
      ? Math.floor(options.concurrencyLimit)
      : ABSENCE_PROCESSOR_CONFIG.EMPLOYEE_CONCURRENCY;
  const maxBatches =
    typeof options.maxBatchesPerExecution === 'number' && options.maxBatchesPerExecution > 0
      ? Math.floor(options.maxBatchesPerExecution)
      : ABSENCE_PROCESSOR_CONFIG.MAX_BATCHES_PER_EXECUTION;
  const maxExecutionMs =
    typeof options.maxExecutionMs === 'number' && options.maxExecutionMs > 0
      ? Math.floor(options.maxExecutionMs)
      : ABSENCE_PROCESSOR_CONFIG.MAX_EXECUTION_MS;
  const retryBaseDelayMs =
    typeof options.retryBaseDelayMs === 'number' && options.retryBaseDelayMs >= 0
      ? options.retryBaseDelayMs
      : ABSENCE_PROCESSOR_CONFIG.RETRY_BASE_DELAY_MS;

  const rawSettings = await loadCompanyPolicyWithArchives(db, companyId);
  const baseTimezone =
    typeof rawSettings.timezone === 'string' && rawSettings.timezone.trim()
      ? rawSettings.timezone.trim()
      : 'Asia/Kolkata';

  const companyNow = getCompanyNowParts(baseTimezone);
  const targetDate = options.targetDate ? normalizeIsoDate(options.targetDate) : companyNow.dateStr;
  if (!targetDate) {
    const err: any = new Error('Invalid targetDate; expected YYYY-MM-DD.');
    err.statusCode = 400;
    throw err;
  }
  if (targetDate > companyNow.dateStr) {
    const err: any = new Error(
      `Cannot process absences for future date ${targetDate} (company today is ${companyNow.dateStr}).`
    );
    err.statusCode = 400;
    throw err;
  }

  const effectivePolicy = resolvePolicyForDate(
    {
      ...rawSettings,
      weeklyOffDays: Array.isArray(rawSettings.weeklyOffDays) ? rawSettings.weeklyOffDays : [0, 6],
      holidays: Array.isArray(rawSettings.holidays) ? rawSettings.holidays : [],
    },
    targetDate
  );

  const effectiveTz = effectivePolicy.timezone || baseTimezone;
  const effectiveNow = getCompanyNowParts(effectiveTz);
  const cutoffMinutes = getAbsenceCutoffMinutes(effectivePolicy);
  const runId = `ABS_RUN_${targetDate}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const nowIso = new Date().toISOString();

  if (targetDate === effectiveNow.dateStr && effectiveNow.minutesSinceMidnight < cutoffMinutes) {
    const skippedResult: AbsenceProcessingRunResult = {
      runId,
      companyId,
      targetDate,
      timezone: effectiveTz,
      cutoffMinutes,
      status: 'skipped_before_cutoff',
      totalEvaluated: 0,
      markedAbsentCount: 0,
      excludedCount: 0,
      alreadyRecordedCount: 0,
      failedCount: 0,
      markedEmployeeIds: [],
      failures: [],
      batchesProcessed: 0,
      lastCursorId: null,
      resumedFromCursorId: null,
      hasMore: false,
      continuationStatus: 'skipped',
      retryCount: 0,
      durationMs: Date.now() - startMs,
      executedBy,
      executedAt: nowIso,
    };
    await db.doc(`companies/${companyId}/absence_processing_runs/${runId}`).set(skippedResult);
    return skippedResult;
  }

  // Acquire per-company atomic concurrency lock for (companyId, targetDate)
  const lockRef = db.doc(`companies/${companyId}/absence_processing_locks/${targetDate}`);
  const checkpointRef = db.doc(`companies/${companyId}/absence_processing_checkpoints/${targetDate}`);

  const acquired = await db.runTransaction(async (tx) => {
    const lockSnap = await tx.get(lockRef);
    const lockData = lockSnap.exists ? lockSnap.data() || {} : {};
    const nowMs = Date.now();
    if (lockData.status === 'running' && Number(lockData.lockedUntilMs || 0) > nowMs) {
      return false;
    }
    tx.set(
      lockRef,
      {
        companyId,
        targetDate,
        status: 'running',
        runId,
        lockedAt: nowIso,
        heartbeatAt: nowIso,
        lockedUntilMs: nowMs + ABSENCE_PROCESSOR_CONFIG.LOCK_TTL_MS,
      },
      { merge: true }
    );
    return true;
  });

  if (!acquired) {
    return {
      runId,
      companyId,
      targetDate,
      timezone: effectiveTz,
      cutoffMinutes,
      status: 'locked',
      totalEvaluated: 0,
      markedAbsentCount: 0,
      excludedCount: 0,
      alreadyRecordedCount: 0,
      failedCount: 0,
      markedEmployeeIds: [],
      failures: [],
      batchesProcessed: 0,
      lastCursorId: null,
      resumedFromCursorId: null,
      hasMore: false,
      continuationStatus: 'locked',
      retryCount: 0,
      durationMs: Date.now() - startMs,
      executedBy,
      executedAt: nowIso,
    };
  }

  let markedAbsentCount = 0;
  let excludedCount = 0;
  let alreadyRecordedCount = 0;
  const markedEmployeeIds: string[] = [];
  const failures: Array<{ employeeId: string; error: string }> = [];
  let totalEvaluated = 0;
  let batchesProcessed = 0;
  let retryCount = 0;
  let lastCursorId: string | null = null;
  let resumedFromCursorId: string | null = null;
  let hasMore = false;
  let simulatedCrash = false;
  const persistedFailedIds = new Set<string>();

  const transientCounts = { ...(simulateTransientFailureByEmployee || {}) };

  try {
    // Load existing checkpoint if resuming an incomplete / paused run
    const cpSnap = await checkpointRef.get();
    const existingCp = cpSnap.exists ? cpSnap.data() || {} : {};
    const canResume =
      options.resumeFromCheckpoint !== false &&
      (existingCp.status === 'paused_for_continuation' || existingCp.status === 'running') &&
      typeof existingCp.lastCommittedCursorId === 'string' &&
      existingCp.lastCommittedCursorId.length > 0;

    if (canResume) {
      resumedFromCursorId = existingCp.lastCommittedCursorId;
      lastCursorId = resumedFromCursorId;
    }

    if (options.resumeFromCheckpoint !== false && Array.isArray(existingCp.failedEmployeeIds)) {
      for (const rawId of existingCp.failedEmployeeIds) {
        const cleanId = String(rawId || '').trim();
        if (cleanId) persistedFailedIds.add(cleanId);
      }
    }

    // Bind lockRunId to this execution on the checkpoint
    await saveCheckpointTx(
      db,
      checkpointRef,
      runId,
      {
        companyId,
        targetDate,
        status: 'running',
        startedAt: existingCp.startedAt && canResume ? existingCp.startedAt : nowIso,
        lastCommittedCursorId: lastCursorId,
        failedEmployeeIds: Array.from(persistedFailedIds),
      },
      lockRef
    );

    // Bounded, paginated exclusion queries (no unbounded get()!)
    const [approvedLeavesDocs, approvedRegsDocs] = await Promise.all([
      fetchAllApprovedLeavesForDate(db, companyId, targetDate),
      fetchAllApprovedRegularizationsForDate(db, companyId, targetDate),
    ]);

    const approvedLeavesByEmp = new Map<string, Array<Record<string, any>>>();
    for (const d of approvedLeavesDocs) {
      const l = d.data();
      if (l.category === 'Permission') continue;
      const empIdKey = String(l.employeeId || '').trim().toLowerCase();
      if (!empIdKey) continue;
      const fromIso = normalizeIsoDate(l.fromDate);
      const toIso = normalizeIsoDate(l.toDate) || fromIso;
      if (!fromIso || targetDate < fromIso || targetDate > toIso) continue;
      const arr = approvedLeavesByEmp.get(empIdKey) || [];
      arr.push(l);
      approvedLeavesByEmp.set(empIdKey, arr);
    }

    const approvedRegsByEmp = new Set<string>();
    for (const d of approvedRegsDocs) {
      const r = d.data();
      const empIdKey = String(r.employeeId || '').trim().toLowerCase();
      if (empIdKey) approvedRegsByEmp.add(empIdKey);
    }

    const goLiveIso = normalizeIsoDate(effectivePolicy.attendanceGoLiveDate);
    const weekday = getWeekdayFromIsoDate(targetDate);
    const dayName = DAY_NAMES[weekday] || 'Day';
    const isHoliday = (effectivePolicy.holidays || []).some((h) => h.date === targetDate);
    const isWeeklyOff = (effectivePolicy.weeklyOffDays || [0, 6]).includes(weekday);

    const processOneEmployee = async (employeeId: string): Promise<void> => {
      try {
        await withBoundedTransientRetry(
          async () => {
            if (simulateFailureForEmployeeId && employeeId === simulateFailureForEmployeeId) {
              throw new Error(`Simulated permanent failure for ${employeeId}`);
            }
            if (transientCounts[employeeId] && transientCounts[employeeId] > 0) {
              transientCounts[employeeId] -= 1;
              const tErr: any = new Error(`Simulated transient error for ${employeeId}`);
              tErr.isTransient = true;
              throw tErr;
            }

            const outcome = await db.runTransaction(async (tx) => {
              const attId = `${employeeId}_${targetDate}`;
              const attRef = db.doc(`companies/${companyId}/attendance/${attId}`);
              const empRef = db.doc(`companies/${companyId}/employees/${employeeId}`);
              const [attSnap, freshEmpSnap] = await Promise.all([tx.get(attRef), tx.get(empRef)]);

              if (!freshEmpSnap.exists) return 'excluded_missing';
              const freshEmp = freshEmpSnap.data() || {};
              const joiningIso = normalizeIsoDate(freshEmp.joiningDate);
              const relievingIso = normalizeIsoDate(freshEmp.relievingDate);

              // Preserve historical obligations for resigned/inactive employees within their relievingDate
              if (freshEmp.role === 'admin') {
                return 'excluded_inactive_or_admin';
              }
              if (freshEmp.status === 'Inactive' && (!relievingIso || targetDate > relievingIso)) {
                return 'excluded_inactive_or_admin';
              }

              if (goLiveIso && targetDate < goLiveIso) return 'excluded_before_go_live';
              if (joiningIso && targetDate < joiningIso) return 'excluded_before_joining';
              if (relievingIso && targetDate > relievingIso) return 'excluded_after_relieving';
              if (isHoliday) return 'excluded_holiday';
              if (isWeeklyOff) return 'excluded_weekly_off';

              const empKey = employeeId.toLowerCase();
              const empLeaves = approvedLeavesByEmp.get(empKey) || [];
              if (empLeaves.length > 0) {
                return 'excluded_approved_leave';
              }
              if (approvedRegsByEmp.has(empKey)) {
                return 'excluded_approved_regularization';
              }

              if (attSnap.exists) {
                return 'already_recorded';
              }

              const markedAtIso = new Date().toISOString();
              tx.create(attRef, {
                id: attId,
                companyId,
                employeeId,
                employeeName: freshEmp.fullName || employeeId,
                date: targetDate,
                dayName,
                checkIn: null,
                checkOut: null,
                workingMinutes: 0,
                workingHours: '-',
                breakDuration: '-',
                status: 'Absent',
                markedBySystem: true,
                absenceRunId: runId,
                notes: `Auto-marked Absent after shift cutoff (${effectiveTz})`,
                createdAt: markedAtIso,
                updatedAt: markedAtIso,
              });

              if (targetDate === effectiveNow.dateStr && !freshEmp.todayCheckIn) {
                tx.set(
                  empRef,
                  {
                    todayDate: targetDate,
                    todayStatus: 'Absent',
                    updatedAt: markedAtIso,
                  },
                  { merge: true }
                );
              }

              appendAuditLogInTx(tx, db, {
                companyId,
                actorEmployeeId: executedBy,
                actorRole,
                action: 'AUTO_ABSENCE_MARKED',
                targetType: 'attendance',
                targetId: attId,
                ipAddress,
                after: {
                  processingDate: targetDate,
                  companyId,
                  employeeId,
                  result: 'marked_absent',
                  runId,
                },
              });

              return 'marked_absent';
            });

            if (outcome === 'marked_absent') {
              markedAbsentCount += 1;
              markedEmployeeIds.push(employeeId);
            } else if (outcome === 'already_recorded') {
              alreadyRecordedCount += 1;
            } else {
              excludedCount += 1;
            }
            // Remove employee from failed set only after successful processing
            persistedFailedIds.delete(employeeId);
          },
          ABSENCE_PROCESSOR_CONFIG.TRANSIENT_RETRY_LIMIT,
          retryBaseDelayMs,
          () => {
            retryCount += 1;
          }
        );
      } catch (empErr: any) {
        persistedFailedIds.add(employeeId);
        failures.push({
          employeeId,
          error: empErr?.message || 'Unexpected error processing employee absence.',
        });
      }
    };

    if (options.retryFailedOnly && persistedFailedIds.size > 0) {
      const retryIds: string[] = Array.from(persistedFailedIds);
      totalEvaluated = retryIds.length;
      batchesProcessed = 1;
      await runWithConcurrency(retryIds, concurrencyLimit, processOneEmployee);
    } else if (!options.retryFailedOnly || !cpSnap.exists) {
      // Paginated employee batching (ordered deterministically by documentId; NO status=='Active' query filter!)
      const empColRef = db.collection(`companies/${companyId}/employees`);
      let lastRenewMs = Date.now();

      while (true) {
        if (batchesProcessed >= maxBatches || Date.now() - startMs >= maxExecutionMs) {
          hasMore = true;
          break;
        }

        // Renew lease if needed and verify we still own the lock
        if (Date.now() - lastRenewMs >= ABSENCE_PROCESSOR_CONFIG.LOCK_RENEW_INTERVAL_MS) {
          const stillOwned = await renewCompanyLock(db, lockRef, runId);
          if (!stillOwned) {
            const err: any = new Error('Lock ownership lost during absence processing.');
            err.statusCode = 409;
            throw err;
          }
          lastRenewMs = Date.now();
        }

        let empQuery = empColRef.orderBy(FieldPath.documentId()).limit(batchSize);
        if (lastCursorId) {
          empQuery = empColRef.orderBy(FieldPath.documentId()).startAfter(lastCursorId).limit(batchSize);
        }
        const batchSnap = await empQuery.get();
        if (batchSnap.empty) {
          hasMore = false;
          break;
        }

        const batchEmployeeIds = batchSnap.docs
          .map((d) => String(d.data()?.employeeId || d.id).trim())
          .filter(Boolean);
        totalEvaluated += batchSnap.docs.length;
        batchesProcessed += 1;

        await runWithConcurrency(batchEmployeeIds, concurrencyLimit, processOneEmployee);

        const batchLastDocId = batchSnap.docs[batchSnap.docs.length - 1].id;
        lastCursorId = batchLastDocId;

        // Commit checkpoint ONLY AFTER the batch's employee transactions have completed
        await saveCheckpointTx(
          db,
          checkpointRef,
          runId,
          {
            companyId,
            targetDate,
            status: 'running',
            lastCommittedCursorId: batchLastDocId,
            batchesProcessed,
            failedEmployeeIds: Array.from(persistedFailedIds),
          },
          lockRef
        );

        if (simulateCrashAfterBatch && batchesProcessed >= simulateCrashAfterBatch) {
          simulatedCrash = true;
          throw new Error(`Simulated crash after batch ${batchesProcessed}`);
        }

        if (batchSnap.docs.length < batchSize) {
          hasMore = false;
          break;
        }
      }
    }

    const failureMap = new Map<string, string>();
    for (const f of failures) {
      failureMap.set(f.employeeId, f.error);
    }
    for (const fid of persistedFailedIds) {
      if (!failureMap.has(fid)) {
        failureMap.set(fid, 'Failed in earlier batch; pending retry.');
      }
    }
    const mergedFailures = Array.from(failureMap.entries()).map(([employeeId, error]) => ({
      employeeId,
      error,
    }));

    const finalStatus: AbsenceProcessingRunResult['status'] = hasMore
      ? 'paused_for_continuation'
      : mergedFailures.length > 0
        ? 'partial_failure'
        : 'completed';
    const continuationStatus: AbsenceProcessingRunResult['continuationStatus'] = hasMore
      ? 'has_more'
      : mergedFailures.length > 0
        ? 'partial_failure'
        : 'complete';

    const finishedIso = new Date().toISOString();
    const durationMs = Date.now() - startMs;
    const runResult: AbsenceProcessingRunResult = {
      runId,
      companyId,
      targetDate,
      timezone: effectiveTz,
      cutoffMinutes,
      status: finalStatus,
      totalEvaluated,
      markedAbsentCount,
      excludedCount,
      alreadyRecordedCount,
      failedCount: mergedFailures.length,
      markedEmployeeIds,
      failures: mergedFailures,
      batchesProcessed,
      lastCursorId,
      resumedFromCursorId,
      hasMore,
      continuationStatus,
      retryCount,
      durationMs,
      executedBy,
      executedAt: finishedIso,
    };

    await saveCheckpointTx(
      db,
      checkpointRef,
      runId,
      {
        companyId,
        targetDate,
        status: finalStatus,
        lastCommittedCursorId: lastCursorId,
        batchesProcessed,
        failedEmployeeIds: Array.from(persistedFailedIds),
        ...(finalStatus === 'completed' ? { completedAt: finishedIso } : {}),
      },
      lockRef
    );

    await db.runTransaction(async (tx) => {
      tx.set(db.doc(`companies/${companyId}/absence_processing_runs/${runId}`), runResult);
      appendAuditLogInTx(tx, db, {
        companyId,
        actorEmployeeId: executedBy,
        actorRole,
        action: hasMore
          ? 'ABSENCE_PROCESSING_RUN_PAUSED_CONTINUATION'
          : mergedFailures.length > 0
            ? 'ABSENCE_PROCESSING_RUN_PARTIAL_FAILURE'
            : 'ABSENCE_PROCESSING_RUN_COMPLETED',
        targetType: 'absence_processing_run',
        targetId: runId,
        ipAddress,
        after: {
          processingDate: targetDate,
          companyId,
          status: finalStatus,
          batchesProcessed,
          lastCursorId,
          hasMore,
          markedAbsentCount,
          excludedCount,
          alreadyRecordedCount,
          failedCount: mergedFailures.length,
        },
      });
    });

    return runResult;
  } finally {
    if (!simulatedCrash) {
      const releaseStatus = hasMore
        ? 'paused_for_continuation'
        : persistedFailedIds.size > 0
          ? 'partial_failure'
          : 'completed';
      await releaseCompanyLock(db, lockRef, runId, releaseStatus).catch(() => {});
    }
  }
}

export interface CronAbsenceProcessingOptions {
  targetDate?: string;
  periodKey?: string;
  requestedCompanyId?: string;
  companyCursor?: string;
  companyPageSize?: number;
  maxCompaniesPerExecution?: number;
  maxExecutionMs?: number;
  retryFailedOnly?: boolean;
  forceRestart?: boolean;
  ipAddress?: string;
  /** Optional per-company overrides (used by tests for multi-batch / failure / crash simulation) */
  companyBatchSize?: number;
  companyMaxBatchesPerExecution?: number;
  simulateCrashAfterCompanyId?: string;
  simulateFailureForCompanyId?: string;
}

export interface CronAbsenceProcessingResult {
  success: boolean;
  cronRunId: string;
  periodKey: string;
  status: 'completed' | 'partial_failure' | 'paused_for_continuation' | 'locked';
  processedCompanies: number;
  processedCompaniesTotal: number;
  hasMoreCompanies: boolean;
  nextCompanyCursor: string | null;
  companiesPageDone: boolean;
  pausedCompanyIds: string[];
  failedCompanyIds: string[];
  alreadyCompleted?: boolean;
  results: AbsenceProcessingRunResult[];
}

async function saveCronStateTx(
  db: FirebaseFirestore.Firestore,
  stateRef: FirebaseFirestore.DocumentReference,
  lockRef: FirebaseFirestore.DocumentReference,
  cronRunId: string,
  payload: Record<string, any>
): Promise<void> {
  await db.runTransaction(async (tx) => {
    const [stateSnap, lockSnap] = await Promise.all([tx.get(stateRef), tx.get(lockRef)]);
    const lockData = lockSnap.exists ? lockSnap.data() || {} : {};
    if (lockData.runId && lockData.runId !== cronRunId) {
      const err: any = new Error('Stale cron execution rejected from overwriting newer cron state.');
      err.statusCode = 409;
      throw err;
    }
    const existing = stateSnap.exists ? stateSnap.data() || {} : {};
    if (!lockSnap.exists && existing.cronRunId && existing.cronRunId !== cronRunId && existing.status === 'running') {
      const err: any = new Error('Stale cron execution rejected from overwriting newer cron state.');
      err.statusCode = 409;
      throw err;
    }
    tx.set(
      stateRef,
      {
        ...payload,
        cronRunId,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
  });
}

export async function runCronAbsenceProcessing(
  options: CronAbsenceProcessingOptions = {}
): Promise<CronAbsenceProcessingResult> {
  const db = getAdminDb();
  const startMs = Date.now();
  const requestedCompanyId = String(options.requestedCompanyId || '').trim();
  const targetDate = options.targetDate ? String(options.targetDate).trim() : undefined;
  const periodKey =
    normalizeIsoDate(options.periodKey) ||
    normalizeIsoDate(targetDate) ||
    new Date().toISOString().slice(0, 10);

  // Single-company targeted cron invocation (bypasses global company pagination)
  if (requestedCompanyId) {
    const singleResult = await processCompanyAbsences({
      companyId: requestedCompanyId,
      targetDate,
      executedBy: 'system-cron',
      actorRole: 'system',
      ipAddress: options.ipAddress,
      batchSize: options.companyBatchSize,
      maxBatchesPerExecution: options.companyMaxBatchesPerExecution,
      retryFailedOnly: options.retryFailedOnly,
    });
    const status: CronAbsenceProcessingResult['status'] =
      singleResult.status === 'locked'
        ? 'locked'
        : singleResult.status === 'paused_for_continuation'
          ? 'paused_for_continuation'
          : singleResult.status === 'partial_failure'
            ? 'partial_failure'
            : 'completed';
    return {
      success: status !== 'locked',
      cronRunId: singleResult.runId,
      periodKey,
      status,
      processedCompanies: singleResult.status === 'locked' ? 0 : 1,
      processedCompaniesTotal: singleResult.status === 'locked' ? 0 : 1,
      hasMoreCompanies: singleResult.hasMore,
      nextCompanyCursor: null,
      companiesPageDone: !singleResult.hasMore,
      pausedCompanyIds: singleResult.status === 'paused_for_continuation' ? [requestedCompanyId] : [],
      failedCompanyIds: singleResult.status === 'partial_failure' ? [requestedCompanyId] : [],
      results: [singleResult],
    };
  }

  const companyPageSize =
    typeof options.companyPageSize === 'number' && options.companyPageSize > 0
      ? Math.floor(options.companyPageSize)
      : ABSENCE_PROCESSOR_CONFIG.CRON_COMPANY_PAGE_SIZE;
  const maxCompaniesPerExecution =
    typeof options.maxCompaniesPerExecution === 'number' && options.maxCompaniesPerExecution > 0
      ? Math.floor(options.maxCompaniesPerExecution)
      : companyPageSize;
  const maxExecutionMs =
    typeof options.maxExecutionMs === 'number' && options.maxExecutionMs > 0
      ? Math.floor(options.maxExecutionMs)
      : ABSENCE_PROCESSOR_CONFIG.CRON_MAX_EXECUTION_MS;

  const cronRunId = `CRON_ABS_${periodKey}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const nowIso = new Date().toISOString();
  const cronLockRef = db.doc(`system_jobs/absence_processing_cron/locks/${periodKey}`);
  const cronStateRef = db.doc(`system_jobs/absence_processing_cron/runs/${periodKey}`);

  const acquired = await db.runTransaction(async (tx) => {
    const lockSnap = await tx.get(cronLockRef);
    const lockData = lockSnap.exists ? lockSnap.data() || {} : {};
    const nowMs = Date.now();
    if (lockData.status === 'running' && Number(lockData.lockedUntilMs || 0) > nowMs) {
      return false;
    }
    tx.set(
      cronLockRef,
      {
        periodKey,
        status: 'running',
        runId: cronRunId,
        lockedAt: nowIso,
        heartbeatAt: nowIso,
        lockedUntilMs: nowMs + ABSENCE_PROCESSOR_CONFIG.CRON_LOCK_TTL_MS,
      },
      { merge: true }
    );
    return true;
  });

  if (!acquired) {
    const stateSnap = await cronStateRef.get();
    const existing = stateSnap.exists ? stateSnap.data() || {} : {};
    return {
      success: false,
      cronRunId,
      periodKey,
      status: 'locked',
      processedCompanies: 0,
      processedCompaniesTotal: Number(existing.processedCompaniesTotal || 0),
      hasMoreCompanies: Boolean(existing.hasMoreCompanies ?? true),
      nextCompanyCursor: existing.companyCursor || null,
      companiesPageDone: Boolean(existing.companiesPageDone),
      pausedCompanyIds: Array.isArray(existing.pausedCompanyIds) ? existing.pausedCompanyIds : [],
      failedCompanyIds: Array.isArray(existing.failedCompanyIds) ? existing.failedCompanyIds : [],
      results: [],
    };
  }

  let simulatedCrash = false;
  let finalStatus: CronAbsenceProcessingResult['status'] = 'paused_for_continuation';

  try {
    const stateSnap = await cronStateRef.get();
    const existing = stateSnap.exists ? stateSnap.data() || {} : {};
    const isFreshStart = options.forceRestart === true || !stateSnap.exists;

    if (!isFreshStart && existing.status === 'completed' && !options.retryFailedOnly) {
      finalStatus = 'completed';
      return {
        success: true,
        cronRunId,
        periodKey,
        status: 'completed',
        processedCompanies: 0,
        processedCompaniesTotal: Number(existing.processedCompaniesTotal || 0),
        hasMoreCompanies: false,
        nextCompanyCursor: existing.companyCursor || null,
        companiesPageDone: true,
        pausedCompanyIds: [],
        failedCompanyIds: [],
        alreadyCompleted: true,
        results: [],
      };
    }

    let companyCursor: string | null = isFreshStart
      ? options.companyCursor ? String(options.companyCursor).trim() : null
      : (existing.companyCursor || (options.companyCursor ? String(options.companyCursor).trim() : null));
    let companiesPageDone = isFreshStart ? false : Boolean(existing.companiesPageDone);
    const pausedSet = new Set<string>(
      isFreshStart || !Array.isArray(existing.pausedCompanyIds) ? [] : existing.pausedCompanyIds
    );
    const failedSet = new Set<string>(
      isFreshStart || !Array.isArray(existing.failedCompanyIds) ? [] : existing.failedCompanyIds
    );
    let processedCompaniesTotal = isFreshStart ? 0 : Number(existing.processedCompaniesTotal || 0);

    await saveCronStateTx(db, cronStateRef, cronLockRef, cronRunId, {
      periodKey,
      targetDate: targetDate || null,
      status: 'running',
      startedAt: !isFreshStart && existing.startedAt ? existing.startedAt : nowIso,
      companyCursor,
      companiesPageDone,
      pausedCompanyIds: Array.from(pausedSet),
      failedCompanyIds: Array.from(failedSet),
      processedCompaniesTotal,
      hasMoreCompanies: true,
    });

    const results: AbsenceProcessingRunResult[] = [];
    let executedThisInvocation = 0;

    const runSingleCompany = async (cid: string, useRetryFailedOnly: boolean): Promise<void> => {
      try {
        if (options.simulateFailureForCompanyId && cid === options.simulateFailureForCompanyId) {
          throw new Error(`Simulated failure for company ${cid}`);
        }
        const r = await processCompanyAbsences({
          companyId: cid,
          targetDate,
          executedBy: 'system-cron',
          actorRole: 'system',
          ipAddress: options.ipAddress,
          batchSize: options.companyBatchSize,
          maxBatchesPerExecution: options.companyMaxBatchesPerExecution,
          retryFailedOnly: useRetryFailedOnly,
        });
        results.push(r);
        if (r.status === 'paused_for_continuation') {
          pausedSet.add(cid);
        } else {
          pausedSet.delete(cid);
        }
        if (r.status === 'partial_failure') {
          failedSet.add(cid);
        } else if (r.status === 'completed' || r.status === 'skipped_before_cutoff') {
          failedSet.delete(cid);
        }
      } catch (err: any) {
        failedSet.add(cid);
        results.push({
          runId: `ERR_${cid}_${Date.now()}`,
          companyId: cid,
          targetDate: targetDate || periodKey,
          timezone: 'Asia/Kolkata',
          cutoffMinutes: 0,
          status: 'partial_failure',
          totalEvaluated: 0,
          markedAbsentCount: 0,
          excludedCount: 0,
          alreadyRecordedCount: 0,
          failedCount: 1,
          markedEmployeeIds: [],
          failures: [{ employeeId: '*', error: err?.message || 'Company processing failed' }],
          batchesProcessed: 0,
          lastCursorId: null,
          resumedFromCursorId: null,
          hasMore: false,
          continuationStatus: 'partial_failure',
          retryCount: 0,
          durationMs: 0,
          executedBy: 'system-cron',
          executedAt: new Date().toISOString(),
        });
      }
      executedThisInvocation += 1;
    };

    // 1. Resume any previously paused companies first (from their employee checkpoints)
    for (const pausedCid of Array.from(pausedSet)) {
      if (executedThisInvocation >= maxCompaniesPerExecution || Date.now() - startMs >= maxExecutionMs) {
        break;
      }
      await runSingleCompany(pausedCid, false);
      await saveCronStateTx(db, cronStateRef, cronLockRef, cronRunId, {
        periodKey,
        status: 'running',
        companyCursor,
        companiesPageDone,
        pausedCompanyIds: Array.from(pausedSet),
        failedCompanyIds: Array.from(failedSet),
        processedCompaniesTotal,
      });
    }

    // 2. Retry failed companies when retryFailedOnly is requested (without duplicating completed ones)
    if (options.retryFailedOnly) {
      for (const failedCid of Array.from(failedSet)) {
        if (executedThisInvocation >= maxCompaniesPerExecution || Date.now() - startMs >= maxExecutionMs) {
          break;
        }
        await runSingleCompany(failedCid, true);
        await saveCronStateTx(db, cronStateRef, cronLockRef, cronRunId, {
          periodKey,
          status: 'running',
          companyCursor,
          companiesPageDone,
          pausedCompanyIds: Array.from(pausedSet),
          failedCompanyIds: Array.from(failedSet),
          processedCompaniesTotal,
        });
      }
    }

    // 3. Continue paginating remaining companies from persisted companyCursor
    while (!companiesPageDone) {
      if (executedThisInvocation >= maxCompaniesPerExecution || Date.now() - startMs >= maxExecutionMs) {
        break;
      }
      const remainingBudget = Math.min(companyPageSize, maxCompaniesPerExecution - executedThisInvocation);
      let compQuery = db
        .collection('companies')
        .orderBy(FieldPath.documentId())
        .limit(remainingBudget);
      if (companyCursor) {
        compQuery = db
          .collection('companies')
          .orderBy(FieldPath.documentId())
          .startAfter(companyCursor)
          .limit(remainingBudget);
      }
      const companiesSnap = await compQuery.get();
      if (companiesSnap.empty) {
        companiesPageDone = true;
        break;
      }

      let processedInBatch = 0;
      for (const docSnap of companiesSnap.docs) {
        if (executedThisInvocation >= maxCompaniesPerExecution || Date.now() - startMs >= maxExecutionMs) {
          break;
        }
        const cid = docSnap.id;
        await runSingleCompany(cid, false);
        companyCursor = cid;
        processedCompaniesTotal += 1;
        processedInBatch += 1;

        await saveCronStateTx(db, cronStateRef, cronLockRef, cronRunId, {
          periodKey,
          status: 'running',
          companyCursor,
          companiesPageDone: false,
          pausedCompanyIds: Array.from(pausedSet),
          failedCompanyIds: Array.from(failedSet),
          processedCompaniesTotal,
        });

        if (options.simulateCrashAfterCompanyId && cid === options.simulateCrashAfterCompanyId) {
          simulatedCrash = true;
          throw new Error(`Simulated cron crash after company ${cid}`);
        }
      }

      if (processedInBatch === companiesSnap.docs.length && companiesSnap.docs.length < remainingBudget) {
        // Reached the end of the companies collection
        companiesPageDone = true;
      }
    }

    const pausedCompanyIds = Array.from(pausedSet);
    const failedCompanyIds = Array.from(failedSet);
    const hasMoreCompanies = !companiesPageDone || pausedCompanyIds.length > 0;
    finalStatus = hasMoreCompanies
      ? 'paused_for_continuation'
      : failedCompanyIds.length > 0
        ? 'partial_failure'
        : 'completed';

    const finishedIso = new Date().toISOString();
    await saveCronStateTx(db, cronStateRef, cronLockRef, cronRunId, {
      periodKey,
      status: finalStatus,
      companyCursor,
      companiesPageDone,
      pausedCompanyIds,
      failedCompanyIds,
      processedCompaniesTotal,
      hasMoreCompanies,
      ...(finalStatus === 'completed' ? { completedAt: finishedIso } : {}),
    });

    return {
      success: true,
      cronRunId,
      periodKey,
      status: finalStatus,
      processedCompanies: results.length,
      processedCompaniesTotal,
      hasMoreCompanies,
      nextCompanyCursor: companiesPageDone ? null : companyCursor,
      companiesPageDone,
      pausedCompanyIds,
      failedCompanyIds,
      results,
    };
  } finally {
    if (!simulatedCrash) {
      await releaseCompanyLock(db, cronLockRef, cronRunId, finalStatus).catch(() => {});
    }
  }
}

export async function handleAbsenceProcessing(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  const db = getAdminDb();
  const authHeader = String(req.headers.authorization || '').trim();
  const cronSecret = String(process.env.CRON_SECRET || '').trim();
  const isCronAuth = Boolean(cronSecret && authHeader === `Bearer ${cronSecret}`);

  // 1. Scheduled Cron mode (GET or POST authenticated by CRON_SECRET, persistent multi-company continuation)
  if (isCronAuth) {
    const q = (req.query || {}) as Record<string, any>;
    const b = (req.body || {}) as Record<string, any>;
    const requestedCompanyId = String(q.companyId || b.companyId || '').trim() || undefined;
    const targetDate = String(q.targetDate || b.targetDate || '').trim() || undefined;
    const periodKey = String(q.periodKey || b.periodKey || '').trim() || undefined;
    const companyCursor = String(q.companyCursor || b.companyCursor || '').trim() || undefined;
    const rawPageSize = Number(q.companyPageSize ?? b.companyPageSize);
    const rawMaxCompanies = Number(q.maxCompaniesPerExecution ?? b.maxCompaniesPerExecution);
    const retryFailedOnly = q.retryFailedOnly === 'true' || b.retryFailedOnly === true;
    const forceRestart = q.forceRestart === 'true' || b.forceRestart === true;

    try {
      const cronResult = await runCronAbsenceProcessing({
        requestedCompanyId,
        targetDate,
        periodKey,
        companyCursor,
        companyPageSize: Number.isFinite(rawPageSize) && rawPageSize > 0 ? rawPageSize : undefined,
        maxCompaniesPerExecution:
          Number.isFinite(rawMaxCompanies) && rawMaxCompanies > 0 ? rawMaxCompanies : undefined,
        retryFailedOnly,
        forceRestart,
        ipAddress: getClientIp(req),
      });
      return sendJson(res, cronResult.status === 'locked' ? 409 : 200, cronResult);
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        success: false,
        error: err?.message || 'Unable to execute cron absence processing.',
      });
    }
  }

  // 2. Company Admin authenticated mode
  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden: Company Admin or valid CRON_SECRET required.',
    });
  }

  const body = (req.body || {}) as Record<string, any>;
  const reqCompanyId = String(body.companyId || (req.query as any)?.companyId || '').trim();
  if (reqCompanyId && reqCompanyId !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company absence processing denied.' });
  }

  const action = String(body.action || (req.query as any)?.action || 'process_absences').trim();

  if (action === 'get_absence_runs' || req.method === 'GET') {
    const snap = await db
      .collection(`companies/${caller.companyId}/absence_processing_runs`)
      .orderBy('executedAt', 'desc')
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
    const targetDate = body.targetDate ? String(body.targetDate).trim() : undefined;
    const result = await processCompanyAbsences({
      companyId: caller.companyId,
      targetDate,
      executedBy: caller.employeeId,
      actorRole: caller.role,
      ipAddress: getClientIp(req),
      retryFailedOnly: action === 'retry_failed' || body.retryFailedOnly === true,
    });
    return sendJson(res, result.status === 'locked' ? 409 : 200, {
      success: result.status !== 'locked',
      result,
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to process absences.',
    });
  }
}
