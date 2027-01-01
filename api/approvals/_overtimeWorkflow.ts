import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { OvertimeRequestDoc } from '../../src/types/index.js';
import {
  computeOvertimeMinutes,
  resolveDailyAttendanceStatus,
} from '../../src/utils/attendanceStatusEngine.js';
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
  dispatchNotificationSafely,
  resolveApproverRecipients,
  resolveEmployeeRecipient,
} from '../_lib/notificationService';
import {
  isValidIsoCalendarDate,
  loadEffectiveAttendancePolicyVersionInTx,
  validateEffectivePolicyTimezone,
} from '../admin/_attendanceFoundation.js';
import { resolveShiftsFromAssignments } from '../admin/_shiftAssignments.js';

export async function handleSubmitOvertime(req: VercelRequest, res: VercelResponse) {
  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['employee', 'manager']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, { error: err?.message || 'Unauthorized' });
  }

  const body = (req.body || {}) as Record<string, any>;
  const date = String(body.date || '').trim();
  const shiftId = body.shiftId ? String(body.shiftId).trim() : '';
  const reason = String(body.reason || '').trim().slice(0, 600);

  if (!isValidIsoCalendarDate(date)) {
    return sendJson(res, 400, { error: 'Valid date (YYYY-MM-DD) is required.' });
  }
  if (reason.length < 3) {
    return sendJson(res, 400, { error: 'Reason (at least 3 characters) is required for overtime.' });
  }

  const db = getAdminDb();
  const empRef = db.doc(`companies/${caller.companyId}/employees/${caller.employeeId}`);
  const settingsRef = db.doc(`companies/${caller.companyId}/settings/attendance`);
  const otId = `OT-${Date.now()}-${crypto.randomInt(100, 999)}`;
  const otRef = db.doc(`companies/${caller.companyId}/overtime_requests/${otId}`);

  try {
    const created = await db.runTransaction(async (tx) => {
      const singleShiftAttRef = db.doc(
        `companies/${caller.companyId}/attendance/${caller.employeeId}_${date}`
      );
      const multiShiftAttRef = shiftId
        ? db.doc(`companies/${caller.companyId}/attendance/${caller.employeeId}_${date}__${shiftId}`)
        : null;

      const [
        empSnap,
        settingsSnap,
        policyVersion,
        multiShiftAttSnap,
        singleShiftAttSnap,
        assignSnap,
        existingOtSnap,
      ] = await Promise.all([
        tx.get(empRef),
        tx.get(settingsRef),
        loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, date),
        multiShiftAttRef ? tx.get(multiShiftAttRef) : Promise.resolve(null),
        tx.get(singleShiftAttRef),
        tx.get(
          empRef
            .collection('shift_assignments')
            .where('effectiveToSortKey', '>=', date)
            .orderBy('effectiveToSortKey', 'asc')
            .limit(10)
        ),
        tx.get(
          db
            .collection(`companies/${caller.companyId}/overtime_requests`)
            .where('employeeId', '==', caller.employeeId)
            .where('date', '==', date)
        ),
      ]);

      if (!empSnap.exists) {
        const err: any = new Error('Employee profile not found.');
        err.statusCode = 404;
        throw err;
      }
      const empData = empSnap.data() || {};
      const settings = settingsSnap.exists ? settingsSnap.data() || {} : {};
      const tenantTz = validateEffectivePolicyTimezone(policyVersion, settingsSnap.exists ? settings : null);
      const tenantNow = getCompanyNowParts(tenantTz);
      if (date > tenantNow.dateStr) {
        const err: any = new Error(`Cannot request overtime for future date ${date}.`);
        err.statusCode = 400;
        throw err;
      }

      let attRef = singleShiftAttRef;
      let attSnap = singleShiftAttSnap;

      if (multiShiftAttRef && multiShiftAttSnap?.exists) {
        attRef = multiShiftAttRef;
        attSnap = multiShiftAttSnap;
      } else if (singleShiftAttSnap.exists) {
        const fallbackData = singleShiftAttSnap.data() || {};
        const matchesEmployee =
          !fallbackData.employeeId || fallbackData.employeeId === caller.employeeId;
        const matchesCompany =
          !fallbackData.companyId || fallbackData.companyId === caller.companyId;
        const matchesDate = !fallbackData.date || fallbackData.date === date;
        const matchesShift =
          !shiftId || !fallbackData.shiftId || String(fallbackData.shiftId).trim() === shiftId;

        if (!matchesEmployee || !matchesCompany || !matchesDate || !matchesShift) {
          const err: any = new Error(`No attendance record found for ${date}.`);
          err.statusCode = 404;
          throw err;
        }
        attRef = singleShiftAttRef;
        attSnap = singleShiftAttSnap;
      }

      if (!attSnap.exists) {
        const err: any = new Error(`No attendance record found for ${date}.`);
        err.statusCode = 404;
        throw err;
      }
      const attData = attSnap.data()!;
      if (attData.recordKind === 'multi_shift_rollup') {
        const err: any = new Error(
          'Cannot submit overtime against a multi-shift rollup record; specify shiftId.'
        );
        err.statusCode = 400;
        err.code = 'AMBIGUOUS_SHIFT_SELECTION';
        throw err;
      }
      if (
        (attData.employeeId && attData.employeeId !== caller.employeeId) ||
        (attData.companyId && attData.companyId !== caller.companyId) ||
        (attData.date && attData.date !== date)
      ) {
        const err: any = new Error(`No attendance record found for ${date}.`);
        err.statusCode = 404;
        throw err;
      }
      if (!attData.checkIn || !attData.checkOut || attData.activeBreakId) {
        const err: any = new Error('Overtime requires a completed attendance record with closed breaks.');
        err.statusCode = 409;
        throw err;
      }

      const resolvedShiftId = String(attData.shiftId || shiftId || '');
      const dup = existingOtSnap.docs.find((d) => {
        const data = d.data();
        const sameShift = !resolvedShiftId || !data.shiftId || data.shiftId === resolvedShiftId;
        return sameShift && (data.status === 'Pending' || data.status === 'Approved');
      });
      if (dup) {
        const err: any = new Error(
          `An overtime request (${dup.data().status}) already exists for ${date}.`
        );
        err.statusCode = 409;
        throw err;
      }

      const resolvedShifts = resolveShiftsFromAssignments({
        assignments: assignSnap.docs.map((d) => d.data() as any),
        shiftDate: date,
        policyVersion,
        legacySettings: settings,
        timeZone: tenantTz,
      });
      const activeShift =
        resolvedShifts.find((s) => s.shift.shiftId === resolvedShiftId)?.shift ||
        resolvedShifts[0]?.shift;

      const resolvedDay = resolveDailyAttendanceStatus({
        employee: {
          employeeId: caller.employeeId,
          joiningDate: empData.joiningDate,
          relievingDate: empData.relievingDate,
        },
        dateStr: date,
        nowIst: tenantNow,
        policy: (policyVersion || settings) as any,
        attendanceRecord: attData as any,
      });

      const netWorkedMinutes = Number(attData.netWorkedMinutes ?? attData.workingMinutes ?? 0);
      const otCalc = computeOvertimeMinutes({
        netWorkedMinutes,
        shift: activeShift,
        isWeeklyOff: resolvedDay.isWeekend,
        isHoliday: resolvedDay.isHoliday,
      });

      if (otCalc.blockedReason === 'COMP_OFF_ELIGIBLE_NO_DOUBLE_BENEFIT') {
        const err: any = new Error(
          'Overtime is not allowed on weekly-off days eligible for Comp Off.'
        );
        err.statusCode = 409;
        err.code = 'COMP_OFF_ELIGIBLE_NO_DOUBLE_BENEFIT';
        throw err;
      }
      if (!activeShift?.overtimePolicy?.enabled) {
        const err: any = new Error('Overtime is not enabled for the applicable shift policy.');
        err.statusCode = 400;
        throw err;
      }
      if (activeShift.overtimePolicy.requiresApproval === false || attData.overtimeStatus === 'Approved') {
        const err: any = new Error(
          'Overtime is auto-approved or already approved for this attendance record; manual overtime submission is not required.'
        );
        err.statusCode = 409;
        err.code = 'OVERTIME_ALREADY_APPROVED';
        throw err;
      }
      if (otCalc.overtimeMinutes <= 0) {
        const err: any = new Error('Net worked hours do not meet the minimum overtime threshold.');
        err.statusCode = 400;
        throw err;
      }

      const normMgr = normalizeOptionalEmployeeId(empData.managerEmployeeId);
      const nowIso = new Date().toISOString();
      const otDoc: OvertimeRequestDoc = {
        id: otId,
        companyId: caller.companyId,
        employeeId: caller.employeeId,
        employeeName: String(empData.fullName || caller.employeeId),
        managerEmployeeId: normMgr,
        date,
        shiftId: activeShift.shiftId,
        attendanceDocId: attRef.id,
        calculatedOvertimeMinutes: otCalc.overtimeMinutes,
        requestedOvertimeMinutes: otCalc.overtimeMinutes,
        approvedOvertimeMinutes: 0,
        netWorkedMinutes,
        reason,
        status: 'Pending',
        appliedDate: tenantNow.dateStr,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      tx.create(otRef, otDoc);
      tx.update(attRef, {
        overtimeMinutes: otCalc.overtimeMinutes,
        overtimeStatus: 'Pending',
        updatedAt: nowIso,
      });

      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: caller.role,
        action: 'OVERTIME_REQUEST_SUBMITTED',
        targetType: 'overtime_request',
        targetId: otId,
        ipAddress: getClientIp(req),
        before: null,
        after: {
          date,
          shiftId: activeShift.shiftId,
          calculatedOvertimeMinutes: otCalc.overtimeMinutes,
          status: 'Pending',
        },
      });

      return otDoc;
    });

    const approvers = await resolveApproverRecipients(db, caller.companyId, caller.employeeId, {
      managerEmployeeIdHint: created.managerEmployeeId,
    });
    await dispatchNotificationSafely(
      {
        eventType: 'OVERTIME_REQUEST_SUBMITTED',
        companyId: caller.companyId,
        category: 'attendance',
        title: 'Overtime Request Submitted',
        message: `${created.employeeName} requested ${created.calculatedOvertimeMinutes}m overtime for ${created.date}.`,
        entityType: 'overtime_request',
        entityId: created.id,
        actionUrl: approvers.some((r) => r.role === 'manager') ? '/manager-approvals' : '/admin-approvals',
        idempotencyKey: `notif_ot_sub_${created.id}`,
      },
      approvers,
      { db, excludeUid: caller.uid }
    );

    return sendJson(res, 200, { request: created });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Failed to submit overtime request.',
      ...(err?.code ? { code: err.code } : {}),
    });
  }
}

