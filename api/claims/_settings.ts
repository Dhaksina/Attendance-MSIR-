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
  fromPaise,
  MANUAL_CATEGORY_KEYS,
  parseIsoDateParts,
  parseMonthKey,
  stripUndefinedDeep,
  toPaise,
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
  const defaults = buildDefaultServerClaimsSettings(caller.companyId);

  // Strict numeric bounds validation
  const ownBikeRate =
    payload.ownBikeRatePerKm !== undefined
      ? Number(payload.ownBikeRatePerKm)
      : defaults.ownBikeRatePerKm;
  if (!Number.isFinite(ownBikeRate) || ownBikeRate <= 0 || ownBikeRate > 100) {
    return sendJson(res, 400, {
      error: 'Invalid ownBikeRatePerKm: must be between ₹0.01 and ₹100.00 per km.',
    });
  }

  const mealThreshold =
    payload.mealReceiptRequiredAbove !== undefined
      ? Number(payload.mealReceiptRequiredAbove)
      : defaults.mealReceiptRequiredAbove;
  if (!Number.isFinite(mealThreshold) || mealThreshold < 0 || mealThreshold > 50000) {
    return sendJson(res, 400, {
      error: 'Invalid mealReceiptRequiredAbove: must be between ₹0 and ₹50,000.',
    });
  }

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

  const validateCap = (val: any, label: string): number | null => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0 || n > 1_000_000) {
      const err: any = new Error(`Invalid ${label}: must be between ₹0 and ₹10,00,000.`);
      err.statusCode = 400;
      throw err;
    }
    return fromPaise(toPaise(n));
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
      return {
        key: defCat.key,
        label: String(raw.label || defCat.label).trim().slice(0, 120),
        enabled: raw.enabled !== false,
        requiresReceipt: Boolean(raw.requiresReceipt),
        hasCap,
        localCap: hasCap ? validateCap(raw.localCap, `${defCat.key} localCap`) : null,
        outstationCap: hasCap ? validateCap(raw.outstationCap, `${defCat.key} outstationCap`) : null,
        capByDesignation: Boolean(raw.capByDesignation),
        notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 300) : '',
      };
    });

    const rawDesignations = Array.isArray(payload.designationCaps) ? payload.designationCaps : [];
    sanitizedDesignationCaps = rawDesignations
      .filter((dc: any) => dc && typeof dc.designation === 'string' && dc.designation.trim())
      .map((dc: any) => ({
        designation: dc.designation.trim().slice(0, 120),
        mealLocalDailyCap: validateCap(dc.mealLocalDailyCap ?? 350, 'mealLocalDailyCap') ?? 0,
        mealOutstationDailyCap: validateCap(dc.mealOutstationDailyCap ?? 500, 'mealOutstationDailyCap') ?? 0,
        lodgeLocalDailyCap: validateCap(dc.lodgeLocalDailyCap ?? 1200, 'lodgeLocalDailyCap') ?? 0,
        lodgeOutstationDailyCap: validateCap(dc.lodgeOutstationDailyCap ?? 2000, 'lodgeOutstationDailyCap') ?? 0,
      }));

    if (payload.employeeSiteAllowance && typeof payload.employeeSiteAllowance === 'object') {
      for (const [empId, cfg] of Object.entries(payload.employeeSiteAllowance)) {
        if (!empId.trim() || !cfg || typeof cfg !== 'object') continue;
        if (empId.trim().toUpperCase() === caller.employeeId.toUpperCase()) {
          return sendJson(res, 403, {
            error: 'Self-transaction restricted: Administrators cannot configure site allowance for themselves.',
          });
        }
        const rate = Number((cfg as any).dailyRate ?? 50);
        if (!Number.isFinite(rate) || rate < 0 || rate > 50_000) {
          return sendJson(res, 400, {
            error: `Invalid site allowance dailyRate for ${empId}: must be ₹0–₹50,000.`,
          });
        }
        sanitizedEmpAllowances[empId.trim()] = {
          employeeId: empId.trim(),
          enabled: Boolean((cfg as any).enabled),
          dailyRate: fromPaise(toPaise(rate)),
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
  const nowIso = new Date().toISOString();

  try {
    const updated = await db.runTransaction(async (tx) => {
      const [companySnap, prevSettingsSnap] = await Promise.all([
        tx.get(companyRef),
        tx.get(settingsRef),
      ]);
      if (!companySnap.exists || companySnap.data()?.claimsEnabled !== true) {
        const err: any = new Error('Claims module is not enabled for this company.');
        err.statusCode = 403;
        throw err;
      }
      const prevSettings = prevSettingsSnap.exists ? prevSettingsSnap.data() || {} : null;

      const nextDoc = stripUndefinedDeep({
        companyId: caller.companyId,
        ownBikeRatePerKm: fromPaise(toPaise(ownBikeRate)),
        mealReceiptRequiredAbove: fromPaise(toPaise(mealThreshold)),
        submissionDeadlineDay,
        allowLateSubmissionsWithException: payload.allowLateSubmissionsWithException !== false,
        advanceSettlementMaxDays,
        allowAdvanceWhenUnsettledExists: payload.allowAdvanceWhenUnsettledExists !== false,
        categories: sanitizedCategories,
        designationCaps: sanitizedDesignationCaps,
        employeeSiteAllowance: sanitizedEmpAllowances,
        lateSubmissionExceptions: sanitizedExceptions,
        updatedAt: nowIso,
        updatedBy: `${caller.employeeDoc.fullName || caller.employeeId} (${caller.employeeId})`,
      });

      tx.set(settingsRef, nextDoc);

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
              mealReceiptRequiredAbove: prevSettings.mealReceiptRequiredAbove ?? null,
              submissionDeadlineDay: prevSettings.submissionDeadlineDay ?? null,
              advanceSettlementMaxDays: prevSettings.advanceSettlementMaxDays ?? null,
              allowLateSubmissionsWithException: prevSettings.allowLateSubmissionsWithException ?? null,
            }
          : null,
        after: {
          ownBikeRatePerKm: nextDoc.ownBikeRatePerKm,
          mealReceiptRequiredAbove: nextDoc.mealReceiptRequiredAbove,
          submissionDeadlineDay,
          advanceSettlementMaxDays,
          allowLateSubmissionsWithException: nextDoc.allowLateSubmissionsWithException,
        },
        details: {
          ownBikeRatePerKm: nextDoc.ownBikeRatePerKm,
          mealReceiptRequiredAbove: nextDoc.mealReceiptRequiredAbove,
          submissionDeadlineDay,
          advanceSettlementMaxDays,
        },
      });

      return nextDoc;
    });

    return sendJson(res, 200, { success: true, settings: updated });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Failed to update Claims settings.',
    });
  }
}
