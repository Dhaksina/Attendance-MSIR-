import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  sendJson,
  SuperAdminCaller,
} from '../_lib/firebaseAdmin.js';
import {
  computeSubscriptionLineAmountsPaise,
  makePlanTemplateId,
  PLAN_EDITION_LABELS,
  PLAN_TIER_CATALOG,
  PlanEdition,
  PlanTier,
  VALID_PLAN_EDITIONS,
  VALID_PLAN_TIERS,
} from '../_lib/billingEngine.js';

export async function listSubscriptionPlans(
  _req: VercelRequest,
  res: VercelResponse,
  _caller: SuperAdminCaller
): Promise<void> {
  const db = getAdminDb();
  const snap = await db.collection('companies/PLATFORM/subscription_plans').get();
  const savedById = new Map<string, Record<string, any>>();
  for (const d of snap.docs) {
    savedById.set(d.id, d.data() || {});
  }

  const plans: Array<Record<string, any>> = [];
  for (const tier of VALID_PLAN_TIERS) {
    const tierMeta = PLAN_TIER_CATALOG[tier];
    for (const edition of VALID_PLAN_EDITIONS) {
      const edMeta = PLAN_EDITION_LABELS[edition];
      const planId = makePlanTemplateId(tier, edition);
      const saved = savedById.get(planId);
      const monthlyPricePaise =
        typeof saved?.monthlyPricePaise === 'number' && saved.monthlyPricePaise > 0
          ? Math.round(saved.monthlyPricePaise)
          : null;
      const annualPreview =
        monthlyPricePaise !== null
          ? computeSubscriptionLineAmountsPaise(monthlyPricePaise, 'annual')
          : null;

      plans.push({
        planId,
        tier,
        tierLabel: tierMeta.label,
        capacityLabel: tierMeta.capacityLabel,
        isCustom: tierMeta.isCustom,
        isCustomPricing: tierMeta.isCustom,
        edition,
        editionLabel: edMeta.label,
        claimsEnabled: saved?.claimsEnabled !== undefined ? Boolean(saved.claimsEnabled) : edMeta.claimsEnabled,
        monthlyPricePaise,
        annualBasePaise: annualPreview ? annualPreview.subtotalPaise : null,
        annualDiscountPaise: annualPreview ? annualPreview.annualDiscountPaise : null,
        annualNetPaise: annualPreview ? annualPreview.taxablePaise : null,
        annualPricePaise: annualPreview ? annualPreview.taxablePaise : null,
        employeeLimit:
          saved?.employeeLimit !== undefined
            ? saved.employeeLimit
            : tierMeta.defaultMaxEmployees,
        storageAllowanceBytes:
          typeof saved?.storageAllowanceBytes === 'number' && saved.storageAllowanceBytes > 0
            ? Math.round(saved.storageAllowanceBytes)
            : null,
        isActive: saved?.isActive !== undefined ? Boolean(saved.isActive) : true,
        version: Number(saved?.version || 0),
        history: Array.isArray(saved?.history) ? saved.history.slice(-20) : [],
        updatedAt: saved?.updatedAt || null,
        updatedBy: saved?.updatedBy || null,
      });
    }
  }

  return sendJson(res, 200, { success: true, plans });
}

export async function saveSubscriptionPlan(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const tier = String(body.tier || '').trim().toLowerCase() as PlanTier;
  const edition = String(body.edition || '').trim().toLowerCase() as PlanEdition;

  if (!VALID_PLAN_TIERS.includes(tier)) {
    return sendJson(res, 400, { error: 'Invalid plan tier.' });
  }
  if (!VALID_PLAN_EDITIONS.includes(edition)) {
    return sendJson(res, 400, { error: 'Invalid plan edition.' });
  }

  let monthlyPricePaise: number | null = null;
  if (body.monthlyPricePaise !== null && body.monthlyPricePaise !== undefined && body.monthlyPricePaise !== '') {
    const parsed = Math.round(Number(body.monthlyPricePaise));
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return sendJson(res, 400, { error: 'monthlyPricePaise must be a positive integer or null.' });
    }
    monthlyPricePaise = parsed;
  }

  let employeeLimit: number | null = null;
  if (body.employeeLimit !== null && body.employeeLimit !== undefined && body.employeeLimit !== '') {
    const parsed = Math.round(Number(body.employeeLimit));
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return sendJson(res, 400, { error: 'employeeLimit must be a positive integer or null.' });
    }
    employeeLimit = parsed;
  }

  let storageAllowanceBytes: number | null = null;
  if (
    body.storageAllowanceBytes !== null &&
    body.storageAllowanceBytes !== undefined &&
    body.storageAllowanceBytes !== ''
  ) {
    const parsed = Math.round(Number(body.storageAllowanceBytes));
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return sendJson(res, 400, { error: 'storageAllowanceBytes must be a positive integer or null.' });
    }
    storageAllowanceBytes = parsed;
  }

  const isActive = body.isActive !== undefined ? Boolean(body.isActive) : true;
  const claimsEnabled =
    body.claimsEnabled !== undefined
      ? Boolean(body.claimsEnabled)
      : PLAN_EDITION_LABELS[edition].claimsEnabled;

  const planId = makePlanTemplateId(tier, edition);
  const db = getAdminDb();
  const planRef = db.doc(`companies/PLATFORM/subscription_plans/${planId}`);
  const nowIso = new Date().toISOString();
  const clientIp = getClientIp(req);

  let savedDoc: Record<string, any> = {};
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(planRef);
    const prev = snap.exists ? snap.data() || {} : null;
    const prevVersion = Number(prev?.version || 0);
    const nextVersion = prevVersion + 1;
    const prevHistory = Array.isArray(prev?.history) ? prev.history : [];

    const historyEntry = {
      version: nextVersion,
      monthlyPricePaise,
      employeeLimit,
      storageAllowanceBytes,
      claimsEnabled,
      isActive,
      updatedAt: nowIso,
      updatedBy: caller.superAdminId,
    };

    const annualPricePaise =
      monthlyPricePaise !== null
        ? computeSubscriptionLineAmountsPaise(monthlyPricePaise, 'annual').taxablePaise
        : null;
    savedDoc = {
      planId,
      tier,
      edition,
      monthlyPricePaise,
      annualPricePaise,
      employeeLimit,
      storageAllowanceBytes,
      claimsEnabled,
      isActive,
      version: nextVersion,
      history: [...prevHistory.slice(-49), historyEntry],
      updatedAt: nowIso,
      updatedBy: caller.superAdminId,
    };

    tx.set(planRef, savedDoc);
    appendAuditLogInTx(tx, db, {
      companyId: 'PLATFORM',
      actorEmployeeId: caller.superAdminId,
      actorRole: 'super_admin',
      action: 'SAAS_PLAN_TEMPLATE_UPDATED',
      targetType: 'subscription_plan',
      targetId: planId,
      ipAddress: clientIp,
      before: prev
        ? {
            monthlyPricePaise: prev.monthlyPricePaise ?? null,
            employeeLimit: prev.employeeLimit ?? null,
            storageAllowanceBytes: prev.storageAllowanceBytes ?? null,
            isActive: prev.isActive,
          }
        : null,
      after: {
        monthlyPricePaise,
        employeeLimit,
        storageAllowanceBytes,
        claimsEnabled,
        isActive,
        version: nextVersion,
      },
    });
  });

  return sendJson(res, 200, { success: true, plan: savedDoc });
}

