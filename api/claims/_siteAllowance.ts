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
  fromPaise,
  MAX_SINGLE_EXPENSE_PAISE,
  mergeClaimsSettingsFromDoc,
  MONEY_PRECISION_VERSION,
  MoneyMismatchDiagnostic,
  parseIsoDateParts,
  parseMonthKey,
  readClaimFieldPaise,
  readOptionalClaimFieldPaise,
  recomputeClaimTotalsPaise,
  stripUndefinedDeep,
  validateDualMoneyInput,
} from './_shared.js';

export type SiteAllowanceAction = 'generate' | 'adjust' | 'reject';

const MSIR_DEFAULT_SITE_ALLOWANCE_RATE_PAISE = 5000;
const ONSITE_LOCATION_TYPES = new Set(['Client On-Site', 'Field Work']);
const DEFAULT_WEEKLY_OFFS = [0, 6];
const DEFAULT_DECLARED_HOLIDAY_DATES = [
  '2026-01-01', '2026-01-15', '2026-01-26', '2026-03-04', '2026-04-03',
  '2026-04-14', '2026-05-01', '2026-08-15', '2026-09-17', '2026-10-02',
  '2026-10-20', '2026-11-08', '2026-12-25',
  '2027-01-01', '2027-01-15', '2027-01-26', '2027-03-22', '2027-03-26',
  '2027-04-14', '2027-05-01', '2027-08-15', '2027-10-02', '2027-10-10',
  '2027-10-29', '2027-12-25',
];

function extractHolidayDates(rawHolidays: unknown): Set<string> {
  if (!Array.isArray(rawHolidays)) {
    return new Set(DEFAULT_DECLARED_HOLIDAY_DATES);
  }
  const out = new Set<string>();
  for (const h of rawHolidays) {
    if (typeof h === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(h.trim())) {
      out.add(h.trim());
    } else if (h && typeof h === 'object' && typeof (h as any).date === 'string') {
      const d = (h as any).date.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) out.add(d);
    }
  }
  return out;
}

