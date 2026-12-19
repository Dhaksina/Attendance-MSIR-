import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import {
  buildDefaultServerClaimsSettings,
  ExpenseCategoryKey,
  extractIdempotencyKey,
  fromPaise,
  idempotencyDocId,
  MANUAL_CATEGORY_KEYS,
  MONEY_PRECISION_VERSION,
  parseIsoDateParts,
  parseMonthKey,
  stripUndefinedDeep,
  validateDualMoneyInput,
} from './_shared.js';

const ALL_CATEGORY_KEYS = new Set<ExpenseCategoryKey>([
  ...Array.from(MANUAL_CATEGORY_KEYS),
  'site_allowance',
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
      error: err?.message || 'Forbidden: Company Admin access required.',
    });
  }

  const body = (req.body || {}) as Record<string, any>;
  if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company Claims settings access denied.' });
  }

  const payload = (body.settings || body) as Record<string, any>;
  const idempCheck = extractIdempotencyKey(req, body);
  if (!idempCheck.ok) {
    return sendJson(res, 400, { error: idempCheck.error });
  }
  const idempKey = idempCheck.key;
  const defaults = buildDefaultServerClaimsSettings(caller.companyId);

  // Strict dual-money bounds validation
  const bikeRateCheck = validateDualMoneyInput(
    payload.ownBikeRatePerKmPaise,
    payload.ownBikeRatePerKm,
    {
      allowNegative: false,
      allowZero: false,
      maxPaise: 10_000,
      maxDecimalPlaces: 2,
      fieldName: 'ownBikeRatePerKm',
      paiseFieldName: 'ownBikeRatePerKmPaise',
    }
  );
  if (!bikeRateCheck.ok) {
    return sendJson(res, 400, { error: bikeRateCheck.error });
  }
  const ownBikeRatePerKmPaise = bikeRateCheck.provided
    ? bikeRateCheck.paise!
    : defaults.ownBikeRatePerKmPaise;

  const mealThresholdCheck = validateDualMoneyInput(
    payload.mealReceiptRequiredAbovePaise,
    payload.mealReceiptRequiredAbove,
    {
      allowNegative: false,
      allowZero: true,
      maxPaise: 5_000_000,
      maxDecimalPlaces: 2,
      fieldName: 'mealReceiptRequiredAbove',
      paiseFieldName: 'mealReceiptRequiredAbovePaise',
    }
  );
  if (!mealThresholdCheck.ok) {
    return sendJson(res, 400, { error: mealThresholdCheck.error });
  }
  const mealReceiptRequiredAbovePaise = mealThresholdCheck.provided
    ? mealThresholdCheck.paise!
    : defaults.mealReceiptRequiredAbovePaise;

  const submissionDeadlineDay =
    payload.submissionDeadlineDay !== undefined
      ? parseInt(String(payload.submissionDeadlineDay), 10)
      : defaults.submissionDeadlineDay;
  if (!Number.isInteger(submissionDeadlineDay) || submissionDeadlineDay < 1 || submissionDeadlineDay > 28) {
    return sendJson(res, 400, {
      error: 'Invalid submissionDeadlineDay: must be an integer between 1 and 28.',
    });
  }

  const advanceSettlementMaxDays =
    payload.advanceSettlementMaxDays !== undefined
      ? parseInt(String(payload.advanceSettlementMaxDays), 10)
      : defaults.advanceSettlementMaxDays;
  if (!Number.isInteger(advanceSettlementMaxDays) || advanceSettlementMaxDays < 1 || advanceSettlementMaxDays > 30) {
    return sendJson(res, 400, {
      error: 'Invalid advanceSettlementMaxDays: must be between 1 and 30 days.',
    });
  }

  const validateDualCapPaise = (
    paiseVal: unknown,
    rupeeVal: unknown,
    label: string,
    defaultPaise: number | null = null,
    maxPaise = 100_000_000
  ): number | null => {
    const isRupeeClear = rupeeVal === null || rupeeVal === '';
    const isPaiseClear = paiseVal === null;
    const isRupeeOmitted = rupeeVal === undefined;
    const isPaiseOmitted = paiseVal === undefined;

    if (isRupeeOmitted && isPaiseOmitted) return defaultPaise;
    if ((isRupeeClear && (isPaiseOmitted || isPaiseClear)) || (isPaiseClear && (isRupeeOmitted || isRupeeClear))) {
      return null;
    }
    if ((isRupeeClear && !isPaiseOmitted && !isPaiseClear) || (isPaiseClear && !isRupeeOmitted && !isRupeeClear)) {
      const err: any = new Error(`Conflicting ${label} clear and ${label}Paise value inputs.`);
      err.statusCode = 400;
      throw err;
    }

    const resDual = validateDualMoneyInput(paiseVal, rupeeVal, {
      allowNegative: false,
      allowZero: true,
      maxPaise,
      maxDecimalPlaces: 2,
      fieldName: label,
      paiseFieldName: `${label}Paise`,
    });
    if (!resDual.ok) {
      const err: any = new Error(resDual.error);
      err.statusCode = 400;
      throw err;
    }
    return resDual.provided && resDual.paise !== undefined ? resDual.paise : defaultPaise;
  };

  let sanitizedCategories;
  let sanitizedDesignationCaps;
  let sanitizedEmpAllowances: Record<string, any> = {};
  let sanitizedExceptions: any[] = [];

  try {
    const rawCategories = Array.isArray(payload.categories) ? payload.categories : defaults.categories;
    sanitizedCategories = defaults.categories.map((defCat) => {
      const raw = rawCategories.find((c: any) => c && ALL_CATEGORY_KEYS.has(c.key) && c.key === defCat.key);
      if (!raw) return defCat;
      const hasCap = Boolean(raw.hasCap);
      const localCapPaise = hasCap
        ? validateDualCapPaise(raw.localCapPaise, raw.localCap, `${defCat.key} localCap`)
        : null;
      const outstationCapPaise = hasCap
        ? validateDualCapPaise(raw.outstationCapPaise, raw.outstationCap, `${defCat.key} outstationCap`)
        : null;
      return {
        key: defCat.key,
        label: String(raw.label || defCat.label).trim().slice(0, 120),
        enabled: raw.enabled !== false,
        requiresReceipt: Boolean(raw.requiresReceipt),
        hasCap,
        localCap: localCapPaise !== null ? fromPaise(localCapPaise) : null,
        localCapPaise,
        outstationCap: outstationCapPaise !== null ? fromPaise(outstationCapPaise) : null,
        outstationCapPaise,
        capByDesignation: Boolean(raw.capByDesignation),
        notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 300) : '',
      };
    });

    const rawDesignations = Array.isArray(payload.designationCaps) ? payload.designationCaps : [];
    sanitizedDesignationCaps = rawDesignations
      .filter((dc: any) => dc && typeof dc.designation === 'string' && dc.designation.trim())
      .map((dc: any) => {
        const mealLocalDailyCapPaise =
          validateDualCapPaise(dc.mealLocalDailyCapPaise, dc.mealLocalDailyCap, 'mealLocalDailyCap', 35000) ?? 0;
        const mealOutstationDailyCapPaise =
          validateDualCapPaise(dc.mealOutstationDailyCapPaise, dc.mealOutstationDailyCap, 'mealOutstationDailyCap', 50000) ?? 0;
        const lodgeLocalDailyCapPaise =
          validateDualCapPaise(dc.lodgeLocalDailyCapPaise, dc.lodgeLocalDailyCap, 'lodgeLocalDailyCap', 120000) ?? 0;
        const lodgeOutstationDailyCapPaise =
          validateDualCapPaise(dc.lodgeOutstationDailyCapPaise, dc.lodgeOutstationDailyCap, 'lodgeOutstationDailyCap', 200000) ?? 0;
        return {
          designation: dc.designation.trim().slice(0, 120),
          mealLocalDailyCap: fromPaise(mealLocalDailyCapPaise),
          mealLocalDailyCapPaise,
          mealOutstationDailyCap: fromPaise(mealOutstationDailyCapPaise),
          mealOutstationDailyCapPaise,
          lodgeLocalDailyCap: fromPaise(lodgeLocalDailyCapPaise),
          lodgeLocalDailyCapPaise,
          lodgeOutstationDailyCap: fromPaise(lodgeOutstationDailyCapPaise),
          lodgeOutstationDailyCapPaise,
        };
      });

    if (payload.employeeSiteAllowance && typeof payload.employeeSiteAllowance === 'object') {
      for (const [empId, cfg] of Object.entries(payload.employeeSiteAllowance)) {
        if (!empId.trim() || !cfg || typeof cfg !== 'object') continue;
        if (empId.trim().toUpperCase() === caller.employeeId.toUpperCase()) {
          return sendJson(res, 403, {
            error: 'Self-transaction restricted: Administrators cannot configure site allowance for themselves.',
          });
        }
        const ratePaise =
          validateDualCapPaise(
            (cfg as any).dailyRatePaise,
            (cfg as any).dailyRate,
            `site allowance dailyRate (${empId})`,
            5000,
            5_000_000
          ) ?? 5000;
        sanitizedEmpAllowances[empId.trim()] = {
          employeeId: empId.trim(),
          enabled: Boolean((cfg as any).enabled),
          dailyRate: fromPaise(ratePaise),
          dailyRatePaise: ratePaise,
          updatedAt: new Date().toISOString(),
          updatedBy: String(caller.employeeDoc.fullName || caller.employeeId),
        };
      }
    }

    if (Array.isArray(payload.lateSubmissionExceptions)) {
      sanitizedExceptions = payload.lateSubmissionExceptions.map((ex: any) => {
        const empId = String(ex?.employeeId || '').trim();
        const claimMonth = String(ex?.claimMonth || '').trim();
        const extendedUntilDate = String(ex?.extendedUntilDate || '').trim();
        const reason = String(ex?.reason || '').trim().slice(0, 300);
        if (!empId || !parseMonthKey(claimMonth) || !parseIsoDateParts(extendedUntilDate) || !reason) {
          const err: any = new Error('Invalid lateSubmissionException entry.');
          err.statusCode = 400;
          throw err;
        }
        if (empId.toUpperCase() === caller.employeeId.toUpperCase()) {
          const err: any = new Error('Self-transaction restricted: Administrators cannot authorize late-submission exceptions for themselves.');
          err.statusCode = 403;
          throw err;
        }
        return {
          id: String(ex.id || `EXC-${Date.now()}`),
          employeeId: empId,
          employeeName: String(ex.employeeName || empId).trim().slice(0, 120),
          claimMonth,
          extendedUntilDate,
          reason,
          authorizedBy: String(ex.authorizedBy || caller.employeeId),
          authorizedAt: String(ex.authorizedAt || new Date().toISOString()),
        };
      });
    }
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 400, {
      error: err?.message || 'Invalid Claims settings payload.',
    });
  }

  const db = getAdminDb();
  const companyRef = db.doc(`companies/${caller.companyId}`);
  const settingsRef = db.doc(`companies/${caller.companyId}/claims_settings/config`);
  const idempRef = idempKey
    ? db.doc(`companies/${caller.companyId}/claims_idempotency/${idempotencyDocId('settings', idempKey)}`)
    : null;
  const nowIso = new Date().toISOString();

  try {
    const outcome = await db.runTransaction(async (tx) => {
      const [companySnap, prevSettingsSnap, idempSnap] = await Promise.all([
        tx.get(companyRef),
        tx.get(settingsRef),
        idempRef ? tx.get(idempRef) : Promise.resolve(null),
      ]);
      if (!companySnap.exists || companySnap.data()?.claimsEnabled !== true) {
        const err: any = new Error('Claims module is not enabled for this company.');
        err.statusCode = 403;
        throw err;
      }
      if (idempSnap && idempSnap.exists) {
        const prevIdemp = idempSnap.data()!;
        if (prevIdemp.action !== 'CLAIMS_SETTINGS_UPDATED') {
          const err: any = new Error('Idempotency key was already used for a different operation.');
          err.statusCode = 409;
          throw err;
        }
        return { settings: prevIdemp.settings, idempotentReplay: true };
      }

      const prevSettings = prevSettingsSnap.exists ? prevSettingsSnap.data() || {} : null;

      const nextDoc = stripUndefinedDeep({
        companyId: caller.companyId,
        ownBikeRatePerKm: fromPaise(ownBikeRatePerKmPaise),
        ownBikeRatePerKmPaise,
        mealReceiptRequiredAbove: fromPaise(mealReceiptRequiredAbovePaise),
        mealReceiptRequiredAbovePaise,
        submissionDeadlineDay,
        allowLateSubmissionsWithException: payload.allowLateSubmissionsWithException !== false,
        advanceSettlementMaxDays,
        allowAdvanceWhenUnsettledExists: payload.allowAdvanceWhenUnsettledExists !== false,
        categories: sanitizedCategories,
        designationCaps: sanitizedDesignationCaps,
        employeeSiteAllowance: sanitizedEmpAllowances,
        lateSubmissionExceptions: sanitizedExceptions,
        moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        updatedAt: nowIso,
        updatedBy: `${caller.employeeDoc.fullName || caller.employeeId} (${caller.employeeId})`,
      });

      tx.set(settingsRef, nextDoc);

      if (idempRef) {
        tx.create(idempRef, {
          key: idempKey,
          scope: 'settings',
          action: 'CLAIMS_SETTINGS_UPDATED',
          actorEmployeeId: caller.employeeId,
          settings: nextDoc,
          createdAt: nowIso,
        });
      }

      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: 'admin',
        action: 'CLAIMS_SETTINGS_UPDATED',
        targetType: 'claims_settings',
        targetId: 'config',
        ipAddress: getClientIp(req),
        before: prevSettings
          ? {
              ownBikeRatePerKm: prevSettings.ownBikeRatePerKm ?? null,
              ownBikeRatePerKmPaise: prevSettings.ownBikeRatePerKmPaise ?? null,
              mealReceiptRequiredAbove: prevSettings.mealReceiptRequiredAbove ?? null,
              mealReceiptRequiredAbovePaise: prevSettings.mealReceiptRequiredAbovePaise ?? null,
              submissionDeadlineDay: prevSettings.submissionDeadlineDay ?? null,
              advanceSettlementMaxDays: prevSettings.advanceSettlementMaxDays ?? null,
              allowLateSubmissionsWithException: prevSettings.allowLateSubmissionsWithException ?? null,
              moneyPrecisionVersion: prevSettings.moneyPrecisionVersion ?? null,
            }
          : null,
        after: {
          ownBikeRatePerKm: nextDoc.ownBikeRatePerKm,
          ownBikeRatePerKmPaise,
          mealReceiptRequiredAbove: nextDoc.mealReceiptRequiredAbove,
          mealReceiptRequiredAbovePaise,
          submissionDeadlineDay,
          advanceSettlementMaxDays,
          allowLateSubmissionsWithException: nextDoc.allowLateSubmissionsWithException,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
        },
        details: {
          ownBikeRatePerKm: nextDoc.ownBikeRatePerKm,
          ownBikeRatePerKmPaise,
          mealReceiptRequiredAbove: nextDoc.mealReceiptRequiredAbove,
          mealReceiptRequiredAbovePaise,
          submissionDeadlineDay,
          advanceSettlementMaxDays,
          moneyPrecisionVersion: MONEY_PRECISION_VERSION,
          ...(idempKey ? { idempotencyKey: idempKey } : {}),
        },
      });

      return { settings: nextDoc, idempotentReplay: false };
    });

    return sendJson(res, 200, {
      success: true,
      settings: outcome.settings,
      ...(outcome.idempotentReplay ? { idempotentReplay: true } : {}),
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Failed to update Claims settings.',
    });
  }
}