export async function handleReviewOvertime(req: VercelRequest, res: VercelResponse) {
  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin', 'manager']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, { error: err?.message || 'Forbidden' });
  }

  const body = (req.body || {}) as Record<string, any>;
  const requestId = String(body.requestId || '').trim();
  const decision = String(body.decision || '').trim() as 'Approved' | 'Rejected';
  if (body.remarks !== undefined && body.remarks !== null && typeof body.remarks !== 'string') {
    return sendJson(res, 400, { error: 'Remarks must be a string.' });
  }
  const remarks = typeof body.remarks === 'string' ? body.remarks.trim().slice(0, 400) : '';

  if (!requestId || (decision !== 'Approved' && decision !== 'Rejected')) {
    return sendJson(res, 400, { error: 'Valid requestId and decision (Approved|Rejected) are required.' });
  }
  if (decision === 'Rejected' && remarks.length < 2) {
    return sendJson(res, 400, { error: 'Rejection remarks are mandatory (minimum 2 characters).' });
  }

  const db = getAdminDb();
  const otRef = db.doc(`companies/${caller.companyId}/overtime_requests/${requestId}`);

  try {
    const outcome = await db.runTransaction(async (tx) => {
      const otSnap = await tx.get(otRef);
      if (!otSnap.exists) {
        const err: any = new Error('Overtime request not found.');
        err.statusCode = 404;
        throw err;
      }
      const otData = otSnap.data() as OvertimeRequestDoc;
      if (otData.status !== 'Pending') {
        const err: any = new Error(`Overtime request is already ${otData.status}.`);
        err.statusCode = 409;
        throw err;
      }

      if (
        String(caller.employeeId || '').trim().toUpperCase() ===
        String(otData.employeeId || '').trim().toUpperCase()
      ) {
        const err: any = new Error('Self-approval of overtime requests is prohibited.');
        err.statusCode = 403;
        throw err;
      }

      const empRef = db.doc(`companies/${caller.companyId}/employees/${otData.employeeId}`);
      const attRef = db.doc(`companies/${caller.companyId}/attendance/${otData.attendanceDocId}`);
      const [empSnap, attSnap] = await Promise.all([tx.get(empRef), tx.get(attRef)]);

      if (!empSnap.exists) {
        const err: any = new Error('Employee profile not found.');
        err.statusCode = 404;
        throw err;
      }
      const targetEmp = empSnap.data()!;
      const normEmpMgr = normalizeOptionalEmployeeId(targetEmp.managerEmployeeId);
      if (caller.role === 'manager' && normEmpMgr !== caller.employeeId) {
        const err: any = new Error('Managers can only review overtime requests for assigned team members.');
        err.statusCode = 403;
        throw err;
      }

      const reviewedAt = new Date().toISOString();
      const reviewerLabel = String(caller.employeeDoc.fullName || caller.employeeId);
      const approvedMinutes = decision === 'Approved' ? otData.calculatedOvertimeMinutes : 0;

      tx.update(otRef, {
        status: decision,
        approvedOvertimeMinutes: approvedMinutes,
        reviewedBy: reviewerLabel,
        reviewedByEmployeeId: caller.employeeId,
        reviewedAt,
        ...(remarks ? { remarks } : {}),
        updatedAt: reviewedAt,
      });

      if (attSnap.exists) {
        tx.update(attRef, {
          overtimeStatus: decision,
          approvedOvertimeMinutes: approvedMinutes,
          updatedAt: reviewedAt,
        });
      }

      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: caller.role,
        action: decision === 'Approved' ? 'OVERTIME_APPROVED' : 'OVERTIME_REJECTED',
        targetType: 'overtime_request',
        targetId: requestId,
        ipAddress: getClientIp(req),
        before: { status: otData.status, approvedOvertimeMinutes: otData.approvedOvertimeMinutes },
        after: { status: decision, approvedOvertimeMinutes: approvedMinutes, remarks: remarks || null },
      });

      return { ...otData, status: decision, approvedOvertimeMinutes: approvedMinutes };
    });

    const empRecip = await resolveEmployeeRecipient(db, caller.companyId, outcome.employeeId);
    if (empRecip) {
      await dispatchNotificationSafely(
        {
          eventType: decision === 'Approved' ? 'OVERTIME_APPROVED' : 'OVERTIME_REJECTED',
          companyId: caller.companyId,
          category: 'attendance',
          title: `Overtime ${decision}`,
          message: `Your overtime request for ${outcome.date} (${outcome.calculatedOvertimeMinutes}m) was ${decision.toLowerCase()}.`,
          entityType: 'overtime_request',
          entityId: requestId,
          actionUrl: '/attendance-history',
          idempotencyKey: `notif_ot_rev_${requestId}`,
        },
        [empRecip],
        { db, excludeUid: caller.uid }
      );
    }

    return sendJson(res, 200, { request: outcome });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Failed to review overtime request.',
    });
  }
}