function extractWeeklyOffDays(rawWeeklyOffs: unknown): Set<number> {
  if (!Array.isArray(rawWeeklyOffs)) {
    return new Set(DEFAULT_WEEKLY_OFFS);
  }
  return new Set(rawWeeklyOffs.filter((n) => Number.isInteger(n) && n >= 0 && n <= 6));
}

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
  const action = String(body.action || '').trim() as SiteAllowanceAction;
  if (action !== 'generate' && action !== 'adjust' && action !== 'reject') {
    return sendJson(res, 400, {
      error: 'Invalid action. Expected "generate", "adjust", or "reject".',
    });
  }

  if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company site allowance action denied.' });
  }

  const db = getAdminDb();
  const ist = getIstNowParts();
  const actorName = String(caller.employeeDoc.fullName || caller.employeeId);
  const nowIso = new Date().toISOString();

  if (action === 'generate') {
    const employeeId = String(body.employeeId || '').trim();
    const claimMonthKey = String(body.claimMonthKey || '').trim();
    const parsedMonth = parseMonthKey(claimMonthKey);

    if (!employeeId || !parsedMonth) {
      return sendJson(res, 400, { error: 'Valid employeeId and claimMonthKey (YYYY-MM) are required.' });
    }
    if (employeeId.toUpperCase() === caller.employeeId.toUpperCase()) {
      return sendJson(res, 403, { error: 'Self-transaction restricted: Administrators cannot generate site allowance for themselves.' });
    }
    const currentMonthKey = ist.dateStr.slice(0, 7);
    if (claimMonthKey > currentMonthKey) {
      return sendJson(res, 400, {
        error: `Cannot generate site allowance for a future month (${claimMonthKey}).`,
      });
    }

    const runId = `${claimMonthKey}_${employeeId}`;
    const claimId = `${caller.companyId}_${employeeId}_${claimMonthKey}`;
    const companyRef = db.doc(`companies/${caller.companyId}`);
    const settingsRef = db.doc(`companies/${caller.companyId}/claims_settings/config`);
    const attSettingsRef = db.doc(`companies/${caller.companyId}/settings/attendance`);
    const empRef = db.doc(`companies/${caller.companyId}/employees/${employeeId}`);
    const runRef = db.doc(`companies/${caller.companyId}/site_allowance_runs/${runId}`);
    const claimRef = db.doc(`companies/${caller.companyId}/claims/${claimId}`);

    try {
      const outcome = await db.runTransaction(async (tx) => {
        const [
          companySnap,
          settingsSnap,
          attSettingsSnap,
          empSnap,
          runSnap,
          claimSnap,
          attSnap,
          leaveSnap,
        ] = await Promise.all([
          tx.get(companyRef),
          tx.get(settingsRef),
          tx.get(attSettingsRef),
          tx.get(empRef),
          tx.get(runRef),
          tx.get(claimRef),
          tx.get(
            db
              .collection(`companies/${caller.companyId}/attendance`)
              .where('employeeId', '==', employeeId)
          ),
          tx.get(
            db
              .collection(`companies/${caller.companyId}/leave_requests`)
              .where('employeeId', '==', employeeId)
              .where('status', '==', 'Approved')
          ),
        ]);

        if (!companySnap.exists || companySnap.data()?.claimsEnabled !== true) {
          const err: any = new Error('Claims module is not enabled for this company.');
          err.statusCode = 403;
          throw err;
        }

        if (!empSnap.exists) {
          const err: any = new Error(`Employee ${employeeId} not found in company.`);
          err.statusCode = 404;
          throw err;
        }
        const empData = empSnap.data()!;

        if (runSnap.exists || (claimSnap.exists && claimSnap.data()?.siteAllowance)) {
          const err: any = new Error(
            `Site allowance for ${employeeId} (${claimMonthKey}) has already been generated.`
          );
          err.statusCode = 409;
          throw err;
        }

        const mismatchDiagnostics: MoneyMismatchDiagnostic[] = [];
        const existingClaim = claimSnap.exists ? (claimSnap.data() as Record<string, any>) : null;
        const existingPaidPaise = existingClaim
          ? readClaimFieldPaise(existingClaim, 'totalPaidPaise', 'totalPaid', mismatchDiagnostics, `claim:${claimId}`)
          : 0;
        if (
          existingClaim &&
          (existingClaim.status === 'Paid' ||
            existingClaim.status === 'Partially Paid' ||
            existingClaim.status === 'Rejected' ||
            existingPaidPaise > 0)
        ) {
          const err: any = new Error(
            `Cannot generate site allowance for claim in "${existingClaim.status}" status.`
          );
          err.statusCode = 409;
          throw err;
        }

        const claimsSettings = settingsSnap.exists ? settingsSnap.data() : {};
        const empAllowanceCfg = claimsSettings?.employeeSiteAllowance?.[employeeId];
        if (!empAllowanceCfg || empAllowanceCfg.enabled !== true) {
          const err: any = new Error(
            `Site allowance is not enabled for ${employeeId} in Claims Settings.`
          );
          err.statusCode = 400;
          throw err;
        }

        const configuredRateOpt = readOptionalClaimFieldPaise(
          empAllowanceCfg,
          'dailyRatePaise',
          'dailyRate',
          mismatchDiagnostics,
          `claimsSettings:${caller.companyId}:siteAllowance:${employeeId}`
        );
        const dailyRatePaise =
          configuredRateOpt !== undefined && configuredRateOpt > 0
            ? configuredRateOpt
            : MSIR_DEFAULT_SITE_ALLOWANCE_RATE_PAISE;
        const dailyRate = fromPaise(dailyRatePaise);

        const attSettings = attSettingsSnap.exists ? attSettingsSnap.data() || {} : {};
        const holidayDates = extractHolidayDates(attSettings.holidays);
        const weeklyOffDays = extractWeeklyOffDays(attSettings.weeklyOffDays);
        const approvedLeaveRanges = leaveSnap.docs
          .map((d) => d.data())
          .filter((l) => {
            const lt = String(l.leaveType || '').toLowerCase();
            return l.category !== 'Permission' && !lt.includes('permission') && !lt.includes('half day');
          })
          .map((l) => ({
            fromDate: String(l.fromDate || ''),
            toDate: String(l.toDate || ''),
          }));

        const joiningDate = String(empData.joiningDate || '').trim();
        const relievingDate = String(empData.relievingDate || '').trim();

        const recordsByDate = new Map<string, Array<Record<string, any>>>();
        for (const docSnap of attSnap.docs) {
          const rec = docSnap.data();
          const date = String(rec.date || '').trim();
          if (!date.startsWith(`${claimMonthKey}-`) || date > ist.dateStr) continue;
          if (joiningDate && date < joiningDate) continue;
          if (relievingDate && date > relievingDate) continue;
          const list = recordsByDate.get(date) || [];
          list.push(rec);
          recordsByDate.set(date, list);
        }

        const eligibleDatesSet = new Set<string>();
        let excludedHalfDaysCount = 0;

        for (const [date, dayRecords] of recordsByDate.entries()) {
          if (holidayDates.has(date)) continue;
          const dateParts = parseIsoDateParts(date);
          if (dateParts) {
            const dow = new Date(Date.UTC(dateParts.year, dateParts.month0, dateParts.day)).getUTCDay();
            if (weeklyOffDays.has(dow)) continue;
          }
          const onApprovedLeave = approvedLeaveRanges.some(
            (r) => r.fromDate && r.toDate && r.fromDate <= date && date <= r.toDate
          );
          if (onApprovedLeave) continue;

          if (
            dayRecords.some((r) =>
              ['Holiday', 'Weekend', 'Leave', 'Absent'].includes(String(r.status || ''))
            )
          ) {
            continue;
          }

          if (
            dayRecords.some((r) =>
              ['Half Day Leave', 'Half Day'].includes(String(r.status || ''))
            )
          ) {
            excludedHalfDaysCount += 1;
            continue;
          }

          // Only approved Present onsite attendance ('Client On-Site' or 'Field Work') qualifies.
          // Multiple records or visits on the same date count strictly as 1 day.
          const hasApprovedOnsite = dayRecords.some((r) => {
            if (r.status !== 'Present') return false;
            const locType = String(
              r.locationData?.locationType ||
              r.checkOutLocationData?.locationType ||
              r.locationType ||
              ''
            ).trim();
            if (!ONSITE_LOCATION_TYPES.has(locType)) return false;

            const explicitlyBlocked =
              r.locationData?.policyCompliant === false || r.onsiteApproved === false;
            if (explicitlyBlocked) return false;

            return (
              r.locationData?.policyCompliant === true ||
              r.onsiteApproved === true ||
              empData.fieldWorkAuthorized === true
            );
          });

          if (hasApprovedOnsite) {
            eligibleDatesSet.add(date);
          }
        }

        const eligibleDates = Array.from(eligibleDatesSet).sort();
        const eligiblePresentDays = eligibleDates.length;
        const generatedPaise = dailyRatePaise * eligiblePresentDays;
        const generatedAmount = fromPaise(generatedPaise);

        const lineItem = {
          id: `SA-${claimMonthKey}-${employeeId}`,
          claimMonth: claimMonthKey,
          eligiblePresentDays,
          eligibleDates,
          excludedHalfDaysCount,
          dailyRate,
          dailyRatePaise,
          generatedAmount,
          generatedPaise,
          approvedAmount: generatedAmount,
          approvedPaise: generatedPaise,
          status: 'Generated',
          generatedAt: nowIso,
        };

        const normManagerId = normalizeOptionalEmployeeId(empData.managerEmployeeId) || normalizeOptionalEmployeeId(existingClaim?.managerEmployeeId);
        const runRecord = stripUndefinedDeep({
          id: runId,
          companyId: caller.companyId,
          employeeId,
          managerEmployeeId: normManagerId,
          claimMonthKey,
          eligiblePresentDays,
          eligibleDates,
          dailyRate,
          dailyRatePaise,
          generatedAmount,
          generatedPaise,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
          generatedAt: nowIso,
          generatedBy: `${actorName} (${caller.employeeId})`,
        });

        tx.create(runRef, runRecord);

        const visits = existingClaim && Array.isArray(existingClaim.visits) ? existingClaim.visits : [];
        const totals = recomputeClaimTotalsPaise(visits, lineItem, mismatchDiagnostics);
        const prevVersion = Number(existingClaim?.currentVersion || 0);
        const shouldCreateRevision = Boolean(existingClaim && prevVersion > 0);
        const nextVersion = shouldCreateRevision ? prevVersion + 1 : prevVersion;

        const isReviewOrApproved = Boolean(
          existingClaim &&
          ['Manager Approved', 'Pending Admin Review', 'Awaiting Payment', 'Approved', 'Partially Approved'].includes(
            String(existingClaim.status)
          )
        );
        const existingAppPaise = existingClaim
          ? readClaimFieldPaise(existingClaim, 'totalApprovedPaise', 'totalApproved', mismatchDiagnostics, `claim:${claimId}`)
          : 0;
        const existingAdvAppPaise = existingClaim
          ? readClaimFieldPaise(existingClaim, 'advanceApprovedPaise', 'advanceApproved', mismatchDiagnostics, `claim:${claimId}`)
          : 0;
        const existingGrossAppOpt = existingClaim
          ? readOptionalClaimFieldPaise(existingClaim, 'grossApprovedPaise', 'grossApproved', mismatchDiagnostics, `claim:${claimId}`)
          : undefined;
        const existingGrossAppPaise = existingGrossAppOpt !== undefined ? existingGrossAppOpt : existingAppPaise;
        const existingOutPaise = existingClaim
          ? readClaimFieldPaise(existingClaim, 'outstandingPayablePaise', 'outstandingPayable', mismatchDiagnostics, `claim:${claimId}`)
          : 0;

        const newTotalApprovedPaise = isReviewOrApproved ? totals.totalApprovedPaise : existingAppPaise;
        const newAdvanceApprovedPaise = isReviewOrApproved ? totals.advanceApprovedPaise : existingAdvAppPaise;
        const newGrossApprovedPaise = isReviewOrApproved ? totals.grossApprovedPaise : existingGrossAppPaise;
        const newOutstandingPaise = isReviewOrApproved
          ? Math.max(0, totals.totalApprovedPaise - existingPaidPaise)
          : existingOutPaise;

        const updatedClaim = stripUndefinedDeep({
          id: claimId,
          companyId: caller.companyId,
          employeeId,
          employeeName: String(empData.fullName || employeeId),
          department: String(empData.department || 'General'),
          designation: String(empData.designation || 'Calibration Engineer'),
          managerName: empData.manager || existingClaim?.managerName,
          managerEmployeeId: normManagerId || undefined,
          claimYear: parsedMonth.year,
          claimMonth: parsedMonth.month,
          claimMonthKey,
          status: existingClaim?.status || 'Draft',
          currentVersion: nextVersion,
          visits,
          siteAllowance: lineItem,
          totalClaimed: fromPaise(totals.totalClaimedPaise),
          totalClaimedPaise: totals.totalClaimedPaise,
          personalClaimed: fromPaise(totals.personalClaimedPaise),
          personalClaimedPaise: totals.personalClaimedPaise,
          advanceClaimed: fromPaise(totals.advanceClaimedPaise),
          advanceClaimedPaise: totals.advanceClaimedPaise,
          totalApproved: fromPaise(newTotalApprovedPaise),
          totalApprovedPaise: newTotalApprovedPaise,
          advanceApproved: fromPaise(newAdvanceApprovedPaise),
          advanceApprovedPaise: newAdvanceApprovedPaise,
          grossApproved: fromPaise(newGrossApprovedPaise),
          grossApprovedPaise: newGrossApprovedPaise,
          totalPaid: fromPaise(existingPaidPaise),
          ...(existingClaim?.totalPaidPaise !== undefined || !existingClaim ? { totalPaidPaise: existingPaidPaise } : {}),
          outstandingPayable: fromPaise(newOutstandingPaise),
          outstandingPayablePaise: newOutstandingPaise,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
          hasExcessClaims: Boolean(existingClaim?.hasExcessClaims),
          isLateSubmission: Boolean(existingClaim?.isLateSubmission),
          lateExceptionId: existingClaim?.lateExceptionId,
          managerDecision: existingClaim?.managerDecision ?? null,
          adminDecision: existingClaim?.adminDecision ?? null,
          submittedAt: existingClaim?.submittedAt,
          createdAt: existingClaim?.createdAt || nowIso,
          updatedAt: nowIso,
        });

        tx.set(claimRef, updatedClaim);

        if (shouldCreateRevision) {
          tx.create(
            db.doc(`companies/${caller.companyId}/claims/${claimId}/revisions/v${nextVersion}`),
            stripUndefinedDeep({
              version: nextVersion,
              claimId,
              companyId: caller.companyId,
              snapshot: updatedClaim,
              actionType: 'Admin Edit',
              actorId: caller.employeeId,
              actorName,
              actorRole: 'admin',
              comments: `Site Allowance generated: ${eligiblePresentDays} onsite day(s) × ₹${dailyRate.toFixed(2)} = ₹${generatedAmount.toFixed(2)}. Dates: ${eligibleDates.join(', ') || 'None'}`,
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
            actorRole: 'admin',
            action: 'Site Allowance Generated',
            previousValue: 'None',
            updatedValue: `${eligiblePresentDays} onsite day(s) × ₹${dailyRate.toFixed(2)} = ₹${generatedAmount.toFixed(2)}`,
            comments: `Source onsite attendance dates (${eligiblePresentDays}): ${eligibleDates.join(', ') || 'None'}. Excluded half-days: ${excludedHalfDaysCount}.`,
            timestamp: nowIso,
          })
        );

        appendAuditLogInTx(tx, db, {
          companyId: caller.companyId,
          actorEmployeeId: caller.employeeId,
          actorRole: 'admin',
          action: 'SITE_ALLOWANCE_GENERATED',
          targetType: 'site_allowance_run',
          targetId: runId,
          ipAddress: getClientIp(req),
          before: null,
          after: {
            employeeId,
            claimMonthKey,
            dailyRate,
            dailyRatePaise,
            eligiblePresentDays,
            generatedAmount,
            generatedPaise,
            moneyPrecisionVersion: MONEY_PRECISION_VERSION,
          },
          details: {
            employeeId,
            claimMonthKey,
            dailyRate,
            dailyRatePaise,
            eligiblePresentDays,
            eligibleDates,
            generatedAmount,
            generatedPaise,
            moneyPrecisionVersion: MONEY_PRECISION_VERSION,
            ...(mismatchDiagnostics.length > 0 ? { moneyMismatchDiagnostics: mismatchDiagnostics } : {}),
          },
        });

        // Keep unused helper reference cleanly unused check avoided
        void mergeClaimsSettingsFromDoc;

        return { run: runRecord, claim: updatedClaim };
      });

      return sendJson(res, 200, { success: true, ...outcome });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Site allowance generation failed.',
      });
    }
  }

  // action === 'adjust' | 'reject' (Admin edits or rejects Site Allowance before payment)
  const claimId = String(body.claimId || '').trim();
  const reason = String(body.reason || '').trim().slice(0, 500);
  if (!claimId || reason.length < 3) {
    return sendJson(res, 400, {
      error: 'Valid claimId and mandatory adjustment/rejection reason (at least 3 characters) are required.',
    });
  }

  let newApprovedPaise = 0;
  if (action === 'adjust') {
    const amtCheck = validateDualMoneyInput(body.approvedPaise, body.approvedAmount, {
      allowNegative: false,
      allowZero: true,
      maxPaise: MAX_SINGLE_EXPENSE_PAISE,
      maxDecimalPlaces: 2,
      fieldName: 'approvedAmount',
      paiseFieldName: 'approvedPaise',
    });
    if (!amtCheck.ok || !amtCheck.provided || amtCheck.paise === undefined) {
      return sendJson(res, 400, {
        error: !amtCheck.ok ? amtCheck.error : 'Invalid Site Allowance approvedAmount.',
      });
    }
    newApprovedPaise = amtCheck.paise;
  }

  const companyRef = db.doc(`companies/${caller.companyId}`);
  const claimRef = db.doc(`companies/${caller.companyId}/claims/${claimId}`);

  try {
    const outcome = await db.runTransaction(async (tx) => {
      const [companySnap, claimSnap] = await Promise.all([tx.get(companyRef), tx.get(claimRef)]);
      if (!companySnap.exists || companySnap.data()?.claimsEnabled !== true) {
        const err: any = new Error('Claims module is not enabled for this company.');
        err.statusCode = 403;
        throw err;
      }
      if (!claimSnap.exists) {
        const err: any = new Error('Claim not found.');
        err.statusCode = 404;
        throw err;
      }

      const claim = claimSnap.data() as Record<string, any>;
      if (String(claim.employeeId || '').trim().toUpperCase() === caller.employeeId.trim().toUpperCase()) {
        const err: any = new Error('Self-transaction restricted: Administrators cannot adjust or reject their own site allowance.');
        err.statusCode = 403;
        throw err;
      }
      if (!claim.siteAllowance) {
        const err: any = new Error('No Site Allowance line item exists on this claim.');
        err.statusCode = 400;
        throw err;
      }

      const mismatchDiagnostics: MoneyMismatchDiagnostic[] = [];
      const totalPaidPaise = readClaimFieldPaise(
        claim,
        'totalPaidPaise',
        'totalPaid',
        mismatchDiagnostics,
        `claim:${claimId}`
      );
      if (totalPaidPaise > 0 || claim.status === 'Paid' || claim.status === 'Partially Paid' || claim.status === 'Rejected') {
        const err: any = new Error(
          `Cannot modify Site Allowance after claim is "${claim.status}" or payment has started.`
        );
        err.statusCode = 409;
        throw err;
      }

      const prevSiteAllowance = claim.siteAllowance as Record<string, any>;
      const prevApprovedOpt = readOptionalClaimFieldPaise(
        prevSiteAllowance,
        'approvedPaise',
        'approvedAmount',
        mismatchDiagnostics,
        `claim:${claimId}:siteAllowance`
      );
      const prevApprovedPaise =
        prevApprovedOpt !== undefined
          ? prevApprovedOpt
          : readClaimFieldPaise(
            prevSiteAllowance,
            'generatedPaise',
            'generatedAmount',
            mismatchDiagnostics,
            `claim:${claimId}:siteAllowance`
          );
      const prevApproved = fromPaise(prevApprovedPaise);
      const newApproved = fromPaise(newApprovedPaise);
      const nextSaStatus = action === 'reject' || newApprovedPaise === 0 ? 'Rejected' : 'Edited';

      const updatedSiteAllowance = {
        ...prevSiteAllowance,
        approvedAmount: newApproved,
        approvedPaise: newApprovedPaise,
        status: nextSaStatus,
        adminRemarks: reason,
      };

      const totals = recomputeClaimTotalsPaise(claim.visits || [], updatedSiteAllowance, mismatchDiagnostics);
      const isReviewOrApproved = ['Manager Approved', 'Pending Admin Review', 'Awaiting Payment', 'Approved', 'Partially Approved'].includes(
        String(claim.status)
      );
      const prevTotalApprovedPaise = readClaimFieldPaise(claim, 'totalApprovedPaise', 'totalApproved', mismatchDiagnostics, `claim:${claimId}`);
      const prevAdvApprovedPaise = readClaimFieldPaise(claim, 'advanceApprovedPaise', 'advanceApproved', mismatchDiagnostics, `claim:${claimId}`);
      const prevGrossOpt = readOptionalClaimFieldPaise(claim, 'grossApprovedPaise', 'grossApproved', mismatchDiagnostics, `claim:${claimId}`);
      const prevGrossApprovedPaise = prevGrossOpt !== undefined ? prevGrossOpt : prevTotalApprovedPaise;
      const prevOutstandingPaise = readClaimFieldPaise(claim, 'outstandingPayablePaise', 'outstandingPayable', mismatchDiagnostics, `claim:${claimId}`);

      const nextTotalApprovedPaise = isReviewOrApproved ? totals.totalApprovedPaise : prevTotalApprovedPaise;
      const nextAdvanceApprovedPaise = isReviewOrApproved ? totals.advanceApprovedPaise : prevAdvApprovedPaise;
      const nextGrossApprovedPaise = isReviewOrApproved ? totals.grossApprovedPaise : prevGrossApprovedPaise;
      const nextOutstandingPaise = isReviewOrApproved
        ? Math.max(0, totals.totalApprovedPaise - totalPaidPaise)
        : prevOutstandingPaise;

      const prevVersion = Number(claim.currentVersion || 0);
      const shouldCreateRevision = prevVersion > 0;
      const nextVersion = shouldCreateRevision ? prevVersion + 1 : prevVersion;

      const updatedClaim = stripUndefinedDeep({
        ...claim,
        siteAllowance: updatedSiteAllowance,
        totalClaimed: fromPaise(totals.totalClaimedPaise),
        totalClaimedPaise: totals.totalClaimedPaise,
        personalClaimed: fromPaise(totals.personalClaimedPaise),
        personalClaimedPaise: totals.personalClaimedPaise,
        advanceClaimed: fromPaise(totals.advanceClaimedPaise),
        advanceClaimedPaise: totals.advanceClaimedPaise,
        totalApproved: fromPaise(nextTotalApprovedPaise),
        totalApprovedPaise: nextTotalApprovedPaise,
        advanceApproved: fromPaise(nextAdvanceApprovedPaise),
        advanceApprovedPaise: nextAdvanceApprovedPaise,
        grossApproved: fromPaise(nextGrossApprovedPaise),
        grossApprovedPaise: nextGrossApprovedPaise,
        totalPaid: fromPaise(totalPaidPaise),
        ...(claim.totalPaidPaise !== undefined ? { totalPaidPaise } : {}),
        outstandingPayable: fromPaise(nextOutstandingPaise),
        outstandingPayablePaise: nextOutstandingPaise,
        moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        currentVersion: nextVersion,
        updatedAt: nowIso,
      });

      tx.set(claimRef, updatedClaim);

      if (shouldCreateRevision) {
        tx.create(
          db.doc(`companies/${caller.companyId}/claims/${claimId}/revisions/v${nextVersion}`),
          stripUndefinedDeep({
            version: nextVersion,
            claimId,
            companyId: caller.companyId,
            snapshot: updatedClaim,
            actionType: 'Admin Edit',
            actorId: caller.employeeId,
            actorName,
            actorRole: 'admin',
            comments: `Site Allowance ${nextSaStatus}: ₹${prevApproved.toFixed(2)} -> ₹${newApproved.toFixed(2)} (${reason})`,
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
          actorRole: 'admin',
          action: action === 'reject' ? 'Site Allowance Rejected' : 'Site Allowance Edited',
          previousValue: `${prevSiteAllowance.status} (₹${prevApproved.toFixed(2)})`,
          updatedValue: `${nextSaStatus} (₹${newApproved.toFixed(2)})`,
          comments: `Reason: ${reason}. Source dates: ${(prevSiteAllowance.eligibleDates || []).join(', ') || 'None'}.`,
          timestamp: nowIso,
        })
      );

      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: 'admin',
        action: action === 'reject' ? 'SITE_ALLOWANCE_REJECTED' : 'SITE_ALLOWANCE_ADJUSTED',
        targetType: 'claim',
        targetId: claimId,
        ipAddress: getClientIp(req),
        before: { status: prevSiteAllowance.status, approvedAmount: prevApproved, approvedPaise: prevApprovedPaise },
        after: { status: nextSaStatus, approvedAmount: newApproved, approvedPaise: newApprovedPaise, moneyPrecisionVersion: MONEY_PRECISION_VERSION },
        details: {
          employeeId: claim.employeeId,
          previousAmount: prevApproved,
          previousPaise: prevApprovedPaise,
          newAmount: newApproved,
          newPaise: newApprovedPaise,
          sourceDates: prevSiteAllowance.eligibleDates || [],
          reason,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
          ...(mismatchDiagnostics.length > 0 ? { moneyMismatchDiagnostics: mismatchDiagnostics } : {}),
        },
      });

      return { claim: updatedClaim };
    });

    return sendJson(res, 200, { success: true, claim: outcome.claim });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Site allowance adjustment failed.',
    });
  }
}
