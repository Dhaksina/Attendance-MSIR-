import type { VercelRequest, VercelResponse } from '@vercel/node';
import { DocumentReference, FieldPath, Firestore, Transaction } from 'firebase-admin/firestore';
import type {
  AttendanceMigrationStateDoc,
  AttendancePolicyVersionConfig,
  AttendanceShiftDefinition,
  EmployeeShiftAssignmentDoc,
} from '../../src/types/index.js';
import {
  addCalendarDaysIso,
  computeShiftWindowUtcMs,
  parseHhMmToMinutes,
} from '../../src/utils/attendanceStatusEngine.js';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  getCompanyNowParts,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import {
  MAX_SHIFTS_PER_EMPLOYEE_PER_DAY,
  isValidIsoCalendarDate,
  loadEffectiveAttendancePolicyVersionInTx,
  validateEffectivePolicyTimezone,
} from './_attendanceFoundation.js';

export const MAX_NON_EXPIRED_ASSIGNMENTS_PER_EMPLOYEE = 10;
export const MAX_OVERLAP_CHECK_DATES = 64;
export const MAX_HISTORICAL_ASSIGNMENT_SCAN = 200;
export const BACKFILL_EMPLOYEE_BATCH_SIZE = 20;

export function readShiftAssignmentRevision(empData: Record<string, any> | undefined | null): number {
  const v = empData?.shiftAssignmentRevision;
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;
}

export async function mutateShiftAssignmentsInTx<T>(
  tx: Transaction,
  employeeRef: DocumentReference,
  fn: (empSnap: FirebaseFirestore.DocumentSnapshot, currentRev: number) => Promise<{
    result: T;
    incrementRevision?: boolean;
  }>
): Promise<T> {
  const companyDocRef = employeeRef.parent.parent;
  const metaRef = companyDocRef ? companyDocRef.collection('settings').doc('shift_assignments_meta') : null;
  const [empSnap, metaSnap] = await Promise.all([
    tx.get(employeeRef),
    metaRef ? tx.get(metaRef) : Promise.resolve(null),
  ]);
  if (!empSnap.exists) {
    const err: any = new Error('Employee profile not found.');
    err.statusCode = 404;
    throw err;
  }
  const empData = empSnap.data() || {};
  const currentRev = readShiftAssignmentRevision(empData);
  const currentMetaRev =
    metaSnap && metaSnap.exists && typeof metaSnap.data()?.revision === 'number'
      ? Number(metaSnap.data()!.revision)
      : 0;
  const { result, incrementRevision = true } = await fn(empSnap, currentRev);
  const nowIso = new Date().toISOString();
  if (incrementRevision) {
    tx.update(employeeRef, {
      shiftAssignmentRevision: currentRev + 1,
      updatedAt: nowIso,
    });
    if (metaRef) {
      tx.set(
        metaRef,
        {
          revision: currentMetaRev + 1,
          updatedAt: nowIso,
        },
        { merge: true }
      );
    }
  } else if (typeof empData.shiftAssignmentRevision !== 'number') {
    tx.update(employeeRef, {
      shiftAssignmentRevision: 0,
      updatedAt: nowIso,
    });
  }
  return result;
}

function getTimeZoneOffsetMinutes(epochMs: number, timeZone: string): number {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const map: Record<string, string> = {};
  for (const p of fmt.formatToParts(new Date(epochMs))) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = Number(map.hour) === 24 ? 0 : Number(map.hour);
  const localAsUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    hour,
    Number(map.minute),
    0,
    0
  );
  return Math.round((localAsUtc - epochMs) / 60_000);
}

function scanDstTransitionDates(startDate: string, endDate: string, timeZone: string): string[] {
  if (!startDate || !endDate || startDate > endDate) return [];
  const transitions: string[] = [];
  let cursor = startDate;
  let prevOffset: number | null = null;
  let guard = 0;
  while (cursor <= endDate && guard < 740) {
    const [y, m, d] = cursor.split('-').map(Number);
    const noonUtc = Date.UTC(y, m - 1, d, 12, 0, 0);
    const offset = getTimeZoneOffsetMinutes(noonUtc, timeZone);
    if (prevOffset !== null && offset !== prevOffset) {
      transitions.push(cursor);
    }
    prevOffset = offset;
    cursor = addCalendarDaysIso(cursor, 1);
    guard += 1;
  }
  return transitions;
}

