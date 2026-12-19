import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  dispatchNotificationSafely,
  resolveApproverRecipients,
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
  assertAdvanceOwnershipTx,
  checkDeadlineServer,
  ClaimAction,
  collectClaimReferencedAdvanceIds,
  extractIdempotencyKey,
  fromPaise,
  idempotencyDocId,
  mergeClaimsSettingsFromDoc,
  MONEY_PRECISION_VERSION,
  MoneyMismatchDiagnostic,
  parseMonthKey,
  readClaimFieldPaise,
  recomputeClaimTotalsPaise,
  reconcileClaimAdvancesInTx,
  stripUndefinedDeep,
  validateAndBuildVisitsServer,
} from './_shared.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  let caller;
  try {
    caller = await requireVerifiedCaller(req);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Authentication required.',
    });
  }

  const body = (req.body || {}) as Record<string, any>;
  const action = String(body.action || '').trim() as ClaimAction;
  const claimMonthKey = String(body.claimMonthKey || '').trim();
  const rawVisits = body.visits;

  if (action !== 'draft' && action !== 'submit' && action !== 'resubmit') {
    return sendJson(res, 400, {
      error: 'Invalid claim action. Expected "draft", "submit", or "resubmit".',
    });
  }

  const idempCheck = extractIdempotencyKey(req, body);
  if (!idempCheck.ok) {
    return sendJson(res, 400, { error: idempCheck.error });
  }
  const idempKey = idempCheck.key;

  // Never trust client-supplied companyId or employeeId; reject explicit spoofing attempts & Admin self-claims
  if (caller.role === 'admin') {
    return sendJson(res, 403, {
      error: 'Self-transaction restricted: Company Administrators cannot submit personal expense claims.',
    });
  }
  if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
    return sendJson(res, 403, {
      error: 'Forbidden: cross-company claim submission is denied.',
    });
  }
  if (body.employeeId && String(body.employeeId).trim().toUpperCase() !== caller.employeeId.toUpperCase()) {
    return sendJson(res, 403, {
      error: 'Forbidden: you can only create or modify your own expense claims.',
    });
  }

  const parsedMonth = parseMonthKey(claimMonthKey);
  if (!parsedMonth) {
    return sendJson(res, 400, { error: 'Invalid claimMonthKey. Expected YYYY-MM format.' });
  }

  const ist = getIstNowParts();
  const currentMonthKey = ist.dateStr.slice(0, 7);
  if (claimMonthKey > currentMonthKey) {
    return sendJson(res, 400, {
      error: `Cannot create or submit claims for a future month (${claimMonthKey}). Current IST month is ${currentMonthKey}.`,
    });
  }

  const db = getAdminDb();
  const companyRef = db.doc(`companies/${caller.companyId}`);
  const settingsRef = db.doc(`companies/${caller.companyId}/claims_settings/config`);
  const claimId = `${caller.companyId}_${caller.employeeId}_${claimMonthKey}`;
  const claimRef = db.doc(`companies/${caller.companyId}/claims/${claimId}`);

  try {
    // 1. Pre-flight entitlement & Storage receipt verification
    const [preCompanySnap, preSettingsSnap] = await Promise.all([
      companyRef.get(),
      settingsRef.get(),
    ]);
    const preCompany = preCompanySnap.data();
    if (!preCompanySnap.exists || preCompany?.claimsEnabled !== true) {
      return sendJson(res, 403, {
        error: 'Claims & Reimbursement add-on is not enabled for this company.',
      });
    }

    const mismatchDiagnostics: MoneyMismatchDiagnostic[] = [];
    const preSettings = mergeClaimsSettingsFromDoc(
      caller.companyId,
      preSettingsSnap.exists ? preSettingsSnap.data() : null,
      mismatchDiagnostics
    );

    const designation = String(caller.employeeDoc.designation || 'Calibration Engineer');
    const joiningDate = String(caller.employeeDoc.joiningDate || '').trim();
    const relievingDate = String(caller.employeeDoc.relievingDate || '').trim();
    const preEvaluated = await validateAndBuildVisitsServer({
      action,
      rawVisits,
      companyId: caller.companyId,
      employeeId: caller.employeeId,
      claimId,
      claimMonthKey,
      designation,
      settings: preSettings,
      istDateStr: ist.dateStr,
      joiningDate,
      relievingDate,
    });

    const idempRef = idempKey
      ? db.doc(`companies/${caller.companyId}/claims_idempotency/${idempotencyDocId(`submit_${claimId}`, idempKey)}`)
      : null;

    // 2. Atomic Firestore transaction for state validation, duplicate protection, advances, claim write, immutable revision, and audit logs
    const result = await db.runTransaction(async (tx) => {
      const managerEmpId = normalizeOptionalEmployeeId(caller.employeeDoc.managerEmployeeId) || undefined;
      const [companySnap, settingsSnap, claimSnap, dupQuerySnap, employeeAdvanceSnaps, mgrSnap, idempSnap] = await Promise.all([
        tx.get(companyRef),
        tx.get(settingsRef),
        tx.get(claimRef),
        tx.get(
          db
            .collection(`companies/${caller.companyId}/claims`)
            .where('employeeId', '==', caller.employeeId)
            .where('claimMonthKey', '==', claimMonthKey)
        ),
        tx.get(
          db
            .collection(`companies/${caller.companyId}/advances`)
            .where('employeeId', '==', caller.employeeId)
        ),
        managerEmpId
          ? tx.get(db.doc(`companies/${caller.companyId}/employees/${managerEmpId}`))
          : Promise.resolve(null),
        idempRef ? tx.get(idempRef) : Promise.resolve(null),
      ]);

      if (idempSnap && idempSnap.exists) {
        const prevIdemp = idempSnap.data()!;
        if (prevIdemp.action !== action || prevIdemp.claimId !== claimId) {
          const err: any = new Error('Idempotency key was already used for a different claim operation.');
          err.statusCode = 409;
          throw err;
        }
        return {
          claim: prevIdemp.claim,
          updatedAdvances: prevIdemp.updatedAdvances || [],
          idempotentReplay: true,
        };
      }

      const existing = claimSnap.exists ? (claimSnap.data() as Record<string, any>) : null;
      const alreadyLinkedIds = collectClaimReferencedAdvanceIds(existing);
      const alreadyLinkedSet = new Set(alreadyLinkedIds);
      const allAdvanceIdsToCheck = Array.from(
        new Set([...preEvaluated.referencedAdvanceIds, ...alreadyLinkedIds])
      );

      const extraAdvanceSnaps = await Promise.all(
        allAdvanceIdsToCheck.map((advId) => tx.get(db.doc(`companies/${caller.companyId}/advances/${advId}`)))
      );

      await assertAdvanceOwnershipTx({
        tx,
        db,
        companyId: caller.companyId,
        employeeId: caller.employeeId,
        advanceIds: preEvaluated.referencedAdvanceIds,
        alreadyLinkedAdvanceIds: alreadyLinkedSet,
      });

      // Re-verify company entitlement inside transaction
      if (!companySnap.exists || companySnap.data()?.claimsEnabled !== true) {
        const err: any = new Error('Claims & Reimbursement add-on is not enabled for this company.');
        err.statusCode = 403;
        throw err;
      }

      // Check for duplicate non-deterministic monthly claim documents for same employee + month
      const otherDupDoc = dupQuerySnap.docs.find((d) => d.id !== claimId);
      if (otherDupDoc) {
        const err: any = new Error(
          `Duplicate monthly claim record already exists for ${caller.employeeId} (${claimMonthKey}).`
        );
        err.statusCode = 409;
        throw err;
      }

      const existingStatus = existing ? String(existing.status || 'Draft') : null;

      // Enforce strict state machine transitions
      if (action === 'draft') {
        if (existingStatus && existingStatus !== 'Draft' && existingStatus !== 'Returned') {
          const err: any = new Error(
            `Claim for ${claimMonthKey} is "${existingStatus}" and locked against draft edits.`
          );
          err.statusCode = 409;
          throw err;
        }
      } else if (action === 'submit') {
        if (existingStatus === 'Returned') {
          const err: any = new Error(
            'Returned claims must be submitted using the resubmit action.'
          );
          err.statusCode = 409;
          throw err;
        }
        if (existingStatus && existingStatus !== 'Draft') {
          const err: any = new Error(
            `Monthly claim for ${claimMonthKey} has already been submitted (${existingStatus}).`
          );
          err.statusCode = 409;
          throw err;
        }
      } else if (action === 'resubmit') {
        if (!existing || existingStatus !== 'Returned') {
          const err: any = new Error(
            `Only claims in "Returned" status can be resubmitted (current status: ${existingStatus || 'none'}).`
          );
          err.statusCode = 409;
          throw err;
        }
      }

      const txSettingsData = settingsSnap.exists ? settingsSnap.data() : null;
      if ((txSettingsData?.updatedAt || null) !== (preSettingsSnap.exists ? preSettingsSnap.data()?.updatedAt || null : null)) {
        const err: any = new Error('Claims settings were updated during submission. Please retry.');
        err.statusCode = 409;
        throw err;
      }
      const txSettings = mergeClaimsSettingsFromDoc(
        caller.companyId,
        txSettingsData,
        mismatchDiagnostics
      );

      // Verify monthly submission deadline & late submission exception (authoritative IST clock)
      let isLateSubmission = Boolean(existing?.isLateSubmission);
      let lateExceptionId: string | undefined = existing?.lateExceptionId;
      if (action === 'submit') {
        const deadline = checkDeadlineServer(
          claimMonthKey,
          caller.employeeId,
          txSettings,
          ist.nowMs,
          ist.dateStr
        );
        if (!deadline.canSubmit) {
          const err: any = new Error(deadline.message);
          err.statusCode = 400;
          throw err;
        }
        isLateSubmission = deadline.isLateSubmission;
        lateExceptionId = deadline.lateExceptionId;
      }

      const nowIso = new Date().toISOString();
      const actorName = String(caller.employeeDoc.fullName || caller.employeeId);
      const nextStatus =
        action === 'draft'
          ? existingStatus === 'Returned'
            ? 'Returned'
            : 'Draft'
          : 'Submitted';

      const prevVersion = Number(existing?.currentVersion || 0);
      const nextVersion =
        action === 'draft'
          ? prevVersion
          : action === 'resubmit'
          ? Math.max(1, prevVersion) + 1
          : prevVersion + 1;

      const managerName =
        mgrSnap?.exists && mgrSnap.data()?.fullName
          ? String(mgrSnap.data()!.fullName)
          : caller.employeeDoc.manager || existing?.managerName;

      const existingTotalPaidPaise = existing
        ? readClaimFieldPaise(existing, 'totalPaidPaise', 'totalPaid', mismatchDiagnostics, `claim:${claimId}`)
        : 0;
      const prevClaimedPaise = existing
        ? readClaimFieldPaise(existing, 'totalClaimedPaise', 'totalClaimed', mismatchDiagnostics, `claim:${claimId}`)
        : 0;

      const draftClaimDoc = stripUndefinedDeep({
        id: claimId,
        companyId: caller.companyId,
        employeeId: caller.employeeId,
        employeeName: actorName,
        department: String(caller.employeeDoc.department || 'General'),
        designation,
        managerName,
        managerEmployeeId: managerEmpId,
        claimYear: parsedMonth.year,
        claimMonth: parsedMonth.month,
        claimMonthKey,
        status: nextStatus,
        currentVersion: nextVersion,
        visits: preEvaluated.visits,
        siteAllowance: existing?.siteAllowance ?? null,
        totalClaimed: preEvaluated.totalClaimed,
        totalClaimedPaise: preEvaluated.totalClaimedPaise,
        personalClaimed: preEvaluated.personalClaimed,
        personalClaimedPaise: preEvaluated.personalClaimedPaise,
        advanceClaimed: preEvaluated.advanceClaimed,
        advanceClaimedPaise: preEvaluated.advanceClaimedPaise,
        totalApproved: 0,
        totalApprovedPaise: 0,
        advanceApproved: 0,
        advanceApprovedPaise: 0,
        grossApproved: 0,
        grossApprovedPaise: 0,
        totalPaid: fromPaise(existingTotalPaidPaise),
        totalPaidPaise: existingTotalPaidPaise,
        outstandingPayable: 0,
        outstandingPayablePaise: 0,
        moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        hasExcessClaims: preEvaluated.hasExcessClaims,
        isLateSubmission,
        lateExceptionId,
        managerDecision: existing?.managerDecision ?? null,
        adminDecision: existing?.adminDecision ?? null,
        submittedAt:
          action === 'submit' || action === 'resubmit' ? nowIso : existing?.submittedAt,
        createdAt: existing?.createdAt || nowIso,
        updatedAt: nowIso,
      });

      const advReconcile = await reconcileClaimAdvancesInTx({
        tx,
        db,
        companyId: caller.companyId,
        claimId,
        employeeId: caller.employeeId,
        nextClaim: draftClaimDoc,
        employeeAdvanceSnaps,
        extraAdvanceSnaps,
        autoSettleUnadjustedAdvances: false,
        actorId: caller.employeeId,
        actorName,
        actorRole: caller.role,
        ipAddress: getClientIp(req),
        nowIso,
        diagnostics: mismatchDiagnostics,
      });

      const syncedTotals = recomputeClaimTotalsPaise(
        advReconcile.visits,
        existing?.siteAllowance ?? null,
        mismatchDiagnostics
      );
      const syncedTotalClaimed = fromPaise(syncedTotals.totalClaimedPaise);
      const syncedPersonalClaimed = fromPaise(syncedTotals.personalClaimedPaise);
      const syncedAdvanceClaimed = fromPaise(syncedTotals.advanceClaimedPaise);

      const claimDoc = stripUndefinedDeep({
        ...draftClaimDoc,
        visits: advReconcile.visits,
        totalClaimed: syncedTotalClaimed,
        totalClaimedPaise: syncedTotals.totalClaimedPaise,
        personalClaimed: syncedPersonalClaimed,
        personalClaimedPaise: syncedTotals.personalClaimedPaise,
        advanceClaimed: syncedAdvanceClaimed,
        advanceClaimedPaise: syncedTotals.advanceClaimedPaise,
      });

      tx.set(claimRef, claimDoc);

      if (idempRef) {
        tx.create(idempRef, {
          key: idempKey,
          scope: `submit_${claimId}`,
          action,
          claimId,
          actorEmployeeId: caller.employeeId,
          claim: claimDoc,
          updatedAdvances: advReconcile.updatedAdvances,
          createdAt: nowIso,
        });
      }

      if (action === 'submit' || action === 'resubmit') {
        const revRef = db.doc(
          `companies/${caller.companyId}/claims/${claimId}/revisions/v${nextVersion}`
        );
        tx.create(
          revRef,
          stripUndefinedDeep({
            version: nextVersion,
            claimId,
            companyId: caller.companyId,
            snapshot: claimDoc,
            actionType: action === 'resubmit' ? 'Resubmitted' : 'Submitted',
            actorId: caller.employeeId,
            actorName,
            actorRole: caller.role,
            comments:
              action === 'resubmit'
                ? `Resubmitted v${nextVersion} after correction (Total claimed: ₹${syncedTotalClaimed.toFixed(2)})`
                : `Submitted v${nextVersion} monthly claim (Total claimed: ₹${syncedTotalClaimed.toFixed(2)})`,
            createdAt: nowIso,
          })
        );
      }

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
          action:
            action === 'draft'
              ? existing
                ? 'Claim Draft Updated'
                : 'Claim Draft Created'
              : action === 'resubmit'
              ? `Claim Resubmitted (v${nextVersion})`
              : `Claim Submitted (v${nextVersion})`,
          previousValue: existingStatus
            ? `${existingStatus} (v${prevVersion}, ₹${fromPaise(prevClaimedPaise).toFixed(2)})`
            : 'None',
          updatedValue: `${nextStatus} (v${nextVersion}, ₹${syncedTotalClaimed.toFixed(2)})`,
          comments:
            action === 'resubmit'
              ? 'Employee corrected and resubmitted returned monthly claim.'
              : action === 'submit'
              ? isLateSubmission
                ? `Submitted under Admin late exception ${lateExceptionId || ''}.`
                : 'Monthly consolidated claim submitted for approval.'
              : 'Draft saved securely.',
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
        before: existing
          ? {
              status: existingStatus,
              version: prevVersion,
              totalClaimed: fromPaise(prevClaimedPaise),
              totalClaimedPaise: prevClaimedPaise,
            }
          : null,
        after: {
          status: nextStatus,
          version: nextVersion,
          totalClaimed: syncedTotalClaimed,
          totalClaimedPaise: syncedTotals.totalClaimedPaise,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        },
        details: {
          claimMonthKey,
          version: nextVersion,
          status: nextStatus,
          totalClaimed: syncedTotalClaimed,
          totalClaimedPaise: syncedTotals.totalClaimedPaise,
          personalClaimedPaise: syncedTotals.personalClaimedPaise,
          advanceClaimedPaise: syncedTotals.advanceClaimedPaise,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
          visitCount: preEvaluated.visits.length,
          ...(idempKey ? { idempotencyKey: idempKey } : {}),
          ...(mismatchDiagnostics.length > 0 ? { moneyMismatchDiagnostics: mismatchDiagnostics } : {}),
        },
      });

      return { claim: claimDoc, updatedAdvances: advReconcile.updatedAdvances, idempotentReplay: false };
    });

    if (!result.idempotentReplay && (action === 'submit' || action === 'resubmit')) {
      const submittedClaim: any = result.claim || {};
      const approvers = await resolveApproverRecipients(db, caller.companyId, caller.employeeId, {
        managerEmployeeIdHint: submittedClaim.managerEmployeeId || null,
      });
      await Promise.all([
        dispatchNotificationSafely(
          {
            eventType: action === 'resubmit' ? 'CLAIM_RESUBMITTED' : 'CLAIM_SUBMITTED',
            companyId: caller.companyId,
            category: 'claims',
            title: action === 'resubmit' ? 'Monthly Claim Resubmitted' : 'New Monthly Claim Submitted',
            message: `${submittedClaim.employeeName || caller.employeeId} ${action === 'resubmit' ? 'resubmitted' : 'submitted'} a monthly claim for ${submittedClaim.claimMonthKey || 'review'}.`,
            entityType: 'claim',
            entityId: String(submittedClaim.id || claimId),
            actionUrl: approvers.some((r) => r.role === 'manager') ? '/manager-claims' : '/admin-claims',
            idempotencyKey: `claim_${action}:${caller.companyId}:${String(submittedClaim.id || claimId)}:v${submittedClaim.version || 1}`,
          },
          approvers,
          { db, excludeUid: caller.uid }
        ),
        dispatchNotificationSafely(
          {
            eventType: action === 'resubmit' ? 'CLAIM_RESUBMITTED_CONFIRMATION' : 'CLAIM_SUBMITTED_CONFIRMATION',
            companyId: caller.companyId,
            category: 'claims',
            title: action === 'resubmit' ? 'Monthly Claim Resubmitted' : 'Monthly Claim Submitted',
            message: `Your monthly claim for ${submittedClaim.claimMonthKey || 'the selected month'} has been ${action === 'resubmit' ? 'resubmitted' : 'submitted'} for review.`,
            entityType: 'claim',
            entityId: String(submittedClaim.id || claimId),
            actionUrl: '/claims',
            idempotencyKey: `claim_${action}_emp:${caller.companyId}:${String(submittedClaim.id || claimId)}:v${submittedClaim.version || 1}`,
          },
          [{ uid: caller.uid, role: caller.role, companyId: caller.companyId, employeeId: caller.employeeId }],
          { db }
        ),
      ]);
    }

    return sendJson(res, 200, {
      success: true,
      claim: result.claim,
      updatedAdvances: result.updatedAdvances,
      ...(result.idempotentReplay ? { idempotentReplay: true } : {}),
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Claim operation failed.',
    });
  }
}
