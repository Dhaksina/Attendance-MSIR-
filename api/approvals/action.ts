import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  dispatchNotificationSafely,
  resolveApproverRecipients,
  resolveEmployeeRecipient,
} from '../_lib/notificationService';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  getIstNowParts,
  normalizeOptionalEmployeeId,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import { parseIsoDateParts } from '../claims/_shared.js';
import { isCompOffCreditEligibleForLeave } from '../../src/utils/compOffHelpers.js';

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DEFAULT_WEEKLY_OFFS = [0, 6];
const DEFAULT_HOLIDAYS_SET = new Set([
  '2026-01-01', '2026-01-15', '2026-01-26', '2026-03-04', '2026-04-03',
  '2026-04-14', '2026-05-01', '2026-08-15', '2026-09-17', '2026-10-02',
  '2026-10-20', '2026-11-08', '2026-12-25',
  '2027-01-01', '2027-01-15', '2027-01-26', '2027-03-22', '2027-03-26',
  '2027-04-14', '2027-05-01', '2027-08-15', '2027-10-02', '2027-10-10',
  '2027-10-29', '2027-12-25',
]);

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
    : DEFAULT_HOLIDAYS_SET;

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

function isApprovedFullLeaveDoc(l: Record<string, any>): boolean {
  if (l.status !== 'Approved') return false;
  const ltLower = String(l.leaveType || '').toLowerCase();
  const isPerm = l.category === 'Permission' || ltLower.includes('permission');
  const isHalf = ltLower.includes('half day') || Number(l.days) === 0.5;
  return !isPerm && !isHalf;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  const body = (req.body || {}) as Record<string, any>;
  const reqAction = String(body.action || '').trim();
  const db = getAdminDb();
  const ist = getIstNowParts();

  // ------------------------------------------------------------------
  // D5 & H-09: VERIFIED EMPLOYEE REQUEST SUBMISSION / CANCELLATION ROUTES
  // ------------------------------------------------------------------
  if (reqAction === 'submit_leave' || reqAction === 'cancel_leave' || reqAction === 'submit_regularization') {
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

        return sendJson(res, 200, { success: true, requestId });
      } catch (err: any) {
        return sendJson(res, err?.statusCode || 500, { error: err?.message || 'Cancel failed.' });
      }
    }

    if (reqAction === 'submit_leave') {
      const category = body.category === 'Permission' ? 'Permission' : 'Leave';
      const leaveType = String(body.leaveType || '').trim();
      const fromDate = String(body.fromDate || '').trim();
      const toDate = String(body.toDate || fromDate).trim();
      const reason = String(body.reason || '').trim().slice(0, 600);
      const permissionTime = body.permissionTime ? String(body.permissionTime).trim().slice(0, 60) : undefined;
      const attachmentName = body.attachmentName ? String(body.attachmentName).trim().slice(0, 160) : undefined;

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
          const [empSnap, attSettingsSnap, balSnap, existingLeavesSnap, compOffSnap, attSnap, regsSnap] =
            await Promise.all([
              tx.get(empRef),
              tx.get(attSettingsRef),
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

          const attSettings = attSettingsSnap.exists ? attSettingsSnap.data() : null;
          const workingDates = getWorkingDatesFromSettings(fromDate, effTo, attSettings);
          let computedDays = 0;
          if (isPermission) {
            computedDays = 0.25;
          } else {
            if (workingDates.length <= 0) {
              const err: any = new Error(
                'Selected date range contains only configured weekly offs or holidays (0 working days).'
              );
              err.statusCode = 400;
              throw err;
            }
            computedDays = isHalfDay ? 0.5 : workingDates.length;
          }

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
            return String(l.fromDate) <= effTo && fromDate <= String(l.toDate || l.fromDate);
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

            for (const wd of workingDates) {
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

          // Pre-check available balances
          const bal = balSnap.data() || {
            casualLeave: { available: 12, total: 12, used: 0 },
            sickLeave: { available: 8, total: 8, used: 0 },
            earnedLeave: { available: 18, total: 18, used: 0 },
            permissionsRemaining: 2,
          };
          if (isPermission) {
            if ((bal.permissionsRemaining || 0) < 1) {
              const err: any = new Error('Insufficient monthly permission quota.');
              err.statusCode = 400;
              throw err;
            }
          } else if (isCompOff) {
            const eligibleCompOffs = compOffSnap.docs.filter((d) =>
              isCompOffCreditEligibleForLeave(d.data() as any, fromDate, ist.dateStr)
            );
            if (eligibleCompOffs.length < 1) {
              const err: any = new Error(
                `No eligible Comp Off credit for ${fromDate}. Credits must already be awarded, fall in ${fromDate.slice(0, 7)}, and be used only for dates after the credit award date.`
              );
              err.statusCode = 400;
              throw err;
            }
          } else if (!isUnpaid && !isSpecial) {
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
            reason,
            status: 'Pending',
            appliedDate: ist.dateStr,
            createdAt: new Date().toISOString(),
          };
          if (permissionTime) docPayload.permissionTime = permissionTime;
          if (attachmentName) docPayload.attachmentName = attachmentName;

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

    if (!parseIsoDateParts(date) || date > ist.dateStr) {
      return sendJson(res, 400, {
        error: `Valid past or current regularization date (<= ${ist.dateStr}) is required.`,
      });
    }
    if (reason.length < 3) {
      return sendJson(res, 400, { error: 'Reason (at least 3 characters) is required for regularization.' });
    }

    const requestId = `REG-${Date.now()}-${crypto.randomInt(100, 999)}`;
    const empRef = db.doc(`companies/${caller.companyId}/employees/${caller.employeeId}`);
    const attRef = db.doc(`companies/${caller.companyId}/attendance/${caller.employeeId}_${date}`);
    const reqRef = db.doc(`companies/${caller.companyId}/regularization_requests/${requestId}`);

    try {
      const created = await db.runTransaction(async (tx) => {
        const [empSnap, attSnap, existingSnap, approvedLeavesSnap] = await Promise.all([
          tx.get(empRef),
          tx.get(attRef),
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
        ]);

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
          if (inM !== null && outM <= inM) {
            const err: any = new Error(
              `Requested check-out (${finalCheckOut}) must be after existing check-in (${finalCheckIn}).`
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
            if (outM === null || outM <= inM) {
              const err: any = new Error(
                `Check-out (${finalCheckOut}) must be a valid time after requested check-in (${finalCheckIn}).`
              );
              err.statusCode = 400;
              throw err;
            }
          }
        } else {
          const inM = parseClockToMinutes(finalCheckIn);
          const outM = parseClockToMinutes(finalCheckOut);
          if (inM === null || outM === null || outM <= inM) {
            const err: any = new Error('Valid requested check-in and check-out times (check-out after check-in) are required.');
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
          const st = d.data().status;
          return st === 'Pending' || st === 'Approved';
        });
        if (dup) {
          const err: any = new Error(
            `A ${dup.data().status} regularization request already exists for ${date}.`
          );
          err.statusCode = 409;
          throw err;
        }

        const conflictLeave = approvedLeavesSnap.docs
          .map((d) => d.data())
          .find((l) => {
            if (!isApprovedFullLeaveDoc(l)) return false;
            const f = String(l.fromDate || '').trim();
            const t = String(l.toDate || f).trim();
            return Boolean(f && date >= f && date <= t);
          });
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
          punchType,
          requestedCheckIn: finalCheckIn,
          requestedCheckOut: finalCheckOut,
          existingCheckInSnapshot: existingCheckIn || null,
          existingCheckOutSnapshot: existingCheckOut || null,
          category: regCategory,
          reason,
          status: 'Pending',
          appliedDate: ist.dateStr,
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
      });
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

  const { entity, requestId, decision, remarks } = (req.body || {}) as {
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
        const isUnpaidReq = ltLower.includes('unpaid') || ltLower.includes('lop');
        const isSpecialLeave = ltLower.includes('maternity') || ltLower.includes('paternity');

        // Read balance, attendance, regularizations, settings AND Comp Off ledger BEFORE any writes
        const [balSnap, attSettingsSnap, attSnap, regsSnap, compOffSnap] = await Promise.all([
          tx.get(balRef),
          tx.get(attSettingsRef),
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

        // Mutual exclusion check on approval
        if (!isPermission && attSnap && regsSnap) {
          const attSettings = attSettingsSnap.exists ? attSettingsSnap.data() : null;
          const workingDates = getWorkingDatesFromSettings(fromDate, isHalfDayReq ? fromDate : toDate, attSettings);
          const approvedRegDates = new Set(regsSnap.docs.map((d) => String(d.data().date || '').trim()));
          const workedAttByDate = new Map<string, Record<string, any>>();
          for (const d of attSnap.docs) {
            const rec = d.data();
            const dDate = String(rec.date || '').trim();
            if (dDate && isWorkedAttendanceDoc(rec)) {
              workedAttByDate.set(dDate, rec);
            }
          }
          for (const wd of workingDates) {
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
          const submissionDateForCheck = String(reqData.appliedDate || ist.dateStr);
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

        tx.set(balRef, { ...bal, updatedAt: reviewedAt }, { merge: true });

        if (reqData.fromDate <= ist.dateStr && ist.dateStr <= reqData.toDate && !isPermission) {
          tx.update(empRef, {
            todayStatus: isHalfDayReq ? 'Half Day Leave' : 'Leave',
            todayDate: ist.dateStr,
            updatedAt: reviewedAt,
          });
        }

        beforeAudit = { status: reqData.status, balance: beforeBalSnapshot };
        afterAudit = { status: decision, balance: bal, days };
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

        const attId = `${targetEmpId}_${regDate}`;
        const attRef = db.doc(`companies/${caller.companyId}/attendance/${attId}`);
        const [attSnap, approvedLeavesSnap] = await Promise.all([
          tx.get(attRef),
          tx.get(
            db
              .collection(`companies/${caller.companyId}/leave_requests`)
              .where('employeeId', '==', targetEmpId)
              .where('status', '==', 'Approved')
          ),
        ]);

        const conflictingLeave = approvedLeavesSnap.docs
          .map((d) => d.data())
          .find((l) => {
            if (!isApprovedFullLeaveDoc(l)) return false;
            const f = String(l.fromDate || '').trim();
            const t = String(l.toDate || f).trim();
            return Boolean(f && regDate >= f && regDate <= t);
          });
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
        if (inMins !== null && outMins !== null && outMins <= inMins) {
          const err: any = new Error(
            `Cannot approve regularization: check-out (${finalCheckOut}) must be after check-in (${finalCheckIn}).`
          );
          err.statusCode = 400;
          throw err;
        }

        const workingMinutes =
          inMins !== null && outMins !== null && outMins > inMins
            ? outMins - inMins
            : typeof existingAtt.workingMinutes === 'number'
              ? existingAtt.workingMinutes
              : 0;
        const workingHours =
          inMins !== null && outMins !== null && outMins > inMins
            ? `${Math.floor(workingMinutes / 60)}h ${workingMinutes % 60}m`
            : existingAtt.workingHours || (finalCheckIn && !finalCheckOut ? 'In Progress' : '0h 0m');

        tx.set(attRef, {
          ...existingAtt,
          id: attId,
          companyId: caller.companyId,
          employeeId: targetEmpId,
          employeeName: targetEmp.fullName || targetEmpId,
          managerEmployeeId: normEmpMgr,
          date: regDate,
          dayName: existingAtt.dayName || getWeekdayNameFromIso(regDate),
          checkIn: finalCheckIn,
          checkOut: finalCheckOut,
          workingMinutes,
          workingHours,
          status: 'Present',
          note: `Regularized by ${reviewerLabel}: ${reqData.reason || 'Approved'}`,
        });

        if (regDate === ist.dateStr) {
          tx.update(empRef, {
            todayStatus: 'Present',
            todayDate: ist.dateStr,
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
          attendanceStatus: 'Present',
          date: regDate,
          checkIn: finalCheckIn,
          checkOut: finalCheckOut,
        };
      }

      tx.update(reqRef, {
        status: decision,
        reviewedBy: reviewerLabel,
        reviewedByEmployeeId: caller.employeeId,
        reviewedAt,
        ...(remarks ? { adminRemarks: String(remarks).slice(0, 400) } : {}),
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
        details: { targetEmployeeId: targetEmpId, remarks: remarks || null },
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