function buildStaticBaselineIntervals(shift: AttendanceShiftDefinition): Array<[number, number]> {
  const s = parseHhMmToMinutes(shift.startTime) ?? 0;
  const e = parseHhMmToMinutes(shift.endTime) ?? 0;
  const isOvernight = Boolean(shift.isOvernight) || e <= s;
  const dur = isOvernight ? 1440 - s + e : e - s;
  // Project D-1 carryover, D, and D+1 onto a 48h timeline (minutes 0..2880)
  return [
    [s - 1440, s - 1440 + dur],
    [s, s + dur],
    [s + 1440, s + 1440 + dur],
  ];
}

export function validateShiftAssignmentOverlap(params: {
  candidate: { shiftId: string; effectiveFrom: string; effectiveTo: string | null };
  existingAssignments: EmployeeShiftAssignmentDoc[];
  shiftsById: Map<string, AttendanceShiftDefinition>;
  timeZone: string;
  maxShiftsPerDay: number;
}): void {
  const { candidate, existingAssignments, shiftsById, timeZone, maxShiftsPerDay } = params;
  const candShift = shiftsById.get(candidate.shiftId);
  if (!candShift) {
    const err: any = new Error(`Shift "${candidate.shiftId}" does not exist in active policy.`);
    err.statusCode = 400;
    throw err;
  }
  const candTo = candidate.effectiveTo || '9999-12-31';

  for (const existing of existingAssignments) {
    const exTo = existing.effectiveTo || '9999-12-31';
    const winStart = candidate.effectiveFrom > existing.effectiveFrom ? candidate.effectiveFrom : existing.effectiveFrom;
    const winEnd = candTo < exTo ? candTo : exTo;

    // Disjoint if more than 1 calendar day separates the two windows (accounting for overnight D-1/D+1)
    if (winEnd !== '9999-12-31' && addCalendarDaysIso(winEnd, 1) < winStart) {
      continue;
    }

    if (existing.shiftId === candidate.shiftId && winStart <= winEnd) {
      const err: any = new Error(
        `Duplicate shift "${candidate.shiftId}" assignment overlaps between ${winStart} and ${winEnd}.`
      );
      err.statusCode = 400;
      err.code = 'SHIFT_ASSIGNMENT_OVERLAP';
      throw err;
    }

    const exShift = shiftsById.get(existing.shiftId);
    if (!exShift) continue;

    // Phase A: Static 48h baseline check
    const candIntervals = buildStaticBaselineIntervals(candShift);
    const exIntervals = buildStaticBaselineIntervals(exShift);
    for (const [cs, ce] of candIntervals) {
      for (const [es, ee] of exIntervals) {
        if (Math.max(cs, es) < Math.min(ce, ee)) {
          const err: any = new Error(
            `Shift "${candidate.shiftId}" overlaps with "${existing.shiftId}" on baseline schedule.`
          );
          err.statusCode = 400;
          err.code = 'SHIFT_ASSIGNMENT_OVERLAP';
          throw err;
        }
      }
    }

    // Phase B: Boundary & 2-year DST lookahead (zero silent truncation)
    const checkDates = new Set<string>();
    const addWithNeighbors = (d: string) => {
      checkDates.add(addCalendarDaysIso(d, -1));
      checkDates.add(d);
      checkDates.add(addCalendarDaysIso(d, 1));
    };
    addWithNeighbors(winStart);
    if (winEnd !== '9999-12-31') {
      addWithNeighbors(winEnd);
    }
    // First month boundary inside window
    const [wy, wm] = winStart.split('-').map(Number);
    const nextMonthStart = new Date(Date.UTC(wy, wm, 1)).toISOString().slice(0, 10);
    if (nextMonthStart <= winEnd) {
      addWithNeighbors(nextMonthStart);
    }

    const dstCapEnd =
      winEnd === '9999-12-31'
        ? addCalendarDaysIso(winStart, 731)
        : winEnd < addCalendarDaysIso(winStart, 731)
          ? addCalendarDaysIso(winEnd, 1)
          : addCalendarDaysIso(winStart, 731);
    const dstTransitions = scanDstTransitionDates(addCalendarDaysIso(winStart, -1), dstCapEnd, timeZone);
    for (const td of dstTransitions) {
      addWithNeighbors(td);
    }

    if (checkDates.size > MAX_OVERLAP_CHECK_DATES) {
      const err: any = new Error(
        `Overlap check horizon exceeded (${checkDates.size} > ${MAX_OVERLAP_CHECK_DATES} check dates). Use shorter effective date ranges.`
      );
      err.statusCode = 400;
      err.code = 'OVERLAP_CHECK_HORIZON_EXCEEDED';
      throw err;
    }

    for (const checkDate of checkDates) {
      if (checkDate < addCalendarDaysIso(winStart, -1)) continue;
      if (winEnd !== '9999-12-31' && checkDate > addCalendarDaysIso(winEnd, 1)) continue;

      const cActive = checkDate >= candidate.effectiveFrom && checkDate <= candTo;
      const cPrevActive =
        addCalendarDaysIso(checkDate, -1) >= candidate.effectiveFrom &&
        addCalendarDaysIso(checkDate, -1) <= candTo;
      const eActive = checkDate >= existing.effectiveFrom && checkDate <= exTo;
      const ePrevActive =
        addCalendarDaysIso(checkDate, -1) >= existing.effectiveFrom &&
        addCalendarDaysIso(checkDate, -1) <= exTo;

      const cWins: Array<{ startUtcMs: number; endUtcMs: number }> = [];
      if (cActive) cWins.push(computeShiftWindowUtcMs(checkDate, candShift, timeZone));
      if (cPrevActive) {
        cWins.push(computeShiftWindowUtcMs(addCalendarDaysIso(checkDate, -1), candShift, timeZone));
      }

      const eWins: Array<{ startUtcMs: number; endUtcMs: number }> = [];
      if (eActive) eWins.push(computeShiftWindowUtcMs(checkDate, exShift, timeZone));
      if (ePrevActive) {
        eWins.push(computeShiftWindowUtcMs(addCalendarDaysIso(checkDate, -1), exShift, timeZone));
      }

      for (const cw of cWins) {
        for (const ew of eWins) {
          if (Math.max(cw.startUtcMs, ew.startUtcMs) < Math.min(cw.endUtcMs, ew.endUtcMs)) {
            const err: any = new Error(
              `Shift "${candidate.shiftId}" overlaps in UTC epoch time with "${existing.shiftId}" around ${checkDate}.`
            );
            err.statusCode = 400;
            err.code = 'SHIFT_ASSIGNMENT_OVERLAP';
            throw err;
          }
        }
      }
    }
  }

  // Enforce maxShiftsPerDay across active window endpoints
  const checkPoints = new Set<string>([candidate.effectiveFrom]);
  for (const ex of existingAssignments) {
    if (ex.effectiveFrom >= candidate.effectiveFrom && ex.effectiveFrom <= candTo) {
      checkPoints.add(ex.effectiveFrom);
    }
  }
  for (const pt of checkPoints) {
    const activeCount =
      1 +
      existingAssignments.filter(
        (ex) => ex.effectiveFrom <= pt && (ex.effectiveTo || '9999-12-31') >= pt
      ).length;
    if (activeCount > Math.min(MAX_SHIFTS_PER_EMPLOYEE_PER_DAY, maxShiftsPerDay)) {
      const err: any = new Error(
        `Employee exceeds maximum ${maxShiftsPerDay} shift(s) per day on ${pt}.`
      );
      err.statusCode = 400;
      err.code = 'ACTIVE_SHIFT_LIMIT_EXCEEDED';
      throw err;
    }
  }
}

