import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldValue } from 'firebase-admin/firestore';
import {
  dispatchNotificationSafely,
  resolveApproverRecipients,
  resolveEmployeeRecipient,
} from '../_lib/notificationService';
import {
  appendAuditLogInTx,
  getAdminDb,
  getAdminStorageBucket,
  getClientIp,
  getCompanyNowParts,
  getIstNowParts,
  normalizeOptionalEmployeeId,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import { parseIsoDateParts } from '../claims/_shared.js';
import { isCompOffCreditEligibleForLeave } from '../../src/utils/compOffHelpers.js';
import { handleLeaveSchedulerRequest } from '../admin/_leaveCreditEngine.js';
import { handleLeaveSettlementRequest } from '../admin/_leaveSettlementEngine.js';
import { syncMultiShiftCanonicalRollupInTx } from '../attendance/_breakAndShiftEngine.js';
import { deleteTenantStorageObject } from '../_lib/storageQuota.js';
import {
  appendLeaveLedgerEntryInTx,
  loadEffectiveLeavePolicyInTx,
  resolvePolicyCategoryForLeave,
} from '../admin/_leaveFoundation.js';
import {
  calculateLeaveDaysAndDates,
  computeLeaveYearBounds,
  computeProbationDates,
  expandCalendarDatesBetween,
} from '../../src/utils/leavePolicyEngine.js';
import {
  loadEffectiveAttendancePolicyVersionInTx,
  validateEffectivePolicyTimezone,
} from '../admin/_attendanceFoundation.js';
import {
  MAX_HISTORICAL_ASSIGNMENT_SCAN,
  readShiftAssignmentRevision,
  resolveShiftsFromAssignments,
} from '../admin/_shiftAssignments.js';
import { handleReviewOvertime, handleSubmitOvertime } from './_overtimeWorkflow.js';
import { handleLeaveQueuesRequest } from './_leaveQueues.js';
import {
  computeBreakDeductionMinutes,
  computeOvertimeMinutes,
  isLeaveActiveOnDate,
  resolveDailyAttendanceStatus,
} from '../../src/utils/attendanceStatusEngine.js';

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DEFAULT_WEEKLY_OFFS = [0, 6];
const EMPTY_HOLIDAYS_SET = new Set<string>();

function parseClockToMinutes(timeStr: string): number | null {
  const m = (timeStr || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return null;
  let hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  const ampm = m[3].toUpperCase();
  if (hh === 12) hh = ampm === 'AM' ? 0 : 12;
  else if (ampm === 'PM') hh += 12;
  return hh * 60 + mm;
}

function resolveActiveLeaveDates(
  reqData: Record<string, any>,
  effectiveAttPolicy: any,
  leavePolicy: any
): string[] {
  if (Array.isArray(reqData.approvedDates) && reqData.approvedDates.length > 0) {
    return Array.from(new Set(reqData.approvedDates.map((d: any) => String(d).trim()).filter(Boolean))).sort();
  }
  const fromDate = String(reqData.fromDate || '').trim();
  const toDate = String(reqData.toDate || fromDate).trim();
  const ltLower = String(reqData.leaveType || '').toLowerCase();
  const isPerm = reqData.category === 'Permission' || ltLower.includes('permission');
  const isHalf = ltLower.includes('half day') || Number(reqData.days) === 0.5;
  const reversedSet = new Set(
    Array.isArray(reqData.reversedDates) ? reqData.reversedDates.map((d: any) => String(d).trim()) : []
  );
  const working = isPerm || isHalf ? (fromDate ? [fromDate] : []) : getWorkingDatesFromSettings(fromDate, toDate, effectiveAttPolicy);
  const calc = calculateLeaveDaysAndDates({
    fromDate,
    toDate,
    isHalfDay: isHalf,
    isPermission: isPerm,
    sandwichLeaveEnabled: Boolean(leavePolicy?.sandwichLeaveEnabled),
    workingDates: working.length > 0 ? working : expandCalendarDatesBetween(fromDate, toDate),
  });
  return calc.activeDates.filter((d) => !reversedSet.has(d));
}

async function assertL3CycleNotLockedInTx(
  tx: FirebaseFirestore.Transaction,
  db: FirebaseFirestore.Firestore,
  companyId: string,
  employeeId: string,
  categoryCode: string,
  requestedDates: string[],
  leaveYearKey?: string
): Promise<void> {
  if (!categoryCode || requestedDates.length === 0) return;
  const propsQuery = db
    .collection(`companies/${companyId}/leave_settlement_proposals`)
    .where('employeeId', '==', employeeId)
    .where('categoryCode', '==', categoryCode);
  const ledgerQuery = db
    .collection(`companies/${companyId}/leave_ledger`)
    .where('employeeId', '==', employeeId)
    .where('categoryCode', '==', categoryCode);

  const [propsSnap, ledgerSnap] = await Promise.all([tx.get(propsQuery), tx.get(ledgerQuery)]);

  for (const docSnap of propsSnap.docs) {
    const prop = docSnap.data() || {};
    const pStatus = String(prop.status || '');
    if (pStatus !== 'Approved' && pStatus !== 'Pending_Admin' && pStatus !== 'Postponed_PendingLeave') {
      continue;
    }
    const pStart = String(prop.periodStart || '');
    const pEnd = String(prop.periodEnd || '');
    if (pStart && pEnd && requestedDates.some((d) => d >= pStart && d <= pEnd)) {
      const err: any = new Error(
        `Cannot reverse approved leave: L3 allocation/settlement period ${prop.periodKey || docSnap.id} is "${pStatus}".`
      );
      err.statusCode = 409;
      throw err;
    }
  }

  const minReqDate = requestedDates[0];
  const l3LockTypes = new Set(['CARRY_FORWARD_OUT', 'EXPIRY', 'APPROVED_SETTLEMENT']);
  const reversedPeriodKeys = new Set<string>();
  for (const d of ledgerSnap.docs) {
    const txData = d.data() || {};
    if (txData.txType === 'SETTLEMENT_REVERSAL' && txData.periodKey) {
      reversedPeriodKeys.add(String(txData.periodKey));
    }
  }
  for (const d of ledgerSnap.docs) {
    const txData = d.data() || {};
    if (!l3LockTypes.has(String(txData.txType || ''))) continue;
    const pKey = String(txData.periodKey || '');
    if (pKey && reversedPeriodKeys.has(pKey)) continue;
    const sameYear = !leaveYearKey || String(txData.leaveYearKey || '') === String(leaveYearKey);
    const createdDate = String(txData.createdAt || '').slice(0, 10);
    if (sameYear && (!createdDate || createdDate >= minReqDate)) {
      const err: any = new Error(
        `Cannot reverse approved leave: L3 ${txData.txType} has already been finalized for ${pKey || leaveYearKey}.`
      );
      err.statusCode = 409;
      throw err;
    }
  }
}

function getWeekdayNameFromIso(isoDate: string): string {
  const parts = parseIsoDateParts(isoDate);
  if (!parts) return 'Day';
  const dow = new Date(Date.UTC(parts.year, parts.month0, parts.day)).getUTCDay();
  return WEEKDAY_NAMES[dow] || 'Day';
}

function getWorkingDatesFromSettings(
  fromStr: string,
  toStr: string,
  attSettings?: Record<string, any> | null
): string[] {
  const fromParts = parseIsoDateParts(fromStr);
  const toParts = parseIsoDateParts(toStr);
  if (!fromParts || !toParts) return [];
  let cursor = Date.UTC(fromParts.year, fromParts.month0, fromParts.day);
  const end = Date.UTC(toParts.year, toParts.month0, toParts.day);
  if (cursor > end) return [];

  const holidaySet = Array.isArray(attSettings?.holidays)
    ? new Set(
      attSettings!.holidays
        .map((h: any) => (typeof h === 'string' ? h.trim() : String(h?.date || '').trim()))
        .filter(Boolean)
    )
    : EMPTY_HOLIDAYS_SET;

  const weeklyOffSet = Array.isArray(attSettings?.weeklyOffDays)
    ? new Set(attSettings!.weeklyOffDays.filter((n: any) => Number.isInteger(n) && n >= 0 && n <= 6))
    : new Set(DEFAULT_WEEKLY_OFFS);

  const out: string[] = [];
  let steps = 0;
  while (cursor <= end && steps < 366) {
    const d = new Date(cursor);
    const iso = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
      d.getUTCDate()
    ).padStart(2, '0')}`;
    const dow = d.getUTCDay();
    if (!weeklyOffSet.has(dow) && !holidaySet.has(iso)) {
      out.push(iso);
    }
    cursor += 86_400_000;
    steps += 1;
  }
  return out;
}

function isWorkedAttendanceDoc(att: Record<string, any>): boolean {
  const st = String(att.status || '').trim();
  if (st === 'Absent' || st === 'Leave' || st === 'Holiday' || st === 'Weekend') return false;
  return Boolean(att.checkIn) || st === 'Present' || st === 'Late' || st === 'Half Day' || st === 'Half Day Leave';
}

const MAX_LEAVE_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const ALLOWED_LEAVE_ATTACHMENT_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
]);
const ALLOWED_LEAVE_ATTACHMENT_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.pdf']);

function validateLeaveAttachmentMetadata(
  companyId: string,
  employeeId: string,
  body: Record<string, any>
): {
  attachmentName?: string;
  attachmentPath?: string;
  attachmentContentType?: string;
  attachmentSizeBytes?: number;
} {
  const attachmentName = body.attachmentName ? String(body.attachmentName).trim().slice(0, 160) : undefined;
  const attachmentPath = body.attachmentPath ? String(body.attachmentPath).trim() : undefined;
  const attachmentContentType = body.attachmentContentType
    ? String(body.attachmentContentType).trim().toLowerCase()
    : undefined;
  const rawSize = body.attachmentSizeBytes;
  const attachmentSizeBytes =
    rawSize !== undefined && rawSize !== null && rawSize !== '' ? Number(rawSize) : undefined;

  if (!attachmentPath) {
    return attachmentName ? { attachmentName } : {};
  }

  const expectedPrefix = `companies/${companyId}/leaves/${employeeId}/`;
  if (attachmentPath.includes('..') || !attachmentPath.startsWith(expectedPrefix)) {
    const err: any = new Error('Forbidden: invalid or unauthorized leave attachment path.');
    err.statusCode = 403;
    throw err;
  }
  const rest = attachmentPath.slice(expectedPrefix.length);
  const segments = rest.split('/').filter(Boolean);
  if (segments.length < 2) {
    const err: any = new Error('Invalid leave attachment path format.');
    err.statusCode = 400;
    throw err;
  }

  if (!attachmentName || !attachmentContentType || attachmentSizeBytes === undefined) {
    const err: any = new Error(
      'attachmentName, attachmentContentType, and attachmentSizeBytes are required when attachmentPath is provided.'
    );
    err.statusCode = 400;
    throw err;
  }
  const dotIdx = attachmentName.lastIndexOf('.');
  const ext = dotIdx >= 0 ? attachmentName.slice(dotIdx).toLowerCase() : '';
  if (
    !ALLOWED_LEAVE_ATTACHMENT_MIME_TYPES.has(attachmentContentType) ||
    !ALLOWED_LEAVE_ATTACHMENT_EXTS.has(ext)
  ) {
    const err: any = new Error('Unsupported leave attachment file type. Allowed: PNG, JPG, WebP, PDF.');
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isFinite(attachmentSizeBytes) || attachmentSizeBytes <= 0 || attachmentSizeBytes > MAX_LEAVE_ATTACHMENT_BYTES) {
    const err: any = new Error('Leave attachment size must be between 1 byte and 5 MB.');
    err.statusCode = 400;
    throw err;
  }

  return {
    attachmentName,
    attachmentPath,
    attachmentContentType,
    attachmentSizeBytes: Math.round(attachmentSizeBytes),
  };
}

function isApprovedFullLeaveDoc(l: Record<string, any>): boolean {
  if (l.status !== 'Approved') return false;
  const ltLower = String(l.leaveType || '').toLowerCase();
  const isPerm = l.category === 'Permission' || ltLower.includes('permission');
  const isHalf = ltLower.includes('half day') || Number(l.days) === 0.5;
  return !isPerm && !isHalf;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const op = String((req.query as Record<string, any>)?.op || (req.body as Record<string, any>)?.op || '').trim();
  const bodyPre = (req.body || {}) as Record<string, any>;
  const preAction = String(bodyPre.action || '').trim();
  if (op === 'leave-scheduler' || preAction === 'run_leave_credits' || preAction === 'get_leave_credit_runs') {
    return handleLeaveSchedulerRequest(req, res);
  }
  if (op === 'leave-settlement') {
    return handleLeaveSettlementRequest(req, res);
  }
  if (op === 'leave-queues') {
    return handleLeaveQueuesRequest(req, res);
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  const body = (req.body || {}) as Record<string, any>;
  const reqAction = String(body.action || '').trim();
  if (reqAction === 'submit_overtime') {
    return handleSubmitOvertime(req, res);
  }
  if (reqAction === 'review_overtime' || body.entity === 'overtime') {
    return handleReviewOvertime(req, res);
  }
  const db = getAdminDb();
  const ist = getIstNowParts();

  // ------------------------------------------------------------------
  // D5 & H-09: VERIFIED EMPLOYEE REQUEST SUBMISSION / CANCELLATION ROUTES
  // ------------------------------------------------------------------
  if (
    reqAction === 'submit_leave' ||
    reqAction === 'cancel_leave' ||
    reqAction === 'submit_regularization' ||
    reqAction === 'request_leave_cancellation'
  ) {
    let caller;
    try {
      caller = await requireVerifiedCaller(req);
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 401, { error: err?.message || 'Unauthorized' });
    }

    if (caller.role === 'admin') {
      return sendJson(res, 403, {
        error: 'Self-transaction restricted: Company Administrators cannot submit self leave or regularization requests.',
      });
    }
    if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
      return sendJson(res, 403, { error: 'Forbidden: cross-company request denied.' });
    }
    if (body.employeeId && String(body.employeeId).trim().toUpperCase() !== caller.employeeId.toUpperCase()) {
      return sendJson(res, 403, { error: 'Forbidden: cannot submit requests for another employee.' });
    }

    if (reqAction === 'cancel_leave') {
      const requestId = String(body.requestId || '').trim();
      if (!requestId) {
        return sendJson(res, 400, { error: 'requestId is required.' });
      }
      const reqRef = db.doc(`companies/${caller.companyId}/leave_requests/${requestId}`);
      try {
        let cancelledAttachmentPath = '';
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(reqRef);
          if (!snap.exists) {
            const err: any = new Error('Leave request not found.');
            err.statusCode = 404;
            throw err;
          }
          const data = snap.data()!;
          if (String(data.employeeId || '').trim().toUpperCase() !== caller.employeeId.toUpperCase()) {
            const err: any = new Error('Forbidden: you can cancel only your own leave requests.');
            err.statusCode = 403;
            throw err;
          }
          if (data.status !== 'Pending') {
            const err: any = new Error(`Cannot cancel a request in "${data.status}" status.`);
            err.statusCode = 409;
            throw err;
          }
          cancelledAttachmentPath = typeof data.attachmentPath === 'string' ? data.attachmentPath.trim() : '';

          if (data.isPaid !== false && data.categoryCode && data.policyVersionId && data.leaveYearKey) {
            const cancelPolicy = await loadEffectiveLeavePolicyInTx(
              tx,
              db,
              caller.companyId,
              String(data.fromDate || '')
            );
            const catObj = cancelPolicy
              ? resolvePolicyCategoryForLeave(cancelPolicy, {
                categoryCode: String(data.categoryCode),
                leaveType: String(data.leaveType || ''),
              })
              : null;
            const shouldReleasePaidReservation =
              data.isPaid === true || !catObj || catObj.isPaid !== false;
            if (shouldReleasePaidReservation) {
              const cancelDays = Math.max(0.5, Number(data.days || 1));
              const nowIso = new Date().toISOString();
              await appendLeaveLedgerEntryInTx(tx, db, {
                companyId: caller.companyId,
                entry: {
                  id: `LCAN_${requestId}`,
                  companyId: caller.companyId,
                  employeeId: caller.employeeId,
                  categoryCode: String(data.categoryCode),
                  leaveYearKey: String(data.leaveYearKey),
                  periodKey: String(data.fromDate || '').slice(0, 7),
                  txType: 'LEAVE_REVERSAL',
                  daysDelta: 0,
                  reservedDelta: -cancelDays,
                  policyVersionId: String(data.policyVersionId),
                  referenceId: requestId,
                  reason: 'Pending leave cancelled by employee',
                  createdAt: nowIso,
                  actorId: caller.employeeId,
                },
                categoryName: catObj?.name || String(data.categoryCode),
                annualEntitlement: Number(catObj?.annualEntitlement || 0),
              });
            }
          }

          tx.delete(reqRef);
          appendAuditLogInTx(tx, db, {
            companyId: caller.companyId,
            actorEmployeeId: caller.employeeId,
            actorRole: caller.role,
            action: 'LEAVE_REQUEST_CANCELLED',
            targetType: 'leave_request',
            targetId: requestId,
            ipAddress: getClientIp(req),
            before: { status: data.status, fromDate: data.fromDate, toDate: data.toDate, days: data.days },
            after: null,
          });
        });

        if (
          cancelledAttachmentPath &&
          cancelledAttachmentPath.startsWith(`companies/${caller.companyId}/leaves/${caller.employeeId}/`)
        ) {
          await deleteTenantStorageObject({
            db,
            companyId: caller.companyId,
            storagePath: cancelledAttachmentPath,
            actorId: caller.employeeId,
            actorRole: caller.role,
            ipAddress: getClientIp(req),
          }).catch(() => { });
        }

        return sendJson(res, 200, { success: true, requestId });
      } catch (err: any) {
        return sendJson(res, err?.statusCode || 500, { error: err?.message || 'Cancel failed.' });
      }
    }

    if (reqAction === 'request_leave_cancellation') {
      const requestId = String(body.requestId || '').trim();
      const reason = String(body.reason || '').trim().slice(0, 600);
      const rawSelectedDates = Array.isArray(body.selectedDates)
        ? body.selectedDates
        : Array.isArray(body.cancelDates)
          ? body.cancelDates
          : null;
      const rawCancelDays =
        body.cancelDays !== undefined && body.cancelDays !== null && body.cancelDays !== ''
          ? Number(body.cancelDays)
          : undefined;
      const rawMode = body.mode ? String(body.mode).trim() : undefined;

      if (!requestId) {
        return sendJson(res, 400, { error: 'requestId is required.' });
      }
      if (reason.length < 2) {
        return sendJson(res, 400, { error: 'Please provide a reason for requesting leave cancellation.' });
      }

      const reqRef = db.doc(`companies/${caller.companyId}/leave_requests/${requestId}`);
      const empRef = db.doc(`companies/${caller.companyId}/employees/${caller.employeeId}`);
      try {
        const result = await db.runTransaction(async (tx) => {
          const [snap, empSnap] = await Promise.all([tx.get(reqRef), tx.get(empRef)]);
          if (!snap.exists) {
            const err: any = new Error('Leave request not found.');
            err.statusCode = 404;
            throw err;
          }
          const data = snap.data()!;
          if (String(data.employeeId || '').trim().toUpperCase() !== caller.employeeId.toUpperCase()) {
            const err: any = new Error('Forbidden: you can request cancellation only for your own leave requests.');
            err.statusCode = 403;
            throw err;
          }
          if (data.status !== 'Approved') {
            const err: any = new Error(`Cannot request cancellation for a leave in "${data.status}" status.`);
            err.statusCode = 409;
            throw err;
          }
          if (data.cancellationStatus === 'Pending') {
            const err: any = new Error('A cancellation request is already pending for this leave.');
            err.statusCode = 409;
            throw err;
          }

          const [attPolicyVersion, leavePolicy] = await Promise.all([
            loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, String(data.fromDate || '')),
            loadEffectiveLeavePolicyInTx(tx, db, caller.companyId, String(data.fromDate || '')),
          ]);
          const effectiveAttPolicy = attPolicyVersion || {};
          const activeDates = resolveActiveLeaveDates(data, effectiveAttPolicy, leavePolicy);
          const activeDays = Math.max(0.25, Number(data.days || 1));
          const ltLower = String(data.leaveType || '').toLowerCase();
          const isPermission = data.category === 'Permission' || ltLower.includes('permission');
          const isCompOff = ltLower.includes('comp');
          const isUnpaid = data.isPaid === false || ltLower.includes('unpaid') || ltLower.includes('lop');
          const isSpecial = ltLower.includes('maternity') || ltLower.includes('paternity');

          let requestedDates: string[] = [];
          let requestedDays = activeDays;
          let resolvedMode: 'full' | 'half_day' | 'partial' = 'full';

          if (rawSelectedDates !== null) {
            if (!Array.isArray(rawSelectedDates) || rawSelectedDates.length === 0) {
              const err: any = new Error('selectedDates must be a non-empty array of YYYY-MM-DD dates.');
              err.statusCode = 400;
              throw err;
            }
            const uniqueDates = Array.from(new Set(rawSelectedDates.map((d: any) => String(d).trim()))).sort();
            const activeSet = new Set(activeDates);
            for (const sd of uniqueDates) {
              if (!parseIsoDateParts(sd) || !activeSet.has(sd)) {
                const err: any = new Error(`Selected date "${sd}" is not an active approved date on this leave.`);
                err.statusCode = 400;
                throw err;
              }
            }
            requestedDates = uniqueDates;
            if (rawMode === 'half_day' || rawCancelDays === 0.5) {
              if (uniqueDates.length !== 1 || (activeDays !== 0.5 && activeDays !== 1)) {
                const err: any = new Error('Half-day cancellation is only valid for a single 0.5-day or 1-day approved leave.');
                err.statusCode = 400;
                throw err;
              }
              requestedDays = 0.5;
              resolvedMode = activeDays === 0.5 ? 'full' : 'half_day';
            } else if (uniqueDates.length === activeDates.length) {
              requestedDays = activeDays;
              resolvedMode = 'full';
            } else {
              requestedDays = uniqueDates.length;
              resolvedMode = 'partial';
            }
          } else if (rawMode === 'half_day' || rawCancelDays === 0.5) {
            if (activeDays !== 0.5 && activeDays !== 1) {
              const err: any = new Error('Half-day cancellation is only valid for a 0.5-day or single-day approved leave.');
              err.statusCode = 400;
              throw err;
            }
            requestedDates = [...activeDates];
            requestedDays = 0.5;
            resolvedMode = activeDays === 0.5 ? 'full' : 'half_day';
          } else if (rawCancelDays !== undefined && rawCancelDays !== activeDays) {
            const err: any = new Error('Partial cancellation requires selectedDates specifying the exact dates to cancel.');
            err.statusCode = 400;
            throw err;
          } else {
            requestedDates = [...activeDates];
            requestedDays = activeDays;
            resolvedMode = 'full';
          }

          if (requestedDays <= 0 || requestedDays > activeDays) {
            const err: any = new Error('Requested cancellation days exceed remaining approved leave days.');
            err.statusCode = 400;
            throw err;
          }
          if ((isCompOff || isPermission) && requestedDays < activeDays) {
            const err: any = new Error(
              `${isCompOff ? 'Compensatory Off' : 'Permission'} cancellation must be for the full approved request.`
            );
            err.statusCode = 400;
            throw err;
          }

          const origDays = Number(data.originalDays || data.days || activeDays);
          const alreadyReversed = Number(data.reversedDays || 0);
          if (alreadyReversed + requestedDays > origDays + 1e-6) {
            const err: any = new Error('Total reversed days cannot exceed original approved leave days.');
            err.statusCode = 409;
            throw err;
          }

          if (!isPermission && !isCompOff && !isUnpaid && !isSpecial) {
            const resolvedReqCat = leavePolicy
              ? resolvePolicyCategoryForLeave(leavePolicy, {
                categoryCode: data.categoryCode ? String(data.categoryCode) : undefined,
                leaveType: String(data.leaveType || ''),
              })
              : null;
            const l3CatCode = String(data.categoryCode || resolvedReqCat?.code || '').trim().toUpperCase();
            if (l3CatCode && data.isPaid !== false && (data.isPaid === true || !resolvedReqCat || resolvedReqCat.isPaid)) {
              const l3LeaveYearKey = data.leaveYearKey
                ? String(data.leaveYearKey)
                : leavePolicy
                  ? computeLeaveYearBounds(
                    leavePolicy.leaveYearType,
                    leavePolicy.leaveYearStartMonth,
                    leavePolicy.leaveYearStartDay,
                    requestedDates[0] || String(data.fromDate || '')
                  ).leaveYearKey
                  : undefined;
              await assertL3CycleNotLockedInTx(
                tx,
                db,
                caller.companyId,
                caller.employeeId,
                l3CatCode,
                requestedDates,
                l3LeaveYearKey
              );
            }
          }

          const seq = (Array.isArray(data.reversalHistory) ? data.reversalHistory.length : 0) + 1;
          const nowIso = new Date().toISOString();
          const cancellationRequest = {
            id: `LCANREQ_${requestId}_${seq}`,
            seq,
            mode: resolvedMode,
            requestedDates,
            requestedDays,
            reason,
            requestedBy: caller.employeeId,
            requestedAt: nowIso,
            status: 'Pending' as const,
          };

          tx.update(reqRef, {
            cancellationStatus: 'Pending',
            cancellationRequest,
          });
          appendAuditLogInTx(tx, db, {
            companyId: caller.companyId,
            actorEmployeeId: caller.employeeId,
            actorRole: caller.role,
            action: 'LEAVE_CANCELLATION_REQUESTED',
            targetType: 'leave_request',
            targetId: requestId,
            ipAddress: getClientIp(req),
            before: { status: data.status, days: data.days, cancellationStatus: data.cancellationStatus || null },
            after: { status: data.status, cancellationStatus: 'Pending', cancellationRequest },
          });

          const empData = empSnap.exists ? empSnap.data() || {} : {};
          return {
            request: { ...data, id: requestId, cancellationStatus: 'Pending', cancellationRequest },
            managerEmployeeIdHint: normalizeOptionalEmployeeId(data.managerEmployeeId || empData.managerEmployeeId),
            employeeName: String(data.employeeName || empData.name || caller.employeeId),
          };
        });

        try {
          const approvers = await resolveApproverRecipients(db, caller.companyId, caller.employeeId, {
            managerEmployeeIdHint: result.managerEmployeeIdHint || null,
          });
          await dispatchNotificationSafely(
            {
              eventType: 'LEAVE_CANCELLATION_REQUESTED',
              companyId: caller.companyId,
              category: 'leave',
              title: 'Leave Cancellation Requested',
              message: `${result.employeeName} requested cancellation of approved leave (${requestId}).`,
              entityType: 'leave_request',
              entityId: requestId,
              actionUrl: approvers.some((r) => r.role === 'manager') ? '/manager-approvals' : '/admin-approvals',
              idempotencyKey: `leave_cancel_req:${caller.companyId}:${requestId}:${result.request.cancellationRequest.seq}`,
            },
            approvers,
            { db, excludeUid: caller.uid }
          );
        } catch (notifErr: any) {
          console.warn(`[notification] leave cancellation request skipped: ${String(notifErr?.message || '').slice(0, 120)}`);
        }

        return sendJson(res, 200, { success: true, request: result.request });
      } catch (err: any) {
        return sendJson(res, err?.statusCode || 500, { error: err?.message || 'Cancellation request failed.' });
      }
    }

    if (reqAction === 'submit_leave') {
      const category = body.category === 'Permission' ? 'Permission' : 'Leave';
      const leaveType = String(body.leaveType || '').trim();
      const fromDate = String(body.fromDate || '').trim();
      const toDate = String(body.toDate || fromDate).trim();
      const reason = String(body.reason || '').trim().slice(0, 600);
      const permissionTime = body.permissionTime ? String(body.permissionTime).trim().slice(0, 60) : undefined;
      let validatedAttachment: ReturnType<typeof validateLeaveAttachmentMetadata>;
      try {
        validatedAttachment = validateLeaveAttachmentMetadata(caller.companyId, caller.employeeId, body);
      } catch (attErr: any) {
        return sendJson(res, attErr?.statusCode || 400, {
          error: attErr?.message || 'Invalid leave attachment.',
        });
      }

      if (validatedAttachment.attachmentPath) {
        try {
          const file = getAdminStorageBucket().file(validatedAttachment.attachmentPath);
          const [exists] = await file.exists();
          if (!exists) {
            return sendJson(res, 400, {
              error: 'Uploaded leave attachment file was not found in Storage. Please re-upload and try again.',
            });
          }
          const [meta] = await file.getMetadata();
          const actualSize = Number(meta?.size || 0);
          if (!Number.isFinite(actualSize) || actualSize <= 0 || actualSize > MAX_LEAVE_ATTACHMENT_BYTES) {
            return sendJson(res, 400, {
              error: 'Leave attachment size in Storage is invalid or exceeds 5 MB.',
            });
          }
          const actualMime = String(meta?.contentType || '').trim().toLowerCase();
          if (actualMime && !ALLOWED_LEAVE_ATTACHMENT_MIME_TYPES.has(actualMime)) {
            return sendJson(res, 400, {
              error: 'Unsupported leave attachment file type in Storage. Allowed: PNG, JPG, WebP, PDF.',
            });
          }
          validatedAttachment.attachmentSizeBytes = Math.round(actualSize);
          if (actualMime) {
            validatedAttachment.attachmentContentType = actualMime;
          }
        } catch (storageErr: any) {
          return sendJson(res, storageErr?.statusCode || 500, {
            error: storageErr?.message || 'Unable to verify uploaded leave attachment in Storage.',
          });
        }
      }

      if (!leaveType || !parseIsoDateParts(fromDate) || !parseIsoDateParts(toDate)) {
        return sendJson(res, 400, { error: 'Valid leaveType, fromDate, and toDate (YYYY-MM-DD) are required.' });
      }
      if (toDate < fromDate) {
        return sendJson(res, 400, { error: 'End date cannot be earlier than start date.' });
      }
      if (reason.length < 2) {
        return sendJson(res, 400, { error: 'Please provide a reason for your leave request.' });
      }

      const ltLower = leaveType.toLowerCase();
      const isPermission = category === 'Permission' || ltLower.includes('permission');
      const isHalfDay = ltLower.includes('half day') || Number(body.days) === 0.5;
      const isCompOff = ltLower.includes('comp');
      const isUnpaid = ltLower.includes('unpaid') || ltLower.includes('lop');
      const isSpecial = ltLower.includes('maternity') || ltLower.includes('paternity');

      const requestId = `LR-${Date.now()}-${crypto.randomInt(100, 999)}`;
      const empRef = db.doc(`companies/${caller.companyId}/employees/${caller.employeeId}`);
      const reqRef = db.doc(`companies/${caller.companyId}/leave_requests/${requestId}`);
      const balRef = db.doc(`companies/${caller.companyId}/leave_balances/${caller.employeeId}`);
      const attSettingsRef = db.doc(`companies/${caller.companyId}/settings/attendance`);

      try {
        const created = await db.runTransaction(async (tx) => {
          const [
            empSnap,
            attSettingsSnap,
            attPolicyVersion,
            leavePolicy,
            balSnap,
            existingLeavesSnap,
            compOffSnap,
            attSnap,
            regsSnap,
          ] = await Promise.all([
            tx.get(empRef),
            tx.get(attSettingsRef),
            loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, fromDate),
            loadEffectiveLeavePolicyInTx(tx, db, caller.companyId, fromDate),
            tx.get(balRef),
            tx.get(
              db
                .collection(`companies/${caller.companyId}/leave_requests`)
                .where('employeeId', '==', caller.employeeId)
            ),
            tx.get(
              db
                .collection(`companies/${caller.companyId}/comp_off_ledger`)
                .where('employeeId', '==', caller.employeeId)
                .where('status', '==', 'Available')
            ),
            tx.get(
              db
                .collection(`companies/${caller.companyId}/attendance`)
                .where('employeeId', '==', caller.employeeId)
            ),
            tx.get(
              db
                .collection(`companies/${caller.companyId}/regularization_requests`)
                .where('employeeId', '==', caller.employeeId)
            ),
          ]);

          const freshEmp = empSnap.exists ? empSnap.data()! : caller.employeeDoc;
          const effTo = isPermission || isHalfDay ? fromDate : toDate;
          const attSettings = attSettingsSnap.exists ? attSettingsSnap.data() : null;
          const effectiveAttPolicy = attPolicyVersion || attSettings;
          const tenantTz = validateEffectivePolicyTimezone(attPolicyVersion, attSettings);
          const tenantNow = getCompanyNowParts(tenantTz);

          const joiningDate = String(freshEmp.joiningDate || '').trim();
          const relievingDate = String(freshEmp.relievingDate || '').trim();
          if (joiningDate && fromDate < joiningDate) {
            const err: any = new Error(
              `Cannot apply leave prior to your joining date (${joiningDate}).`
            );
            err.statusCode = 400;
            throw err;
          }
          if (relievingDate && effTo > relievingDate) {
            const err: any = new Error(
              `Cannot apply leave after your relieving date (${relievingDate}).`
            );
            err.statusCode = 400;
            throw err;
          }

          if (leavePolicy) {
            // Policy checks applied when B5.2 leave_policy is active
          }

          const workingDates = getWorkingDatesFromSettings(fromDate, effTo, effectiveAttPolicy);
          const leaveCalc = calculateLeaveDaysAndDates({
            fromDate,
            toDate: effTo,
            isHalfDay,
            isPermission,
            sandwichLeaveEnabled: Boolean(leavePolicy?.sandwichLeaveEnabled),
            workingDates,
          });
          if (!isPermission && leaveCalc.days <= 0) {
            const err: any = new Error(
              'Selected date range contains only configured weekly offs or holidays (0 working days).'
            );
            err.statusCode = 400;
            throw err;
          }
          const computedDays = leaveCalc.days;
          const computedApprovedDates = leaveCalc.activeDates;

          if (isCompOff && (isHalfDay || computedDays !== 1)) {
            const err: any = new Error(
              'Compensatory Off must be applied as 1 full day per available Sunday Comp Off credit.'
            );
            err.statusCode = 400;
            throw err;
          }

          // Duplicate / overlapping leave date guard (Pending or Approved)
          const overlap = existingLeavesSnap.docs.find((d) => {
            const l = d.data();
            if (l.status !== 'Pending' && l.status !== 'Approved') return false;
            const lPerm = l.category === 'Permission' || String(l.leaveType || '').toLowerCase().includes('permission');
            if (lPerm !== isPermission) return false;
            const reqDates = expandCalendarDatesBetween(fromDate, effTo);
            return reqDates.some((dt) => isLeaveActiveOnDate(l, dt));
          });
          if (overlap) {
            const o = overlap.data();
            const err: any = new Error(
              `Duplicate or overlapping ${o.status} request (${o.fromDate} to ${o.toDate}) already exists.`
            );
            err.statusCode = 409;
            throw err;
          }

          // Leave-vs-Attendance Mutual Exclusion
          if (!isPermission) {
            const workedDatesMap = new Map<string, Record<string, any>>();
            for (const d of attSnap.docs) {
              const rec = d.data();
              const dDate = String(rec.date || '').trim();
              if (dDate && isWorkedAttendanceDoc(rec)) {
                workedDatesMap.set(dDate, rec);
              }
            }
            const approvedRegDates = new Set<string>(
              regsSnap.docs
                .map((d) => d.data())
                .filter((r) => r.status === 'Approved')
                .map((r) => String(r.date || '').trim())
            );

            for (const wd of computedApprovedDates) {
              if (approvedRegDates.has(wd)) {
                const err: any = new Error(
                  `Cannot apply leave on ${wd}: mutually exclusive with an Approved Attendance Regularization on that date.`
                );
                err.statusCode = 409;
                throw err;
              }
              const attOnDate = workedDatesMap.get(wd);
              if (attOnDate) {
                if (!isHalfDay || String(attOnDate.status || '') === 'Present') {
                  const err: any = new Error(
                    `Cannot apply leave on ${wd}: attendance (${attOnDate.status || 'Checked In'}) is already recorded for this date.`
                  );
                  err.statusCode = 409;
                  throw err;
                }
              }
            }
          }

          const policyCatForRestrictions =
            leavePolicy && !isPermission && !isCompOff && !isSpecial
              ? resolvePolicyCategoryForLeave(leavePolicy, {
                categoryCode: body.categoryCode ? String(body.categoryCode) : undefined,
                leaveType,
              })
              : null;
          const resolvedPolicyCat = !isUnpaid ? policyCatForRestrictions : null;

          // Server-side enforcement of category policy restrictions for ALL policy categories
          // (including unpaid/LOP categories defined in leave_policy, tenant timezone authoritative)
          if (policyCatForRestrictions) {
            if (policyCatForRestrictions.allowHalfDay === false && isHalfDay) {
              const err: any = new Error(
                `Half-day leave is not permitted for ${policyCatForRestrictions.name} (${policyCatForRestrictions.code}) under company policy.`
              );
              err.statusCode = 400;
              throw err;
            }
            if (policyCatForRestrictions.allowBackdated === false && fromDate < tenantNow.dateStr) {
              const err: any = new Error(
                `Backdated leave requests are not permitted for ${policyCatForRestrictions.name} (${policyCatForRestrictions.code}) under company policy.`
              );
              err.statusCode = 400;
              throw err;
            }
          }

          if (leavePolicy?.probationPolicy?.enabled) {
            const explicitProbEnd = String(freshEmp.probationEndDate || '').trim();
            let firstEligibleDate: string | null = null;
            if (explicitProbEnd && parseIsoDateParts(explicitProbEnd)) {
              const p = parseIsoDateParts(explicitProbEnd)!;
              const nextDt = new Date(Date.UTC(p.year, p.month0, p.day + 1));
              firstEligibleDate = `${nextDt.getUTCFullYear()}-${String(nextDt.getUTCMonth() + 1).padStart(2, '0')}-${String(nextDt.getUTCDate()).padStart(2, '0')}`;
            } else if (joiningDate) {
              firstEligibleDate =
                computeProbationDates(
                  joiningDate,
                  Number(freshEmp.probationMonths || leavePolicy.probationPolicy.durationMonths || 6)
                )?.firstEligibleDate || null;
            }
            const onProbation = Boolean(firstEligibleDate && fromDate < firstEligibleDate);

            if (
              onProbation &&
              leavePolicy.probationPolicy.blockPaidLeaveDuringProbation &&
              !isPermission &&
              !isCompOff &&
              !isUnpaid &&
              !isSpecial &&
              (!resolvedPolicyCat || resolvedPolicyCat.isPaid)
            ) {
              const err: any = new Error(
                'Paid leave is blocked during probation; please apply for Unpaid Leave (LOP).'
              );
              err.statusCode = 400;
              throw err;
            }
          }

          // Pre-check available balances
          const bal = balSnap.data() || {
            casualLeave: { available: 12, total: 12, used: 0 },
            sickLeave: { available: 8, total: 8, used: 0 },
            earnedLeave: { available: 18, total: 18, used: 0 },
            permissionsRemaining: 2,
          };
          let policyRequestMeta: {
            categoryCode: string;
            categoryName: string;
            annualEntitlement: number;
            policyVersionId: string;
            leaveYearKey: string;
            isPaid: boolean;
          } | null = null;
          let policyReservationMeta: {
            categoryCode: string;
            categoryName: string;
            annualEntitlement: number;
            policyVersionId: string;
            leaveYearKey: string;
          } | null = null;

          if (isPermission) {
            if ((bal.permissionsRemaining || 0) < 1) {
              const err: any = new Error('Insufficient monthly permission quota.');
              err.statusCode = 400;
              throw err;
            }
          } else if (isCompOff) {
            const eligibleCompOffs = compOffSnap.docs.filter((d) =>
              isCompOffCreditEligibleForLeave(d.data() as any, fromDate, tenantNow.dateStr)
            );
            if (eligibleCompOffs.length < 1) {
              const err: any = new Error(
                `No eligible Comp Off credit for ${fromDate}. Credits must already be awarded, fall in ${fromDate.slice(0, 7)}, and be used only for dates after the credit award date.`
              );
              err.statusCode = 400;
              throw err;
            }
          } else if (!isUnpaid && !isSpecial) {
            if (leavePolicy) {
              if (!resolvedPolicyCat) {
                const err: any = new Error(
                  `Leave category "${leaveType}" is not enabled in the active leave policy.`
                );
                err.statusCode = 400;
                throw err;
              }
              const leaveYearKey = computeLeaveYearBounds(
                leavePolicy.leaveYearType,
                leavePolicy.leaveYearStartMonth,
                leavePolicy.leaveYearStartDay,
                fromDate
              ).leaveYearKey;
              policyRequestMeta = {
                categoryCode: resolvedPolicyCat.code,
                categoryName: resolvedPolicyCat.name,
                annualEntitlement: Number(resolvedPolicyCat.annualEntitlement || 0),
                policyVersionId: leavePolicy.activeVersionId,
                leaveYearKey,
                isPaid: Boolean(resolvedPolicyCat.isPaid),
              };
              if (resolvedPolicyCat.isPaid) {
                const catAvail = Number(bal.categories?.[resolvedPolicyCat.code]?.available ?? 0);
                if (catAvail < computedDays) {
                  const err: any = new Error(
                    `Insufficient ${resolvedPolicyCat.name} (${resolvedPolicyCat.code}) balance (${catAvail} day(s) available, ${computedDays} requested).`
                  );
                  err.statusCode = 400;
                  throw err;
                }
                policyReservationMeta = {
                  categoryCode: resolvedPolicyCat.code,
                  categoryName: resolvedPolicyCat.name,
                  annualEntitlement: Number(resolvedPolicyCat.annualEntitlement || 0),
                  policyVersionId: leavePolicy.activeVersionId,
                  leaveYearKey,
                };
              }
            } else {
              const key = leaveType.includes('Sick')
                ? 'sickLeave'
                : leaveType.includes('Earned')
                  ? 'earnedLeave'
                  : 'casualLeave';
              if ((bal[key]?.available || 0) < computedDays) {
                const err: any = new Error(
                  `Insufficient ${key} balance (${bal[key]?.available || 0} day(s) available, ${computedDays} requested).`
                );
                err.statusCode = 400;
                throw err;
              }
            }
          }

          // Server-authoritative paid classification (never trust client-supplied classification)
          const authoritativeIsPaid = isUnpaid
            ? false
            : policyRequestMeta
              ? policyRequestMeta.isPaid
              : true;

          const nowIso = new Date().toISOString();
          const docPayload: Record<string, any> = {
            id: requestId,
            companyId: caller.companyId,
            employeeId: caller.employeeId,
            employeeName: String(freshEmp.fullName || caller.employeeId),
            department: String(freshEmp.department || 'General'),
            avatarUrl: String(freshEmp.avatarUrl || ''),
            managerEmployeeId: normalizeOptionalEmployeeId(freshEmp.managerEmployeeId),
            category,
            leaveType: isPermission ? 'Official Permission (1-2 Hours)' : leaveType,
            fromDate,
            toDate: effTo,
            days: computedDays,
            approvedDates: computedApprovedDates,
            isPaid: authoritativeIsPaid,
            reason,
            // Mandatory human approval: every submitted leave request starts in Pending status
            // regardless of legacy policy requiresApproval values.
            status: 'Pending',
            appliedDate: tenantNow.dateStr,
            createdAt: nowIso,
          };
          if (policyRequestMeta) {
            docPayload.categoryCode = policyRequestMeta.categoryCode;
            docPayload.policyVersionId = policyRequestMeta.policyVersionId;
            docPayload.leaveYearKey = policyRequestMeta.leaveYearKey;
          }
          if (permissionTime) docPayload.permissionTime = permissionTime;
          if (validatedAttachment.attachmentName) docPayload.attachmentName = validatedAttachment.attachmentName;
          if (validatedAttachment.attachmentPath) docPayload.attachmentPath = validatedAttachment.attachmentPath;
          if (validatedAttachment.attachmentContentType) {
            docPayload.attachmentContentType = validatedAttachment.attachmentContentType;
          }
          if (validatedAttachment.attachmentSizeBytes !== undefined) {
            docPayload.attachmentSizeBytes = validatedAttachment.attachmentSizeBytes;
          }

          if (policyReservationMeta) {
            await appendLeaveLedgerEntryInTx(tx, db, {
              companyId: caller.companyId,
              entry: {
                id: `LRES_${requestId}`,
                companyId: caller.companyId,
                employeeId: caller.employeeId,
                categoryCode: policyReservationMeta.categoryCode,
                leaveYearKey: policyReservationMeta.leaveYearKey,
                periodKey: fromDate.slice(0, 7),
                txType: 'LEAVE_RESERVATION',
                daysDelta: 0,
                reservedDelta: computedDays,
                policyVersionId: policyReservationMeta.policyVersionId,
                referenceId: requestId,
                reason,
                createdAt: nowIso,
                actorId: caller.employeeId,
              },
              categoryName: policyReservationMeta.categoryName,
              annualEntitlement: policyReservationMeta.annualEntitlement,
            });
          }

          tx.create(reqRef, docPayload);
          appendAuditLogInTx(tx, db, {
            companyId: caller.companyId,
            actorEmployeeId: caller.employeeId,
            actorRole: caller.role,
            action: 'LEAVE_REQUEST_SUBMITTED',
            targetType: 'leave_request',
            targetId: requestId,
            ipAddress: getClientIp(req),
            before: null,
            after: {
              status: 'Pending',
              leaveType: docPayload.leaveType,
              fromDate,
              toDate: effTo,
              days: computedDays,
            },
            details: { leaveType: docPayload.leaveType, fromDate, toDate: effTo, days: computedDays },
          });
          return docPayload;
        });

        try {
          const isPermissionNotif = isPermission;
          const approvers = await resolveApproverRecipients(db, caller.companyId, caller.employeeId, {
            managerEmployeeIdHint: (created as any).managerEmployeeId || null,
          });
          await dispatchNotificationSafely(
            {
              eventType: isPermissionNotif ? 'PERMISSION_REQUEST_SUBMITTED' : 'LEAVE_REQUEST_SUBMITTED',
              companyId: caller.companyId,
              category: 'leave',
              title: isPermissionNotif ? 'New Permission Request' : 'New Leave Request',
              message: `${created.employeeName || caller.employeeId} submitted a ${created.leaveType} request (${created.fromDate}${created.toDate && created.toDate !== created.fromDate ? ` to ${created.toDate}` : ''}).`,
              entityType: 'leave_request',
              entityId: created.id,
              actionUrl: approvers.some((r) => r.role === 'manager') ? '/manager-approvals' : '/admin-approvals',
              idempotencyKey: `leave_submitted:${caller.companyId}:${created.id}`,
            },
            approvers,
            { db, excludeUid: caller.uid }
          );
        } catch (notifErr: any) {
          console.warn(`[notification] leave submit dispatch skipped: ${String(notifErr?.message || 'unknown').slice(0, 120)}`);
        }

        return sendJson(res, 200, { success: true, request: created });
      } catch (err: any) {
        return sendJson(res, err?.statusCode || 500, {
          error: err?.message || 'Failed to submit leave request.',
        });
      }
    }

    // submit_regularization
    const date = String(body.date || '').trim();
    const punchType = String(body.punchType || 'Both (Full Day)').trim();
    const rawRequestedCheckIn = String(body.requestedCheckIn || '').trim();
    const rawRequestedCheckOut = String(body.requestedCheckOut || '').trim();
    const regCategory = String(body.category || 'Forgot Punch').trim();
    const reason = String(body.reason || '').trim().slice(0, 600);

    if (!parseIsoDateParts(date)) {
      return sendJson(res, 400, {
        error: 'Valid regularization date (YYYY-MM-DD) is required.',
      });
    }
    if (reason.length < 3) {
      return sendJson(res, 400, { error: 'Reason (at least 3 characters) is required for regularization.' });
    }

    const reqShiftId = body.shiftId ? String(body.shiftId).trim() : '';
    const requestId = `REG-${Date.now()}-${crypto.randomInt(100, 999)}`;
    const empRef = db.doc(`companies/${caller.companyId}/employees/${caller.employeeId}`);
    const reqRef = db.doc(`companies/${caller.companyId}/regularization_requests/${requestId}`);

    try {
      const created = await db.runTransaction(async (tx) => {
        const [empSnap, shiftAssignSnap, existingSnap, approvedLeavesSnap, regPolicyVersion, regSettingsSnap] =
          await Promise.all([
            tx.get(empRef),
            tx.get(empRef.collection('shift_assignments')),
            tx.get(
              db
                .collection(`companies/${caller.companyId}/regularization_requests`)
                .where('employeeId', '==', caller.employeeId)
                .where('date', '==', date)
            ),
            tx.get(
              db
                .collection(`companies/${caller.companyId}/leave_requests`)
                .where('employeeId', '==', caller.employeeId)
                .where('status', '==', 'Approved')
            ),
            loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, date),
            tx.get(db.doc(`companies/${caller.companyId}/settings/attendance`)),
          ]);

        const regSettings = regSettingsSnap.exists ? regSettingsSnap.data()! : null;
        const regTenantTz = validateEffectivePolicyTimezone(regPolicyVersion, regSettings);
        const regTenantNow = getCompanyNowParts(regTenantTz);
        if (date > regTenantNow.dateStr) {
          const err: any = new Error(
            `Valid past or current regularization date (<= ${regTenantNow.dateStr}) is required.`
          );
          err.statusCode = 400;
          throw err;
        }

        const shiftAssignDocs = shiftAssignSnap.docs.map((d) => d.data());
        const resolvedRegShifts = resolveShiftsFromAssignments({
          assignments: shiftAssignDocs as any,
          shiftDate: date,
          policyVersion: regPolicyVersion,
          legacySettings: regSettings || {},
          timeZone: regTenantTz,
        });
        const selectedRegShift = reqShiftId
          ? resolvedRegShifts.find((s) => s.shift.shiftId === reqShiftId) || null
          : resolvedRegShifts.length > 1
            ? null
            : resolvedRegShifts[0] || null;
        if (reqShiftId && !selectedRegShift) {
          const err: any = new Error(`Shift "${reqShiftId}" is not assigned for ${date}.`);
          err.statusCode = 400;
          throw err;
        }
        if (!reqShiftId && resolvedRegShifts.length > 1) {
          const err: any = new Error(`Multiple shifts assigned on ${date}; specify shiftId.`);
          err.statusCode = 400;
          err.code = 'AMBIGUOUS_SHIFT_SELECTION';
          throw err;
        }
        const isMultiShiftReg =
          Boolean(regPolicyVersion?.allowMultipleShiftsPerDay) || resolvedRegShifts.length > 1;
        const effectiveShiftId = selectedRegShift?.shift.shiftId || reqShiftId || '';
        const attDocId =
          isMultiShiftReg && effectiveShiftId
            ? `${caller.employeeId}_${date}__${effectiveShiftId}`
            : `${caller.employeeId}_${date}`;
        const attRef = db.doc(`companies/${caller.companyId}/attendance/${attDocId}`);
        const attSnap = await tx.get(attRef);

        const isOvernightShift = Boolean(selectedRegShift?.isOvernight);
        const maxDurMin = Math.min(960, Number(selectedRegShift?.shift.maxShiftDurationMinutes || 960));
        const isValidRegRange = (inM: number, outM: number): boolean => {
          if (outM === inM) return false;
          if (outM > inM) return outM - inM <= maxDurMin;
          if (!isOvernightShift) return false;
          return 1440 - inM + outM <= maxDurMin;
        };

        const existingAtt = attSnap.exists ? attSnap.data()! : null;
        const existingCheckIn = existingAtt?.checkIn ? String(existingAtt.checkIn).trim() : '';
        const existingCheckOut = existingAtt?.checkOut ? String(existingAtt.checkOut).trim() : '';

        let finalCheckIn = rawRequestedCheckIn;
        let finalCheckOut = rawRequestedCheckOut;

        if (punchType === 'Missed Check Out') {
          finalCheckIn = existingCheckIn || rawRequestedCheckIn;
          finalCheckOut = rawRequestedCheckOut;
          if (!finalCheckIn) {
            const err: any = new Error(
              `No existing check-in found for ${date}. Please submit "Both (Full Day)" or "Missed Check In" instead.`
            );
            err.statusCode = 400;
            throw err;
          }
          const inM = parseClockToMinutes(finalCheckIn);
          const outM = parseClockToMinutes(finalCheckOut);
          if (outM === null) {
            const err: any = new Error('Valid requested check-out time is required.');
            err.statusCode = 400;
            throw err;
          }
          if (inM !== null && !isValidRegRange(inM, outM)) {
            const err: any = new Error(
              isOvernightShift
                ? `Requested check-out (${finalCheckOut}) must be within ${maxDurMin}m of check-in (${finalCheckIn}).`
                : `Requested check-out (${finalCheckOut}) must be after existing check-in (${finalCheckIn}).`
            );
            err.statusCode = 400;
            throw err;
          }
        } else if (punchType === 'Missed Check In') {
          finalCheckIn = rawRequestedCheckIn;
          finalCheckOut = existingCheckOut || rawRequestedCheckOut;
          const inM = parseClockToMinutes(finalCheckIn);
          if (inM === null) {
            const err: any = new Error('Valid requested check-in time is required.');
            err.statusCode = 400;
            throw err;
          }
          if (finalCheckOut) {
            const outM = parseClockToMinutes(finalCheckOut);
            if (outM === null || !isValidRegRange(inM, outM)) {
              const err: any = new Error(
                isOvernightShift
                  ? `Check-out (${finalCheckOut}) must be within ${maxDurMin}m of requested check-in (${finalCheckIn}).`
                  : `Check-out (${finalCheckOut}) must be a valid time after requested check-in (${finalCheckIn}).`
              );
              err.statusCode = 400;
              throw err;
            }
          }
        } else {
          const inM = parseClockToMinutes(finalCheckIn);
          const outM = parseClockToMinutes(finalCheckOut);
          if (inM === null || outM === null || !isValidRegRange(inM, outM)) {
            const err: any = new Error(
              isOvernightShift
                ? `Valid requested check-in and check-out times within ${maxDurMin}m are required.`
                : 'Valid requested check-in and check-out times (check-out after check-in) are required.'
            );
            err.statusCode = 400;
            throw err;
          }
        }

        const freshEmp = empSnap.exists ? empSnap.data()! : caller.employeeDoc;
        const joiningDate = String(freshEmp.joiningDate || '').trim();
        const relievingDate = String(freshEmp.relievingDate || '').trim();
        if (joiningDate && date < joiningDate) {
          const err: any = new Error(
            `Cannot regularize attendance on ${date} prior to joining date (${joiningDate}).`
          );
          err.statusCode = 400;
          throw err;
        }
        if (relievingDate && date > relievingDate) {
          const err: any = new Error(
            `Cannot regularize attendance on ${date} after relieving date (${relievingDate}).`
          );
          err.statusCode = 400;
          throw err;
        }

        const dup = existingSnap.docs.find((d) => {
          const dd = d.data();
          const st = dd.status;
          if (st !== 'Pending' && st !== 'Approved') return false;
          if (isMultiShiftReg && effectiveShiftId && dd.shiftId) {
            return String(dd.shiftId).trim() === effectiveShiftId;
          }
          return true;
        });
        if (dup) {
          const err: any = new Error(
            `A ${dup.data().status} regularization request already exists for ${date}${effectiveShiftId ? ` (${effectiveShiftId})` : ''}.`
          );
          err.statusCode = 409;
          throw err;
        }

        const conflictLeave = approvedLeavesSnap.docs
          .map((d) => d.data())
          .find((l) => isApprovedFullLeaveDoc(l) && isLeaveActiveOnDate(l, date));
        if (conflictLeave) {
          const err: any = new Error(
            `Cannot regularize ${date}: mutually exclusive with Approved leave (${conflictLeave.leaveType}).`
          );
          err.statusCode = 409;
          throw err;
        }

        const docPayload = {
          id: requestId,
          companyId: caller.companyId,
          employeeId: caller.employeeId,
          employeeName: String(freshEmp.fullName || caller.employeeId),
          department: String(freshEmp.department || 'General'),
          avatarUrl: String(freshEmp.avatarUrl || ''),
          managerEmployeeId: normalizeOptionalEmployeeId(freshEmp.managerEmployeeId),
          date,
          ...(effectiveShiftId ? { shiftId: effectiveShiftId } : {}),
          attendanceDocId: attDocId,
          punchType,
          requestedCheckIn: finalCheckIn,
          requestedCheckOut: finalCheckOut,
          existingCheckInSnapshot: existingCheckIn || null,
          existingCheckOutSnapshot: existingCheckOut || null,
          category: regCategory,
          reason,
          status: 'Pending',
          appliedDate: regTenantNow.dateStr,
          createdAt: new Date().toISOString(),
        };

        tx.create(reqRef, docPayload);
        appendAuditLogInTx(tx, db, {
          companyId: caller.companyId,
          actorEmployeeId: caller.employeeId,
          actorRole: caller.role,
          action: 'REGULARIZATION_REQUEST_SUBMITTED',
          targetType: 'regularization_request',
          targetId: requestId,
          ipAddress: getClientIp(req),
          before: null,
          after: {
            status: 'Pending',
            date,
            punchType,
            requestedCheckIn: finalCheckIn,
            requestedCheckOut: finalCheckOut,
          },
          details: { date, punchType },
        });
        return docPayload;
      });

      const approvers = await resolveApproverRecipients(db, caller.companyId, caller.employeeId, {
        managerEmployeeIdHint: (created as any).managerEmployeeId || null,
      });
      await dispatchNotificationSafely(
        {
          eventType: 'REGULARIZATION_REQUEST_SUBMITTED',
          companyId: caller.companyId,
          category: 'attendance',
          title: 'New Attendance Regularization Request',
          message: `${created.employeeName || caller.employeeId} requested regularization for ${created.date} (${created.punchType}).`,
          entityType: 'regularization_request',
          entityId: created.id,
          actionUrl: approvers.some((r) => r.role === 'manager') ? '/manager-approvals' : '/admin-approvals',
          idempotencyKey: `reg_submitted:${caller.companyId}:${created.id}`,
        },
        approvers,
        { db, excludeUid: caller.uid }
      );

      return sendJson(res, 200, { success: true, request: created });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Failed to submit regularization request.',
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  }

  // ------------------------------------------------------------------
  // MANAGER / ADMIN LEAVE CANCELLATION REVIEW ROUTE (L4 STAGE 2A)
  // ------------------------------------------------------------------
  if (reqAction === 'review_leave_cancellation') {
    let caller;
    try {
      caller = await requireVerifiedCaller(req, ['admin', 'manager']);
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 401, { error: err?.message || 'Forbidden' });
    }
    if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
      return sendJson(res, 403, { error: 'Forbidden: cross-company request denied.' });
    }

    const requestId = String(body.requestId || '').trim();
    const decision = body.decision === 'Approved' || body.decision === 'Rejected' ? body.decision : null;
    if (body.remarks !== undefined && body.remarks !== null && typeof body.remarks !== 'string') {
      return sendJson(res, 400, { error: 'Remarks must be a string.' });
    }
    const remarks = typeof body.remarks === 'string' ? body.remarks.trim().slice(0, 400) : '';
    if (!requestId || !decision) {
      return sendJson(res, 400, { error: 'requestId and decision (Approved or Rejected) are required.' });
    }
    if (decision === 'Rejected' && remarks.length < 2) {
      return sendJson(res, 400, { error: 'Rejection remarks are required (minimum 2 characters).' });
    }

    const reqRef = db.doc(`companies/${caller.companyId}/leave_requests/${requestId}`);
    try {
      const outcome = await db.runTransaction(async (tx) => {
        const reqSnap = await tx.get(reqRef);
        if (!reqSnap.exists) {
          const err: any = new Error('Leave request not found.');
          err.statusCode = 404;
          throw err;
        }
        const reqData = reqSnap.data()!;
        const targetEmpId = String(reqData.employeeId || '').trim();
        if (!targetEmpId) {
          const err: any = new Error('Leave request is missing employeeId.');
          err.statusCode = 400;
          throw err;
        }
        if (targetEmpId.toUpperCase() === caller.employeeId.toUpperCase()) {
          const err: any = new Error('Self-approval restricted: you cannot review your own leave cancellation.');
          err.statusCode = 403;
          throw err;
        }
        if (reqData.status !== 'Approved' || reqData.cancellationStatus !== 'Pending' || reqData.cancellationRequest?.status !== 'Pending') {
          const err: any = new Error('No pending cancellation request exists for this approved leave.');
          err.statusCode = 409;
          throw err;
        }

        const empRef = db.doc(`companies/${caller.companyId}/employees/${targetEmpId}`);
        const balRef = db.doc(`companies/${caller.companyId}/leave_balances/${targetEmpId}`);
        const compOffQuery = db
          .collection(`companies/${caller.companyId}/comp_off_ledger`)
          .where('usedLeaveRequestId', '==', requestId);

        const [empSnap, balSnap, attPolicyVersion, leavePolicy, compOffSnap] = await Promise.all([
          tx.get(empRef),
          tx.get(balRef),
          loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, String(reqData.fromDate || '')),
          loadEffectiveLeavePolicyInTx(tx, db, caller.companyId, String(reqData.fromDate || '')),
          tx.get(compOffQuery),
        ]);

        const empData = empSnap.exists ? empSnap.data() || {} : {};
        if (caller.role === 'manager') {
          const mgrId = normalizeOptionalEmployeeId(empData.managerEmployeeId);
          if (!mgrId || mgrId.toUpperCase() !== caller.employeeId.toUpperCase()) {
            const err: any = new Error('Forbidden: Managers can only review cancellations for their assigned team.');
            err.statusCode = 403;
            throw err;
          }
        }

        const cancelReq = reqData.cancellationRequest || {};
        const requestedDates: string[] = Array.isArray(cancelReq.requestedDates)
          ? cancelReq.requestedDates.map((d: any) => String(d).trim()).filter(Boolean)
          : [];
        const requestedDays = Math.max(0.25, Number(cancelReq.requestedDays || 0));
        const reviewedAt = new Date().toISOString();
        const history = Array.isArray(reqData.reversalHistory) ? [...reqData.reversalHistory] : [];

        if (decision === 'Rejected') {
          const updatedCancelReq = {
            ...cancelReq,
            status: 'Rejected' as const,
            reviewedBy: caller.employeeId,
            reviewedAt,
            remarks,
          };
          history.push(updatedCancelReq);
          tx.update(reqRef, {
            cancellationStatus: 'Rejected',
            cancellationRequest: updatedCancelReq,
            reversalHistory: history,
          });
          appendAuditLogInTx(tx, db, {
            companyId: caller.companyId,
            actorEmployeeId: caller.employeeId,
            actorRole: caller.role,
            action: 'LEAVE_CANCELLATION_REJECTED',
            targetType: 'leave_request',
            targetId: requestId,
            ipAddress: getClientIp(req),
            before: { status: reqData.status, cancellationStatus: 'Pending' },
            after: { status: reqData.status, cancellationStatus: 'Rejected', remarks },
          });
          return {
            targetEmpId,
            decision,
            request: { ...reqData, id: requestId, cancellationStatus: 'Rejected', cancellationRequest: updatedCancelReq, reversalHistory: history },
          };
        }

        // DECISION === 'Approved'
        const effectiveAttPolicy = attPolicyVersion || {};
        const activeDates = resolveActiveLeaveDates(reqData, effectiveAttPolicy, leavePolicy);
        const activeDays = Math.max(0.25, Number(reqData.days || 1));
        const origDays = Number(reqData.originalDays || reqData.days || activeDays);
        const prevReversedDays = Number(reqData.reversedDays || 0);
        if (requestedDays > activeDays + 1e-6 || prevReversedDays + requestedDays > origDays + 1e-6) {
          const err: any = new Error('Requested reversal exceeds remaining approved leave days.');
          err.statusCode = 409;
          throw err;
        }

        const lt = String(reqData.leaveType || '');
        const ltLower = lt.toLowerCase();
        const isPermission = reqData.category === 'Permission' || ltLower.includes('permission');
        const isCompOff = ltLower.includes('comp');
        const isSpecial = ltLower.includes('maternity') || ltLower.includes('paternity');
        const resolvedCat = leavePolicy
          ? resolvePolicyCategoryForLeave(leavePolicy, {
            categoryCode: reqData.categoryCode ? String(reqData.categoryCode) : undefined,
            leaveType: lt,
          })
          : null;
        const catCode = String(reqData.categoryCode || resolvedCat?.code || '').trim().toUpperCase();
        const isUnpaid =
          reqData.isPaid === false ||
          ltLower.includes('unpaid') ||
          ltLower.includes('lop') ||
          (typeof reqData.isPaid !== 'boolean' && Boolean(resolvedCat && !resolvedCat.isPaid));
        const isPolicyPaid =
          !isPermission &&
          !isCompOff &&
          !isUnpaid &&
          !isSpecial &&
          Boolean(catCode) &&
          (reqData.isPaid === true || !resolvedCat || resolvedCat.isPaid);

        if (isPolicyPaid) {
          const l3LeaveYearKey = reqData.leaveYearKey
            ? String(reqData.leaveYearKey)
            : leavePolicy
              ? computeLeaveYearBounds(
                leavePolicy.leaveYearType,
                leavePolicy.leaveYearStartMonth,
                leavePolicy.leaveYearStartDay,
                requestedDates[0] || String(reqData.fromDate || '')
              ).leaveYearKey
              : undefined;
          await assertL3CycleNotLockedInTx(
            tx,
            db,
            caller.companyId,
            targetEmpId,
            catCode,
            requestedDates,
            l3LeaveYearKey
          );
        }

        const seq = Number(cancelReq.seq || history.length + 1);
        const ledgerTxId = `CREV_${requestId}_${seq}`;
        const bal = (balSnap.exists ? balSnap.data() : {}) || {};

        if (isPolicyPaid) {
          const fromDate = String(reqData.fromDate || requestedDates[0] || '');
          const leaveYearKey = String(
            reqData.leaveYearKey ||
            (leavePolicy
              ? computeLeaveYearBounds(
                leavePolicy.leaveYearType,
                leavePolicy.leaveYearStartMonth,
                leavePolicy.leaveYearStartDay,
                fromDate
              ).leaveYearKey
              : fromDate.slice(0, 4))
          );
          const policyVersionId = String(reqData.policyVersionId || leavePolicy?.activeVersionId || 'legacy');
          await appendLeaveLedgerEntryInTx(tx, db, {
            companyId: caller.companyId,
            entry: {
              id: ledgerTxId,
              companyId: caller.companyId,
              employeeId: targetEmpId,
              categoryCode: catCode,
              leaveYearKey,
              periodKey: (requestedDates[0] || fromDate).slice(0, 7),
              txType: 'CANCELLATION_REVERSAL',
              daysDelta: requestedDays,
              reservedDelta: 0,
              policyVersionId,
              referenceId: requestId,
              reason: String(cancelReq.reason || 'Approved leave cancellation reversal'),
              createdAt: reviewedAt,
              actorId: caller.employeeId,
            },
            categoryName: resolvedCat?.name || catCode,
            annualEntitlement: Number(resolvedCat?.annualEntitlement || 0),
          });
        } else if (isCompOff) {
          if (requestedDays !== 1 || activeDays !== 1) {
            const err: any = new Error('Compensatory Off reversal requires a full 1-day cancellation.');
            err.statusCode = 400;
            throw err;
          }
          const usedDoc = compOffSnap.docs.find((d) => d.data()?.status === 'Used');
          if (!usedDoc) {
            const err: any = new Error('Consumed Comp Off credit not found or already restored.');
            err.statusCode = 409;
            throw err;
          }
          tx.update(usedDoc.ref, {
            status: 'Available',
            usedLeaveRequestId: FieldValue.delete(),
            usedDate: FieldValue.delete(),
            usedAt: FieldValue.delete(),
            lastReversedAt: reviewedAt,
            lastReversedLeaveRequestId: requestId,
          });
          tx.set(
            balRef,
            {
              ...bal,
              companyId: caller.companyId,
              employeeId: targetEmpId,
              specialLeaveUsed: Math.max(0, Number(((bal.specialLeaveUsed || 0) - 1).toFixed(1))),
              updatedAt: reviewedAt,
            },
            { merge: true }
          );
        } else if (isPermission) {
          tx.set(
            balRef,
            {
              ...bal,
              companyId: caller.companyId,
              employeeId: targetEmpId,
              permissionsRemaining: Number(bal.permissionsRemaining || 0) + 1,
              updatedAt: reviewedAt,
            },
            { merge: true }
          );
        } else if (isUnpaid) {
          tx.set(
            balRef,
            {
              ...bal,
              companyId: caller.companyId,
              employeeId: targetEmpId,
              unpaidLeaveUsed: Math.max(0, Number(((bal.unpaidLeaveUsed || 0) - requestedDays).toFixed(1))),
              updatedAt: reviewedAt,
            },
            { merge: true }
          );
        } else if (isSpecial) {
          tx.set(
            balRef,
            {
              ...bal,
              companyId: caller.companyId,
              employeeId: targetEmpId,
              specialLeaveUsed: Math.max(0, Number(((bal.specialLeaveUsed || 0) - requestedDays).toFixed(1))),
              updatedAt: reviewedAt,
            },
            { merge: true }
          );
        } else {
          // Legacy unmigrated tenant fallback: restore casualLeave / sickLeave / earnedLeave without artificial ledger entries
          const key = lt.includes('Sick') ? 'sickLeave' : lt.includes('Earned') ? 'earnedLeave' : 'casualLeave';
          const curLegacy = (bal[key] || { available: 0, total: 0, used: 0 }) as {
            available?: number;
            total?: number;
            used?: number;
          };
          tx.set(
            balRef,
            {
              ...bal,
              companyId: caller.companyId,
              employeeId: targetEmpId,
              [key]: {
                ...curLegacy,
                available: Number((Number(curLegacy.available || 0) + requestedDays).toFixed(1)),
                used: Math.max(0, Number((Number(curLegacy.used || 0) - requestedDays).toFixed(1))),
              },
              updatedAt: reviewedAt,
            },
            { merge: true }
          );
        }

        const remainingDays = Number((activeDays - requestedDays).toFixed(4));
        const nextReversedDays = Number((prevReversedDays + requestedDays).toFixed(4));
        const existingReversedDates = Array.isArray(reqData.reversedDates)
          ? reqData.reversedDates.map((d: any) => String(d).trim())
          : [];
        const requestedSet = new Set(requestedDates);
        const isHalfOfFullSingleDay = remainingDays > 0 && requestedDays === 0.5 && activeDays === 1;
        const remainingDates = isHalfOfFullSingleDay
          ? activeDates
          : activeDates.filter((d) => !requestedSet.has(d));
        const nextReversedDates = isHalfOfFullSingleDay
          ? existingReversedDates
          : Array.from(new Set([...existingReversedDates, ...requestedDates])).sort();

        const updatedCancelReq = {
          ...cancelReq,
          status: 'Approved' as const,
          reviewedBy: caller.employeeId,
          reviewedAt,
          ...(remarks ? { remarks } : {}),
          ...(isPolicyPaid ? { ledgerTxId } : {}),
        };
        history.push(updatedCancelReq);

        const reqPatch: Record<string, any> = {
          originalFromDate: reqData.originalFromDate || reqData.fromDate,
          originalToDate: reqData.originalToDate || reqData.toDate,
          originalDays: origDays,
          reversedDays: nextReversedDays,
          reversedDates: nextReversedDates,
          approvedDates: remainingDays <= 0 ? [] : remainingDates,
          days: remainingDays <= 0 ? 0 : remainingDays,
          status: remainingDays <= 0 ? 'Reversed' : 'Approved',
          cancellationStatus: 'Approved',
          cancellationRequest: updatedCancelReq,
          reversalHistory: history,
        };
        if (remainingDays > 0 && remainingDates.length > 0) {
          reqPatch.fromDate = remainingDates[0];
          reqPatch.toDate = remainingDates[remainingDates.length - 1];
        }

        tx.update(reqRef, reqPatch);
        appendAuditLogInTx(tx, db, {
          companyId: caller.companyId,
          actorEmployeeId: caller.employeeId,
          actorRole: caller.role,
          action: 'LEAVE_CANCELLATION_APPROVED',
          targetType: 'leave_request',
          targetId: requestId,
          ipAddress: getClientIp(req),
          before: { status: reqData.status, days: reqData.days, fromDate: reqData.fromDate, toDate: reqData.toDate },
          after: {
            status: reqPatch.status,
            days: reqPatch.days,
            fromDate: reqPatch.fromDate || reqData.fromDate,
            toDate: reqPatch.toDate || reqData.toDate,
            reversedDays: nextReversedDays,
            ...(isPolicyPaid ? { ledgerTxId } : {}),
          },
        });

        return {
          targetEmpId,
          decision,
          request: { ...reqData, id: requestId, ...reqPatch },
        };
      });

      try {
        const empRecipient = await resolveEmployeeRecipient(db, caller.companyId, outcome.targetEmpId);
        if (empRecipient) {
          await dispatchNotificationSafely(
            {
              eventType: `LEAVE_CANCELLATION_${outcome.decision.toUpperCase()}`,
              companyId: caller.companyId,
              category: 'leave',
              title: `Leave Cancellation ${outcome.decision}`,
              message: `Your leave cancellation request (${requestId}) was ${outcome.decision.toLowerCase()}.`,
              entityType: 'leave_request',
              entityId: requestId,
              actionUrl: '/leave',
              idempotencyKey: `leave_cancel_rev:${caller.companyId}:${requestId}:${(outcome.request as any).cancellationRequest?.seq || 1}:${outcome.decision}`,
            },
            [empRecipient],
            { db, excludeUid: caller.uid }
          );
        }
      } catch (notifErr: any) {
        console.warn(`[notification] leave cancellation review skipped: ${String(notifErr?.message || '').slice(0, 120)}`);
      }

      return sendJson(res, 200, { success: true, request: outcome.request });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, { error: err?.message || 'Leave cancellation review failed.' });
    }
  }

  // ------------------------------------------------------------------
  // MANAGER / ADMIN APPROVAL DECISION ROUTE (EXISTING CONTRACT)
  // ------------------------------------------------------------------
  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin', 'manager']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, { error: err?.message || 'Forbidden' });
  }

  const rawBody = (req.body || {}) as Record<string, any>;
  if (
    rawBody.companyId &&
    String(rawBody.companyId).trim().toUpperCase() !== caller.companyId
  ) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company approval access denied.' });
  }

  const { entity, requestId, decision, remarks } = rawBody as {
    entity?: 'leave' | 'regularization';
    requestId?: string;
    decision?: 'Approved' | 'Rejected';
    remarks?: string;
  };

  if (
    (entity !== 'leave' && entity !== 'regularization') ||
    !requestId ||
    (decision !== 'Approved' && decision !== 'Rejected')
  ) {
    return sendJson(res, 400, { error: 'Invalid approval payload.' });
  }

  if (remarks !== undefined && remarks !== null && typeof remarks !== 'string') {
    return sendJson(res, 400, { error: 'Remarks must be a string.' });
  }
  const trimmedRemarks = typeof remarks === 'string' ? remarks.trim().slice(0, 400) : '';
  if (decision === 'Rejected' && trimmedRemarks.length < 2) {
    return sendJson(res, 400, {
      error: 'Rejection remarks are mandatory (minimum 2 characters).',
    });
  }

  const collectionName = entity === 'leave' ? 'leave_requests' : 'regularization_requests';
  const reqRef = db.doc(`companies/${caller.companyId}/${collectionName}/${requestId}`);

  try {
    const outcome = await db.runTransaction(async (tx) => {
      const reqSnap = await tx.get(reqRef);
      if (!reqSnap.exists) {
        const err: any = new Error('Request not found.');
        err.statusCode = 404;
        throw err;
      }

      const reqData = reqSnap.data()!;
      if (reqData.status !== 'Pending') {
        const err: any = new Error(`Request is already ${reqData.status}.`);
        err.statusCode = 409;
        throw err;
      }

      const targetEmpId = String(reqData.employeeId || '').trim();
      if (targetEmpId.toUpperCase() === caller.employeeId.trim().toUpperCase()) {
        const err: any = new Error('Self-approval is strictly prohibited.');
        err.statusCode = 403;
        throw err;
      }

      const empRef = db.doc(`companies/${caller.companyId}/employees/${targetEmpId}`);
      const empSnap = await tx.get(empRef);
      if (!empSnap.exists) {
        const err: any = new Error('Target employee not found in company directory.');
        err.statusCode = 404;
        throw err;
      }
      const targetEmp = empSnap.data()!;

      // Normalized Manager scope enforcement (server-verified immutable managerEmployeeId)
      const normEmpMgr = normalizeOptionalEmployeeId(targetEmp.managerEmployeeId);
      const normCallerId = normalizeOptionalEmployeeId(caller.employeeId);
      if (caller.role === 'manager' && (!normEmpMgr || normEmpMgr !== normCallerId)) {
        const err: any = new Error('Forbidden: Employee does not report to you.');
        err.statusCode = 403;
        throw err;
      }

      const reviewerLabel = `${caller.employeeDoc.fullName || caller.employeeId} (${caller.employeeId})`;
      const reviewedAt = new Date().toISOString();
      const joiningDate = String(targetEmp.joiningDate || '').trim();
      const relievingDate = String(targetEmp.relievingDate || '').trim();

      let beforeAudit: Record<string, any> = { status: reqData.status };
      let afterAudit: Record<string, any> = { status: decision, reviewedBy: caller.employeeId };

      if (entity === 'leave' && decision === 'Rejected') {
        if (reqData.isPaid !== false && reqData.categoryCode && reqData.policyVersionId && reqData.leaveYearKey) {
          const rejPolicy = await loadEffectiveLeavePolicyInTx(
            tx,
            db,
            caller.companyId,
            String(reqData.fromDate || '')
          );
          const rejCat = rejPolicy
            ? resolvePolicyCategoryForLeave(rejPolicy, {
              categoryCode: String(reqData.categoryCode),
              leaveType: String(reqData.leaveType || ''),
            })
            : null;
          const shouldReleasePaidReservation =
            reqData.isPaid === true || !rejCat || rejCat.isPaid !== false;
          if (shouldReleasePaidReservation) {
            const rejDays = Math.max(0.5, Number(reqData.days || 1));
            await appendLeaveLedgerEntryInTx(tx, db, {
              companyId: caller.companyId,
              entry: {
                id: `LREJ_${requestId}`,
                companyId: caller.companyId,
                employeeId: targetEmpId,
                categoryCode: String(reqData.categoryCode),
                leaveYearKey: String(reqData.leaveYearKey),
                periodKey: String(reqData.fromDate || '').slice(0, 7),
                txType: 'LEAVE_REVERSAL',
                daysDelta: 0,
                reservedDelta: -rejDays,
                policyVersionId: String(reqData.policyVersionId),
                referenceId: requestId,
                reason: trimmedRemarks || 'Leave request rejected',
                createdAt: reviewedAt,
                actorId: caller.employeeId,
              },
              categoryName: rejCat?.name || String(reqData.categoryCode),
              annualEntitlement: Number(rejCat?.annualEntitlement || 0),
            });
          }
        }
      }

      if (entity === 'leave' && decision === 'Approved') {
        const fromDate = String(reqData.fromDate || '').trim();
        const toDate = String(reqData.toDate || fromDate).trim();
        if (joiningDate && fromDate < joiningDate) {
          const err: any = new Error(
            `Cannot approve leave prior to employee joining date (${joiningDate}).`
          );
          err.statusCode = 400;
          throw err;
        }
        if (relievingDate && toDate > relievingDate) {
          const err: any = new Error(
            `Cannot approve leave extending past employee relieving date (${relievingDate}).`
          );
          err.statusCode = 400;
          throw err;
        }

        const balRef = db.doc(`companies/${caller.companyId}/leave_balances/${targetEmpId}`);
        const attSettingsRef = db.doc(`companies/${caller.companyId}/settings/attendance`);
        const lt = String(reqData.leaveType || '');
        const ltLower = lt.toLowerCase();
        const isCompOff = ltLower.includes('comp');
        const isPermission = reqData.category === 'Permission' || ltLower.includes('permission');
        const isHalfDayReq = ltLower.includes('half day') || Number(reqData.days) === 0.5;
        const isUnpaidReq = reqData.isPaid === false || ltLower.includes('unpaid') || ltLower.includes('lop');
        const isSpecialLeave = ltLower.includes('maternity') || ltLower.includes('paternity');

        // Read balance, attendance, regularizations, settings, policy versions AND Comp Off ledger BEFORE any writes
        const [balSnap, attSettingsSnap, attPolicyVersion, leavePolicy, attSnap, regsSnap, compOffSnap] =
          await Promise.all([
            tx.get(balRef),
            tx.get(attSettingsRef),
            loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, fromDate),
            loadEffectiveLeavePolicyInTx(tx, db, caller.companyId, fromDate),
            !isPermission
              ? tx.get(
                db
                  .collection(`companies/${caller.companyId}/attendance`)
                  .where('employeeId', '==', targetEmpId)
              )
              : Promise.resolve(null),
            !isPermission
              ? tx.get(
                db
                  .collection(`companies/${caller.companyId}/regularization_requests`)
                  .where('employeeId', '==', targetEmpId)
                  .where('status', '==', 'Approved')
              )
              : Promise.resolve(null),
            isCompOff
              ? tx.get(
                db
                  .collection(`companies/${caller.companyId}/comp_off_ledger`)
                  .where('employeeId', '==', targetEmpId)
                  .where('status', '==', 'Available')
              )
              : Promise.resolve(null),
          ]);

        const attSettings = attSettingsSnap.exists ? attSettingsSnap.data() : null;
        const effectiveAttPolicy = attPolicyVersion || attSettings;
        const tenantTz = validateEffectivePolicyTimezone(attPolicyVersion, attSettings);
        const tenantNow = getCompanyNowParts(tenantTz);

        // Mutual exclusion check on approval
        if (!isPermission && attSnap && regsSnap) {
          const workingDates = getWorkingDatesFromSettings(
            fromDate,
            isHalfDayReq ? fromDate : toDate,
            effectiveAttPolicy
          );
          const computedApprovedDates =
            Array.isArray(reqData.approvedDates) && reqData.approvedDates.length > 0
              ? (reqData.approvedDates as string[])
              : calculateLeaveDaysAndDates({
                fromDate,
                toDate: isHalfDayReq ? fromDate : toDate,
                isHalfDay: isHalfDayReq,
                isPermission: false,
                sandwichLeaveEnabled: Boolean(leavePolicy?.sandwichLeaveEnabled),
                workingDates,
              }).activeDates;
          const approvedRegDates = new Set(regsSnap.docs.map((d) => String(d.data().date || '').trim()));
          const workedAttByDate = new Map<string, Record<string, any>>();
          for (const d of attSnap.docs) {
            const rec = d.data();
            const dDate = String(rec.date || '').trim();
            if (dDate && isWorkedAttendanceDoc(rec)) {
              workedAttByDate.set(dDate, rec);
            }
          }
          for (const wd of computedApprovedDates) {
            if (approvedRegDates.has(wd)) {
              const err: any = new Error(
                `Cannot approve leave: mutually exclusive with Approved Regularization on ${wd}.`
              );
              err.statusCode = 409;
              throw err;
            }
            const attOnDate = workedAttByDate.get(wd);
            if (attOnDate && (!isHalfDayReq || String(attOnDate.status || '') === 'Present')) {
              const err: any = new Error(
                `Cannot approve leave: attendance (${attOnDate.status || 'Checked In'}) already exists on ${wd}.`
              );
              err.statusCode = 409;
              throw err;
            }
          }
        }

        const bal = balSnap.data() || {
          casualLeave: { available: 12, total: 12, used: 0 },
          sickLeave: { available: 8, total: 8, used: 0 },
          earnedLeave: { available: 18, total: 18, used: 0 },
          permissionsRemaining: 2,
          permissionsTotal: 2,
        };
        const beforeBalSnapshot = JSON.parse(JSON.stringify(bal));
        const days = isHalfDayReq ? 0.5 : Math.max(0.5, Number(reqData.days || 1));
        let handledByLedger = false;

        if (isPermission) {
          if ((bal.permissionsRemaining || 0) < 1) {
            const err: any = new Error('Insufficient monthly permission quota.');
            err.statusCode = 400;
            throw err;
          }
          bal.permissionsRemaining = bal.permissionsRemaining - 1;
        } else if (isUnpaidReq) {
          bal.unpaidLeaveUsed = Number(((bal.unpaidLeaveUsed || 0) + days).toFixed(1));
        } else if (isCompOff) {
          if (days !== 1) {
            const err: any = new Error('Compensatory Off approval requires whole-day (1 day) per credit.');
            err.statusCode = 400;
            throw err;
          }
          const submissionDateForCheck = String(reqData.appliedDate || tenantNow.dateStr);
          const availableCredits = (compOffSnap?.docs || [])
            .map((d) => ({ ref: d.ref, data: d.data() }))
            .filter((c) => isCompOffCreditEligibleForLeave(c.data as any, String(reqData.fromDate || ''), submissionDateForCheck))
            .sort((a, b) => String(a.data.earnedDate || '').localeCompare(String(b.data.earnedDate || '')));
          if (availableCredits.length < 1) {
            const err: any = new Error(
              `No eligible unused Comp Off credit remaining for ${targetEmpId} on ${reqData.fromDate}.`
            );
            err.statusCode = 400;
            throw err;
          }
          const consumed = availableCredits[0];
          tx.update(consumed.ref, {
            status: 'Used',
            usedLeaveRequestId: requestId,
            usedDate: reqData.fromDate,
            usedAt: reviewedAt,
          });
          bal.specialLeaveUsed = Number(((bal.specialLeaveUsed || 0) + 1).toFixed(1));
        } else if (isSpecialLeave) {
          bal.specialLeaveUsed = Number(((bal.specialLeaveUsed || 0) + days).toFixed(1));
        } else if (leavePolicy || (reqData.categoryCode && reqData.policyVersionId && reqData.leaveYearKey)) {
          const resolvedCat = leavePolicy
            ? resolvePolicyCategoryForLeave(leavePolicy, {
              categoryCode: reqData.categoryCode ? String(reqData.categoryCode) : undefined,
              leaveType: lt,
            })
            : null;
          const catCode = String(reqData.categoryCode || resolvedCat?.code || '').trim().toUpperCase();
          if (!catCode) {
            const err: any = new Error(`Leave category "${lt}" is not enabled in the active leave policy.`);
            err.statusCode = 400;
            throw err;
          }
          const isPolicyCategoryUnpaid =
            reqData.isPaid === false ||
            (typeof reqData.isPaid !== 'boolean' && Boolean(resolvedCat && !resolvedCat.isPaid));
          if (isPolicyCategoryUnpaid) {
            bal.unpaidLeaveUsed = Number(((bal.unpaidLeaveUsed || 0) + days).toFixed(1));
          } else {
            const catBal = bal.categories?.[catCode];
            const wasReserved = Boolean(
              reqData.isPaid !== false &&
              reqData.categoryCode &&
              reqData.policyVersionId &&
              reqData.leaveYearKey
            );
            const effectiveAvailable =
              Number(catBal?.available ?? 0) + (wasReserved ? Math.min(days, Number(catBal?.pendingReserved ?? 0)) : 0);
            if (effectiveAvailable < days) {
              const err: any = new Error(
                `Insufficient ${resolvedCat?.name || catCode} (${catCode}) balance (${Number(catBal?.available ?? 0)} available).`
              );
              err.statusCode = 400;
              throw err;
            }
            const leaveYearKey = String(
              reqData.leaveYearKey ||
              (leavePolicy
                ? computeLeaveYearBounds(
                  leavePolicy.leaveYearType,
                  leavePolicy.leaveYearStartMonth,
                  leavePolicy.leaveYearStartDay,
                  fromDate
                ).leaveYearKey
                : fromDate.slice(0, 4))
            );
            const policyVersionId = String(reqData.policyVersionId || leavePolicy?.activeVersionId || 'legacy');
            await appendLeaveLedgerEntryInTx(tx, db, {
              companyId: caller.companyId,
              entry: {
                id: `LUSE_${requestId}`,
                companyId: caller.companyId,
                employeeId: targetEmpId,
                categoryCode: catCode,
                leaveYearKey,
                periodKey: fromDate.slice(0, 7),
                txType: 'LEAVE_USAGE',
                daysDelta: -days,
                reservedDelta: wasReserved ? -days : 0,
                policyVersionId,
                referenceId: requestId,
                reason: String(reqData.reason || 'Approved leave'),
                createdAt: reviewedAt,
                actorId: caller.employeeId,
              },
              categoryName: resolvedCat?.name || catCode,
              annualEntitlement: Number(resolvedCat?.annualEntitlement || 0),
            });
            handledByLedger = true;
          }
        } else {
          const key = lt.includes('Sick') ? 'sickLeave' : lt.includes('Earned') ? 'earnedLeave' : 'casualLeave';
          if ((bal[key]?.available || 0) < days) {
            const err: any = new Error(`Insufficient ${key} balance (${bal[key]?.available || 0} available).`);
            err.statusCode = 400;
            throw err;
          }
          bal[key] = {
            ...bal[key],
            available: Number((bal[key].available - days).toFixed(1)),
            used: Number(((bal[key].used || 0) + days).toFixed(1)),
          };
        }

        if (!handledByLedger) {
          tx.set(balRef, { ...bal, updatedAt: reviewedAt }, { merge: true });
        }

        if (reqData.fromDate <= tenantNow.dateStr && tenantNow.dateStr <= reqData.toDate && !isPermission) {
          tx.update(empRef, {
            todayStatus: isHalfDayReq ? 'Half Day Leave' : 'Leave',
            todayDate: tenantNow.dateStr,
            updatedAt: reviewedAt,
          });
        }

        beforeAudit = { status: reqData.status, balance: beforeBalSnapshot };
        afterAudit = { status: decision, balance: bal, days, handledByLedger };
      }

      if (entity === 'regularization' && decision === 'Approved') {
        const regDate = String(reqData.date || '').trim();
        if (joiningDate && regDate < joiningDate) {
          const err: any = new Error(
            `Cannot approve regularization prior to employee joining date (${joiningDate}).`
          );
          err.statusCode = 400;
          throw err;
        }
        if (relievingDate && regDate > relievingDate) {
          const err: any = new Error(
            `Cannot approve regularization past employee relieving date (${relievingDate}).`
          );
          err.statusCode = 400;
          throw err;
        }

        const regShiftId = reqData.shiftId ? String(reqData.shiftId).trim() : '';
        const attId = reqData.attendanceDocId
          ? String(reqData.attendanceDocId).trim()
          : regShiftId
            ? `${targetEmpId}_${regDate}__${regShiftId}`
            : `${targetEmpId}_${regDate}`;
        const attRef = db.doc(`companies/${caller.companyId}/attendance/${attId}`);

        const [preEmpSnap, migSnap] = await Promise.all([
          empRef.get(),
          db.doc(`companies/${caller.companyId}/settings/attendance_migration`).get(),
        ]);
        const observedRevision = readShiftAssignmentRevision(preEmpSnap.exists ? preEmpSnap.data() : null);
        const backfillDone = migSnap.exists && migSnap.data()?.shiftAssignmentBackfillCompleted === true;
        const historicalAssignDocs: Array<Record<string, any>> = [];
        if (backfillDone) {
          let cursorDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
          let scanned = 0;
          for (let page = 0; page < 4; page += 1) {
            let q = empRef
              .collection('shift_assignments')
              .where('effectiveToSortKey', '>=', regDate)
              .orderBy('effectiveToSortKey', 'asc')
              .limit(50);
            if (cursorDoc) q = q.startAfter(cursorDoc);
            const pSnap = await q.get();
            for (const d of pSnap.docs) {
              historicalAssignDocs.push(d.data());
              scanned += 1;
            }
            if (pSnap.size < 50) break;
            cursorDoc = pSnap.docs[pSnap.docs.length - 1];
            if (scanned >= MAX_HISTORICAL_ASSIGNMENT_SCAN) {
              const probe = await empRef
                .collection('shift_assignments')
                .where('effectiveToSortKey', '>=', regDate)
                .orderBy('effectiveToSortKey', 'asc')
                .startAfter(cursorDoc)
                .limit(1)
                .get();
              if (!probe.empty) {
                const err: any = new Error(
                  `Historical shift assignment scan exceeded ${MAX_HISTORICAL_ASSIGNMENT_SCAN} documents.`
                );
                err.statusCode = 409;
                err.code = 'HISTORICAL_ASSIGNMENT_SCAN_LIMIT_EXCEEDED';
                throw err;
              }
            }
          }
        } else {
          const fallbackSnap = await empRef
            .collection('shift_assignments')
            .limit(MAX_HISTORICAL_ASSIGNMENT_SCAN + 1)
            .get();
          if (fallbackSnap.size > MAX_HISTORICAL_ASSIGNMENT_SCAN) {
            const err: any = new Error(
              `Shift assignment scan exceeded ${MAX_HISTORICAL_ASSIGNMENT_SCAN} documents.`
            );
            err.statusCode = 409;
            err.code = 'HISTORICAL_ASSIGNMENT_SCAN_LIMIT_EXCEEDED';
            throw err;
          }
          for (const d of fallbackSnap.docs) historicalAssignDocs.push(d.data());
        }

        const [attSnap, approvedLeavesSnap, policyVersion, attSettingsSnap, dateAttSnap, pendingOtSnap] = await Promise.all([
          tx.get(attRef),
          tx.get(
            db
              .collection(`companies/${caller.companyId}/leave_requests`)
              .where('employeeId', '==', targetEmpId)
              .where('status', '==', 'Approved')
          ),
          loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, regDate),
          tx.get(db.doc(`companies/${caller.companyId}/settings/attendance`)),
          tx.get(
            db
              .collection(`companies/${caller.companyId}/attendance`)
              .where('employeeId', '==', targetEmpId)
              .where('date', '==', regDate)
          ),
          tx.get(
            db
              .collection(`companies/${caller.companyId}/overtime_requests`)
              .where('employeeId', '==', targetEmpId)
              .where('date', '==', regDate)
          ),
        ]);
        if (readShiftAssignmentRevision(targetEmp) !== observedRevision) {
          const err: any = new Error('Shift assignments modified concurrently; please retry.');
          err.statusCode = 409;
          err.code = 'SHIFT_ASSIGNMENTS_MODIFIED_RETRY';
          throw err;
        }
        const attSettings = attSettingsSnap.exists ? attSettingsSnap.data() || {} : {};

        const tenantTz = validateEffectivePolicyTimezone(
          policyVersion,
          attSettingsSnap.exists ? attSettings : null
        );
        const tenantNow = getCompanyNowParts(tenantTz);
        if (regDate > tenantNow.dateStr) {
          const err: any = new Error(
            `Cannot approve regularization for future date ${regDate} (company today is ${tenantNow.dateStr}).`
          );
          err.statusCode = 400;
          throw err;
        }

        const resolvedShifts = resolveShiftsFromAssignments({
          assignments: historicalAssignDocs as any,
          shiftDate: regDate,
          policyVersion,
          legacySettings: attSettings,
          timeZone: tenantTz,
        });
        const regShift =
          (regShiftId
            ? resolvedShifts.find((s) => s.shift.shiftId === regShiftId)
            : resolvedShifts[0]) || resolvedShifts[0];
        const isOvernightReg = Boolean(regShift?.isOvernight);

        const conflictingLeave = approvedLeavesSnap.docs
          .map((d) => d.data())
          .find((l) => isApprovedFullLeaveDoc(l) && isLeaveActiveOnDate(l, regDate));
        if (conflictingLeave) {
          const err: any = new Error(
            `Cannot approve regularization on ${regDate}: mutually exclusive with Approved full-day leave (${conflictingLeave.leaveType}).`
          );
          err.statusCode = 409;
          throw err;
        }

        const existingAtt = attSnap.exists ? attSnap.data()! : {};
        const regPunchType = String(reqData.punchType || 'Both (Full Day)').trim();
        const existingCheckIn = existingAtt.checkIn ? String(existingAtt.checkIn).trim() : '';
        const existingCheckOut = existingAtt.checkOut ? String(existingAtt.checkOut).trim() : '';

        let finalCheckIn: string;
        let finalCheckOut: string | null;
        if (regPunchType === 'Missed Check Out') {
          finalCheckIn = existingCheckIn || String(reqData.requestedCheckIn || '').trim();
          finalCheckOut = String(reqData.requestedCheckOut || '').trim() || existingCheckOut || null;
        } else if (regPunchType === 'Missed Check In') {
          finalCheckIn = String(reqData.requestedCheckIn || '').trim() || existingCheckIn;
          finalCheckOut = existingCheckOut || String(reqData.requestedCheckOut || '').trim() || null;
        } else {
          finalCheckIn = String(reqData.requestedCheckIn || '').trim() || existingCheckIn;
          finalCheckOut = String(reqData.requestedCheckOut || '').trim() || existingCheckOut || null;
        }

        const inMins = finalCheckIn ? parseClockToMinutes(finalCheckIn) : null;
        const outMins = finalCheckOut ? parseClockToMinutes(finalCheckOut) : null;
        if (inMins !== null && outMins !== null && !isOvernightReg && outMins <= inMins) {
          const err: any = new Error(
            `Cannot approve regularization: check-out (${finalCheckOut}) must be after check-in (${finalCheckIn}).`
          );
          err.statusCode = 400;
          throw err;
        }

        const grossWorkedMinutes =
          inMins !== null && outMins !== null
            ? outMins > inMins
              ? outMins - inMins
              : isOvernightReg && outMins < inMins
                ? 1440 - inMins + outMins
                : 0
            : typeof existingAtt.grossWorkedMinutes === 'number'
              ? existingAtt.grossWorkedMinutes
              : typeof existingAtt.workingMinutes === 'number'
                ? existingAtt.workingMinutes
                : 0;
        const existingBreaks = Array.isArray(existingAtt.breaks) ? existingAtt.breaks : [];
        const deductedBreakMinutes = computeBreakDeductionMinutes(
          grossWorkedMinutes,
          existingBreaks,
          regShift?.shift.breakPolicy
        );
        const workingMinutes = Math.max(0, grossWorkedMinutes - deductedBreakMinutes);
        const workingHours =
          workingMinutes > 0
            ? `${Math.floor(workingMinutes / 60)}h ${workingMinutes % 60}m`
            : existingAtt.workingHours || (finalCheckIn && !finalCheckOut ? 'In Progress' : '0h 0m');

        const resolvedReg = resolveDailyAttendanceStatus({
          employee: {
            employeeId: targetEmpId,
            joiningDate: targetEmp.joiningDate,
            relievingDate: targetEmp.relievingDate,
          },
          dateStr: regDate,
          nowIst: tenantNow,
          policy: policyVersion
            ? ({ ...policyVersion, defaultShiftId: regShift?.shift.shiftId || policyVersion.defaultShiftId } as any)
            : (attSettings as any),
          attendanceRecord: {
            ...existingAtt,
            checkIn: finalCheckIn,
            checkOut: finalCheckOut,
            workingMinutes,
            status: 'Present',
          } as any,
          regularizationsForDate: [
            {
              ...(reqData as any),
              status: 'Approved',
              requestedCheckIn: finalCheckIn,
              requestedCheckOut: finalCheckOut,
            },
          ],
        });

        const otCalc = computeOvertimeMinutes({
          netWorkedMinutes: workingMinutes,
          shift: regShift?.shift,
          isWeeklyOff: resolvedReg.isWeekend,
          isHoliday: resolvedReg.isHoliday,
        });
        const otAutoApprove = regShift?.shift.overtimePolicy?.requiresApproval === false;
        const regOtStatus =
          otCalc.overtimeMinutes > 0
            ? existingAtt.overtimeStatus === 'Approved' || otAutoApprove
              ? 'Approved'
              : 'Pending'
            : 'None';
        const regApprovedOt =
          otCalc.overtimeMinutes > 0 && regOtStatus === 'Approved' ? otCalc.overtimeMinutes : 0;

        const storedRegStatus =
          (resolvedReg.isWeekend && !resolvedReg.isHoliday) ||
            (resolvedReg.status === 'Holiday' && resolvedReg.isWorkedOffDay)
            ? 'Present'
            : resolvedReg.status === 'Present' ||
              resolvedReg.status === 'Half Day' ||
              resolvedReg.status === 'Absent' ||
              resolvedReg.status === 'Incomplete'
              ? resolvedReg.status
              : 'Present';

        const isMultiShiftReg =
          Boolean(policyVersion?.allowMultipleShiftsPerDay) ||
          resolvedShifts.length > 1 ||
          existingAtt.recordKind === 'shift';

        const regAttRecord = {
          ...existingAtt,
          id: attId,
          companyId: caller.companyId,
          employeeId: targetEmpId,
          employeeName: targetEmp.fullName || targetEmpId,
          managerEmployeeId: normEmpMgr,
          date: regDate,
          dayName: existingAtt.dayName || getWeekdayNameFromIso(regDate),
          shiftId: regShift?.shift.shiftId || existingAtt.shiftId || 'DEFAULT',
          recordKind: existingAtt.recordKind || (isMultiShiftReg ? 'shift' : 'single_shift'),
          isOvernight: isOvernightReg,
          checkIn: finalCheckIn,
          checkOut: finalCheckOut,
          grossWorkedMinutes,
          deductedBreakMinutes,
          netWorkedMinutes: workingMinutes,
          workingMinutes,
          workingHours,
          overtimeMinutes: otCalc.overtimeMinutes,
          overtimeStatus: regOtStatus,
          approvedOvertimeMinutes: regApprovedOt,
          status: storedRegStatus,
          isLate: resolvedReg.isLate,
          lateMinutes: resolvedReg.lateMinutes,
          isEarlyDeparture: resolvedReg.isEarlyDeparture,
          earlyDepartureMinutes: resolvedReg.earlyDepartureMinutes,
          payableDays: resolvedReg.payableDays,
          lossOfPayDays: resolvedReg.lossOfPayDays,
          note: `Regularized by ${reviewerLabel}: ${reqData.reason || 'Approved'}`,
        };
        const matchingOtDocs = pendingOtSnap.docs.filter((d) => {
          const od = d.data();
          if (od.attendanceDocId) return String(od.attendanceDocId).trim() === attId;
          if (od.shiftId && regAttRecord.shiftId) return String(od.shiftId).trim() === regAttRecord.shiftId;
          return !isMultiShiftReg;
        });
        const hasExportedApprovedOt =
          Boolean(existingAtt.payrollExportBatchId) ||
          matchingOtDocs.some((d) => {
            const od = d.data();
            return od.status === 'Approved' && Boolean(od.payrollExportBatchId);
          });
        const autoOtId = `OT_AUTO_${attId}`;
        const shouldCreateAutoOt =
          otCalc.overtimeMinutes > 0 &&
          otAutoApprove &&
          !hasExportedApprovedOt &&
          !matchingOtDocs.some((d) => {
            const od = d.data();
            return od.status === 'Pending' || (od.status === 'Approved' && !od.payrollExportBatchId);
          });

        tx.set(attRef, {
          ...regAttRecord,
          ...(shouldCreateAutoOt ? { overtimeRequestId: autoOtId } : {}),
        });

        // Reconcile Pending and already-Approved unexported overtime_requests docs with regularized hours/OT
        for (const otDoc of matchingOtDocs) {
          const od = otDoc.data();
          if (od.status === 'Approved' && od.payrollExportBatchId) {
            continue;
          }
          if (od.status !== 'Pending' && od.status !== 'Approved') {
            continue;
          }
          if (otCalc.overtimeMinutes <= 0) {
            tx.update(otDoc.ref, {
              status: 'Rejected',
              calculatedOvertimeMinutes: 0,
              requestedOvertimeMinutes: 0,
              approvedOvertimeMinutes: 0,
              netWorkedMinutes: workingMinutes,
              reviewedBy: reviewerLabel,
              reviewedAt,
              remarks: 'Superseded by regularization approval (no eligible overtime).',
              updatedAt: reviewedAt,
            });
          } else if (od.status === 'Pending' && otAutoApprove) {
            tx.update(otDoc.ref, {
              status: 'Approved',
              calculatedOvertimeMinutes: otCalc.overtimeMinutes,
              requestedOvertimeMinutes: otCalc.overtimeMinutes,
              approvedOvertimeMinutes: otCalc.overtimeMinutes,
              netWorkedMinutes: workingMinutes,
              reviewedBy: reviewerLabel,
              reviewedAt,
              remarks: 'Auto-approved via regularization approval.',
              updatedAt: reviewedAt,
            });
          } else if (od.status === 'Approved') {
            tx.update(otDoc.ref, {
              calculatedOvertimeMinutes: otCalc.overtimeMinutes,
              requestedOvertimeMinutes: otCalc.overtimeMinutes,
              approvedOvertimeMinutes: otCalc.overtimeMinutes,
              netWorkedMinutes: workingMinutes,
              updatedAt: reviewedAt,
            });
          } else {
            tx.update(otDoc.ref, {
              calculatedOvertimeMinutes: otCalc.overtimeMinutes,
              requestedOvertimeMinutes: otCalc.overtimeMinutes,
              netWorkedMinutes: workingMinutes,
              updatedAt: reviewedAt,
            });
          }
        }

        if (shouldCreateAutoOt) {
          const autoOtRef = db.doc(`companies/${caller.companyId}/overtime_requests/${autoOtId}`);
          tx.set(autoOtRef, {
            id: autoOtId,
            companyId: caller.companyId,
            employeeId: targetEmpId,
            employeeName: targetEmp.fullName || targetEmpId,
            managerEmployeeId: normEmpMgr,
            date: regDate,
            shiftId: regAttRecord.shiftId,
            attendanceDocId: attId,
            calculatedOvertimeMinutes: otCalc.overtimeMinutes,
            requestedOvertimeMinutes: otCalc.overtimeMinutes,
            approvedOvertimeMinutes: otCalc.overtimeMinutes,
            netWorkedMinutes: workingMinutes,
            reason: 'Auto-approved per shift overtime policy during regularization approval.',
            status: 'Approved',
            autoApproved: true,
            appliedDate: regDate,
            reviewedBy: reviewerLabel,
            reviewedAt,
            createdAt: reviewedAt,
            updatedAt: reviewedAt,
          });
        }

        if (isMultiShiftReg && resolvedShifts.length > 1) {
          const siblingDocs: Array<Record<string, any>> = dateAttSnap.docs
            .filter((d) => d.id !== attId && d.data()?.recordKind === 'shift')
            .map((d) => d.data());
          siblingDocs.push(regAttRecord);
          await syncMultiShiftCanonicalRollupInTx({
            tx,
            db,
            companyId: caller.companyId,
            employeeId: targetEmpId,
            employeeName: targetEmp.fullName || targetEmpId,
            managerEmployeeId: normEmpMgr,
            joiningDate: targetEmp.joiningDate,
            relievingDate: targetEmp.relievingDate,
            shiftDate: regDate,
            dayName: String(regAttRecord.dayName || getWeekdayNameFromIso(regDate)),
            policyVersion,
            settings: attSettings,
            shiftDocs: siblingDocs,
            expectedShiftCount: resolvedShifts.length,
            nowIst: { dateStr: tenantNow.dateStr, minutesSinceMidnight: tenantNow.minutesSinceMidnight },
          });
        }

        if (regDate === tenantNow.dateStr) {
          tx.update(empRef, {
            todayStatus: storedRegStatus,
            todayDate: tenantNow.dateStr,
            todayCheckIn: finalCheckIn,
            todayCheckOut: finalCheckOut,
            updatedAt: reviewedAt,
          });
        }

        beforeAudit = {
          status: reqData.status,
          attendanceStatus: existingAtt.status || null,
          checkIn: existingCheckIn || null,
          checkOut: existingCheckOut || null,
        };
        afterAudit = {
          status: decision,
          attendanceStatus: storedRegStatus,
          date: regDate,
          checkIn: finalCheckIn,
          checkOut: finalCheckOut,
          payableDays: resolvedReg.payableDays,
          lossOfPayDays: resolvedReg.lossOfPayDays,
        };
      }

      tx.update(reqRef, {
        status: decision,
        reviewedBy: reviewerLabel,
        reviewedByEmployeeId: caller.employeeId,
        reviewedAt,
        ...(trimmedRemarks ? { adminRemarks: trimmedRemarks } : {}),
      });

      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: caller.role,
        action: `${entity.toUpperCase()}_${decision.toUpperCase()}`,
        targetType: entity,
        targetId: requestId,
        ipAddress: getClientIp(req),
        before: beforeAudit,
        after: afterAudit,
        details: { targetEmployeeId: targetEmpId, remarks: trimmedRemarks || null },
      });

      const isPermissionDecision =
        entity === 'leave' &&
        (reqData.category === 'Permission' || String(reqData.leaveType || '').toLowerCase().includes('permission'));
      return { requestId, status: decision, targetEmpId, isPermissionDecision };
    });

    try {
      const empRecipient = await resolveEmployeeRecipient(db, caller.companyId, outcome.targetEmpId);
      if (empRecipient) {
        const isLeaveEntity = entity === 'leave';
        const isPerm = Boolean(outcome.isPermissionDecision);
        const approved = outcome.status === 'Approved';
        const statusWord = approved ? 'Approved' : 'Rejected';
        const eventType = isPerm
          ? `PERMISSION_${String(outcome.status).toUpperCase()}`
          : `${entity.toUpperCase()}_${String(outcome.status).toUpperCase()}`;
        const title = isPerm
          ? `Permission Request ${statusWord}`
          : isLeaveEntity
            ? `Leave Request ${statusWord}`
            : `Regularization Request ${statusWord}`;
        const message = isPerm
          ? `Your permission request (${outcome.requestId}) was ${statusWord.toLowerCase()}.`
          : isLeaveEntity
            ? `Your leave request (${outcome.requestId}) was ${statusWord.toLowerCase()}.`
            : `Your attendance regularization request (${outcome.requestId}) was ${statusWord.toLowerCase()}.`;

        await dispatchNotificationSafely(
          {
            eventType,
            companyId: caller.companyId,
            category: isLeaveEntity ? 'leave' : 'attendance',
            title,
            message,
            entityType: isLeaveEntity ? 'leave_request' : 'regularization_request',
            entityId: outcome.requestId,
            actionUrl: isLeaveEntity ? '/leave' : '/attendance-history',
            idempotencyKey: `approval_decision:${caller.companyId}:${entity}:${outcome.requestId}:${outcome.status}`,
          },
          [empRecipient],
          { db, excludeUid: caller.uid }
        );
      }
    } catch (notifErr: any) {
      console.warn(`[notification] approval decision dispatch skipped: ${String(notifErr?.message || 'unknown').slice(0, 120)}`);
    }

    return sendJson(res, 200, {
      requestId: outcome.requestId,
      status: outcome.status,
      targetEmpId: outcome.targetEmpId,
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, { error: err?.message || 'Approval operation failed.' });
  }
}
