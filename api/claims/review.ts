import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  normalizeOptionalEmployeeId,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import {
  collectClaimReferencedAdvanceIds,
  fromPaise,
  MAX_SINGLE_EXPENSE_PAISE,
  recomputeClaimTotalsPaise,
  reconcileClaimAdvancesInTx,
  stripUndefinedDeep,
  toPaise,
} from './_shared.js';

export type ReviewAction =
  | 'manager_approve'
  | 'manager_reject'
  | 'manager_return'
  | 'admin_edit'
  | 'admin_approve'
  | 'admin_partial_approve'
  | 'admin_reject'
  | 'admin_return';

interface ExpenseEditInput {
  expenseId: string;
  approvedAmount: number;
  reductionReason?: string;
}

const VALID_REVIEW_ACTIONS = new Set<ReviewAction>([
  'manager_approve',
  'manager_reject',
  'manager_return',
  'admin_edit',
  'admin_approve',
  'admin_partial_approve',
  'admin_reject',
  'admin_return',
]);

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['manager', 'admin']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden',
    });
  }

  const body = (req.body || {}) as Record<string, any>;
  const claimId = String(body.claimId || '').trim();
  const action = String(body.action || '').trim() as ReviewAction;
  const comments = String(body.comments || '').trim().slice(0, 600);
  const reductionReason = String(body.reductionReason || '').trim().slice(0, 600);
  const rawExpenseEdits = body.expenseEdits;

  if (!claimId || !VALID_REVIEW_ACTIONS.has(action)) {
    return sendJson(res, 400, { error: 'Invalid claim review request.' });
  }

  if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company review denied.' });
  }

  const isManagerAction = action.startsWith('manager_');
  if (isManagerAction && caller.role !== 'manager') {
    return sendJson(res, 403, { error: 'Forbidden: Manager role required for Manager review action.' });
  }
  if (!isManagerAction && caller.role !== 'admin') {
    return sendJson(res, 403, { error: 'Forbidden: Company Admin role required for Admin review action.' });
  }

  if (isManagerAction && (Array.isArray(rawExpenseEdits) && rawExpenseEdits.length > 0)) {
    return sendJson(res, 400, { error: 'Managers cannot edit employee claim amounts.' });
  }

  if ((action === 'manager_reject' || action === 'manager_return' || action === 'admin_reject' || action === 'admin_return') && comments.length < 3) {
    return sendJson(res, 400, { error: 'Mandatory review comments (at least 3 characters) are required when rejecting or returning a claim.' });
  }

  if (action === 'admin_partial_approve' && reductionReason.length < 3) {
    return sendJson(res, 400, { error: 'Mandatory reduction reason is required for partial claim approval.' });
  }

  if (action === 'admin_edit' && (!Array.isArray(rawExpenseEdits) || rawExpenseEdits.length === 0)) {
    return sendJson(res, 400, { error: 'Provide at least one expense edit for admin_edit.' });
  }

  const db = getAdminDb();
  const companyRef = db.doc(`companies/${caller.companyId}`);
  const claimRef = db.doc(`companies/${caller.companyId}/claims/${claimId}`);

  try {
    const outcome = await db.runTransaction(async (tx) => {
      const [companySnap, claimSnap] = await Promise.all([
        tx.get(companyRef),
        tx.get(claimRef),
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
        const err: any = new Error('Forbidden: cross-company claim access denied.');
        err.statusCode = 403;
        throw err;
      }

      const targetEmpId = String(claim.employeeId || '').trim();
      if (!targetEmpId || targetEmpId.toUpperCase() === caller.employeeId.trim().toUpperCase()) {
        const err: any = new Error('Self-approval and self-review are strictly prohibited.');
        err.statusCode = 403;
        throw err;
      }

      const empRef = db.doc(`companies/${caller.companyId}/employees/${targetEmpId}`);
      const referencedAdvIds = collectClaimReferencedAdvanceIds(claim);
      const [empSnap, employeeAdvanceSnaps, ...extraAdvanceSnaps] = await Promise.all([
        tx.get(empRef),
        tx.get(
          db
            .collection(`companies/${caller.companyId}/advances`)
            .where('employeeId', '==', targetEmpId)
        ),
        ...referencedAdvIds.map((advId) => tx.get(db.doc(`companies/${caller.companyId}/advances/${advId}`))),
      ]);
      if (!empSnap.exists) {
        const err: any = new Error('Claim employee record no longer exists.');
        err.statusCode = 404;
        throw err;
      }
      const empData = empSnap.data()!;

      const normEmpMgr = normalizeOptionalEmployeeId(empData.managerEmployeeId);
      const normCallerId = normalizeOptionalEmployeeId(caller.employeeId);
      if (isManagerAction && (!normEmpMgr || normEmpMgr !== normCallerId)) {
        const err: any = new Error('Forbidden: employee does not report to you.');
        err.statusCode = 403;
        throw err;
      }

      const prevStatus = String(claim.status || 'Draft');
      const totalPaidPaise = toPaise(Number(claim.totalPaid || 0));
      const nowIso = new Date().toISOString();
      const actorName = String(caller.employeeDoc.fullName || caller.employeeId);
      const prevVersion = Number(claim.currentVersion || 0);
      const nextVersion = Math.max(1, prevVersion) + 1;

      if (totalPaidPaise > 0) {
        const err: any = new Error('Claim cannot be modified or reviewed after payment instalments have started.');
        err.statusCode = 409;
        throw err;
      }

      // Enforce status transitions strictly
      if (isManagerAction) {
        if (prevStatus !== 'Submitted') {
          const err: any = new Error(
            `Claim status is "${prevStatus}". Manager review applies only to "Submitted" claims.`
          );
          err.statusCode = 409;
          throw err;
        }
      } else if (action === 'admin_edit') {
        if (!['Manager Approved', 'Pending Admin Review', 'Approved', 'Partially Approved', 'Awaiting Payment'].includes(prevStatus)) {
          const err: any = new Error(
            `Cannot edit claim amounts while status is "${prevStatus}".`
          );
          err.statusCode = 409;
          throw err;
        }
      } else if (action === 'admin_approve' || action === 'admin_partial_approve') {
        if (!['Manager Approved', 'Pending Admin Review'].includes(prevStatus)) {
          const err: any = new Error(
            `Claim status is "${prevStatus}". Admin approval requires "Manager Approved" or "Pending Admin Review" status.`
          );
          err.statusCode = 409;
          throw err;
        }
      } else if (action === 'admin_return' || action === 'admin_reject') {
        if (!['Submitted', 'Manager Approved', 'Pending Admin Review', 'Approved', 'Partially Approved', 'Awaiting Payment'].includes(prevStatus)) {
          const err: any = new Error(
            `Claim status is "${prevStatus}" and cannot be returned or rejected by Admin.`
          );
          err.statusCode = 409;
          throw err;
        }
      }

      // Apply optional expense amount edits (Admin actions only)
      const editMap = new Map<string, ExpenseEditInput>();
      if (Array.isArray(rawExpenseEdits) && rawExpenseEdits.length > 0) {
        for (const edit of rawExpenseEdits) {
          const expId = String(edit?.expenseId || '').trim();
          const amt = Number(edit?.approvedAmount);
          if (!expId || !Number.isFinite(amt) || amt < 0 || toPaise(amt) > MAX_SINGLE_EXPENSE_PAISE) {
            const err: any = new Error(`Invalid expense edit amount for "${expId || 'unknown'}".`);
            err.statusCode = 400;
            throw err;
          }
          editMap.set(expId, {
            expenseId: expId,
            approvedAmount: fromPaise(toPaise(amt)),
            reductionReason: edit?.reductionReason ? String(edit.reductionReason).trim().slice(0, 400) : undefined,
          });
        }
      }

      const amountChangesSummary: string[] = [];
      const foundEditIds = new Set<string>();
      const visits = Array.isArray(claim.visits) ? claim.visits : [];

      const updatedVisits = visits.map((visit: any) => {
        const updatedExpenses = (visit.expenses || []).map((exp: any) => {
          const claimedPaise = toPaise(Number(exp.claimedAmount || 0));
          if (isManagerAction) {
            return exp;
          }
          if (action === 'admin_reject') {
            return {
              ...exp,
              approvedAmount: 0,
              status: 'Rejected',
              adminReductionReason: comments,
            };
          }

          const edit = editMap.get(exp.id);
          if (edit) {
            foundEditIds.add(exp.id);
            const newPaise = toPaise(edit.approvedAmount);
            if (action === 'admin_partial_approve' && newPaise > claimedPaise) {
              const err: any = new Error(
                `Partial approval for expense "${exp.id}" cannot exceed claimed amount ₹${fromPaise(claimedPaise).toFixed(2)}.`
              );
              err.statusCode = 400;
              throw err;
            }
            const itemReason = edit.reductionReason || reductionReason;
            if (newPaise !== claimedPaise && (!itemReason || itemReason.length < 3)) {
              const err: any = new Error(
                `Mandatory reason required when changing expense "${exp.id}" from ₹${fromPaise(claimedPaise).toFixed(2)} to ₹${fromPaise(newPaise).toFixed(2)}.`
              );
              err.statusCode = 400;
              throw err;
            }
            const prevApp = exp.approvedAmount !== undefined && exp.approvedAmount !== null
              ? Number(exp.approvedAmount)
              : fromPaise(claimedPaise);
            if (toPaise(prevApp) !== newPaise) {
              amountChangesSummary.push(
                `${exp.category} (${exp.date}): ₹${prevApp.toFixed(2)} -> ₹${fromPaise(newPaise).toFixed(2)}`
              );
            }
            return {
              ...exp,
              approvedAmount: fromPaise(newPaise),
              adminReductionReason: itemReason || exp.adminReductionReason,
              status:
                newPaise === 0
                  ? 'Rejected'
                  : newPaise < claimedPaise
                    ? 'Partially Approved'
                    : 'Approved',
            };
          }

          // No explicit edit for this item
          if (action === 'admin_approve' || action === 'admin_partial_approve') {
            const currentAppPaise =
              exp.approvedAmount !== undefined && exp.approvedAmount !== null
                ? toPaise(Number(exp.approvedAmount))
                : claimedPaise;
            return {
              ...exp,
              approvedAmount: fromPaise(currentAppPaise),
              status:
                currentAppPaise === 0
                  ? 'Rejected'
                  : currentAppPaise < claimedPaise
                    ? 'Partially Approved'
                    : 'Approved',
            };
          }

          return exp;
        });

        return {
          ...visit,
          expenses: updatedExpenses,
        };
      });

      if (editMap.size > 0 && foundEditIds.size !== editMap.size) {
        const missing = Array.from(editMap.keys()).filter((id) => !foundEditIds.has(id));
        const err: any = new Error(`Unknown expense ID(s) in edit request: ${missing.join(', ')}`);
        err.statusCode = 400;
        throw err;
      }

      const totals = recomputeClaimTotalsPaise(updatedVisits, claim.siteAllowance);
      const originalTotalPaise = totals.visitsClaimedPaise + totals.allowanceGeneratedPaise;
      const isClearApprovalAction =
        action === 'manager_reject' ||
        action === 'admin_reject' ||
        action === 'manager_return' ||
        action === 'admin_return';
      // Cash reimbursable payable excludes advance-funded or advance-settled items (D2)
      const finalCashPayablePaise = isClearApprovalAction
        ? 0
        : action === 'manager_approve'
          ? toPaise(Number(claim.totalApproved || 0))
          : totals.totalApprovedPaise;
      const finalGrossApprovedPaise = isClearApprovalAction
        ? 0
        : action === 'manager_approve'
          ? toPaise(Number(claim.grossApproved ?? claim.totalApproved ?? 0))
          : totals.grossApprovedPaise;
      const finalAdvanceApprovedPaise = isClearApprovalAction
        ? 0
        : action === 'manager_approve'
          ? toPaise(Number(claim.advanceApproved ?? 0))
          : totals.advanceApprovedPaise;

      if (action === 'admin_partial_approve') {
        if (finalGrossApprovedPaise <= 0) {
          const err: any = new Error('Partial approval must approve a positive amount greater than ₹0.');
          err.statusCode = 400;
          throw err;
        }
        if (finalGrossApprovedPaise >= originalTotalPaise) {
          const err: any = new Error(
            'Partial approval requires an approved total strictly lower than the original claimed total.'
          );
          err.statusCode = 400;
          throw err;
        }
      }

      if (action === 'admin_approve') {
        if (finalGrossApprovedPaise <= 0) {
          const err: any = new Error('Cannot approve a claim with ₹0 total approved amount.');
          err.statusCode = 400;
          throw err;
        }
        if (finalGrossApprovedPaise < originalTotalPaise && !reductionReason) {
          const err: any = new Error(
            'Approved total is below claimed amount. Use Partial Approval with a mandatory reduction reason.'
          );
          err.statusCode = 400;
          throw err;
        }
      }

      let nextStatus = prevStatus;
      let nextManagerDecision = claim.managerDecision ?? null;
      let nextAdminDecision = claim.adminDecision ?? null;
      let revisionActionType: 'Manager Decision' | 'Admin Decision' | 'Admin Edit' = 'Admin Decision';
      let auditActionLabel = '';
      let auditComment = comments;

      if (action === 'manager_approve') {
        nextStatus = 'Manager Approved';
        revisionActionType = 'Manager Decision';
        auditActionLabel = 'Manager Approved Claim';
        auditComment = comments || 'Approved by Reporting Manager';
        nextManagerDecision = {
          decision: 'Approved',
          actorId: caller.employeeId,
          actorName,
          actorRole: 'manager',
          comments: auditComment,
          decidedAt: nowIso,
        };
      } else if (action === 'manager_reject') {
        nextStatus = 'Rejected';
        revisionActionType = 'Manager Decision';
        auditActionLabel = 'Manager Rejected Claim';
        nextManagerDecision = {
          decision: 'Rejected',
          actorId: caller.employeeId,
          actorName,
          actorRole: 'manager',
          comments,
          decidedAt: nowIso,
        };
      } else if (action === 'manager_return') {
        nextStatus = 'Returned';
        revisionActionType = 'Manager Decision';
        auditActionLabel = 'Manager Returned Claim for Correction';
        nextManagerDecision = {
          decision: 'Returned',
          actorId: caller.employeeId,
          actorName,
          actorRole: 'manager',
          comments,
          decidedAt: nowIso,
        };
      } else if (action === 'admin_edit') {
        nextStatus = prevStatus === 'Manager Approved' ? 'Pending Admin Review' : prevStatus;
        revisionActionType = 'Admin Edit';
        auditActionLabel = 'Admin Edited Claim Amounts';
        auditComment = [reductionReason, comments, ...amountChangesSummary].filter(Boolean).join(' | ');
      } else if (action === 'admin_approve') {
        const isActuallyPartial = finalGrossApprovedPaise < originalTotalPaise;
        nextStatus = finalCashPayablePaise > 0 ? 'Awaiting Payment' : 'Approved';
        revisionActionType = 'Admin Decision';
        auditActionLabel =
          finalCashPayablePaise > 0
            ? isActuallyPartial
              ? 'Admin Partially Approved Claim -> Awaiting Payment'
              : 'Admin Approved Claim -> Awaiting Payment'
            : isActuallyPartial
              ? 'Admin Partially Approved Advance-Funded Claim (₹0 Cash Payable)'
              : 'Admin Approved Advance-Funded Claim (₹0 Cash Payable)';
        auditComment = comments || reductionReason || 'Final approval by Company Admin';
        nextAdminDecision = {
          decision: isActuallyPartial ? 'Partially Approved' : 'Approved',
          actorId: caller.employeeId,
          actorName,
          actorRole: 'admin',
          comments: auditComment,
          ...(isActuallyPartial && reductionReason ? { reductionReason } : {}),
          decidedAt: nowIso,
        };
      } else if (action === 'admin_partial_approve') {
        nextStatus = finalCashPayablePaise > 0 ? 'Awaiting Payment' : 'Partially Approved';
        revisionActionType = 'Admin Decision';
        auditActionLabel =
          finalCashPayablePaise > 0
            ? 'Admin Partially Approved Claim -> Awaiting Payment'
            : 'Admin Partially Approved Advance-Funded Claim (₹0 Cash Payable)';
        auditComment = `Reason: ${reductionReason}${comments ? ` | ${comments}` : ''}`;
        nextAdminDecision = {
          decision: 'Partially Approved',
          actorId: caller.employeeId,
          actorName,
          actorRole: 'admin',
          comments: comments || reductionReason,
          reductionReason,
          decidedAt: nowIso,
        };
      } else if (action === 'admin_return') {
        nextStatus = 'Returned';
        revisionActionType = 'Admin Decision';
        auditActionLabel = 'Admin Returned Claim for Correction';
        nextAdminDecision = {
          decision: 'Returned',
          actorId: caller.employeeId,
          actorName,
          actorRole: 'admin',
          comments,
          decidedAt: nowIso,
        };
      } else if (action === 'admin_reject') {
        nextStatus = 'Rejected';
        revisionActionType = 'Admin Decision';
        auditActionLabel = 'Admin Rejected Claim';
        nextAdminDecision = {
          decision: 'Rejected',
          actorId: caller.employeeId,
          actorName,
          actorRole: 'admin',
          comments,
          decidedAt: nowIso,
        };
      }

      const prevApprovedPaise = toPaise(Number(claim.totalApproved || 0));
      const nextTotalApproved = fromPaise(finalCashPayablePaise);
      const nextOutstanding =
        nextStatus === 'Awaiting Payment' || nextStatus === 'Pending Admin Review'
          ? fromPaise(Math.max(0, finalCashPayablePaise - totalPaidPaise))
          : 0;

      const draftUpdatedClaim = stripUndefinedDeep({
        ...claim,
        visits: updatedVisits,
        status: nextStatus,
        currentVersion: nextVersion,
        totalApproved: nextTotalApproved,
        advanceApproved: fromPaise(finalAdvanceApprovedPaise),
        grossApproved: fromPaise(finalGrossApprovedPaise),
        outstandingPayable: nextOutstanding,
        managerDecision: nextManagerDecision,
        adminDecision: nextAdminDecision,
        updatedAt: nowIso,
      });

      const autoSettleUnadjustedAdvances =
        action === 'admin_approve' || action === 'admin_partial_approve';
      const reconciliation = await reconcileClaimAdvancesInTx({
        tx,
        db,
        companyId: caller.companyId,
        claimId,
        employeeId: targetEmpId,
        nextClaim: draftUpdatedClaim,
        employeeAdvanceSnaps,
        extraAdvanceSnaps,
        autoSettleUnadjustedAdvances,
        actorId: caller.employeeId,
        actorName,
        actorRole: caller.role,
        ipAddress: getClientIp(req),
        nowIso,
      });

      const finalTotals = recomputeClaimTotalsPaise(reconciliation.visits, claim.siteAllowance);
      const finalClaim = stripUndefinedDeep({
        ...draftUpdatedClaim,
        visits: reconciliation.visits,
        personalClaimed: fromPaise(finalTotals.personalClaimedPaise),
        advanceClaimed: fromPaise(finalTotals.advanceClaimedPaise),
        totalClaimed: fromPaise(finalTotals.totalClaimedPaise),
      });

      tx.set(claimRef, finalClaim);

      const revRef = db.doc(
        `companies/${caller.companyId}/claims/${claimId}/revisions/v${nextVersion}`
      );
      tx.create(
        revRef,
        stripUndefinedDeep({
          version: nextVersion,
          claimId,
          companyId: caller.companyId,
          snapshot: finalClaim,
          actionType: revisionActionType,
          actorId: caller.employeeId,
          actorName,
          actorRole: caller.role,
          comments: [auditComment, ...reconciliation.reconciliationNotes].filter(Boolean).join(' • '),
          createdAt: nowIso,
        })
      );

      const claimAuditRef = db
        .collection(`companies/${caller.companyId}/claims/${claimId}/audit_logs`)
        .doc();
      tx.create(
        claimAuditRef,
        stripUndefinedDeep({
          id: claimAuditRef.id,
          companyId: caller.companyId,
          claimId,
          actorId: caller.employeeId,
          actorName,
          actorRole: caller.role,
          action: auditActionLabel,
          previousValue: `${prevStatus} (Original: ₹${fromPaise(originalTotalPaise).toFixed(2)}, Prev Approved: ₹${fromPaise(prevApprovedPaise).toFixed(2)})`,
          updatedValue: `${nextStatus} (Approved: ₹${nextTotalApproved.toFixed(2)})`,
          comments: [auditComment, ...amountChangesSummary, ...reconciliation.reconciliationNotes].filter(Boolean).join(' • '),
          timestamp: nowIso,
        })
      );

      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: caller.role,
        action: `CLAIM_${action.toUpperCase()}`,
        targetType: 'claim',
        targetId: claimId,
        ipAddress: getClientIp(req),
        before: {
          status: prevStatus,
          version: prevVersion,
          totalApproved: fromPaise(prevApprovedPaise),
        },
        after: {
          status: nextStatus,
          version: nextVersion,
          totalApproved: nextTotalApproved,
        },
        details: {
          targetEmployeeId: targetEmpId,
          prevStatus,
          nextStatus,
          version: nextVersion,
          originalTotal: fromPaise(originalTotalPaise),
          approvedAmount: nextTotalApproved,
          reductionReason: reductionReason || null,
          amountChanges: amountChangesSummary,
          reconciliationNotes: reconciliation.reconciliationNotes,
        },
      });

      return { claim: finalClaim, updatedAdvances: reconciliation.updatedAdvances };
    });

    return sendJson(res, 200, {
      success: true,
      claim: outcome.claim,
      updatedAdvances: outcome.updatedAdvances,
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Claim review action failed.',
    });
  }
}