export interface ResolvedEmployeeShiftForDate {
  shift: AttendanceShiftDefinition;
  assignmentId: string | null;
  startUtcMs: number;
  endUtcMs: number;
  durationMinutes: number;
  isOvernight: boolean;
}

export function resolveShiftsFromAssignments(params: {
  assignments: EmployeeShiftAssignmentDoc[];
  shiftDate: string;
  policyVersion: AttendancePolicyVersionConfig | null;
  legacySettings?: Record<string, any> | null;
  timeZone: string;
}): ResolvedEmployeeShiftForDate[] {
  const { assignments, shiftDate, policyVersion, legacySettings, timeZone } = params;
  const policyShifts: AttendanceShiftDefinition[] =
    policyVersion && Array.isArray(policyVersion.shifts) && policyVersion.shifts.length > 0
      ? policyVersion.shifts
      : [
          {
            shiftId: 'DEFAULT',
            code: 'DEFAULT',
            name: 'Default Shift',
            startTime: String(legacySettings?.shiftStart || '09:00'),
            endTime: String(legacySettings?.shiftEnd || '17:30'),
            isOvernight: Boolean(legacySettings?.isOvernight),
            maxShiftDurationMinutes: 960,
            gracePeriodMinutes: Number(legacySettings?.gracePeriodMinutes ?? 10),
            workingHourThresholds: legacySettings?.workingHourThresholds ?? {
              enabled: false,
              fullDayMinMinutes: 480,
              halfDayMinMinutes: 240,
            },
            breakPolicy: legacySettings?.breakPolicy ?? {
              mode: 'none',
              unpaidBreakMinutes: 0,
              minShiftMinutesForBreak: 0,
              maxBreaksPerShift: null,
              requireLocationOnBreak: false,
            },
            overtimePolicy: legacySettings?.overtimePolicy ?? {
              enabled: false,
              minOvertimeMinutes: 30,
              roundingMinutes: 15,
              maxDailyOvertimeMinutes: null,
              requiresApproval: true,
            },
          },
        ];

  const shiftsById = new Map(policyShifts.map((s) => [s.shiftId, s]));
  const activeAssignments = assignments
    .filter((a) => a.effectiveFrom <= shiftDate && (a.effectiveTo || '9999-12-31') >= shiftDate)
    .sort((a, b) => (a.slotOrder || 1) - (b.slotOrder || 1));

  const resolved: ResolvedEmployeeShiftForDate[] = [];
  if (activeAssignments.length > 0) {
    for (const a of activeAssignments) {
      const sh = shiftsById.get(a.shiftId);
      if (!sh) continue;
      const win = computeShiftWindowUtcMs(shiftDate, sh, timeZone);
      resolved.push({ shift: sh, assignmentId: a.assignmentId, ...win });
    }
  } else {
    const defId = policyVersion?.defaultShiftId || policyShifts[0].shiftId;
    const defShift = shiftsById.get(defId) || policyShifts[0];
    const win = computeShiftWindowUtcMs(shiftDate, defShift, timeZone);
    resolved.push({ shift: defShift, assignmentId: null, ...win });
  }

  // Runtime protection against tzdb/DST-induced overlaps
  for (let i = 0; i < resolved.length; i += 1) {
    for (let j = i + 1; j < resolved.length; j += 1) {
      if (
        Math.max(resolved[i].startUtcMs, resolved[j].startUtcMs) <
        Math.min(resolved[i].endUtcMs, resolved[j].endUtcMs)
      ) {
        const err: any = new Error(
          `Runtime shift overlap detected between "${resolved[i].shift.shiftId}" and "${resolved[j].shift.shiftId}" on ${shiftDate}.`
        );
        err.statusCode = 409;
        err.code = 'TZDB_SHIFT_OVERLAP_CONFLICT';
        throw err;
      }
    }
  }

  return resolved;
}

