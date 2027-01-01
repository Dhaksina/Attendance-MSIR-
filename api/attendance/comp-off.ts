import { FieldValue } from 'firebase-admin/firestore';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  dispatchNotificationSafely,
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
import {
  MAX_SINGLE_MONEY_PAISE,
  MONEY_PRECISION_VERSION,
  MoneyMismatchDiagnostic,
  allocateCompOffPayoutPaise,
  fromPaise,
  readOptionalMoneyPaise,
} from '../../src/utils/moneyEngine.js';
import {
  loadEffectiveAttendancePolicyVersionInTx,
} from '../admin/_attendanceFoundation.js';
import {
  resolvePolicyForDate,
} from '../../src/utils/attendanceStatusEngine.js';
import {
  parseIsoDateParts,
  parseMonthKey,
  stripUndefinedDeep,
} from '../claims/_shared.js';

export type CompOffAction =
  | 'earn_sunday'
  | 'reject_sunday'
  | 'earn_weekly_off'
  | 'reject_weekly_off'
  | 'generate_payout'
  | 'reverse_payout';

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DEFAULT_WEEKLY_OFFS = [0, 6];

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin', 'manager']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden',
    });
  }

  const body = (req.body || {}) as Record<string, any>;
  const action = String(body.action || '').trim() as CompOffAction;
  const isDecisionAction =
    action === 'earn_sunday' ||
    action === 'reject_sunday' ||
    action === 'earn_weekly_off' ||
    action === 'reject_weekly_off';
  if (!isDecisionAction && action !== 'generate_payout' && action !== 'reverse_payout') {
    return sendJson(res, 400, {
      error: 'Invalid Comp Off action. Expected "earn_sunday", "reject_sunday", "earn_weekly_off", "reject_weekly_off", "generate_payout", or "reverse_payout".',
    });
  }

  if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company Comp Off access denied.' });
  }

  const db = getAdminDb();
  const ist = getIstNowParts();
  const actorName = String(caller.employeeDoc.fullName || caller.employeeId);
  const actorLabel = `${actorName} (${caller.employeeId})`;
  const nowIso = new Date().toISOString();

  if (isDecisionAction) {
    const isApprove = action === 'earn_sunday' || action === 'earn_weekly_off';
    const employeeId = String(body.employeeId || '').trim();
    const date = String(body.date || '').trim();
    const rejectionReason = String(body.rejectionReason ?? body.reason ?? '').trim().slice(0, 400);
    const parts = parseIsoDateParts(date);

    if (!employeeId || !parts) {
      return sendJson(res, 400, { error: 'Valid employeeId and weekly-off date (YYYY-MM-DD) are required.' });
    }
    if (date > ist.dateStr) {
      return sendJson(res, 400, { error: `Cannot process weekly-off attendance for future date (${date}).` });
    }

    const dow = new Date(Date.UTC(parts.year, parts.month0, parts.day)).getUTCDay();
    const dayName = WEEKDAY_NAMES[dow] || 'Weekly Off';

    if (employeeId.toUpperCase() === caller.employeeId.toUpperCase()) {
      return sendJson(res, 403, { error: 'Self-approval or self-rejection of weekly-off attendance is strictly prohibited.' });
    }

    if (!isApprove && rejectionReason.length < 3) {
      return sendJson(res, 400, {
        error: 'Rejection reason (minimum 3 characters) is required when rejecting weekly-off attendance.',
      });
    }

    const creditId = `COMP_EARN_${employeeId}_${date}`;
    const attId = `${employeeId}_${date}`;
    const empRef = db.doc(`companies/${caller.companyId}/employees/${employeeId}`);
    const attRef = db.doc(`companies/${caller.companyId}/attendance/${attId}`);
    const creditRef = db.doc(`companies/${caller.companyId}/comp_off_ledger/${creditId}`);
    const attSettingsRef = db.doc(`companies/${caller.companyId}/settings/attendance`);

    try {
      const outcome = await db.runTransaction(async (tx) => {
        const [empSnap, attSnap, creditSnap, attSettingsSnap, effectivePolicyVersion] = await Promise.all([
          tx.get(empRef),
          tx.get(attRef),
          tx.get(creditRef),
          tx.get(attSettingsRef),
          loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, date),
        ]);

        const attSettings = attSettingsSnap.exists ? attSettingsSnap.data() : null;
        const resolvedPolicy = resolvePolicyForDate(
          effectivePolicyVersion
            ? (effectivePolicyVersion as any)
            : {
                weeklyOffDays: Array.isArray(attSettings?.weeklyOffDays)
                  ? attSettings!.weeklyOffDays
                  : DEFAULT_WEEKLY_OFFS,
                holidays: Array.isArray(attSettings?.holidays)
                  ? attSettings!.holidays.map((h: any) =>
                      typeof h === 'string'
                        ? { date: h.trim(), name: 'Holiday' }
                        : { date: String(h?.date || '').trim(), name: String(h?.name || 'Holiday') }
                    )
                  : [],
              },
          date
        );
        const weeklyOffSet = new Set<number>(
          Array.isArray(resolvedPolicy.weeklyOffDays)
            ? resolvedPolicy.weeklyOffDays
                .map((n: any) => Number(n))
                .filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 6)
            : DEFAULT_WEEKLY_OFFS
        );
        const holidaySet = new Set<string>(
          Array.isArray(resolvedPolicy.holidays)
            ? resolvedPolicy.holidays
                .map((h: any) => (typeof h === 'string' ? h.trim() : String(h?.date || '').trim()))
                .filter(Boolean)
            : []
        );

        if (holidaySet.has(date)) {
          const err: any = new Error(
            `Date ${date} is a declared holiday; Comp Off approval applies only to configured weekly-off days.`
          );
          err.statusCode = 400;
          throw err;
        }
        if (!weeklyOffSet.has(dow)) {
          const err: any = new Error(
            `Date ${date} (${dayName}) is not a configured weekly off for this company.`
          );
          err.statusCode = 400;
          throw err;
        }

        if (!empSnap.exists) {
          const err: any = new Error(`Employee ${employeeId} not found in company.`);
          err.statusCode = 404;
          throw err;
        }
        const empData = empSnap.data()!;
        const empMgrUpper = String(empData.managerEmployeeId || '').trim().toUpperCase();
        if (caller.role === 'manager' && empMgrUpper !== caller.employeeId.trim().toUpperCase()) {
          const err: any = new Error('Forbidden: Employee does not report to you.');
          err.statusCode = 403;
          throw err;
        }

        const joiningDate = String(empData.joiningDate || '').trim();
        if (joiningDate && date < joiningDate) {
          const err: any = new Error(
            `Cannot process weekly-off attendance on ${date} prior to employee joining date (${joiningDate}).`
          );
          err.statusCode = 400;
          throw err;
        }
        const relievingDate = String(empData.relievingDate || '').trim();
        if (relievingDate && date > relievingDate) {
          const err: any = new Error(
            `Cannot process weekly-off attendance on ${date} after employee relieving date (${relievingDate}).`
          );
          err.statusCode = 400;
          throw err;
        }

        if (creditSnap.exists) {
          const existingStatus = String(creditSnap.data()?.status || 'processed');
          const err: any = new Error(
            `Duplicate weekly-off Comp Off decision prevented: record for ${employeeId} on ${dayName} ${date} is already ${existingStatus}.`
          );
          err.statusCode = 409;
          throw err;
        }

        if (!attSnap.exists) {
          const err: any = new Error(
            `No attendance record found for ${employeeId} on ${dayName} ${date}.`
          );
          err.statusCode = 400;
          throw err;
        }
        const attData = attSnap.data()!;
        const checkInStr = String(attData.checkIn || '').trim();
        const checkOutStr = String(attData.checkOut || '').trim();
        if (
          attData.status !== 'Present' ||
          !checkInStr ||
          !checkOutStr ||
          checkOutStr === '-' ||
          Boolean(attData.isIncomplete)
        ) {
          const err: any = new Error(
            `Weekly-off attendance on ${date} must have "Present" status and verified check-in and check-out punches (found status="${String(attData.status || 'none')}").`
          );
          err.statusCode = 400;
          throw err;
        }

        const creditDoc = stripUndefinedDeep({
          id: creditId,
          companyId: caller.companyId,
          employeeId,
          employeeName: String(empData.fullName || employeeId),
          managerEmployeeId: normalizeOptionalEmployeeId(empData.managerEmployeeId),
          earnedDate: date,
          dayName,
          weeklyOffDay: dow,
          attendanceId: attId,
          status: isApprove ? 'Available' : 'Rejected',
          approvedBy: actorLabel,
          ...(isApprove
            ? {
                awardedDate: ist.dateStr,
                awardedAt: nowIso,
              }
            : {
                rejectedBy: actorLabel,
                rejectionReason,
                rejectedAt: nowIso,
              }),
          createdAt: nowIso,
        });

        tx.create(creditRef, creditDoc);

        appendAuditLogInTx(tx, db, {
          companyId: caller.companyId,
          actorEmployeeId: caller.employeeId,
          actorRole: caller.role,
          action: isApprove ? 'COMP_OFF_CREDIT_EARNED' : 'COMP_OFF_CREDIT_REJECTED',
          targetType: 'comp_off_ledger',
          targetId: creditId,
          ipAddress: getClientIp(req),
          before: { attendanceStatus: attData.status, creditStatus: null },
          after: { creditStatus: creditDoc.status, earnedDate: date },
          details: {
            employeeId,
            earnedDate: date,
            dayName,
            attendanceId: attId,
            ...(isApprove ? {} : { rejectionReason }),
          },
        });

        return { credit: creditDoc };
      });

      const empRecipient = await resolveEmployeeRecipient(db, caller.companyId, employeeId);
      if (empRecipient) {
        await dispatchNotificationSafely(
          {
            eventType: isApprove ? 'COMP_OFF_CREDIT_EARNED' : 'COMP_OFF_CREDIT_REJECTED',
            companyId: caller.companyId,
            category: 'leave',
            title: isApprove ? 'Comp-Off Credit Awarded' : 'Comp-Off Request Rejected',
            message: isApprove
              ? `1 Comp-Off credit has been awarded for your weekly-off work on ${date}.`
              : `Your weekly-off Comp-Off request for ${date} was rejected.`,
            entityType: 'comp_off_ledger',
            entityId: outcome.credit.id || `${employeeId}_${date}`,
            actionUrl: '/leave',
            idempotencyKey: `compoff:${caller.companyId}:${outcome.credit.id || `${employeeId}_${date}`}:${isApprove ? 'earned' : 'rejected'}`,
          },
          [empRecipient],
          { db, excludeUid: caller.uid }
        );
      }

      return sendJson(res, 200, { success: true, credit: outcome.credit });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Failed to process weekly-off Comp Off decision.',
      });
    }
  }

  if (action === 'reverse_payout') {
    if (caller.role !== 'admin') {
      return sendJson(res, 403, { error: 'Only Company Administrators can reverse Comp Off payouts.' });
    }
    const payoutId = String(body.payoutId || '').trim();
    const reason = String(body.reason || '').trim().slice(0, 400);
    if (!payoutId || reason.length < 5) {
      return sendJson(res, 400, {
        error: 'Valid payoutId and reversal reason (minimum 5 characters) are required.',
      });
    }

    const payoutRef = db.doc(`companies/${caller.companyId}/comp_off_payouts/${payoutId}`);
    try {
      const reversalOutcome = await db.runTransaction(async (tx) => {
        const payoutSnap = await tx.get(payoutRef);
        if (!payoutSnap.exists) {
          const err: any = new Error(`Comp Off payout ${payoutId} not found in company.`);
          err.statusCode = 404;
          throw err;
        }
        const payoutData = payoutSnap.data()!;
        if (payoutData.status === 'Reversed') {
          const err: any = new Error(`Comp Off payout ${payoutId} has already been reversed.`);
          err.statusCode = 409;
          throw err;
        }
        if (payoutData.payrollExportBatchId) {
          const err: any = new Error(
            `Comp Off payout ${payoutId} has already been included in payroll export batch ${payoutData.payrollExportBatchId} and cannot be reversed.`
          );
          err.statusCode = 409;
          throw err;
        }

        const creditIds = Array.isArray(payoutData.creditIds) ? (payoutData.creditIds as string[]) : [];
        const creditRefs = creditIds.map((cid) => db.doc(`companies/${caller.companyId}/comp_off_ledger/${cid}`));
        const creditSnaps = creditRefs.length > 0 ? await Promise.all(creditRefs.map((ref) => tx.get(ref))) : [];

        const restoredCreditIds: string[] = [];
        for (let i = 0; i < creditSnaps.length; i++) {
          const snap = creditSnaps[i];
          if (!snap.exists) continue;
          const cData = snap.data()!;
          if (cData.status === 'Paid' && cData.payoutId === payoutId && !cData.usedLeaveRequestId) {
            restoredCreditIds.push(snap.id);
            tx.update(snap.ref, {
              status: 'Available',
              payoutId: FieldValue.delete(),
              payoutMonthKey: FieldValue.delete(),
              paidAmount: FieldValue.delete(),
              paidAmountPaise: FieldValue.delete(),
              paidAt: FieldValue.delete(),
              expiredAt: FieldValue.delete(),
              restoredFromPayoutId: payoutId,
              restoredAt: nowIso,
            });
          }
        }

        const reversedPayout = {
          ...payoutData,
          status: 'Reversed',
          reversedAt: nowIso,
          reversedBy: actorLabel,
          reversalReason: reason,
        };
        tx.update(payoutRef, {
          status: 'Reversed',
          reversedAt: nowIso,
          reversedBy: actorLabel,
          reversalReason: reason,
        });

        appendAuditLogInTx(tx, db, {
          companyId: caller.companyId,
          actorEmployeeId: caller.employeeId,
          actorRole: 'admin',
          action: 'COMP_OFF_PAYOUT_REVERSED',
          targetType: 'comp_off_payout',
          targetId: payoutId,
          ipAddress: getClientIp(req),
          before: {
            payoutStatus: payoutData.status || 'Active',
            creditsPaidCount: payoutData.creditsPaidCount,
            creditIds,
            totalPayoutPaise: payoutData.totalPayoutPaise,
          },
          after: {
            payoutStatus: 'Reversed',
            restoredCreditIds,
            reversalReason: reason,
          },
          details: {
            employeeId: payoutData.employeeId,
            monthKey: payoutData.monthKey,
            restoredCreditIds,
            reversalReason: reason,
          },
        });

        return { payout: reversedPayout, restoredCreditIds };
      });

      const revEmpId = String((reversalOutcome.payout as any)?.employeeId || '');
      const revRecipient = revEmpId
        ? await resolveEmployeeRecipient(db, caller.companyId, revEmpId)
        : null;
      if (revRecipient) {
        const revMonth = String((reversalOutcome.payout as any)?.monthKey || 'the selected period');
        const revAt = String((reversalOutcome.payout as any)?.reversedAt || '');
        await dispatchNotificationSafely(
          {
            eventType: 'COMP_OFF_PAYOUT_REVERSED',
            companyId: caller.companyId,
            category: 'leave',
            priority: 'important',
            title: 'Comp-Off Payout Reversed',
            message: `Your Comp-Off payout for ${revMonth} was reversed and ${reversalOutcome.restoredCreditIds.length} credit(s) were restored.`,
            entityType: 'comp_off_payout',
            entityId: payoutId,
            actionUrl: '/leave',
            idempotencyKey: `compoff_payout_rev:${caller.companyId}:${payoutId}:${revAt}`,
          },
          [revRecipient],
          { db, excludeUid: caller.uid }
        );
      }

      return sendJson(res, 200, {
        success: true,
        payout: reversalOutcome.payout,
        restoredCreditIds: reversalOutcome.restoredCreditIds,
      });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Failed to reverse Comp Off payout.',
      });
    }
  }

  // action === 'generate_payout' (Company Admin only)
  if (caller.role !== 'admin') {
    return sendJson(res, 403, { error: 'Forbidden: Only Company Admin can generate Comp Off payouts.' });
  }

  const employeeId = String(body.employeeId || '').trim();
  const monthKey = String(body.monthKey || '').trim();
  const remarks = String(body.remarks || '').trim().slice(0, 400);
  const parsedMonth = parseMonthKey(monthKey);

  if (!employeeId || !parsedMonth) {
    return sendJson(res, 400, { error: 'Valid employeeId and monthKey (YYYY-MM) are required.' });
  }
  if (employeeId.toUpperCase() === caller.employeeId.toUpperCase()) {
    return sendJson(res, 403, { error: 'Self-transaction restricted: Administrators cannot generate Comp Off payouts for themselves.' });
  }
  const currentMonthKey = ist.dateStr.slice(0, 7);
  if (monthKey >= currentMonthKey) {
    const [yStr, mStr] = monthKey.split('-');
    const yr = Number(yStr);
    const mo = Number(mStr);
    const nextYr = mo === 12 ? yr + 1 : yr;
    const nextMo = mo === 12 ? 1 : mo + 1;
    const eligibleFrom = `${nextYr}-${String(nextMo).padStart(2, '0')}-01`;
    return sendJson(res, 400, {
      error: `Month-end Comp Off payout for ${monthKey} is not allowed until the month is completed (eligible from ${eligibleFrom}).`,
    });
  }

  const payoutId = `COMP_PAY_${monthKey}_${employeeId}`;
  const empRef = db.doc(`companies/${caller.companyId}/employees/${employeeId}`);
  const payoutRef = db.doc(`companies/${caller.companyId}/comp_off_payouts/${payoutId}`);

  try {
    const outcome = await db.runTransaction(async (tx) => {
      const [empSnap, payoutSnap, ledgerSnap] = await Promise.all([
        tx.get(empRef),
        tx.get(payoutRef),
        tx.get(
          db
            .collection(`companies/${caller.companyId}/comp_off_ledger`)
            .where('employeeId', '==', employeeId)
        ),
      ]);

      if (!empSnap.exists) {
        const err: any = new Error(`Employee ${employeeId} not found in company.`);
        err.statusCode = 404;
        throw err;
      }
      const empData = empSnap.data()!;

      if (payoutSnap.exists && payoutSnap.data()?.status !== 'Reversed') {
        const err: any = new Error(
          `Duplicate Comp Off payout prevented: month-end payout for ${employeeId} (${monthKey}) already exists.`
        );
        err.statusCode = 409;
        throw err;
      }

      const mismatchDiagnostics: MoneyMismatchDiagnostic[] = [];
      let grossPaise: number | undefined;
      try {
        grossPaise = readOptionalMoneyPaise(empData, 'grossSalaryPaise', 'grossSalary', {
          contextLabel: `employee:${employeeId}`,
          maxPaise: MAX_SINGLE_MONEY_PAISE,
          onMismatch: (diag) => mismatchDiagnostics.push(diag),
        });
      } catch (salErr: any) {
        const err: any = new Error(
          `Employee ${employeeId} has an invalid monthly grossSalary configuration: ${salErr?.message || 'Corrupt salary value.'}`
        );
        err.statusCode = 400;
        throw err;
      }

      if (grossPaise === undefined || grossPaise <= 0) {
        const err: any = new Error(
          `Employee ${employeeId} does not have an actual monthly grossSalary configured. Configure grossSalary in Employee Management before generating Comp Off payout.`
        );
        err.statusCode = 400;
        throw err;
      }

      const eligibleCredits = ledgerSnap.docs
        .map((d) => ({ ref: d.ref, data: d.data() }))
        .filter(
          (entry) =>
            entry.data.status === 'Available' &&
            !entry.data.usedLeaveRequestId &&
            !entry.data.payoutId &&
            !entry.data.expiredAt &&
            String(entry.data.earnedDate || '').trim().slice(0, 7) === monthKey
        )
        .sort(
          (a, b) =>
            String(a.data.earnedDate || '').localeCompare(String(b.data.earnedDate || '')) ||
            String(a.data.id || '').localeCompare(String(b.data.id || ''))
        );

      if (eligibleCredits.length === 0) {
        const err: any = new Error(
          `No unused Available Comp Off credits earned in ${monthKey} found for ${employeeId}.`
        );
        err.statusCode = 400;
        throw err;
      }

      const alloc = allocateCompOffPayoutPaise(grossPaise, eligibleCredits.length);
      const perDayRatePaise = alloc.nominalPerDayPaise;
      const perDayRate = fromPaise(perDayRatePaise);
      const totalPayoutPaise = alloc.totalPayoutPaise;
      const totalPayoutAmount = fromPaise(totalPayoutPaise);

      const creditIds: string[] = [];
      for (let i = 0; i < eligibleCredits.length; i++) {
        const entry = eligibleCredits[i];
        const creditPaidPaise = alloc.perCreditPaiseList[i] ?? alloc.basePerCreditPaise;
        creditIds.push(entry.data.id);
        tx.update(entry.ref, {
          status: 'Paid',
          payoutId,
          payoutMonthKey: monthKey,
          paidAmount: fromPaise(creditPaidPaise),
          paidAmountPaise: creditPaidPaise,
          paidAt: nowIso,
          expiredAt: nowIso,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        });
      }

      const payoutDoc = stripUndefinedDeep({
        id: payoutId,
        companyId: caller.companyId,
        employeeId,
        employeeName: String(empData.fullName || employeeId),
        managerEmployeeId: normalizeOptionalEmployeeId(empData.managerEmployeeId),
        monthKey,
        grossSalary: fromPaise(grossPaise),
        grossSalaryPaise: grossPaise,
        perDayRate,
        perDayRatePaise,
        creditsPaidCount: eligibleCredits.length,
        creditIds,
        totalPayoutAmount,
        totalPayoutPaise,
        perCreditPaiseList: alloc.perCreditPaiseList,
        moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        remarks:
          remarks ||
          `Month-end payout for ${eligibleCredits.length} unused Comp Off credit(s) @ ₹${perDayRate.toFixed(2)}/day (gross ÷ 30${alloc.remainderPaise > 0 ? ', aggregate rounding applied' : ''})`,
        generatedBy: actorLabel,
        generatedAt: nowIso,
        status: 'Active',
      });

      tx.set(payoutRef, payoutDoc);

      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: 'admin',
        action: 'COMP_OFF_PAYOUT_GENERATED',
        targetType: 'comp_off_payout',
        targetId: payoutId,
        ipAddress: getClientIp(req),
        before: { availableCreditsCount: eligibleCredits.length, creditStatus: 'Available' },
        after: {
          creditsPaidCount: eligibleCredits.length,
          creditStatus: 'Paid',
          totalPayoutAmount,
          totalPayoutPaise,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        },
        details: {
          employeeId,
          monthKey,
          grossSalary: fromPaise(grossPaise),
          grossSalaryPaise: grossPaise,
          perDayRate,
          perDayRatePaise,
          creditsPaidCount: eligibleCredits.length,
          creditIds,
          totalPayoutAmount,
          totalPayoutPaise,
          perCreditPaiseList: alloc.perCreditPaiseList,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
          ...(mismatchDiagnostics.length > 0 ? { moneyMismatchDiagnostics: mismatchDiagnostics } : {}),
        },
      });

      return { payout: payoutDoc };
    });

    const payoutEmpId = String((outcome.payout as any)?.employeeId || '');
    const payoutRecipient = payoutEmpId ? await resolveEmployeeRecipient(db, caller.companyId, payoutEmpId) : null;
    if (payoutRecipient) {
      await dispatchNotificationSafely(
        {
          eventType: 'COMP_OFF_PAYOUT_GENERATED',
          companyId: caller.companyId,
          category: 'leave',
          title: 'Comp-Off Payout Recorded',
          message: `A Comp-Off payout has been processed for ${String((outcome.payout as any)?.monthKey || 'the selected period')}.`,
          entityType: 'comp_off_payout',
          entityId: String((outcome.payout as any)?.id || ''),
          actionUrl: '/leave',
          idempotencyKey: `compoff_payout:${caller.companyId}:${String((outcome.payout as any)?.id || '')}:${String((outcome.payout as any)?.generatedAt || '')}`,
        },
        [payoutRecipient],
        { db, excludeUid: caller.uid }
      );
    }

    return sendJson(res, 200, { success: true, payout: outcome.payout });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Failed to generate Comp Off payout.',
    });
  }
}
