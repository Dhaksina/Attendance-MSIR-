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
import { verifyCronAuthorization } from '../_lib/cronAuth.js';
import {
  dispatchNotificationSafely,
  resolveCompanyAdminRecipients,
  resolveSuperAdminRecipients,
  retryFailedNotifications,
} from '../_lib/notificationService.js';
import { runCronLeaveCredits } from '../admin/_leaveCreditEngine.js';
import {
  loadEffectiveAttendancePolicyVersion,
  resolveTenantAuthoritativeTimezone,
  validateEffectivePolicyTimezone,
} from '../admin/_attendanceFoundation.js';
import {
  AttendancePolicyVersion,
  addCalendarDaysIso,
  getAbsenceCutoffMinutes,
  isLeaveActiveOnDate,
  isUnpaidLeaveRecord,
  parseHhMmToMinutes,
  resolvePolicyForDate,
} from '../../src/utils/attendanceStatusEngine.js';
import { loadEmployeeShiftsForDateInTx } from '../admin/_shiftAssignments.js';
import { loadEffectiveLeavePolicyInTx } from '../admin/_leaveFoundation.js';
import { syncMultiShiftCanonicalRollupInTx } from './_breakAndShiftEngine.js';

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
  hasDeferredExclusions?: boolean;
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

async function fetchAllLeavesByStatusForDate(
  db: FirebaseFirestore.Firestore,
  companyId: string,
  status: 'Approved' | 'Pending',
  targetDate: string,
  pageSize: number = ABSENCE_PROCESSOR_CONFIG.EXCLUSION_QUERY_PAGE_SIZE
): Promise<FirebaseFirestore.QueryDocumentSnapshot[]> {
  const docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  const col = db.collection(`companies/${companyId}/leave_requests`);
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  while (true) {
    let q = col
      .where('status', '==', status)
      .where('toDate', '>=', targetDate)
      .orderBy('toDate', 'asc')
      .orderBy(FieldPath.documentId(), 'asc')
      .limit(pageSize);
    if (cursor) {
      q = col
        .where('status', '==', status)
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

async function fetchAllRegularizationsByStatusForDate(
  db: FirebaseFirestore.Firestore,
  companyId: string,
  status: 'Approved' | 'Pending',
  targetDate: string,
  pageSize: number = ABSENCE_PROCESSOR_CONFIG.EXCLUSION_QUERY_PAGE_SIZE
): Promise<FirebaseFirestore.QueryDocumentSnapshot[]> {
  const docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  const col = db.collection(`companies/${companyId}/regularization_requests`);
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  while (true) {
    let q = col
      .where('status', '==', status)
      .where('date', '==', targetDate)
      .orderBy(FieldPath.documentId(), 'asc')
      .limit(pageSize);
    if (cursor) {
      q = col
        .where('status', '==', status)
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

function isHalfDayLeaveDoc(leave: Record<string, any>): boolean {
  const ltLower = String(leave?.leaveType || '').toLowerCase();
  return Number(leave?.days) === 0.5 || Boolean(leave?.isHalfDay) || ltLower.includes('half day');
}

function getEarliestShiftCutoffMinutes(
  effectivePolicyVersion: Record<string, any> | null | undefined,
  effectivePolicy: ReturnType<typeof resolvePolicyForDate>,
  fallbackCutoffMinutes: number
): number {
  const shifts = Array.isArray((effectivePolicyVersion as any)?.shifts)
    ? ((effectivePolicyVersion as any).shifts as Array<Record<string, any>>)
    : [];
  if (shifts.length === 0) return fallbackCutoffMinutes;
  let earliest = 24 * 60;
  for (const s of shifts) {
    const startMins = parseHhMmToMinutes(s.startTime);
    const endMins = parseHhMmToMinutes(s.endTime);
    const isOvernightShift = Boolean(s.isOvernight) || (startMins !== null && endMins !== null && endMins <= startMins);
    if (isOvernightShift) {
      // Overnight shifts end on targetDate + 1, so they cannot elapse on targetDate itself
      continue;
    }
    const c = getAbsenceCutoffMinutes({
      shiftStart: s.startTime,
      shiftEnd: s.endTime,
      absenceProcessingDelayMinutes: effectivePolicy.absenceProcessingDelayMinutes,
    });
    if (c < earliest) earliest = c;
  }
  return earliest;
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
  const baseTimezone = await resolveTenantAuthoritativeTimezone(db, companyId);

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

  const effectivePolicyVersion = await loadEffectiveAttendancePolicyVersion(db, companyId, targetDate);
  const effectiveTz = validateEffectivePolicyTimezone(effectivePolicyVersion, rawSettings);
  const effectivePolicy = resolvePolicyForDate(
    effectivePolicyVersion
      ? ({
          ...effectivePolicyVersion,
          attendanceGoLiveDate: rawSettings.attendanceGoLiveDate,
        } as any)
      : {
          ...rawSettings,
          weeklyOffDays: Array.isArray(rawSettings.weeklyOffDays) ? rawSettings.weeklyOffDays : [],
          holidays: Array.isArray(rawSettings.holidays) ? rawSettings.holidays : [],
        },
    targetDate
  );

  const effectiveNow = getCompanyNowParts(effectiveTz);
  if (targetDate > effectiveNow.dateStr) {
    const err: any = new Error(
      `Cannot process absences for future date ${targetDate} (company today is ${effectiveNow.dateStr} in ${effectiveTz}).`
    );
    err.statusCode = 400;
    throw err;
  }
  const cutoffMinutes = getAbsenceCutoffMinutes(effectivePolicy);
  const runId = `ABS_RUN_${targetDate}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const nowIso = new Date().toISOString();

  const earliestCutoffMinutes = getEarliestShiftCutoffMinutes(
    effectivePolicyVersion,
    effectivePolicy,
    cutoffMinutes
  );
  if (
    targetDate === effectiveNow.dateStr &&
    effectiveNow.minutesSinceMidnight < earliestCutoffMinutes
  ) {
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
  let excludedPendingOrCutoffCount = 0;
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

    // Bounded, paginated exclusion queries + authoritative leavePolicy resolution
    const [approvedLeavesDocs, pendingLeavesDocs, approvedRegsDocs, pendingRegsDocs, effectiveLeavePolicy] =
      await Promise.all([
        fetchAllLeavesByStatusForDate(db, companyId, 'Approved', targetDate),
        fetchAllLeavesByStatusForDate(db, companyId, 'Pending', targetDate),
        fetchAllRegularizationsByStatusForDate(db, companyId, 'Approved', targetDate),
        fetchAllRegularizationsByStatusForDate(db, companyId, 'Pending', targetDate),
        db.runTransaction((tx) => loadEffectiveLeavePolicyInTx(tx, db, companyId, targetDate)),
      ]);

    const groupLeavesByEmp = (docs: FirebaseFirestore.QueryDocumentSnapshot[]) => {
      const map = new Map<string, Array<Record<string, any>>>();
      for (const d of docs) {
        const l = d.data();
        if (l.category === 'Permission') continue;
        const empIdKey = String(l.employeeId || '').trim().toLowerCase();
        if (!empIdKey) continue;
        if (!isLeaveActiveOnDate(l, targetDate)) continue;
        const arr = map.get(empIdKey) || [];
        arr.push(l);
        map.set(empIdKey, arr);
      }
      return map;
    };

    const groupRegsByEmp = (docs: FirebaseFirestore.QueryDocumentSnapshot[]) => {
      const set = new Set<string>();
      for (const d of docs) {
        const r = d.data();
        const empIdKey = String(r.employeeId || '').trim().toLowerCase();
        if (empIdKey) set.add(empIdKey);
      }
      return set;
    };

    const approvedLeavesByEmp = groupLeavesByEmp(approvedLeavesDocs);
    const pendingLeavesByEmp = groupLeavesByEmp(pendingLeavesDocs);
    const approvedRegsByEmp = groupRegsByEmp(approvedRegsDocs);
    const pendingRegsByEmp = groupRegsByEmp(pendingRegsDocs);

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

            let hasDeferredMultiShiftCutoff = false;
            const outcome = await db.runTransaction(async (tx) => {
              const attId = `${employeeId}_${targetDate}`;
              const attRef = db.doc(`companies/${companyId}/attendance/${attId}`);
              const empRef = db.doc(`companies/${companyId}/employees/${employeeId}`);
              const yesterdayDate = addCalendarDaysIso(targetDate, -1);
              const prevAttRef = db.doc(`companies/${companyId}/attendance/${employeeId}_${yesterdayDate}`);
              const [attSnap, prevAttSnap, freshEmpSnap] = await Promise.all([
                tx.get(attRef),
                tx.get(prevAttRef),
                tx.get(empRef),
              ]);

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
              const hasFullDayApprovedLeave = empLeaves.some((l) => !isHalfDayLeaveDoc(l));
              const approvedHalfLeaves = empLeaves.filter((l) => isHalfDayLeaveDoc(l));
              const approvedHalfDayCount = approvedHalfLeaves.length;
              if (hasFullDayApprovedLeave || approvedHalfDayCount >= 2) {
                return 'excluded_approved_leave';
              }
              const approvedHalfLeaveDoc = approvedHalfDayCount === 1 ? approvedHalfLeaves[0] : null;
              const hasApprovedHalfDayLeave = Boolean(approvedHalfLeaveDoc);
              const isUnpaidHalfLeave = approvedHalfLeaveDoc
                ? isUnpaidLeaveRecord(approvedHalfLeaveDoc as any, effectiveLeavePolicy as any)
                : false;
              if (approvedRegsByEmp.has(empKey)) {
                return 'excluded_approved_regularization';
              }
              if (pendingLeavesByEmp.has(empKey)) {
                return 'excluded_pending_leave';
              }
              if (pendingRegsByEmp.has(empKey)) {
                return 'excluded_pending_regularization';
              }

              const assignedShifts = await loadEmployeeShiftsForDateInTx(
                tx,
                db,
                companyId,
                employeeId,
                targetDate,
                effectivePolicyVersion,
                rawSettings,
                effectiveTz
              );
              const isMultiShift =
                Boolean(effectivePolicyVersion?.allowMultipleShiftsPerDay) || assignedShifts.length > 1;
              const delayMs =
                Math.max(0, Number(effectivePolicy.absenceProcessingDelayMinutes ?? 30)) * 60_000;

              const prevOpenPunch =
                prevAttSnap.exists &&
                prevAttSnap.data()?.checkIn &&
                !prevAttSnap.data()?.checkOut &&
                prevAttSnap.data()?.checkInTimestampMs
                  ? prevAttSnap.data()!
                  : null;

              if (!isMultiShift) {
                const singleShift = assignedShifts[0];
                if (singleShift && effectiveNow.nowMs < singleShift.endUtcMs + delayMs) {
                  return 'excluded_before_cutoff';
                }
                if (
                  prevOpenPunch &&
                  singleShift &&
                  effectiveNow.nowMs - Number(prevOpenPunch.checkInTimestampMs) <=
                    Math.min(960, Number(singleShift.shift.maxShiftDurationMinutes || 960)) * 60_000
                ) {
                  return 'already_recorded';
                }
                if (attSnap.exists) {
                  return 'already_recorded';
                }

                const markedAtIso = new Date().toISOString();
                const absenceStatus = hasApprovedHalfDayLeave ? 'Half Day' : 'Absent';
                const payableDays = hasApprovedHalfDayLeave ? (isUnpaidHalfLeave ? 0 : 0.5) : 0;
                const lossOfPayDays = hasApprovedHalfDayLeave ? 0.5 : 1;
                tx.create(attRef, {
                  id: attId,
                  companyId,
                  employeeId,
                  employeeName: freshEmp.fullName || employeeId,
                  date: targetDate,
                  dayName,
                  ...(singleShift ? { shiftId: singleShift.shift.shiftId } : {}),
                  recordKind: 'single_shift',
                  checkIn: null,
                  checkOut: null,
                  workingMinutes: 0,
                  workingHours: '-',
                  breakDuration: '-',
                  status: absenceStatus,
                  payableDays,
                  lossOfPayDays,
                  ...(hasApprovedHalfDayLeave ? { halfDayLeaveCovered: true } : {}),
                  markedBySystem: true,
                  absenceRunId: runId,
                  notes: hasApprovedHalfDayLeave
                    ? `Auto-marked Half Day (0.5 LOP) after shift cutoff — Approved 0.5-day leave with no punch (${effectiveTz})`
                    : `Auto-marked Absent after shift cutoff (${effectiveTz})`,
                  createdAt: markedAtIso,
                  updatedAt: markedAtIso,
                });

                if (
                  targetDate === effectiveNow.dateStr &&
                  (freshEmp.todayDate !== targetDate || !freshEmp.todayCheckIn)
                ) {
                  tx.set(
                    empRef,
                    {
                      todayDate: targetDate,
                      todayStatus: absenceStatus,
                      ...(freshEmp.todayDate !== targetDate ? { todayCheckIn: null, todayCheckOut: null } : {}),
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
              }

              // Multi-shift independent per-shift absence evaluation
              const shiftDocRefs = assignedShifts.map((s) =>
                db.doc(`companies/${companyId}/attendance/${employeeId}_${targetDate}__${s.shift.shiftId}`)
              );
              const shiftSnaps = await Promise.all(shiftDocRefs.map((ref) => tx.get(ref)));
              let markedAny = false;
              let alreadyRecordedCount = 0;
              const existingLopSum = shiftSnaps.reduce(
                (sum, s) => sum + (s.exists ? Number(s.data()?.lossOfPayDays || 0) : 0),
                0
              );
              const existingHasPunch = shiftSnaps.some((s) => s.exists && Boolean(s.data()?.checkIn));
              let halfDayLopApplied = existingLopSum > 0;
              let halfDayPayableApplied = false;
              let hasShiftBeforeCutoff = false;
              const markedAtIso = new Date().toISOString();
              const updatedShiftDocs: Array<Record<string, any>> = [];

              for (let idx = 0; idx < assignedShifts.length; idx += 1) {
                const s = assignedShifts[idx];
                const sSnap = shiftSnaps[idx];
                if (sSnap.exists) {
                  alreadyRecordedCount += 1;
                  updatedShiftDocs.push(sSnap.data()!);
                  continue;
                }
                if (effectiveNow.nowMs < s.endUtcMs + delayMs) {
                  hasShiftBeforeCutoff = true;
                  continue;
                }
                if (
                  prevOpenPunch &&
                  Number(prevOpenPunch.checkInTimestampMs) +
                    Math.min(960, Number(s.shift.maxShiftDurationMinutes || 960)) * 60_000 >
                    s.startUtcMs
                ) {
                  alreadyRecordedCount += 1;
                  continue;
                }
                const sDocId = `${employeeId}_${targetDate}__${s.shift.shiftId}`;
                let shiftStatus: string = 'Absent';
                let shiftPayableDays = 0;
                let shiftLopDays = 1;
                if (hasApprovedHalfDayLeave) {
                  shiftStatus = 'Half Day';
                  if (existingHasPunch) {
                    // Employee worked their other half-shift; at most one unpunched shift receives the 0.5-day leave credit
                    if (!halfDayPayableApplied) {
                      shiftPayableDays = isUnpaidHalfLeave ? 0 : 0.5;
                      halfDayPayableApplied = true;
                    } else {
                      shiftPayableDays = 0;
                    }
                    shiftLopDays = 0;
                  } else if (!halfDayLopApplied) {
                    shiftPayableDays = isUnpaidHalfLeave ? 0 : 0.5;
                    shiftLopDays = 0.5;
                    halfDayLopApplied = true;
                  } else {
                    shiftPayableDays = 0;
                    shiftLopDays = 0;
                  }
                }
                const absentDoc = {
                  id: sDocId,
                  companyId,
                  employeeId,
                  employeeName: freshEmp.fullName || employeeId,
                  date: targetDate,
                  dayName,
                  shiftId: s.shift.shiftId,
                  recordKind: 'shift',
                  checkIn: null,
                  checkOut: null,
                  workingMinutes: 0,
                  workingHours: '-',
                  breakDuration: '-',
                  status: shiftStatus,
                  payableDays: shiftPayableDays,
                  lossOfPayDays: shiftLopDays,
                  ...(hasApprovedHalfDayLeave ? { halfDayLeaveCovered: true } : {}),
                  markedBySystem: true,
                  absenceRunId: runId,
                  notes: hasApprovedHalfDayLeave
                    ? `Auto-marked ${shiftStatus} (${shiftLopDays} LOP) after shift "${s.shift.shiftId}" cutoff — Approved 0.5-day leave (${effectiveTz})`
                    : `Auto-marked Absent after shift "${s.shift.shiftId}" cutoff (${effectiveTz})`,
                  createdAt: markedAtIso,
                  updatedAt: markedAtIso,
                };
                tx.create(shiftDocRefs[idx], absentDoc);
                updatedShiftDocs.push(absentDoc);
                markedAny = true;
              }

              if (hasShiftBeforeCutoff) {
                hasDeferredMultiShiftCutoff = true;
              }
              if (!markedAny) {
                return alreadyRecordedCount > 0
                  ? 'already_recorded'
                  : 'excluded_before_cutoff';
              }

              if (assignedShifts.length > 1 && updatedShiftDocs.length > 0) {
                await syncMultiShiftCanonicalRollupInTx({
                  tx,
                  db,
                  companyId,
                  employeeId,
                  employeeName: freshEmp.fullName || employeeId,
                  managerEmployeeId: freshEmp.managerEmployeeId || null,
                  joiningDate: freshEmp.joiningDate,
                  relievingDate: freshEmp.relievingDate,
                  shiftDate: targetDate,
                  dayName,
                  policyVersion: effectivePolicyVersion,
                  settings: rawSettings,
                  shiftDocs: updatedShiftDocs,
                  expectedShiftCount: assignedShifts.length,
                  nowIst: { dateStr: effectiveNow.dateStr, minutesSinceMidnight: effectiveNow.minutesSinceMidnight },
                  approvedHalfLeave: approvedHalfLeaveDoc,
                  leavePolicy: effectiveLeavePolicy,
                });
              }

              if (
                targetDate === effectiveNow.dateStr &&
                alreadyRecordedCount === 0 &&
                (freshEmp.todayDate !== targetDate || !freshEmp.todayCheckIn)
              ) {
                tx.set(
                  empRef,
                  {
                    todayDate: targetDate,
                    todayStatus: hasApprovedHalfDayLeave ? 'Half Day' : 'Absent',
                    ...(freshEmp.todayDate !== targetDate ? { todayCheckIn: null, todayCheckOut: null } : {}),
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
                targetId: `${employeeId}_${targetDate}`,
                ipAddress,
                after: {
                  processingDate: targetDate,
                  companyId,
                  employeeId,
                  result: 'marked_absent',
                  runId,
                  multiShift: true,
                },
              });

              if (hasShiftBeforeCutoff) {
                hasDeferredMultiShiftCutoff = true;
              }
              return 'marked_absent';
            });

            if (outcome === 'marked_absent') {
              markedAbsentCount += 1;
              markedEmployeeIds.push(employeeId);
              if (hasDeferredMultiShiftCutoff) {
                excludedPendingOrCutoffCount += 1;
              }
            } else if (outcome === 'already_recorded') {
              alreadyRecordedCount += 1;
              if (hasDeferredMultiShiftCutoff) {
                excludedPendingOrCutoffCount += 1;
              }
            } else {
              excludedCount += 1;
              if (
                outcome === 'excluded_pending_leave' ||
                outcome === 'excluded_pending_regularization' ||
                outcome === 'excluded_before_cutoff'
              ) {
                excludedPendingOrCutoffCount += 1;
              }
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
            hasDeferredExclusions: Boolean(((canResume || options.retryFailedOnly) && existingCp.hasDeferredExclusions) || excludedPendingOrCutoffCount > 0),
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

    if (options.retryFailedOnly && canResume) {
      // Preserve resumable continuation state when retrying failed IDs before pagination completes
      hasMore = true;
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

    const hasDeferredExclusions = Boolean(
      ((canResume || options.retryFailedOnly) && existingCp.hasDeferredExclusions) || excludedPendingOrCutoffCount > 0
    );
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
      hasDeferredExclusions,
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
        hasDeferredExclusions,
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

    if (finalStatus === 'partial_failure' || finalStatus === 'paused_for_continuation') {
      try {
        const adminRecipients = await resolveCompanyAdminRecipients(db, companyId);
        if (adminRecipients.length > 0) {
          const isPartial = finalStatus === 'partial_failure';
          await dispatchNotificationSafely(
            {
              eventType: isPartial ? 'ABSENCE_PROCESSING_PARTIAL_FAILURE' : 'ABSENCE_PROCESSING_PAUSED',
              companyId,
              category: 'attendance',
              priority: 'important',
              title: isPartial
                ? 'Absence Processing Partial Failure'
                : 'Absence Processing Paused for Continuation',
              message: isPartial
                ? `Absence processing for ${targetDate} (${effectiveTz}) completed with ${mergedFailures.length} failed evaluation(s). Use Retry Failed in Organization Settings -> Attendance to recover.`
                : `Absence processing for ${targetDate} (${effectiveTz}) paused for continuation (${batchesProcessed} batch(es), ${markedAbsentCount} marked absent). Use Resume Run in Organization Settings -> Attendance to continue.`,
              entityType: 'absence_processing_checkpoint',
              entityId: `${companyId}_${targetDate}`,
              actionUrl: '/settings?tab=attendance',
              idempotencyKey: `absence_run:${companyId}:${targetDate}:${finalStatus}`,
            },
            adminRecipients,
            { db }
          );
        }
      } catch (notifErr: any) {
        console.warn(
          `[absence-processor] admin notification skipped: ${String(notifErr?.message || 'unknown').slice(0, 120)}`
        );
      }
    }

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
  companyMaxExecutionMs?: number;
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
  deferredCompanyIds?: string[];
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
    const configuredSingleWindowMs = Math.max(
      3000,
      Number(process.env.VERCEL_FUNCTION_MAX_DURATION_MS || 9000) || 9000
    );
    const singleBudgetMs =
      typeof options.maxExecutionMs === 'number' && options.maxExecutionMs > 0
        ? Math.floor(options.maxExecutionMs)
        : Math.min(
            ABSENCE_PROCESSOR_CONFIG.CRON_MAX_EXECUTION_MS,
            Math.max(3000, configuredSingleWindowMs - 2500)
          );
    let datesToRun: string[];
    let companyYesterday: string | null = null;
    if (targetDate) {
      datesToRun = [targetDate];
    } else {
      const companyTz = await resolveTenantAuthoritativeTimezone(db, requestedCompanyId);
      const companyNow = getCompanyNowParts(companyTz);
      companyYesterday = addCalendarDaysIso(companyNow.dateStr, -1);
      datesToRun = [companyYesterday, companyNow.dateStr];
    }

    const singleResults: AbsenceProcessingRunResult[] = [];
    for (const d of datesToRun) {
      if (!targetDate && d === companyYesterday && !options.retryFailedOnly) {
        const yCpSnap = await db.doc(`companies/${requestedCompanyId}/absence_processing_checkpoints/${d}`).get();
        if (yCpSnap.exists && yCpSnap.data()?.status === 'completed' && !yCpSnap.data()?.hasDeferredExclusions) {
          continue;
        }
      }
      const remainingSingleMs = Math.max(350, singleBudgetMs - (Date.now() - startMs));
      const r = await processCompanyAbsences({
        companyId: requestedCompanyId,
        targetDate: d,
        executedBy: 'system-cron',
        actorRole: 'system',
        ipAddress: options.ipAddress,
        batchSize: options.companyBatchSize,
        maxBatchesPerExecution: options.companyMaxBatchesPerExecution,
        maxExecutionMs:
          typeof options.companyMaxExecutionMs === 'number' && options.companyMaxExecutionMs > 0
            ? Math.min(options.companyMaxExecutionMs, remainingSingleMs)
            : remainingSingleMs,
        retryFailedOnly: options.retryFailedOnly,
      });
      singleResults.push(r);
      if (r.status === 'paused_for_continuation' || r.status === 'locked') {
        break;
      }
    }
    const singleResult = singleResults[singleResults.length - 1];
    const hasLocked = singleResults.some((r) => r.status === 'locked');
    const hasPaused = singleResults.some((r) => r.status === 'paused_for_continuation');
    const hasPartial = singleResults.some((r) => r.status === 'partial_failure');
    const status: CronAbsenceProcessingResult['status'] =
      hasLocked
        ? 'locked'
        : hasPaused
          ? 'paused_for_continuation'
          : hasPartial
            ? 'partial_failure'
            : 'completed';
    return {
      success: status !== 'locked',
      cronRunId: singleResult?.runId || `CRON_${requestedCompanyId}_${Date.now()}`,
      periodKey,
      status,
      processedCompanies: hasLocked && singleResults.length === 1 ? 0 : 1,
      processedCompaniesTotal: hasLocked && singleResults.length === 1 ? 0 : 1,
      hasMoreCompanies: singleResults.some((r) => r.hasMore),
      nextCompanyCursor: null,
      companiesPageDone: !singleResults.some((r) => r.hasMore),
      pausedCompanyIds: hasPaused ? [requestedCompanyId] : [],
      failedCompanyIds: hasPartial ? [requestedCompanyId] : [],
      results: singleResults,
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
  // Vercel Hobby default wall time is 10,000 ms (no maxDuration in vercel.json); reserve 2,500 ms for state/lock/piggyback
  const configuredWindowMs = Math.max(
    3000,
    Number(process.env.VERCEL_FUNCTION_MAX_DURATION_MS || 9000) || 9000
  );
  const safeDefaultCronBudgetMs = Math.min(
    ABSENCE_PROCESSOR_CONFIG.CRON_MAX_EXECUTION_MS,
    Math.max(3000, configuredWindowMs - 2500)
  );
  const maxExecutionMs =
    typeof options.maxExecutionMs === 'number' && options.maxExecutionMs > 0
      ? Math.floor(options.maxExecutionMs)
      : safeDefaultCronBudgetMs;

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

    const existingDeferred =
      !isFreshStart && Array.isArray(existing.deferredCompanyIds) ? existing.deferredCompanyIds : [];

    if (
      !isFreshStart &&
      existing.status === 'completed' &&
      existingDeferred.length === 0 &&
      !options.retryFailedOnly
    ) {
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
        deferredCompanyIds: [],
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
    const deferredSet = new Set<string>(existingDeferred);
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
      deferredCompanyIds: Array.from(deferredSet),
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

        let datesToRun: string[];
        let companyYesterday: string | null = null;
        if (targetDate) {
          datesToRun = [targetDate];
        } else {
          const companyTz = await resolveTenantAuthoritativeTimezone(db, cid);
          const companyNow = getCompanyNowParts(companyTz);
          const companyToday = companyNow.dateStr;
          companyYesterday = addCalendarDaysIso(companyToday, -1);
          datesToRun = [companyYesterday, companyToday];
        }

        let anyPaused = false;
        let anyPartialFailure = false;
        let anyDeferredBeforeCutoff = false;
        let anyCompleted = false;

        for (const d of datesToRun) {
          if (!targetDate && d === companyYesterday && !useRetryFailedOnly) {
            const yCpSnap = await db.doc(`companies/${cid}/absence_processing_checkpoints/${d}`).get();
            if (
              yCpSnap.exists &&
              yCpSnap.data()?.status === 'completed' &&
              !yCpSnap.data()?.hasDeferredExclusions
            ) {
              anyCompleted = true;
              continue;
            }
          }

          const remainingCronMs = maxExecutionMs - (Date.now() - startMs);
          if (remainingCronMs < 350) {
            anyPaused = true;
            break;
          }

          const companyBudgetMs =
            typeof options.companyMaxExecutionMs === 'number' && options.companyMaxExecutionMs > 0
              ? Math.min(options.companyMaxExecutionMs, remainingCronMs)
              : remainingCronMs;

          const r = await processCompanyAbsences({
            companyId: cid,
            targetDate: d,
            executedBy: 'system-cron',
            actorRole: 'system',
            ipAddress: options.ipAddress,
            batchSize: options.companyBatchSize,
            maxBatchesPerExecution: options.companyMaxBatchesPerExecution,
            maxExecutionMs: companyBudgetMs,
            retryFailedOnly: useRetryFailedOnly,
          });
          results.push(r);

          if (r.status === 'paused_for_continuation' || r.status === 'locked') {
            anyPaused = true;
            break;
          }
          if (r.status === 'partial_failure') {
            anyPartialFailure = true;
          } else if (r.status === 'skipped_before_cutoff' || r.hasDeferredExclusions) {
            anyDeferredBeforeCutoff = true;
          } else if (r.status === 'completed') {
            anyCompleted = true;
          }
        }

        if (anyPaused) {
          pausedSet.add(cid);
        } else {
          pausedSet.delete(cid);
        }
        if (anyPartialFailure) {
          failedSet.add(cid);
        } else if (anyCompleted || anyDeferredBeforeCutoff) {
          failedSet.delete(cid);
        }
        if (anyDeferredBeforeCutoff && !anyPaused) {
          deferredSet.add(cid);
        } else if (!anyPaused) {
          deferredSet.delete(cid);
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
        deferredCompanyIds: Array.from(deferredSet),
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
          deferredCompanyIds: Array.from(deferredSet),
          processedCompaniesTotal,
        });
      }
    }

    // 2b. Re-evaluate companies previously skipped_before_cutoff on this UTC periodKey
    for (const deferredCid of Array.from(deferredSet)) {
      if (pausedSet.has(deferredCid) || failedSet.has(deferredCid)) {
        continue;
      }
      if (executedThisInvocation >= maxCompaniesPerExecution || Date.now() - startMs >= maxExecutionMs) {
        break;
      }
      await runSingleCompany(deferredCid, false);
      await saveCronStateTx(db, cronStateRef, cronLockRef, cronRunId, {
        periodKey,
        status: 'running',
        companyCursor,
        companiesPageDone,
        pausedCompanyIds: Array.from(pausedSet),
        failedCompanyIds: Array.from(failedSet),
        deferredCompanyIds: Array.from(deferredSet),
        processedCompaniesTotal,
      });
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
          deferredCompanyIds: Array.from(deferredSet),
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
    const deferredCompanyIds = Array.from(deferredSet);
    const hasMoreCompanies = !companiesPageDone || pausedCompanyIds.length > 0 || deferredCompanyIds.length > 0;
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
      deferredCompanyIds,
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
      deferredCompanyIds,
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
  const isCronAuth = verifyCronAuthorization(req).authorized;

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
      const cronStartedAt = Date.now();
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
      // vercel.json defines no maxDuration override (Vercel Hobby default wall = 10,000 ms; reserve 1,000 ms margin).
      const configuredWindowMs = Math.max(
        3000,
        Number(process.env.VERCEL_FUNCTION_MAX_DURATION_MS || 9000) || 9000
      );
      const remainingBudgetMs = configuredWindowMs - (Date.now() - cronStartedAt);
      const sweepKey =
        normalizeIsoDate(targetDate || '') || new Date().toISOString().slice(0, 10);
      const persistLeaveDeferral = async (payload: {
        status: 'deferred' | 'partial_failure';
        reason: string;
        lastError?: string;
      }) => {
        try {
          const db = getAdminDb();
          const nowIso = new Date().toISOString();
          await db.doc(`system_jobs/leave_credit_cron/runs/${sweepKey}`).set(
            {
              sweepKey,
              targetDate: targetDate || null,
              status: payload.status,
              deferredReason: payload.reason,
              ...(payload.lastError ? { lastError: payload.lastError } : {}),
              updatedAt: nowIso,
              deferredAt: nowIso,
            },
            { merge: true }
          );
          const saRecipients = await resolveSuperAdminRecipients(db);
          if (saRecipients.length > 0) {
            await dispatchNotificationSafely(
              {
                eventType:
                  payload.status === 'partial_failure'
                    ? 'LEAVE_CREDIT_CRON_FAILED'
                    : 'LEAVE_CREDIT_CRON_DEFERRED',
                companyId: 'PLATFORM',
                scope: 'platform',
                category: 'leave',
                priority: 'important',
                title:
                  payload.status === 'partial_failure'
                    ? 'Leave Credit Scheduler Failed'
                    : 'Leave Credit Scheduler Deferred',
                message: `Leave credit sweep ${sweepKey} was ${payload.status} (${payload.reason}).`,
                entityType: 'leave_credit_cron',
                entityId: sweepKey,
                actionUrl: '/super-admin-dashboard?tab=leave-governance',
                idempotencyKey: `leave_credit_cron_${payload.status}:${sweepKey}:${payload.reason}`,
              },
              saRecipients,
              { db }
            );
          }
        } catch (persistErr: any) {
          console.warn(
            `[leave-scheduler] unable to persist deferral state: ${String(persistErr?.message || 'unknown').slice(0, 120)}`
          );
        }
      };

      if (cronResult.status === 'completed' || cronResult.status === 'paused_for_continuation') {
        if (remainingBudgetMs >= 2500) {
          try {
            const leaveResult = await runCronLeaveCredits({
              requestedCompanyId,
              targetDate,
              maxExecutionMs: Math.min(6000, remainingBudgetMs - 1000),
              ipAddress: getClientIp(req),
            });
            (cronResult as any).leaveScheduler = leaveResult;
          } catch (leaveErr: any) {
            const errMsg = String(leaveErr?.message || 'unknown').slice(0, 200);
            console.warn(`[leave-scheduler] piggyback skipped: ${errMsg}`);
            await persistLeaveDeferral({
              status: 'partial_failure',
              reason: 'piggyback_exception',
              lastError: errMsg,
            });
            (cronResult as any).leaveScheduler = {
              deferred: true,
              reason: 'piggyback_exception',
              error: errMsg,
            };
          }
        } else {
          await persistLeaveDeferral({
            status: 'deferred',
            reason: 'insufficient_execution_budget',
          });
          (cronResult as any).leaveScheduler = {
            deferred: true,
            reason: 'insufficient_execution_budget',
            remainingBudgetMs,
          };
        }
      } else {
        await persistLeaveDeferral({
          status: 'deferred',
          reason: `absence_status_${cronResult.status}`,
        });
        (cronResult as any).leaveScheduler = {
          deferred: true,
          reason: `absence_status_${cronResult.status}`,
        };
      }

      const remainingAfterLeaveMs = configuredWindowMs - (Date.now() - cronStartedAt);
      if (remainingAfterLeaveMs >= 1200) {
        try {
          await retryFailedNotifications(getAdminDb(), 'PLATFORM', 5, {
            maxExecutionMs: Math.min(1000, remainingAfterLeaveMs - 200),
          });
        } catch (dlqErr: any) {
          console.warn(
            `[absence-cron] PLATFORM DLQ retry skipped: ${String(dlqErr?.message || 'unknown').slice(0, 120)}`
          );
        }
      }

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
    const configuredWindowMs = Math.max(
      3000,
      Number(process.env.VERCEL_FUNCTION_MAX_DURATION_MS || 9000) || 9000
    );
    const result = await processCompanyAbsences({
      companyId: caller.companyId,
      targetDate,
      executedBy: caller.employeeId,
      actorRole: caller.role,
      ipAddress: getClientIp(req),
      maxExecutionMs: Math.max(3000, configuredWindowMs - 2000),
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
