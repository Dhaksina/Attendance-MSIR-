import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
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
  addDaysIsoServer,
  computeAdvanceBalancesPaise,
  extractIdempotencyKey,
  fromPaise,
  idempotencyDocId,
  MANUAL_CATEGORY_KEYS,
  MAX_SINGLE_EXPENSE_PAISE,
  MONEY_PRECISION_VERSION,
  MoneyMismatchDiagnostic,
  parseIsoDateParts,
  PaymentMode,
  readClaimFieldPaise,
  readOptionalClaimFieldPaise,
  recomputeClaimTotalsPaise,
  stripUndefinedDeep,
  VALID_PAYMENT_MODES,
  validateDualMoneyInput,
  ExpenseCategoryKey,
} from './_shared.js';

export type AdvanceAction =
  | 'issue'
  | 'adjust_claim'
  | 'adjust_manual'
  | 'record_cash_return'
  | 'reimburse_shortfall'
  | 'close_ledger';

const VALID_ADVANCE_ACTIONS = new Set<AdvanceAction>([
  'issue',
  'adjust_claim',
  'adjust_manual',
  'record_cash_return',
  'reimburse_shortfall',
  'close_ledger',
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
  const action = String(body.action || '').trim() as AdvanceAction;
  if (!VALID_ADVANCE_ACTIONS.has(action)) {
    return sendJson(res, 400, { error: 'Invalid advance action.' });
  }

  if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company advance access denied.' });
  }

  const db = getAdminDb();
  const ist = getIstNowParts();
  const actorLabel = `${caller.employeeDoc.fullName || caller.employeeId} (${caller.employeeId})`;
  const nowIso = new Date().toISOString();
  const companyRef = db.doc(`companies/${caller.companyId}`);
  const settingsRef = db.doc(`companies/${caller.companyId}/claims_settings/config`);

  if (action === 'issue') {
    const employeeId = String(body.employeeId || '').trim();
    const customerName = String(body.customerName || '').trim().slice(0, 160);
    const siteLocation = String(body.siteLocation || '').trim().slice(0, 160);
    const issuedDate = String(body.issuedDate || ist.dateStr).trim();
    const unsettledExceptionReason = String(body.unsettledExceptionReason || '').trim().slice(0, 400);
    const remarks = String(body.remarks || '').trim().slice(0, 400);

    const idempCheck = extractIdempotencyKey(req, body);
    if (!idempCheck.ok) {
      return sendJson(res, 400, { error: idempCheck.error });
    }
    const idempKey = idempCheck.key;

    if (!employeeId || !customerName || !siteLocation) {
      return sendJson(res, 400, {
        error: 'Employee ID, Customer Name, and Site Location are required to issue an advance.',
      });
    }
    if (employeeId.toUpperCase() === caller.employeeId.toUpperCase()) {
      return sendJson(res, 403, {
        error: 'Self-transaction restricted: Administrators cannot issue site advances to themselves.',
      });
    }

    if (!parseIsoDateParts(issuedDate)) {
      return sendJson(res, 400, { error: 'Invalid issuedDate format (expected YYYY-MM-DD).' });
    }

    const issuedCheck = validateDualMoneyInput(body.issuedPaise, body.issuedAmount, {
      allowNegative: false,
      allowZero: false,
      maxPaise: MAX_SINGLE_EXPENSE_PAISE,
      maxDecimalPlaces: 2,
      fieldName: 'issuedAmount',
      paiseFieldName: 'issuedPaise',
    });
    if (!issuedCheck.ok || !issuedCheck.provided || issuedCheck.paise === undefined) {
      return sendJson(res, 400, {
        error: !issuedCheck.ok ? issuedCheck.error : 'Advance issuedAmount must be a positive valid INR amount.',
      });
    }
    const issuedPaise = issuedCheck.paise;

    const empRef = db.doc(`companies/${caller.companyId}/employees/${employeeId}`);
    const advId = `ADV-${ist.dateStr.replace(/-/g, '')}-${crypto.randomInt(100000, 999999)}`;
    const advRef = db.doc(`companies/${caller.companyId}/advances/${advId}`);
    const idempRef = idempKey
      ? db.doc(`companies/${caller.companyId}/claims_idempotency/${idempotencyDocId('adv_issue', idempKey)}`)
      : null;

    try {
      const outcome = await db.runTransaction(async (tx) => {
        const [companySnap, settingsSnap, empSnap, existingAdvsSnap, idempSnap] = await Promise.all([
          tx.get(companyRef),
          tx.get(settingsRef),
          tx.get(empRef),
          tx.get(
            db
              .collection(`companies/${caller.companyId}/advances`)
              .where('employeeId', '==', employeeId)
          ),
          idempRef ? tx.get(idempRef) : Promise.resolve(null),
        ]);

        if (!companySnap.exists || companySnap.data()?.claimsEnabled !== true) {
          const err: any = new Error('Claims module is not enabled for this company.');
          err.statusCode = 403;
          throw err;
        }
        if (idempSnap && idempSnap.exists) {
          const prevIdemp = idempSnap.data()!;
          if (prevIdemp.action !== 'ADVANCE_ISSUED') {
            const err: any = new Error('Idempotency key was already used for a different operation.');
            err.statusCode = 409;
            throw err;
          }
          return { advance: prevIdemp.advance, idempotentReplay: true };
        }
        if (!empSnap.exists) {
          const err: any = new Error(`Employee "${employeeId}" not found in company.`);
          err.statusCode = 404;
          throw err;
        }
        const empData = empSnap.data()!;
        if (empData.status === 'Inactive') {
          const err: any = new Error('Cannot issue site advance to an Inactive employee.');
          err.statusCode = 400;
          throw err;
        }

        const settingsData = settingsSnap.exists ? settingsSnap.data() || {} : {};
        const maxSettlementDays = Math.min(
          30,
          Math.max(1, parseInt(String(settingsData.advanceSettlementMaxDays ?? 30), 10) || 30)
        );
        const allowWhenUnsettled = settingsData.allowAdvanceWhenUnsettledExists !== false;

        let settlementDueDate = String(body.settlementDueDate || '').trim();
        let settlementPeriodDays: number;
        if (settlementDueDate) {
          const sP = parseIsoDateParts(issuedDate)!;
          const dP = parseIsoDateParts(settlementDueDate);
          if (!dP) {
            const err: any = new Error('Invalid settlementDueDate format (expected YYYY-MM-DD).');
            err.statusCode = 400;
            throw err;
          }
          const diffDays = Math.round(
            (Date.UTC(dP.year, dP.month0, dP.day) - Date.UTC(sP.year, sP.month0, sP.day)) /
              (1000 * 60 * 60 * 24)
          );
          if (diffDays < 1 || diffDays > maxSettlementDays || diffDays > 30) {
            const err: any = new Error(
              `Settlement period (${diffDays} days) must be between 1 and ${maxSettlementDays} days (max 30 days).`
            );
            err.statusCode = 400;
            throw err;
          }
          settlementPeriodDays = diffDays;
        } else {
          const requestedDays = parseInt(String(body.settlementPeriodDays ?? maxSettlementDays), 10);
          if (
            !Number.isFinite(requestedDays) ||
            requestedDays < 1 ||
            requestedDays > maxSettlementDays ||
            requestedDays > 30
          ) {
            const err: any = new Error(
              `Settlement period must be between 1 and ${maxSettlementDays} days (maximum 30 days).`
            );
            err.statusCode = 400;
            throw err;
          }
          settlementPeriodDays = requestedDays;
          settlementDueDate = addDaysIsoServer(issuedDate, settlementPeriodDays);
        }

        const mismatchDiagnostics: MoneyMismatchDiagnostic[] = [];
        const hasOpenUnsettled = existingAdvsSnap.docs.some((d) => {
          const a = d.data();
          return (
            a.settlementStatus !== 'Closed' &&
            a.settlementStatus !== 'Settled' &&
            readClaimFieldPaise(a, 'outstandingPaise', 'outstandingBalance', mismatchDiagnostics, `advance:${d.id}`) > 0
          );
        });

        if (hasOpenUnsettled && !allowWhenUnsettled) {
          const err: any = new Error(
            `Employee ${employeeId} already has an unsettled advance and company settings disallow concurrent advances.`
          );
          err.statusCode = 409;
          throw err;
        }

        if (hasOpenUnsettled && unsettledExceptionReason.length < 3) {
          const err: any = new Error(
            `Employee ${employeeId} has an earlier unsettled advance. Enter an Admin exception reason to issue another advance.`
          );
          err.statusCode = 400;
          throw err;
        }

        const joiningDate = String(empData.joiningDate || '').trim();
        const relievingDate = String(empData.relievingDate || '').trim();
        if (joiningDate && issuedDate < joiningDate) {
          const err: any = new Error(`Advance issue date (${issuedDate}) cannot precede joining date (${joiningDate}).`);
          err.statusCode = 400;
          throw err;
        }
        if (relievingDate && issuedDate > relievingDate) {
          const err: any = new Error(`Advance issue date (${issuedDate}) cannot exceed relieving date (${relievingDate}).`);
          err.statusCode = 400;
          throw err;
        }

        const advanceDoc = stripUndefinedDeep({
          id: advId,
          companyId: caller.companyId,
          employeeId,
          employeeName: String(empData.fullName || employeeId),
          department: String(empData.department || 'General'),
          managerEmployeeId: normalizeOptionalEmployeeId(empData.managerEmployeeId),
          customerName,
          siteLocation,
          issuedAmount: fromPaise(issuedPaise),
          issuedPaise,
          issuedDate,
          settlementDueDate,
          settlementPeriodDays,
          issuedBy: actorLabel,
          unsettledExceptionFlag: hasOpenUnsettled,
          unsettledExceptionReason: hasOpenUnsettled ? unsettledExceptionReason : undefined,
          expensesAdjustedAmount: 0,
          expensesAdjustedPaise: 0,
          cashReturnedAmount: 0,
          cashReturnedPaise: 0,
          excessReimbursedAmount: 0,
          excessReimbursedPaise: 0,
          shortfallDueAmount: 0,
          shortfallDuePaise: 0,
          outstandingBalance: fromPaise(issuedPaise),
          outstandingPaise: issuedPaise,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
          settlementStatus: 'Active',
          adjustments: [],
          cashReturns: [],
          shortfallReimbursements: [],
          remarks: remarks || undefined,
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        tx.create(advRef, advanceDoc);

        if (idempRef) {
          tx.create(idempRef, {
            key: idempKey,
            scope: 'adv_issue',
            action: 'ADVANCE_ISSUED',
            actorEmployeeId: caller.employeeId,
            advance: advanceDoc,
            createdAt: nowIso,
          });
        }

        appendAuditLogInTx(tx, db, {
          companyId: caller.companyId,
          actorEmployeeId: caller.employeeId,
          actorRole: caller.role,
          action: 'ADVANCE_ISSUED',
          targetType: 'advance',
          targetId: advId,
          ipAddress: getClientIp(req),
          before: null,
          after: {
            employeeId,
            issuedAmount: fromPaise(issuedPaise),
            issuedPaise,
            outstandingBalance: fromPaise(issuedPaise),
            outstandingPaise: issuedPaise,
            settlementStatus: 'Active',
            moneyPrecisionVersion: MONEY_PRECISION_VERSION,
          },
          details: {
            employeeId,
            customerName,
            siteLocation,
            issuedAmount: fromPaise(issuedPaise),
            issuedPaise,
            issuedDate,
            settlementDueDate,
            settlementPeriodDays,
            unsettledExceptionFlag: hasOpenUnsettled,
            unsettledExceptionReason: hasOpenUnsettled ? unsettledExceptionReason : null,
            moneyPrecisionVersion: MONEY_PRECISION_VERSION,
            ...(idempKey ? { idempotencyKey: idempKey } : {}),
            ...(mismatchDiagnostics.length > 0 ? { moneyMismatchDiagnostics: mismatchDiagnostics } : {}),
          },
        });

        return { advance: advanceDoc, idempotentReplay: false };
      });

      return sendJson(res, 200, {
        success: true,
        advance: outcome.advance,
        ...(outcome.idempotentReplay ? { idempotentReplay: true } : {}),
      });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Failed to issue advance.',
      });
    }
  }

  // Subsequent actions operate on an existing advanceId
  const advanceId = String(body.advanceId || '').trim();
  if (!advanceId) {
    return sendJson(res, 400, { error: 'advanceId is required.' });
  }
  const advRef = db.doc(`companies/${caller.companyId}/advances/${advanceId}`);

  try {
    const outcome = await db.runTransaction(async (tx) => {
      const targetClaimId = action === 'adjust_claim' ? String(body.claimId || '').trim() : '';
      const targetClaimRef = targetClaimId
        ? db.doc(`companies/${caller.companyId}/claims/${targetClaimId}`)
        : null;
      const [companySnap, advSnap, targetClaimSnap] = await Promise.all([
        tx.get(companyRef),
        tx.get(advRef),
        targetClaimRef ? tx.get(targetClaimRef) : Promise.resolve(null),
      ]);
      if (!companySnap.exists || companySnap.data()?.claimsEnabled !== true) {
        const err: any = new Error('Claims module is not enabled for this company.');
        err.statusCode = 403;
        throw err;
      }
      if (!advSnap.exists) {
        const err: any = new Error(`Advance "${advanceId}" not found.`);
        err.statusCode = 404;
        throw err;
      }

      const adv = advSnap.data() as Record<string, any>;
      if (adv.companyId !== caller.companyId) {
        const err: any = new Error('Forbidden: cross-company advance access denied.');
        err.statusCode = 403;
        throw err;
      }
      if (String(adv.employeeId || '').trim().toUpperCase() === caller.employeeId.trim().toUpperCase()) {
        const err: any = new Error('Self-transaction restricted: Administrators cannot adjust or settle their own advances.');
        err.statusCode = 403;
        throw err;
      }
      if (adv.settlementStatus === 'Closed') {
        const err: any = new Error(`Advance "${advanceId}" is already closed.`);
        err.statusCode = 409;
        throw err;
      }

      // If closing ledger, read all employee claims BEFORE writes to confirm no unadjusted active claim links remain
      const empClaimsForCloseSnap =
        action === 'close_ledger'
          ? await tx.get(
              db
                .collection(`companies/${caller.companyId}/claims`)
                .where('employeeId', '==', adv.employeeId)
            )
          : null;

      const mismatchDiagnostics: MoneyMismatchDiagnostic[] = [];
      const advCtx = `advance:${advanceId}`;
      const issuedPaise = readClaimFieldPaise(adv, 'issuedPaise', 'issuedAmount', mismatchDiagnostics, advCtx);
      const existingAdjustments: any[] = Array.isArray(adv.adjustments) ? [...adv.adjustments] : [];
      const existingCashReturns: any[] = Array.isArray(adv.cashReturns) ? [...adv.cashReturns] : [];
      const existingReimbursements: any[] = Array.isArray(adv.shortfallReimbursements)
        ? [...adv.shortfallReimbursements]
        : [];
      let adjustedPaise = existingAdjustments.reduce(
        (sum, a, idx) =>
          sum + readClaimFieldPaise(a, 'amountPaise', 'amount', mismatchDiagnostics, `${advCtx}:adj:${a?.id || idx}`),
        0
      );
      let cashReturnedPaise = existingCashReturns.reduce(
        (sum, r, idx) =>
          sum + readClaimFieldPaise(r, 'amountPaise', 'amount', mismatchDiagnostics, `${advCtx}:ret:${r?.id || idx}`),
        0
      );
      let excessReimbursedPaise = existingReimbursements.reduce(
        (sum, r, idx) =>
          sum + readClaimFieldPaise(r, 'amountPaise', 'amount', mismatchDiagnostics, `${advCtx}:reimb:${r?.id || idx}`),
        0
      );

      const beforeBal = computeAdvanceBalancesPaise({
        issuedPaise,
        adjustedPaise,
        cashReturnedPaise,
        excessReimbursedPaise,
      });

      let auditAction = '';
      let auditDetails: Record<string, any> = {};
      let claimAuditTarget: { claimId: string; text: string } | null = null;
      let claimMutationToWrite: { ref: FirebaseFirestore.DocumentReference; data: Record<string, any> } | null = null;

      if (action === 'adjust_claim') {
        const claimId = targetClaimId;
        if (!claimId || !targetClaimRef || !targetClaimSnap) {
          const err: any = new Error('claimId is required to settle claim expenses.');
          err.statusCode = 400;
          throw err;
        }
        if (!targetClaimSnap.exists) {
          const err: any = new Error('Claim not found.');
          err.statusCode = 404;
          throw err;
        }
        const claim = targetClaimSnap.data()!;
        if (
          claim.companyId !== caller.companyId ||
          String(claim.employeeId || '').trim().toUpperCase() !==
            String(adv.employeeId || '').trim().toUpperCase()
        ) {
          const err: any = new Error('Claim does not belong to the advance holder.');
          err.statusCode = 403;
          throw err;
        }
        if (claim.status === 'Draft' || claim.status === 'Rejected' || claim.status === 'Returned') {
          const err: any = new Error(
            `Cannot settle expenses from a "${claim.status}" claim.`
          );
          err.statusCode = 409;
          throw err;
        }

        const alreadyAdjustedKeys = new Set(
          existingAdjustments.map((a) => `${a.claimId || ''}_${a.expenseId || a.id}`)
        );
        const includeLocalExpenses = body.includeLocalExpenses === true;
        const selectedExpenseIds = Array.isArray(body.expenseIds)
          ? new Set(body.expenseIds.map((x: any) => String(x)))
          : null;

        let newlyAddedPaise = 0;
        const addedEntries: any[] = [];
        let settledAnyPersonalLocal = false;
        let matchedAlreadyAdjustedCount = 0;

        const updatedVisits = (claim.visits || []).map((visit: any) => {
          const updatedExpenses = (visit.expenses || []).map((exp: any) => {
            if (selectedExpenseIds && !selectedExpenseIds.has(exp.id)) return exp;
            if (exp.status === 'Rejected') return exp;
            const linkedToThisAdvance = exp.paymentSource === 'advance' && exp.advanceId === advanceId;
            const eligibleLocalExpense =
              includeLocalExpenses &&
              visit.travelScope === 'Local' &&
              exp.paymentSource === 'personal';

            if (!linkedToThisAdvance && !eligibleLocalExpense) return exp;

            const dedupKey = `${claimId}_${exp.id}`;
            if (exp.settledViaAdvanceId && exp.settledViaAdvanceId !== advanceId) {
              const err: any = new Error(
                `Expense "${exp.id}" from claim "${claimId}" is already adjusted against advance "${exp.settledViaAdvanceId}" (duplicate settlement blocked).`
              );
              err.statusCode = 409;
              throw err;
            }
            if (alreadyAdjustedKeys.has(dedupKey) || exp.settledViaAdvanceId === advanceId) {
              matchedAlreadyAdjustedCount += 1;
              return exp;
            }

            const claimPaidPaise = readClaimFieldPaise(
              claim,
              'totalPaidPaise',
              'totalPaid',
              mismatchDiagnostics,
              `claim:${claimId}`
            );
            if (eligibleLocalExpense) {
              if (claimPaidPaise > 0 || claim.status === 'Paid' || claim.status === 'Partially Paid') {
                const err: any = new Error(
                  `Cannot settle personal local expense "${exp.id}" against advance after cash payment has started on claim "${claimId}" (double-settlement prevented).`
                );
                err.statusCode = 409;
                throw err;
              }
              settledAnyPersonalLocal = true;
            }

            const expCtx = `claim:${claimId}:exp:${String(exp?.id || '')}`;
            const expAppOpt = readOptionalClaimFieldPaise(
              exp,
              'approvedPaise',
              'approvedAmount',
              mismatchDiagnostics,
              expCtx
            );
            const expPaise =
              expAppOpt !== undefined
                ? expAppOpt
                : readClaimFieldPaise(exp, 'claimedPaise', 'claimedAmount', mismatchDiagnostics, expCtx);
            if (expPaise <= 0) return exp;

            newlyAddedPaise += expPaise;
            addedEntries.push({
              id: dedupKey,
              date: String(exp.date || ist.dateStr),
              claimId,
              expenseId: exp.id,
              visitId: visit.id,
              customerName: visit.customerName,
              siteLocation: visit.siteLocation,
              category: exp.category,
              amount: fromPaise(expPaise),
              amountPaise: expPaise,
              description: exp.description || `${visit.customerName} (${exp.category})`,
            });

            if (eligibleLocalExpense) {
              return { ...exp, settledViaAdvanceId: advanceId };
            }
            return exp;
          });
          return { ...visit, expenses: updatedExpenses };
        });

        if (addedEntries.length === 0) {
          if (matchedAlreadyAdjustedCount > 0) {
            const err: any = new Error(
              `All eligible expenses from claim "${claimId}" are already adjusted against an advance (duplicate settlement blocked).`
            );
            err.statusCode = 409;
            throw err;
          }
          const err: any = new Error(
            'No unadjusted eligible expenses linked to this advance were found on the selected claim.'
          );
          err.statusCode = 400;
          throw err;
        }

        if (settledAnyPersonalLocal) {
          const recomputed = recomputeClaimTotalsPaise(
            updatedVisits,
            claim.siteAllowance,
            mismatchDiagnostics
          );
          const existingClaimPaidPaise = readClaimFieldPaise(
            claim,
            'totalPaidPaise',
            'totalPaid',
            mismatchDiagnostics,
            `claim:${claimId}`
          );
          const isApprovedState = ['Awaiting Payment', 'Approved', 'Partially Approved'].includes(
            String(claim.status || '')
          );
          const nextCashApprovedPaise = isApprovedState ? recomputed.totalApprovedPaise : 0;
          const nextAdvanceApprovedPaise = isApprovedState ? recomputed.advanceApprovedPaise : 0;
          const nextGrossApprovedPaise = isApprovedState ? recomputed.grossApprovedPaise : 0;
          const nextOutstandingPaise = isApprovedState
            ? Math.max(0, recomputed.totalApprovedPaise - existingClaimPaidPaise)
            : 0;
          const nextClaimStatus =
            claim.status === 'Awaiting Payment' && nextOutstandingPaise === 0
              ? 'Approved'
              : claim.status;

          claimMutationToWrite = {
            ref: targetClaimRef,
            data: stripUndefinedDeep({
              ...claim,
              visits: updatedVisits,
              personalClaimed: fromPaise(recomputed.personalClaimedPaise),
              personalClaimedPaise: recomputed.personalClaimedPaise,
              advanceClaimed: fromPaise(recomputed.advanceClaimedPaise),
              advanceClaimedPaise: recomputed.advanceClaimedPaise,
              totalApproved: fromPaise(nextCashApprovedPaise),
              totalApprovedPaise: nextCashApprovedPaise,
              advanceApproved: fromPaise(nextAdvanceApprovedPaise),
              advanceApprovedPaise: nextAdvanceApprovedPaise,
              grossApproved: fromPaise(nextGrossApprovedPaise),
              grossApprovedPaise: nextGrossApprovedPaise,
              totalPaid: fromPaise(existingClaimPaidPaise),
              totalPaidPaise: existingClaimPaidPaise,
              outstandingPayable: fromPaise(nextOutstandingPaise),
              outstandingPayablePaise: nextOutstandingPaise,
              moneyPrecisionVersion: MONEY_PRECISION_VERSION,
              status: nextClaimStatus,
              updatedAt: nowIso,
            }),
          };
        }

        adjustedPaise += newlyAddedPaise;
        existingAdjustments.push(...addedEntries);
        auditAction = 'ADVANCE_ADJUSTED_FROM_CLAIM';
        auditDetails = {
          claimId,
          entriesCount: addedEntries.length,
          adjustedDelta: fromPaise(newlyAddedPaise),
          adjustedDeltaPaise: newlyAddedPaise,
          totalExpensesAdjusted: fromPaise(adjustedPaise),
          totalExpensesAdjustedPaise: adjustedPaise,
        };
        claimAuditTarget = {
          claimId,
          text: `Advance ${advanceId} adjusted by ₹${fromPaise(newlyAddedPaise).toFixed(2)} across ${addedEntries.length} expense(s).`,
        };
      } else if (action === 'adjust_manual') {
        const category = String(body.category || '').trim() as ExpenseCategoryKey;
        const date = String(body.date || ist.dateStr).trim();
        const customerName = String(body.customerName || adv.customerName || '').trim().slice(0, 160);
        const siteLocation = String(body.siteLocation || adv.siteLocation || '').trim().slice(0, 160);
        const description = String(body.description || '').trim().slice(0, 300);
        const amtCheck = validateDualMoneyInput(body.amountPaise, body.amount, {
          allowNegative: false,
          allowZero: false,
          maxPaise: MAX_SINGLE_EXPENSE_PAISE,
          maxDecimalPlaces: 2,
          fieldName: 'amount',
          paiseFieldName: 'amountPaise',
        });
        if (!amtCheck.ok || !amtCheck.provided || amtCheck.paise === undefined) {
          const err: any = new Error(
            !amtCheck.ok ? amtCheck.error : 'Valid positive amount or amountPaise is required.'
          );
          err.statusCode = 400;
          throw err;
        }
        const amtPaise = amtCheck.paise;
        const requestKey = body.requestId ? String(body.requestId).trim() : '';

        if (!MANUAL_CATEGORY_KEYS.has(category) || category === 'site_allowance') {
          const err: any = new Error('Invalid expense category for advance adjustment.');
          err.statusCode = 400;
          throw err;
        }
        if (!parseIsoDateParts(date) || description.length < 3) {
          const err: any = new Error('Valid date, positive amount, and description (>= 3 chars) are required.');
          err.statusCode = 400;
          throw err;
        }
        if (requestKey && existingAdjustments.some((a) => a.id === requestKey)) {
          const err: any = new Error('Duplicate advance expense adjustment rejected.');
          err.statusCode = 409;
          throw err;
        }

        const entryId = requestKey || `ADJ-${Date.now()}-${crypto.randomInt(100, 999)}`;
        adjustedPaise += amtPaise;
        existingAdjustments.push({
          id: entryId,
          date,
          customerName,
          siteLocation,
          category,
          amount: fromPaise(amtPaise),
          amountPaise: amtPaise,
          description,
        });
        auditAction = 'ADVANCE_MANUAL_EXPENSE_ADJUSTED';
        auditDetails = {
          entryId,
          category,
          date,
          amount: fromPaise(amtPaise),
          amountPaise: amtPaise,
          description,
        };
      } else if (action === 'record_cash_return') {
        const retCheck = validateDualMoneyInput(body.amountPaise, body.amount, {
          allowNegative: false,
          allowZero: false,
          maxPaise: MAX_SINGLE_EXPENSE_PAISE,
          maxDecimalPlaces: 2,
          fieldName: 'amount',
          paiseFieldName: 'amountPaise',
        });
        if (!retCheck.ok || !retCheck.provided || retCheck.paise === undefined) {
          const err: any = new Error(
            !retCheck.ok ? retCheck.error : 'Cash return amount must be greater than ₹0.'
          );
          err.statusCode = 400;
          throw err;
        }
        const retPaise = retCheck.paise;
        const returnedDate = String(body.returnedDate || ist.dateStr).trim();
        const mode = String(body.mode || 'Cash').trim() as PaymentMode;
        const referenceNo = String(body.referenceNo || '').trim().slice(0, 80);
        const remarks = String(body.remarks || '').trim().slice(0, 300);
        const idempCheck = extractIdempotencyKey(req, body);
        if (!idempCheck.ok) {
          const err: any = new Error(idempCheck.error);
          err.statusCode = 400;
          throw err;
        }
        const idempotencyKey = idempCheck.key || '';

        if (!parseIsoDateParts(returnedDate) || returnedDate > ist.dateStr) {
          const err: any = new Error('Valid returnedDate (YYYY-MM-DD, not in future) is required.');
          err.statusCode = 400;
          throw err;
        }
        if (!VALID_PAYMENT_MODES.has(mode)) {
          const err: any = new Error('Payment mode must be Cash, Bank Transfer, or UPI.');
          err.statusCode = 400;
          throw err;
        }
        if (mode !== 'Cash' && !referenceNo) {
          const err: any = new Error(`Reference number is required for ${mode} cash return.`);
          err.statusCode = 400;
          throw err;
        }
        if (
          idempotencyKey &&
          existingCashReturns.some((r) => r.id === idempotencyKey)
        ) {
          const err: any = new Error('Duplicate cash return entry rejected.');
          err.statusCode = 409;
          throw err;
        }
        if (retPaise > beforeBal.outstandingPaise) {
          const err: any = new Error(
            `Over-settlement rejected: cash return ₹${fromPaise(retPaise).toFixed(2)} exceeds remaining advance balance ₹${fromPaise(beforeBal.outstandingPaise).toFixed(2)}.`
          );
          err.statusCode = 400;
          throw err;
        }

        const retId = idempotencyKey || `RET-${Date.now()}-${crypto.randomInt(100, 999)}`;
        cashReturnedPaise += retPaise;
        existingCashReturns.push(
          stripUndefinedDeep({
            id: retId,
            amount: fromPaise(retPaise),
            amountPaise: retPaise,
            returnedDate,
            mode,
            referenceNo: referenceNo || undefined,
            remarks: remarks || undefined,
            recordedBy: actorLabel,
            recordedAt: nowIso,
          })
        );
        auditAction = 'ADVANCE_CASH_RETURNED';
        auditDetails = {
          retId,
          amount: fromPaise(retPaise),
          amountPaise: retPaise,
          returnedDate,
          mode,
          referenceNo: referenceNo || null,
        };
      } else if (action === 'reimburse_shortfall') {
        const payCheck = validateDualMoneyInput(body.amountPaise, body.amount, {
          allowNegative: false,
          allowZero: false,
          maxPaise: MAX_SINGLE_EXPENSE_PAISE,
          maxDecimalPlaces: 2,
          fieldName: 'amount',
          paiseFieldName: 'amountPaise',
        });
        if (!payCheck.ok || !payCheck.provided || payCheck.paise === undefined) {
          const err: any = new Error(
            !payCheck.ok ? payCheck.error : 'Reimbursement amount must be greater than ₹0.'
          );
          err.statusCode = 400;
          throw err;
        }
        const payPaise = payCheck.paise;
        const reimbursedDate = String(body.reimbursedDate || ist.dateStr).trim();
        const mode = String(body.mode || 'Bank Transfer').trim() as PaymentMode;
        const referenceNo = String(body.referenceNo || '').trim().slice(0, 80);
        const remarks = String(body.remarks || '').trim().slice(0, 300);
        const idempCheck = extractIdempotencyKey(req, body);
        if (!idempCheck.ok) {
          const err: any = new Error(idempCheck.error);
          err.statusCode = 400;
          throw err;
        }
        const idempotencyKey = idempCheck.key || '';

        if (!parseIsoDateParts(reimbursedDate) || reimbursedDate > ist.dateStr) {
          const err: any = new Error('Valid reimbursedDate (YYYY-MM-DD, not in future) is required.');
          err.statusCode = 400;
          throw err;
        }
        if (!VALID_PAYMENT_MODES.has(mode)) {
          const err: any = new Error('Payment mode must be Cash, Bank Transfer, or UPI.');
          err.statusCode = 400;
          throw err;
        }
        if (mode !== 'Cash' && !referenceNo) {
          const err: any = new Error(`Reference number is required for ${mode} shortfall reimbursement.`);
          err.statusCode = 400;
          throw err;
        }
        if (idempotencyKey && existingReimbursements.some((r) => r.id === idempotencyKey)) {
          const err: any = new Error('Duplicate shortfall reimbursement submission rejected.');
          err.statusCode = 409;
          throw err;
        }
        if (payPaise > beforeBal.shortfallDuePaise) {
          const err: any = new Error(
            `Reimbursement amount must be > ₹0 and cannot exceed pending shortfall ₹${fromPaise(beforeBal.shortfallDuePaise).toFixed(2)}.`
          );
          err.statusCode = 400;
          throw err;
        }

        const rId = idempotencyKey || `REIMB-${Date.now()}-${crypto.randomInt(100, 999)}`;
        excessReimbursedPaise += payPaise;
        existingReimbursements.push(
          stripUndefinedDeep({
            id: rId,
            amount: fromPaise(payPaise),
            amountPaise: payPaise,
            reimbursedDate,
            mode,
            referenceNo: referenceNo || undefined,
            remarks: remarks || undefined,
            recordedBy: actorLabel,
            recordedAt: nowIso,
          })
        );
        auditAction = 'ADVANCE_SHORTFALL_REIMBURSED';
        auditDetails = {
          rId,
          amount: fromPaise(payPaise),
          amountPaise: payPaise,
          reimbursedDate,
          mode,
          referenceNo: referenceNo || null,
        };
      } else if (action === 'close_ledger') {
        const closingRemarks = String(body.remarks || 'Admin confirmed and closed settled advance ledger').trim().slice(0, 300);
        if (beforeBal.outstandingPaise > 0) {
          const err: any = new Error(
            `Cannot close advance ledger while ₹${fromPaise(beforeBal.outstandingPaise).toFixed(2)} outstanding balance remains unsettled.`
          );
          err.statusCode = 409;
          throw err;
        }
        if (beforeBal.shortfallDuePaise > 0) {
          const err: any = new Error(
            `Cannot close advance ledger while ₹${fromPaise(beforeBal.shortfallDuePaise).toFixed(2)} expense shortfall reimbursement remains unpaid.`
          );
          err.statusCode = 409;
          throw err;
        }
        const alreadyAdjKeys = new Set(
          existingAdjustments.map((a) => `${a.claimId || ''}_${a.expenseId || a.id}`)
        );
        const blockingClaims = (empClaimsForCloseSnap?.docs || [])
          .map((d) => d.data())
          .filter((c) => {
            const st = String(c.status || 'Draft');
            if (st === 'Draft' || st === 'Rejected') return false;
            return (Array.isArray(c.visits) ? c.visits : []).some((v: any) =>
              (Array.isArray(v.expenses) ? v.expenses : []).some(
                (exp: any) =>
                  exp.status !== 'Rejected' &&
                  exp.paymentSource === 'advance' &&
                  exp.advanceId === advanceId &&
                  !alreadyAdjKeys.has(`${c.id}_${exp.id}`)
              )
            );
          });
        if (blockingClaims.length > 0) {
          const err: any = new Error(
            `Cannot close advance ledger while active claim(s) (${blockingClaims
              .map((c) => c.claimMonthKey || c.id)
              .join(', ')}) have unadjusted expenses referencing this advance.`
          );
          err.statusCode = 409;
          throw err;
        }
        auditAction = 'ADVANCE_LEDGER_CLOSED';
        auditDetails = {
          remarks: closingRemarks,
          expensesAdjustedAmount: fromPaise(adjustedPaise),
          cashReturnedAmount: fromPaise(cashReturnedPaise),
          excessReimbursedAmount: fromPaise(excessReimbursedPaise),
        };
      }

      const afterBal = computeAdvanceBalancesPaise({
        issuedPaise,
        adjustedPaise,
        cashReturnedPaise,
        excessReimbursedPaise,
      });

      const finalStatus =
        action === 'close_ledger' ? 'Closed' : afterBal.settlementStatus;

      const updatedAdvance = stripUndefinedDeep({
        ...adv,
        issuedAmount: fromPaise(issuedPaise),
        issuedPaise,
        expensesAdjustedAmount: fromPaise(adjustedPaise),
        expensesAdjustedPaise: adjustedPaise,
        cashReturnedAmount: fromPaise(cashReturnedPaise),
        cashReturnedPaise,
        excessReimbursedAmount: fromPaise(excessReimbursedPaise),
        excessReimbursedPaise,
        shortfallDueAmount: fromPaise(afterBal.shortfallDuePaise),
        shortfallDuePaise: afterBal.shortfallDuePaise,
        outstandingBalance: fromPaise(afterBal.outstandingPaise),
        outstandingPaise: afterBal.outstandingPaise,
        moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        settlementStatus: finalStatus,
        adjustments: existingAdjustments,
        cashReturns: existingCashReturns,
        shortfallReimbursements: existingReimbursements,
        updatedAt: nowIso,
      });

      tx.set(advRef, updatedAdvance);
      if (claimMutationToWrite) {
        tx.set(claimMutationToWrite.ref, claimMutationToWrite.data);
      }

      if (claimAuditTarget) {
        const claimAuditRef = db
          .collection(`companies/${caller.companyId}/claims/${claimAuditTarget.claimId}/audit_logs`)
          .doc();
        tx.create(claimAuditRef, {
          id: claimAuditRef.id,
          companyId: caller.companyId,
          claimId: claimAuditTarget.claimId,
          advanceId,
          actorId: caller.employeeId,
          actorName: String(caller.employeeDoc.fullName || caller.employeeId),
          actorRole: 'admin',
          action: 'Advance Expenses Adjusted',
          previousValue: `Advance Outstanding ₹${fromPaise(beforeBal.outstandingPaise).toFixed(2)}`,
          updatedValue: `Advance Outstanding ₹${fromPaise(afterBal.outstandingPaise).toFixed(2)}`,
          comments: claimAuditTarget.text,
          timestamp: nowIso,
        });
      }

      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: caller.role,
        action: auditAction,
        targetType: 'advance',
        targetId: advanceId,
        ipAddress: getClientIp(req),
        before: {
          outstandingBalance: fromPaise(beforeBal.outstandingPaise),
          outstandingPaise: beforeBal.outstandingPaise,
          shortfallDueAmount: fromPaise(beforeBal.shortfallDuePaise),
          shortfallDuePaise: beforeBal.shortfallDuePaise,
          settlementStatus: adv.settlementStatus,
        },
        after: {
          outstandingBalance: fromPaise(afterBal.outstandingPaise),
          outstandingPaise: afterBal.outstandingPaise,
          shortfallDueAmount: fromPaise(afterBal.shortfallDuePaise),
          shortfallDuePaise: afterBal.shortfallDuePaise,
          settlementStatus: finalStatus,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        },
        details: {
          employeeId: adv.employeeId,
          previousOutstanding: fromPaise(beforeBal.outstandingPaise),
          previousOutstandingPaise: beforeBal.outstandingPaise,
          newOutstanding: fromPaise(afterBal.outstandingPaise),
          newOutstandingPaise: afterBal.outstandingPaise,
          newStatus: finalStatus,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
          ...auditDetails,
          ...(mismatchDiagnostics.length > 0 ? { moneyMismatchDiagnostics: mismatchDiagnostics } : {}),
        },
      });

      return {
        advance: updatedAdvance,
        ...(claimMutationToWrite ? { claim: claimMutationToWrite.data } : {}),
      };
    });

    return sendJson(res, 200, {
      success: true,
      advance: outcome.advance,
      ...(outcome.claim ? { claim: outcome.claim } : {}),
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Advance operation failed.',
    });
  }
}
