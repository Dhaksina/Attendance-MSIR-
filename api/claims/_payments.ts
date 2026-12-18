import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  dispatchNotificationSafely,
  resolveCompanyAdminRecipients,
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
  extractIdempotencyKey,
  fromPaise,
  MAX_SINGLE_EXPENSE_PAISE,
  MONEY_PRECISION_VERSION,
  MoneyMismatchDiagnostic,
  parseIsoDateParts,
  PaymentMode,
  readClaimFieldPaise,
  stripUndefinedDeep,
  VALID_PAYMENT_MODES,
  validateDualMoneyInput,
} from './_shared.js';

const PAYABLE_CLAIM_STATUSES = new Set([
  'Awaiting Payment',
  'Partially Paid',
  'Approved',
  'Partially Approved',
]);

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden: Admin access required.',
    });
  }

  const body = (req.body || {}) as Record<string, any>;
  if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company payment access denied.' });
  }

  const claimId = String(body.claimId || '').trim();
  const ist = getIstNowParts();
  const paymentDate = String(body.paymentDate || ist.dateStr).trim();
  const paymentMode = String(body.paymentMode || '').trim() as PaymentMode;
  const referenceNo = String(body.referenceNo || '').trim().slice(0, 100);
  const remarks = String(body.remarks || '').trim().slice(0, 400);
  const idempCheck = extractIdempotencyKey(req, body);
  if (!idempCheck.ok) {
    return sendJson(res, 400, { error: idempCheck.error });
  }
  const idempotencyKey = idempCheck.key || '';

  if (!claimId) {
    return sendJson(res, 400, { error: 'claimId is required.' });
  }
  const amtCheck = validateDualMoneyInput(body.amountPaidPaise, body.amountPaid, {
    allowNegative: false,
    allowZero: false,
    maxPaise: MAX_SINGLE_EXPENSE_PAISE,
    maxDecimalPlaces: 2,
    fieldName: 'amountPaid',
    paiseFieldName: 'amountPaidPaise',
  });
  if (!amtCheck.ok || !amtCheck.provided || amtCheck.paise === undefined) {
    return sendJson(res, 400, {
      error: !amtCheck.ok ? amtCheck.error : 'Payment amountPaid must be a valid positive amount.',
    });
  }
  const payPaise = amtCheck.paise;
  if (!parseIsoDateParts(paymentDate) || paymentDate > ist.dateStr) {
    return sendJson(res, 400, {
      error: `Invalid paymentDate "${paymentDate}". Expected YYYY-MM-DD not in future (today IST: ${ist.dateStr}).`,
    });
  }
  if (!VALID_PAYMENT_MODES.has(paymentMode)) {
    return sendJson(res, 400, {
      error: 'Payment mode must be "Cash", "Bank Transfer", or "UPI".',
    });
  }
  if (paymentMode !== 'Cash' && referenceNo.length < 2) {
    return sendJson(res, 400, {
      error: `Transaction/reference number is mandatory for ${paymentMode} payments.`,
    });
  }

  const db = getAdminDb();
  const companyRef = db.doc(`companies/${caller.companyId}`);
  const claimRef = db.doc(`companies/${caller.companyId}/claims/${claimId}`);
  const actorName = String(caller.employeeDoc.fullName || caller.employeeId);
  const actorLabel = `${actorName} (${caller.employeeId})`;
  const nowIso = new Date().toISOString();

  try {
    const outcome = await db.runTransaction(async (tx) => {
      const [companySnap, claimSnap, existingPaymentsSnap] = await Promise.all([
        tx.get(companyRef),
        tx.get(claimRef),
        tx.get(
          db
            .collection(`companies/${caller.companyId}/claim_payments`)
            .where('claimId', '==', claimId)
        ),
      ]);

      if (!companySnap.exists || companySnap.data()?.claimsEnabled !== true) {
        const err: any = new Error('Claims module is not enabled for this company.');
        err.statusCode = 403;
        throw err;
      }
      if (!claimSnap.exists) {
        const err: any = new Error('Claim record not found in your company.');
        err.statusCode = 404;
        throw err;
      }

      const claim = claimSnap.data() as Record<string, any>;
      if (claim.companyId !== caller.companyId) {
        const err: any = new Error('Forbidden: cross-company payment access denied.');
        err.statusCode = 403;
        throw err;
      }
      if (String(claim.employeeId || '').trim().toUpperCase() === caller.employeeId.trim().toUpperCase()) {
        const err: any = new Error('Self-transaction restricted: Administrators cannot record claim payments for themselves.');
        err.statusCode = 403;
        throw err;
      }

      const currentStatus = String(claim.status || '');
      if (!PAYABLE_CLAIM_STATUSES.has(currentStatus)) {
        const err: any = new Error(
          `Claim status is "${currentStatus}". Payments are allowed only for Approved / Awaiting Payment / Partially Paid claims.`
        );
        err.statusCode = 409;
        throw err;
      }

      const mismatchDiagnostics: MoneyMismatchDiagnostic[] = [];
      const approvedPaise = readClaimFieldPaise(
        claim,
        'totalApprovedPaise',
        'totalApproved',
        mismatchDiagnostics,
        `claim:${claimId}`
      );
      const existingPayments = existingPaymentsSnap.docs.map((d) => d.data());
      const paidSoFarPaise = existingPayments.reduce(
        (sum, p, idx) =>
          sum +
          readClaimFieldPaise(
            p,
            'amountPaidPaise',
            'amountPaid',
            mismatchDiagnostics,
            `payment:${p?.id || idx}`
          ),
        0
      );
      const outstandingPaise = approvedPaise - paidSoFarPaise;

      // Duplicate payment checks first: idempotencyKey or duplicate non-cash referenceNo on same claim
      if (
        idempotencyKey &&
        existingPayments.some((p) => p.idempotencyKey === idempotencyKey)
      ) {
        const err: any = new Error('Duplicate payment submission blocked.');
        err.statusCode = 409;
        throw err;
      }
      if (
        referenceNo &&
        existingPayments.some(
          (p) =>
            String(p.referenceNo || '').trim().toLowerCase() === referenceNo.toLowerCase() &&
            String(p.paymentMode || '') === paymentMode
        )
      ) {
        const err: any = new Error(
          `Duplicate payment detected: ${paymentMode} reference "${referenceNo}" already recorded for this claim.`
        );
        err.statusCode = 409;
        throw err;
      }

      if (approvedPaise <= 0 || outstandingPaise <= 0) {
        const err: any = new Error('Claim has no remaining outstanding payable balance.');
        err.statusCode = 409;
        throw err;
      }

      if (payPaise > outstandingPaise) {
        const err: any = new Error(
          `Overpayment rejected: ₹${fromPaise(payPaise).toFixed(2)} exceeds outstanding payable balance ₹${fromPaise(outstandingPaise).toFixed(2)}.`
        );
        err.statusCode = 400;
        throw err;
      }

      const newTotalPaidPaise = paidSoFarPaise + payPaise;
      const newOutstandingPaise = approvedPaise - newTotalPaidPaise;
      const nextStatus = newOutstandingPaise === 0 ? 'Paid' : 'Partially Paid';
      const instalmentNumber = existingPayments.length + 1;

      const payId = `PAY-${ist.dateStr.replace(/-/g, '')}-${crypto.randomInt(100000, 999999)}`;
      const paymentDoc = stripUndefinedDeep({
        id: payId,
        companyId: caller.companyId,
        claimId,
        employeeId: claim.employeeId,
        employeeName: claim.employeeName,
        managerEmployeeId: normalizeOptionalEmployeeId(claim.managerEmployeeId),
        claimMonthKey: claim.claimMonthKey,
        instalmentNumber,
        amountPaid: fromPaise(payPaise),
        amountPaidPaise: payPaise,
        moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        paymentDate,
        paymentMode,
        referenceNo: referenceNo || undefined,
        remarks: remarks || undefined,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        recordedBy: actorLabel,
        recordedAt: nowIso,
      });

      const updatedClaim = stripUndefinedDeep({
        ...claim,
        status: nextStatus,
        totalPaid: fromPaise(newTotalPaidPaise),
        totalPaidPaise: newTotalPaidPaise,
        outstandingPayable: fromPaise(newOutstandingPaise),
        outstandingPayablePaise: newOutstandingPaise,
        moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        updatedAt: nowIso,
      });

      tx.create(db.doc(`companies/${caller.companyId}/claim_payments/${payId}`), paymentDoc);
      tx.set(claimRef, updatedClaim);

      const claimAuditRef = db
        .collection(`companies/${caller.companyId}/claims/${claimId}/audit_logs`)
        .doc();
      tx.create(
        claimAuditRef,
        stripUndefinedDeep({
          id: claimAuditRef.id,
          companyId: caller.companyId,
          claimId,
          paymentId: payId,
          actorId: caller.employeeId,
          actorName,
          actorRole: 'admin',
          action: `Payment Instalment #${instalmentNumber} Recorded (${nextStatus})`,
          previousValue: `${currentStatus} (Paid: ₹${fromPaise(paidSoFarPaise).toFixed(2)}, Due: ₹${fromPaise(outstandingPaise).toFixed(2)})`,
          updatedValue: `${nextStatus} (Paid: ₹${fromPaise(newTotalPaidPaise).toFixed(2)}, Due: ₹${fromPaise(newOutstandingPaise).toFixed(2)})`,
          comments: `Paid ₹${fromPaise(payPaise).toFixed(2)} via ${paymentMode}${referenceNo ? ` (Ref: ${referenceNo})` : ''} on ${paymentDate}.${remarks ? ` ${remarks}` : ''}`,
          timestamp: nowIso,
        })
      );

      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: 'admin',
        action: nextStatus === 'Paid' ? 'CLAIM_PAID_FULL' : 'CLAIM_PARTIAL_PAYMENT_RECORDED',
        targetType: 'claim_payment',
        targetId: payId,
        ipAddress: getClientIp(req),
        before: {
          status: currentStatus,
          totalPaid: fromPaise(paidSoFarPaise),
          totalPaidPaise: paidSoFarPaise,
          outstandingPayable: fromPaise(outstandingPaise),
          outstandingPayablePaise: outstandingPaise,
        },
        after: {
          status: nextStatus,
          totalPaid: fromPaise(newTotalPaidPaise),
          totalPaidPaise: newTotalPaidPaise,
          outstandingPayable: fromPaise(newOutstandingPaise),
          outstandingPayablePaise: newOutstandingPaise,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        },
        details: {
          claimId,
          employeeId: claim.employeeId,
          instalmentNumber,
          amountPaid: fromPaise(payPaise),
          amountPaidPaise: payPaise,
          paymentMode,
          paymentDate,
          referenceNo: referenceNo || null,
          totalPaid: fromPaise(newTotalPaidPaise),
          totalPaidPaise: newTotalPaidPaise,
          outstandingPayable: fromPaise(newOutstandingPaise),
          outstandingPayablePaise: newOutstandingPaise,
          nextStatus,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
          ...(mismatchDiagnostics.length > 0 ? { moneyMismatchDiagnostics: mismatchDiagnostics } : {}),
        },
      });

      return { payment: paymentDoc, claim: updatedClaim };
    });

    const paidClaim: any = outcome.claim || {};
    const payDoc: any = outcome.payment || {};
    const payEmpId = String(paidClaim.employeeId || '');
    const [payRecipient, payAdmins] = await Promise.all([
      payEmpId ? resolveEmployeeRecipient(db, caller.companyId, payEmpId) : Promise.resolve(null),
      resolveCompanyAdminRecipients(db, caller.companyId),
    ]);
    const isFull = paidClaim.status === 'Paid';
    const paymentDispatches: Promise<unknown>[] = [];
    if (payRecipient) {
      paymentDispatches.push(
        dispatchNotificationSafely(
          {
            eventType: isFull ? 'CLAIM_PAID_FULL' : 'CLAIM_PARTIAL_PAYMENT_RECORDED',
            companyId: caller.companyId,
            category: 'claims',
            title: isFull ? 'Reimbursement Paid in Full' : 'Reimbursement Payment Recorded',
            message: `A ${isFull ? 'final' : 'partial'} reimbursement payment was recorded for your ${paidClaim.claimMonthKey || ''} claim.`,
            entityType: 'claim_payment',
            entityId: String(payDoc.id || ''),
            actionUrl: '/claims',
            idempotencyKey: `claim_payment:${caller.companyId}:${String(payDoc.id || '')}`,
          },
          [payRecipient],
          { db, excludeUid: caller.uid }
        )
      );
    }
    paymentDispatches.push(
      dispatchNotificationSafely(
        {
          eventType: isFull ? 'ADMIN_CLAIM_PAID_FULL' : 'ADMIN_CLAIM_PARTIAL_PAYMENT_RECORDED',
          companyId: caller.companyId,
          category: 'claims',
          title: isFull ? 'Claim Payment Completed' : 'Claim Payment Updated',
          message: `A ${isFull ? 'final' : 'partial'} reimbursement payment was recorded for ${paidClaim.employeeName || payEmpId} (${paidClaim.claimMonthKey || 'claim'}).`,
          entityType: 'claim_payment',
          entityId: String(payDoc.id || ''),
          actionUrl: '/admin-claims',
          idempotencyKey: `claim_payment_admin:${caller.companyId}:${String(payDoc.id || '')}`,
        },
        payAdmins,
        { db, excludeUid: caller.uid }
      )
    );
    await Promise.all(paymentDispatches);

    return sendJson(res, 200, { success: true, ...outcome });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Failed to record claim payment.',
    });
  }
}