export async function loadEmployeeShiftsForDateInTx(
  tx: Transaction,
  db: Firestore,
  companyId: string,
  employeeId: string,
  shiftDate: string,
  policyVersion: AttendancePolicyVersionConfig | null,
  legacySettings: Record<string, any> | null,
  timeZone: string
): Promise<ResolvedEmployeeShiftForDate[]> {
  const assignSnap = await tx.get(
    db
      .collection(`companies/${companyId}/employees/${employeeId}/shift_assignments`)
      .where('effectiveToSortKey', '>=', shiftDate)
      .orderBy('effectiveToSortKey', 'asc')
      .limit(10)
  );
  const assignments = assignSnap.docs.map((d) => d.data() as EmployeeShiftAssignmentDoc);
  return resolveShiftsFromAssignments({
    assignments,
    shiftDate,
    policyVersion,
    legacySettings,
    timeZone,
  });
}

export async function runEffectiveToSortKeyBackfill(
  db: Firestore,
  companyId: string,
  actor: { employeeId: string; role: string; ipAddress?: string },
  options: { batchSize?: number } = {}
): Promise<AttendanceMigrationStateDoc & { hasMore: boolean }> {
  const batchSize = Math.min(50, Math.max(1, Math.round(options.batchSize ?? BACKFILL_EMPLOYEE_BATCH_SIZE)));
  const migrationRef = db.doc(`companies/${companyId}/settings/attendance_migration`);
  const lockOwner = `${actor.employeeId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const lockTtlMs = 60_000;

  const prevState = await db.runTransaction(async (tx) => {
    const migSnap = await tx.get(migrationRef);
    const existing = migSnap.exists ? (migSnap.data() as AttendanceMigrationStateDoc & { lockOwner?: string | null; lockExpiresAtMs?: number }) : null;
    if (existing?.shiftAssignmentBackfillCompleted === true) {
      return existing;
    }
    const nowMs = Date.now();
    if (existing?.lockOwner && typeof existing.lockExpiresAtMs === 'number' && existing.lockExpiresAtMs > nowMs) {
      const err: any = new Error('Shift assignment backfill is already running for this company. Retry shortly.');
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

  if (prevState?.shiftAssignmentBackfillCompleted === true) {
    return { ...prevState, hasMore: false };
  }

  try {

  let empQuery = db
    .collection(`companies/${companyId}/employees`)
    .orderBy(FieldPath.documentId())
    .limit(batchSize + 1);
  if (prevState?.lastEmployeeCursorId) {
    empQuery = empQuery.startAfter(prevState.lastEmployeeCursorId);
  }
  const empSnap = await empQuery.get();
  const hasMoreEmployees = empSnap.docs.length > batchSize;
  const pageDocs = hasMoreEmployees ? empSnap.docs.slice(0, batchSize) : empSnap.docs;

  let employeesProcessedDelta = 0;
  let assignmentsBackfilledDelta = 0;
  let lastCursorId = prevState?.lastEmployeeCursorId || null;

  for (const empDoc of pageDocs) {
    const empRef = empDoc.ref;
    const updatedCount = await db.runTransaction(async (tx) => {
      return mutateShiftAssignmentsInTx(tx, empRef, async () => {
        const assignSnap = await tx.get(empRef.collection('shift_assignments').limit(MAX_HISTORICAL_ASSIGNMENT_SCAN + 1));
        if (assignSnap.size > MAX_HISTORICAL_ASSIGNMENT_SCAN) {
          const err: any = new Error(
            `Employee ${empDoc.id} exceeds ${MAX_HISTORICAL_ASSIGNMENT_SCAN} shift assignments.`
          );
          err.statusCode = 409;
          throw err;
        }
        let changed = 0;
        for (const aDoc of assignSnap.docs) {
          const data = aDoc.data() as Partial<EmployeeShiftAssignmentDoc>;
          const expectedSortKey = data.effectiveTo ? String(data.effectiveTo) : '9999-12-31';
          if (data.effectiveToSortKey !== expectedSortKey) {
            tx.update(aDoc.ref, { effectiveToSortKey: expectedSortKey });
            changed += 1;
          }
        }
        return { result: changed, incrementRevision: changed > 0 };
      });
    });
    employeesProcessedDelta += 1;
    assignmentsBackfilledDelta += updatedCount;
    lastCursorId = empDoc.id;
  }

  let backfillCompleted = false;
  let verifiedAt: string | null = prevState?.verifiedAt || null;
  let nextVerifyCursorId: string | null = (prevState as any)?.verifyCursorId || null;

  if (!hasMoreEmployees) {
    // Bounded, resumable post-backfill verification scan
    const verifyBatchSize = Math.min(50, Math.max(batchSize, 25));
    let verifyQuery = db
      .collection(`companies/${companyId}/employees`)
      .orderBy(FieldPath.documentId())
      .select()
      .limit(verifyBatchSize + 1);
    if (nextVerifyCursorId) {
      verifyQuery = verifyQuery.startAfter(nextVerifyCursorId);
    }
    const verifySnap = await verifyQuery.get();
    const hasMoreVerify = verifySnap.docs.length > verifyBatchSize;
    const verifyPageDocs = hasMoreVerify
      ? verifySnap.docs.slice(0, verifyBatchSize)
      : verifySnap.docs;

    let missingFound = false;
    let lastVerifiedId = nextVerifyCursorId;
    for (const eDoc of verifyPageDocs) {
      const aSnap = await eDoc.ref
        .collection('shift_assignments')
        .limit(MAX_HISTORICAL_ASSIGNMENT_SCAN + 1)
        .get();
      if (aSnap.size > MAX_HISTORICAL_ASSIGNMENT_SCAN) {
        const err: any = new Error(
          `Employee ${eDoc.id} exceeds ${MAX_HISTORICAL_ASSIGNMENT_SCAN} shift assignments.`
        );
        err.statusCode = 409;
        throw err;
      }
      for (const aDoc of aSnap.docs) {
        const d = aDoc.data();
        const expected = d.effectiveTo ? String(d.effectiveTo) : '9999-12-31';
        if (d.effectiveToSortKey !== expected) {
          missingFound = true;
          break;
        }
      }
      if (missingFound) break;
      lastVerifiedId = eDoc.id;
    }

    if (missingFound) {
      lastCursorId = null;
      nextVerifyCursorId = null;
      backfillCompleted = false;
    } else if (hasMoreVerify) {
      nextVerifyCursorId = lastVerifiedId;
      backfillCompleted = false;
    } else {
      nextVerifyCursorId = null;
      backfillCompleted = true;
      verifiedAt = new Date().toISOString();
    }
  }

  const nowIso = new Date().toISOString();
  const nextState: AttendanceMigrationStateDoc & { verifyCursorId?: string | null } = {
    companyId,
    status: backfillCompleted ? 'Completed' : 'InProgress',
    lastEmployeeCursorId: lastCursorId,
    verifyCursorId: nextVerifyCursorId,
    employeesProcessed: (prevState?.employeesProcessed || 0) + employeesProcessedDelta,
    assignmentsBackfilled: (prevState?.assignmentsBackfilled || 0) + assignmentsBackfilledDelta,
    shiftAssignmentBackfillCompleted: backfillCompleted,
    ...(prevState?.msirMigrated !== undefined ? { msirMigrated: prevState.msirMigrated } : {}),
    ...(prevState?.msirSeededVersionId !== undefined ? { msirSeededVersionId: prevState.msirSeededVersionId } : {}),
    ...(prevState?.msirPreviousPointer !== undefined ? { msirPreviousPointer: prevState.msirPreviousPointer } : {}),
    verifiedAt,
    updatedAt: nowIso,
    updatedBy: actor.employeeId,
  };

  await migrationRef.set(
    {
      ...nextState,
      lockOwner: null,
      lockExpiresAtMs: 0,
    },
    { merge: true }
  );
  return { ...nextState, hasMore: !backfillCompleted };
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

export async function handleShiftAssignmentsRequest(req: VercelRequest, res: VercelResponse) {
  const db = getAdminDb();

  if (req.method === 'GET') {
    let caller;
    try {
      caller = await requireVerifiedCaller(req, ['admin', 'manager', 'employee']);
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 401, { error: err?.message || 'Unauthorized' });
    }
    const targetEmpId = String((req.query as Record<string, any>)?.employeeId || caller.employeeId)
      .trim()
      .toUpperCase();
    if (caller.role === 'employee' && targetEmpId !== caller.employeeId) {
      return sendJson(res, 403, { error: 'Employees may only view their own shift assignments.' });
    }
    if (caller.role === 'manager' && targetEmpId !== caller.employeeId) {
      const targetSnap = await db.doc(`companies/${caller.companyId}/employees/${targetEmpId}`).get();
      if (
        !targetSnap.exists ||
        String(targetSnap.data()?.managerEmployeeId || '').trim().toUpperCase() !==
          caller.employeeId.trim().toUpperCase()
      ) {
        return sendJson(res, 403, { error: 'Managers may only view assigned employees.' });
      }
    }
    const snap = await db
      .collection(`companies/${caller.companyId}/employees/${targetEmpId}/shift_assignments`)
      .orderBy('effectiveFrom', 'desc')
      .limit(100)
      .get();
    return sendJson(res, 200, {
      employeeId: targetEmpId,
      assignments: snap.docs.map((d) => d.data()),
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
    return sendJson(res, 403, { error: 'Cross-tenant shift assignment update denied.' });
  }

  const action = String(body.action || 'create').trim();
  const employeeId = String(body.employeeId || '').trim().toUpperCase();
  if (!employeeId) {
    return sendJson(res, 400, { error: 'employeeId is required.' });
  }

  const empRef = db.doc(`companies/${caller.companyId}/employees/${employeeId}`);
  const settingsRef = db.doc(`companies/${caller.companyId}/settings/attendance`);

  try {
    if (action === 'delete') {
      const assignmentId = String(body.assignmentId || '').trim();
      if (!assignmentId) return sendJson(res, 400, { error: 'assignmentId is required.' });

      await db.runTransaction(async (tx) => {
        return mutateShiftAssignmentsInTx(tx, empRef, async () => {
          const assignRef = empRef.collection('shift_assignments').doc(assignmentId);
          const snap = await tx.get(assignRef);
          if (!snap.exists) {
            const err: any = new Error('Shift assignment not found.');
            err.statusCode = 404;
            throw err;
          }
          tx.delete(assignRef);
          appendAuditLogInTx(tx, db, {
            companyId: caller.companyId,
            actorEmployeeId: caller.employeeId,
            actorRole: caller.role,
            action: 'SHIFT_ASSIGNMENT_DELETED',
            targetType: 'shift_assignment',
            targetId: `${employeeId}/${assignmentId}`,
            ipAddress: getClientIp(req),
            before: snap.data() || null,
            after: null,
          });
          return { result: true };
        });
      });
      return sendJson(res, 200, { deleted: true, assignmentId });
    }

    const shiftId = String(body.shiftId || '').trim();
    const effectiveFrom = String(body.effectiveFrom || '').trim();
    const effectiveTo = body.effectiveTo ? String(body.effectiveTo).trim() : null;
    const slotOrder = Number(body.slotOrder ?? 1);
    const assignmentId =
      action === 'update'
        ? String(body.assignmentId || '').trim()
        : String(body.assignmentId || `SA_${employeeId}_${shiftId}_${effectiveFrom}`).trim();

    if (!shiftId || !isValidIsoCalendarDate(effectiveFrom)) {
      return sendJson(res, 400, { error: 'Valid shiftId and effectiveFrom (YYYY-MM-DD) are required.' });
    }
    if (effectiveTo && (!isValidIsoCalendarDate(effectiveTo) || effectiveTo < effectiveFrom)) {
      return sendJson(res, 400, { error: 'effectiveTo must be a valid YYYY-MM-DD >= effectiveFrom.' });
    }
    if (!Number.isInteger(slotOrder) || slotOrder < 1 || slotOrder > MAX_SHIFTS_PER_EMPLOYEE_PER_DAY) {
      return sendJson(res, 400, { error: `slotOrder must be 1..${MAX_SHIFTS_PER_EMPLOYEE_PER_DAY}.` });
    }

    const saved = await db.runTransaction(async (tx) => {
      return mutateShiftAssignmentsInTx(tx, empRef, async () => {
        const effectiveToSortKey = effectiveTo || '9999-12-31';
        const MAX_FUTURE_VERSIONS_IN_TX = 50;
        const pointerRef = db.doc(`companies/${caller.companyId}/settings/attendance_policy`);
        const futureVersionsQuery = db
          .collection(`companies/${caller.companyId}/settings/attendance_policy/versions`)
          .where('effectiveFrom', '>', effectiveFrom)
          .where('effectiveFrom', '<=', effectiveToSortKey)
          .limit(MAX_FUTURE_VERSIONS_IN_TX + 1);

        const [policyVersion, settingsSnap, _pointerSnap, futureVersionsSnap] = await Promise.all([
          loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, effectiveFrom),
          tx.get(settingsRef),
          tx.get(pointerRef),
          tx.get(futureVersionsQuery),
        ]);
        void _pointerSnap;
        if (futureVersionsSnap.docs.length > MAX_FUTURE_VERSIONS_IN_TX) {
          const err: any = new Error(
            `More than ${MAX_FUTURE_VERSIONS_IN_TX} future attendance policy versions exist in [${effectiveFrom}, ${effectiveToSortKey}]. Specify a narrower effectiveTo date or review scheduled policy versions before retrying.`
          );
          err.statusCode = 409;
          err.code = 'TOO_MANY_FUTURE_POLICY_VERSIONS';
          throw err;
        }
        if (!policyVersion) {
          const err: any = new Error(`No effective attendance policy version found for ${effectiveFrom}.`);
          err.statusCode = 400;
          throw err;
        }
        const timeZone = validateEffectivePolicyTimezone(
          policyVersion,
          settingsSnap.exists ? settingsSnap.data() : null
        );
        const companyToday = getCompanyNowParts(timeZone).dateStr;
        const shiftsById = new Map(policyVersion.shifts.map((s) => [s.shiftId, s]));
        const maxShiftsPerDay = policyVersion.allowMultipleShiftsPerDay
          ? Math.min(MAX_SHIFTS_PER_EMPLOYEE_PER_DAY, policyVersion.maxShiftsPerEmployeePerDay || 1)
          : 1;

        const assignRef = empRef.collection('shift_assignments').doc(assignmentId);
        const [existingSnap, prevSnap] = await Promise.all([
          tx.get(
            empRef
              .collection('shift_assignments')
              .where('effectiveToSortKey', '>=', companyToday)
              .orderBy('effectiveToSortKey', 'asc')
              .limit(MAX_NON_EXPIRED_ASSIGNMENTS_PER_EMPLOYEE + 1)
          ),
          tx.get(assignRef),
        ]);
        const existingDocs = existingSnap.docs
          .map((d) => d.data() as EmployeeShiftAssignmentDoc)
          .filter((d) => d.assignmentId !== assignmentId);

        if (
          effectiveToSortKey >= companyToday &&
          existingDocs.length >= MAX_NON_EXPIRED_ASSIGNMENTS_PER_EMPLOYEE
        ) {
          const err: any = new Error(
            `Employee cannot have more than ${MAX_NON_EXPIRED_ASSIGNMENTS_PER_EMPLOYEE} active/future shift assignments.`
          );
          err.statusCode = 400;
          throw err;
        }

        validateShiftAssignmentOverlap({
          candidate: { shiftId, effectiveFrom, effectiveTo },
          existingAssignments: existingDocs,
          shiftsById,
          timeZone,
          maxShiftsPerDay,
        });

        for (const fvDoc of futureVersionsSnap.docs) {
          const fv = fvDoc.data() as AttendancePolicyVersionConfig;
          const fvShiftsById = new Map((fv.shifts || []).map((s) => [s.shiftId, s]));
          const fvMaxShifts = fv.allowMultipleShiftsPerDay
            ? Math.min(MAX_SHIFTS_PER_EMPLOYEE_PER_DAY, fv.maxShiftsPerEmployeePerDay || 1)
            : 1;
          validateShiftAssignmentOverlap({
            candidate: { shiftId, effectiveFrom, effectiveTo },
            existingAssignments: existingDocs,
            shiftsById: fvShiftsById,
            timeZone: fv.timezone || timeZone,
            maxShiftsPerDay: fvMaxShifts,
          });
        }

        if (action === 'create' && prevSnap.exists) {
          const err: any = new Error(`Shift assignment "${assignmentId}" already exists.`);
          err.statusCode = 409;
          throw err;
        }
        if (action === 'update' && !prevSnap.exists) {
          const err: any = new Error(`Shift assignment "${assignmentId}" not found.`);
          err.statusCode = 404;
          throw err;
        }

        const doc: EmployeeShiftAssignmentDoc = {
          assignmentId,
          companyId: caller.companyId,
          employeeId,
          shiftId,
          effectiveFrom,
          effectiveTo,
          effectiveToSortKey,
          slotOrder,
          createdAt: prevSnap.exists ? prevSnap.data()!.createdAt : new Date().toISOString(),
          createdBy: prevSnap.exists ? prevSnap.data()!.createdBy : caller.employeeId,
        };
        tx.set(assignRef, doc);

        appendAuditLogInTx(tx, db, {
          companyId: caller.companyId,
          actorEmployeeId: caller.employeeId,
          actorRole: caller.role,
          action: action === 'update' ? 'SHIFT_ASSIGNMENT_UPDATED' : 'SHIFT_ASSIGNMENT_CREATED',
          targetType: 'shift_assignment',
          targetId: `${employeeId}/${assignmentId}`,
          ipAddress: getClientIp(req),
          before: prevSnap.exists ? prevSnap.data()! : null,
          after: doc,
        });
        return { result: doc };
      });
    });

    return sendJson(res, 200, { assignment: saved });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Failed to process shift assignment.',
      ...(err?.code ? { code: err.code } : {}),
    });
  }
}