export async function getSupplierBillingConfig(
  _req: VercelRequest,
  res: VercelResponse,
  _caller: SuperAdminCaller
): Promise<void> {
  const db = getAdminDb();
  const snap = await db.doc('companies/PLATFORM/billing_config/supplier').get();
  return sendJson(res, 200, {
    success: true,
    config: snap.exists ? snap.data() : null,
  });
}

export async function saveSupplierBillingConfig(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const legalBusinessName = String(body.legalBusinessName || body.legalName || '').trim().slice(0, 160);
  const registeredAddress = String(body.registeredAddress || body.address || '').trim().slice(0, 400);
  const gstin = String(body.gstin || '').trim().toUpperCase().slice(0, 32);
  const pan = String(body.pan || '').trim().toUpperCase().slice(0, 20);
  const state = String(body.state || '').trim().slice(0, 80);
  const contactEmail = String(body.contactEmail || body.email || '').trim().slice(0, 160);
  const contactPhone = String(body.contactPhone || body.phone || '').trim().slice(0, 40);
  const invoiceBranding = String(body.invoiceBranding || body.brandName || 'AtomSI').trim().slice(0, 100);
  const bankDetails = String(body.bankDetails || '').trim().slice(0, 400);
  const upiId = String(body.upiId || '').trim().slice(0, 100);
  const gstEnabled = Boolean(body.gstEnabled);
  const gstRatePercent = body.gstRatePercent === null || body.gstRatePercent === undefined || body.gstRatePercent === '' ? 0 : Number(body.gstRatePercent);

  if (!legalBusinessName || !registeredAddress || !state) {
    return sendJson(res, 400, {
      error: 'legalBusinessName, registeredAddress, and state are required.',
    });
  }
  if (!Number.isFinite(gstRatePercent) || gstRatePercent < 0 || gstRatePercent > 50) {
    return sendJson(res, 400, { error: 'gstRatePercent must be between 0 and 50.' });
  }
  if (gstEnabled && (!gstin || gstRatePercent <= 0)) {
    return sendJson(res, 400, {
      error: 'Supplier GSTIN and positive gstRatePercent are required when GST is enabled.',
    });
  }

  const db = getAdminDb();
  const cfgRef = db.doc('companies/PLATFORM/billing_config/supplier');
  const nowIso = new Date().toISOString();
  const clientIp = getClientIp(req);

  const nextCfg = {
    legalBusinessName,
    legalName: legalBusinessName,
    registeredAddress,
    address: registeredAddress,
    gstin,
    pan,
    state,
    contactEmail,
    email: contactEmail,
    contactPhone,
    phone: contactPhone,
    invoiceBranding,
    brandName: invoiceBranding,
    bankDetails,
    upiId,
    gstEnabled,
    gstRatePercent: gstEnabled ? gstRatePercent : 0,
    updatedAt: nowIso,
    updatedBy: caller.superAdminId,
  };

  await db.runTransaction(async (tx) => {
    const prevSnap = await tx.get(cfgRef);
    tx.set(cfgRef, nextCfg);
    appendAuditLogInTx(tx, db, {
      companyId: 'PLATFORM',
      actorEmployeeId: caller.superAdminId,
      actorRole: 'super_admin',
      action: 'SAAS_BILLING_CONFIG_UPDATED',
      targetType: 'billing_config',
      targetId: 'supplier',
      ipAddress: clientIp,
      before: prevSnap.exists ? prevSnap.data() : null,
      after: nextCfg,
    });
  });

  return sendJson(res, 200, { success: true, config: nextCfg });
}
