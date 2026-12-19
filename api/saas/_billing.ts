import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldValue, Firestore, Transaction } from 'firebase-admin/firestore';
import {
  dispatchNotificationSafely,
  resolveCompanyAdminRecipients,
  resolveSuperAdminRecipients,
} from '../_lib/notificationService';
import {
  appendAuditLogInTx,
  getAdminDb,
  getAdminStorageBucket,
  getClientIp,
  normalizeCompanyCode,
  sendJson,
  SuperAdminCaller,
  writeCompanyAuditLog,
} from '../_lib/firebaseAdmin.js';
import { enqueueBillingEmailInTx } from '../_lib/billingEmailQueue.js';
import {
  addCalendarDaysIso,
  addMonthsAnchored,
  allocateInvoiceNumberInTx,
  BillingCycle,
  computeGstBreakdownPaise,
  computeSubscriptionLineAmountsPaise,
  countActiveSubscriptionEmployees,
  CustomerBillingDetails,
  getIstTodayDateString,
  InvoiceType,
  makePlanTemplateId,
  MAX_MANUAL_OVERRIDE_DAYS,
  ONBOARDING_DUE_DAYS,
  PaymentMode,
  PLAN_EDITION_LABELS,
  PLAN_TIER_CATALOG,
  PlanEdition,
  PlanTier,
  REJECTION_RESUBMIT_DAYS,
  SubscriptionStatus,
  VALID_PAYMENT_MODES,
  VALID_PLAN_EDITIONS,
  VALID_PLAN_TIERS,
  validateSupplierConfigForInvoicing,
} from '../_lib/billingEngine.js';

const COMPANY_ID_REGEX = /^[A-Z0-9_-]{2,24}$/;

export function normalizeCustomerBillingDetails(
  raw: any,
  fallbackCompanyName: string
): { ok: true; details: CustomerBillingDetails } | { ok: false; error: string } {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const legalCompanyName = String(obj.legalCompanyName || fallbackCompanyName || '').trim().slice(0, 160);
  const billingAddress = String(obj.billingAddress || '').trim().slice(0, 400);
  const gstin = String(obj.gstin || '').trim().toUpperCase().slice(0, 32);
  const state = String(obj.state || '').trim().slice(0, 80);
  const billingContactEmail = String(obj.billingContactEmail || '').trim().slice(0, 160);
  if (!legalCompanyName || !state) {
    return {
      ok: false,
      error: 'Customer legal company name and billing state are required before generating an invoice.',
    };
  }
  return {
    ok: true,
    details: {
      legalCompanyName,
      billingAddress,
      ...(gstin ? { gstin } : {}),
      state,
      billingContactEmail,
    },
  };
}

export async function createImmutableInvoiceInTx(params: {
  tx: Transaction;
  db: Firestore;
  companyId: string;
  invoiceType: InvoiceType;
  supplierConfig: Record<string, any>;
  customerBillingDetails: CustomerBillingDetails;
  planTier: PlanTier;
  edition: PlanEdition;
  billingCycle: BillingCycle;
  periodStart: string;
  periodEnd: string;
  subtotalPaise: number;
  annualDiscountPaise: number;
  taxablePaise: number;
  invoiceDate: string;
  dueDate: string;
  actorId: string;
  actorRole: string;
  ipAddress: string;
  supersedesInvoiceId?: string | null;
  upgradeTarget?: Record<string, any> | null;
  renewalPeriodKey?: string | null;
}): Promise<Record<string, any>> {
  const {
    tx,
    db,
    companyId,
    invoiceType,
    supplierConfig,
    customerBillingDetails,
    planTier,
    edition,
    billingCycle,
    periodStart,
    periodEnd,
    subtotalPaise,
    annualDiscountPaise,
    taxablePaise,
    invoiceDate,
    dueDate,
    actorId,
    actorRole,
    ipAddress,
    supersedesInvoiceId = null,
    upgradeTarget = null,
    renewalPeriodKey = null,
  } = params;

  const supCheck = validateSupplierConfigForInvoicing(supplierConfig);
  if (!supCheck.ok) {
    throw Object.assign(new Error(supCheck.error), { statusCode: 400 });
  }

  const gst = computeGstBreakdownPaise({
    taxablePaise,
    supplierState: supCheck.config.state,
    customerState: customerBillingDetails.state,
    gstRatePercent: supCheck.config.gstRatePercent,
    gstEnabled: supCheck.config.gstEnabled,
  });

  const { invoiceNumber, financialYear, sequence } = await allocateInvoiceNumberInTx(
    tx,
    db,
    invoiceDate
  );

  const invoiceId = `inv_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();

  const invoiceDoc: Record<string, any> = {
    invoiceId,
    invoiceNumber,
    financialYear,
    sequence,
    companyId,
    invoiceType,
    status: 'Issued',
    currency: 'INR',
    immutable: true,
    supplierSnapshot: {
      legalBusinessName: supCheck.config.legalBusinessName,
      registeredAddress: supCheck.config.registeredAddress,
      gstin: supCheck.config.gstin,
      state: supCheck.config.state,
      contactEmail: supCheck.config.contactEmail,
      contactPhone: supCheck.config.contactPhone,
      invoiceBranding: supCheck.config.invoiceBranding,
    },
    customerSnapshot: { ...customerBillingDetails },
    planSnapshot: {
      tier: planTier,
      tierLabel: PLAN_TIER_CATALOG[planTier].label,
      edition,
      editionLabel: PLAN_EDITION_LABELS[edition].label,
      billingCycle,
    },
    periodStart,
    periodEnd,
    subtotalPaise,
    annualDiscountPaise,
    taxablePaise,
    supplyType: gst.supplyType,
    gstRatePercent: gst.gstRatePercent,
    cgstPaise: gst.cgstPaise,
    sgstPaise: gst.sgstPaise,
    igstPaise: gst.igstPaise,
    totalTaxPaise: gst.totalTaxPaise,
    totalPayablePaise: gst.totalPayablePaise,
    invoiceDate,
    dueDate,
    supersedesInvoiceId,
    ...(upgradeTarget ? { upgradeTarget } : {}),
    ...(renewalPeriodKey ? { renewalPeriodKey } : {}),
    remindersSent: [],
    paymentSubmissions: [],
    verifiedPayment: null,
    createdBy: actorId,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  tx.set(db.doc(`companies/PLATFORM/invoices/${invoiceId}`), invoiceDoc);
  appendAuditLogInTx(tx, db, {
    companyId: 'PLATFORM',
    actorEmployeeId: actorId,
    actorRole,
    action: 'SAAS_INVOICE_ISSUED',
    targetType: 'invoice',
    targetId: invoiceId,
    ipAddress,
    after: {
      invoiceNumber,
      companyId,
      invoiceType,
      totalPayablePaise: gst.totalPayablePaise,
      dueDate,
    },
  });

  return invoiceDoc;
}

export async function assignCompanySubscription(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const companyId = normalizeCompanyCode(body.companyId || '');
  const mode = String(body.mode || 'assign_existing').trim().toLowerCase();

  if (!COMPANY_ID_REGEX.test(companyId) || companyId === 'PLATFORM' || companyId === 'SUPERADMIN') {
    return sendJson(res, 400, { error: 'Invalid companyId.' });
  }

  const db = getAdminDb();
  const companyRef = db.doc(`companies/${companyId}`);
  const supplierRef = db.doc('companies/PLATFORM/billing_config/supplier');
  const todayIst = getIstTodayDateString();
  const nowIso = new Date().toISOString();
  const clientIp = getClientIp(req);

  // Schedule price change for next renewal only
  if (mode === 'schedule_price_change') {
    const nextMonthlyPricePaise = Math.round(Number(body.nextMonthlyPricePaise));
    if (!Number.isSafeInteger(nextMonthlyPricePaise) || nextMonthlyPricePaise <= 0) {
      return sendJson(res, 400, { error: 'nextMonthlyPricePaise must be a positive integer.' });
    }
    try {
      let updatedSub: Record<string, any> = {};
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(companyRef);
        if (!snap.exists) throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
        const cur = snap.data() || {};
        if (!cur.subscription) {
          throw Object.assign(new Error('Assign a subscription agreement before scheduling a price change.'), { statusCode: 400 });
        }
        updatedSub = {
          ...cur.subscription,
          scheduledPriceChange: {
            nextMonthlyPricePaise,
            scheduledBy: caller.superAdminId,
            scheduledAt: nowIso,
            effectiveAtRenewal: true,
          },
          updatedAt: nowIso,
        };
        tx.update(companyRef, { subscription: updatedSub, updatedAt: nowIso });
        appendAuditLogInTx(tx, db, {
          companyId: 'PLATFORM',
          actorEmployeeId: caller.superAdminId,
          actorRole: 'super_admin',
          action: 'SAAS_SUBSCRIPTION_PRICE_SCHEDULED',
          targetType: 'company',
          targetId: companyId,
          ipAddress: clientIp,
          before: { contractedMonthlyPricePaise: cur.subscription.contractedMonthlyPricePaise },
          after: { nextMonthlyPricePaise },
        });
      });
      return sendJson(res, 200, { success: true, companyId, subscription: updatedSub });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, { error: err?.message || 'Unable to schedule price change.' });
    }
  }

  // Schedule downgrade at next renewal only (no mid-cycle refund)
  if (mode === 'schedule_downgrade') {
    const targetTier = String(body.planTier || body.packageTier || body.targetTier || '').trim().toLowerCase() as PlanTier;
    const targetEdition = String(body.edition || body.targetEdition || '').trim().toLowerCase() as PlanEdition;
    if (!VALID_PLAN_TIERS.includes(targetTier) || !VALID_PLAN_EDITIONS.includes(targetEdition)) {
      return sendJson(res, 400, { error: 'Valid target planTier and edition are required.' });
    }
    const planSnap = await db.doc(`companies/PLATFORM/subscription_plans/${makePlanTemplateId(targetTier, targetEdition)}`).get();
    const tpl = planSnap.exists ? planSnap.data() || {} : {};
    const targetMonthlyPricePaise = Math.round(
      Number(body.contractedMonthlyPricePaise ?? body.monthlyPricePaise ?? tpl.monthlyPricePaise ?? 0)
    );
    const targetMaxEmployees =
      body.maxEmployeeLimit !== undefined && body.maxEmployeeLimit !== null && body.maxEmployeeLimit !== ''
        ? Math.round(Number(body.maxEmployeeLimit))
        : tpl.employeeLimit ?? PLAN_TIER_CATALOG[targetTier].defaultMaxEmployees;
    const rawTargetStorage = body.storageQuotaBytes ?? body.storageAllowanceBytes;
    const targetStorageBytes =
      rawTargetStorage !== undefined && rawTargetStorage !== null && rawTargetStorage !== ''
        ? Math.round(Number(rawTargetStorage))
        : tpl.storageAllowanceBytes ?? null;

    if (!Number.isSafeInteger(targetMonthlyPricePaise) || targetMonthlyPricePaise <= 0) {
      return sendJson(res, 400, { error: 'Valid target monthly price (in paise) is required.' });
    }

    const activeEmpCount = await countActiveSubscriptionEmployees(db, companyId);
    if (typeof targetMaxEmployees === 'number' && targetMaxEmployees > 0 && targetMaxEmployees < activeEmpCount) {
      return sendJson(res, 400, {
        error: `Cannot schedule downgrade with maxEmployeeLimit (${targetMaxEmployees}) below current active counted employees (${activeEmpCount}).`,
      });
    }

    try {
      let updatedSub: Record<string, any> = {};
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(companyRef);
        if (!snap.exists) throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
        const cur = snap.data() || {};
        if (!cur.subscription) {
          throw Object.assign(new Error('Assign a subscription agreement before scheduling a downgrade.'), { statusCode: 400 });
        }
        updatedSub = {
          ...cur.subscription,
          pendingDowngrade: {
            targetTier,
            targetEdition,
            targetMonthlyPricePaise,
            targetMaxEmployees: typeof targetMaxEmployees === 'number' ? targetMaxEmployees : null,
            targetStorageBytes: typeof targetStorageBytes === 'number' ? targetStorageBytes : null,
            claimsEnabled: PLAN_EDITION_LABELS[targetEdition].claimsEnabled,
            scheduledBy: caller.superAdminId,
            scheduledAt: nowIso,
            effectiveAtRenewal: true,
          },
          updatedAt: nowIso,
        };
        tx.update(companyRef, { subscription: updatedSub, updatedAt: nowIso });
        appendAuditLogInTx(tx, db, {
          companyId: 'PLATFORM',
          actorEmployeeId: caller.superAdminId,
          actorRole: 'super_admin',
          action: 'SAAS_SUBSCRIPTION_DOWNGRADE_SCHEDULED',
          targetType: 'company',
          targetId: companyId,
          ipAddress: clientIp,
          after: updatedSub.pendingDowngrade,
        });
      });
      return sendJson(res, 200, { success: true, companyId, subscription: updatedSub });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, { error: err?.message || 'Unable to schedule downgrade.' });
    }
  }

  // Full assignment ('assign_existing' or 'onboarding')
  const planTier = String(body.planTier || body.packageTier || '').trim().toLowerCase() as PlanTier;
  const edition = String(body.edition || '').trim().toLowerCase() as PlanEdition;
  const billingCycle = (String(body.billingCycle || 'monthly').trim().toLowerCase() === 'annual'
    ? 'annual'
    : 'monthly') as BillingCycle;
  const rawEffDate = body.effectiveDate || body.periodStartDate;
  const effectiveDate =
    typeof rawEffDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawEffDate.trim())
      ? rawEffDate.trim()
      : todayIst;

  if (!VALID_PLAN_TIERS.includes(planTier)) {
    return sendJson(res, 400, { error: 'Valid planTier is required.' });
  }
  if (!VALID_PLAN_EDITIONS.includes(edition)) {
    return sendJson(res, 400, { error: 'Valid edition is required.' });
  }

  const planSnap = await db.doc(`companies/PLATFORM/subscription_plans/${makePlanTemplateId(planTier, edition)}`).get();
  const tpl = planSnap.exists ? planSnap.data() || {} : {};

  const contractedMonthlyPricePaise = Math.round(
    Number(body.contractedMonthlyPricePaise ?? body.monthlyPricePaise ?? tpl.monthlyPricePaise ?? 0)
  );
  if (!Number.isSafeInteger(contractedMonthlyPricePaise) || contractedMonthlyPricePaise <= 0) {
    return sendJson(res, 400, {
      error: 'contractedMonthlyPricePaise must be a positive integer (or configure the plan template monthly price first).',
    });
  }

  const rawEmpLimit =
    body.maxEmployeeLimit !== undefined && body.maxEmployeeLimit !== null && body.maxEmployeeLimit !== ''
      ? Math.round(Number(body.maxEmployeeLimit))
      : tpl.employeeLimit ?? PLAN_TIER_CATALOG[planTier].defaultMaxEmployees;
  const maxEmployeeLimit =
    typeof rawEmpLimit === 'number' && Number.isSafeInteger(rawEmpLimit) && rawEmpLimit > 0
      ? rawEmpLimit
      : null;

  const rawStorageInput = body.storageQuotaBytes ?? body.storageAllowanceBytes;
  const rawStorageLimit =
    rawStorageInput !== undefined && rawStorageInput !== null && rawStorageInput !== ''
      ? Math.round(Number(rawStorageInput))
      : tpl.storageAllowanceBytes ?? null;
  const storageQuotaBytes =
    typeof rawStorageLimit === 'number' && Number.isSafeInteger(rawStorageLimit) && rawStorageLimit > 0
      ? rawStorageLimit
      : null;

  const activeEmpCount = await countActiveSubscriptionEmployees(db, companyId);
  if (maxEmployeeLimit !== null && maxEmployeeLimit < activeEmpCount) {
    return sendJson(res, 400, {
      error: `Cannot set maxEmployeeLimit (${maxEmployeeLimit}) below current active counted employees (${activeEmpCount}).`,
    });
  }

  const claimsEnabled = PLAN_EDITION_LABELS[edition].claimsEnabled;
  const packageType = claimsEnabled ? 'HRMS + Claims' : 'HRMS Standard';
  const anchorDay = Number(effectiveDate.slice(8, 10));
  const monthsPerPeriod = billingCycle === 'annual' ? 12 : 1;
  const currentPeriodStart = effectiveDate;
  const currentPeriodEnd = addMonthsAnchored(effectiveDate, monthsPerPeriod, anchorDay);
  const issueInitialInvoice = mode === 'onboarding' || Boolean(body.issueInvoice);

  try {
    let createdInvoice: Record<string, any> | null = null;
    let savedSub: Record<string, any> = {};

    await db.runTransaction(async (tx) => {
      const [compSnap, supSnap] = await Promise.all([tx.get(companyRef), tx.get(supplierRef)]);
      if (!compSnap.exists) {
        throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
      }
      const compData = compSnap.data() || {};
      const mergedCustomerBilling =
        body.customerBillingDetails && typeof body.customerBillingDetails === 'object'
          ? { ...(compData.billingDetails || {}), ...body.customerBillingDetails }
          : compData.billingDetails;

      const subStatus: SubscriptionStatus =
        mode === 'onboarding' ? 'Pending Payment' : 'Active';

      if (issueInitialInvoice) {
        if (!supSnap.exists) {
          throw Object.assign(
            new Error('Supplier billing configuration is required before issuing invoices.'),
            { statusCode: 400 }
          );
        }
        const custCheck = normalizeCustomerBillingDetails(
          mergedCustomerBilling,
          String(compData.companyName || companyId)
        );
        if (!custCheck.ok) {
          throw Object.assign(new Error(custCheck.error), { statusCode: 400 });
        }
        const line = computeSubscriptionLineAmountsPaise(contractedMonthlyPricePaise, billingCycle);
        const dueDate = addCalendarDaysIso(todayIst, ONBOARDING_DUE_DAYS);

        createdInvoice = await createImmutableInvoiceInTx({
          tx,
          db,
          companyId,
          invoiceType: 'Initial',
          supplierConfig: supSnap.data() || {},
          customerBillingDetails: custCheck.details,
          planTier,
          edition,
          billingCycle,
          periodStart: currentPeriodStart,
          periodEnd: currentPeriodEnd,
          subtotalPaise: line.subtotalPaise,
          annualDiscountPaise: line.annualDiscountPaise,
          taxablePaise: line.taxablePaise,
          invoiceDate: todayIst,
          dueDate,
          actorId: caller.superAdminId,
          actorRole: 'super_admin',
          ipAddress: clientIp,
        });
      }

      savedSub = {
        planTier,
        edition,
        claimsEnabled,
        contractedMonthlyPricePaise,
        maxEmployeeLimit,
        storageQuotaBytes,
        billingCycle,
        effectiveDate,
        billingAnchorDay: anchorDay,
        currentPeriodStart,
        currentPeriodEnd,
        nextRenewalDate: currentPeriodEnd,
        status: subStatus,
        ...(createdInvoice ? { activeOnboardingInvoiceId: (createdInvoice as any).invoiceId } : {}),
        legacyPreserved: false,
        assignedBy: caller.superAdminId,
        assignedAt: nowIso,
        updatedAt: nowIso,
      };

      const companyUpdate: Record<string, any> = {
        subscription: savedSub,
        packageType,
        claimsEnabled,
        status: mode === 'onboarding' ? 'Pending Payment' : (compData.status === 'Suspended' ? 'Suspended' : 'Active'),
        updatedAt: nowIso,
        updatedBy: caller.superAdminId,
      };
      if (storageQuotaBytes !== null) {
        companyUpdate.storageQuotaBytes = storageQuotaBytes;
      }
      if (mergedCustomerBilling) {
        companyUpdate.billingDetails = mergedCustomerBilling;
      }

      tx.update(companyRef, companyUpdate);
      appendAuditLogInTx(tx, db, {
        companyId: 'PLATFORM',
        actorEmployeeId: caller.superAdminId,
        actorRole: 'super_admin',
        action: 'SAAS_SUBSCRIPTION_ASSIGNED',
        targetType: 'company',
        targetId: companyId,
        ipAddress: clientIp,
        before: compData.subscription || null,
        after: savedSub,
      });
    });

    if (createdInvoice) {
      const admins = await resolveCompanyAdminRecipients(db, companyId);
      const invNum = String((createdInvoice as any).invoiceNumber || (createdInvoice as any).invoiceId || '');
      const due = String((createdInvoice as any).dueDate || '');
      await dispatchNotificationSafely(
        {
          eventType: 'SUBSCRIPTION_INVOICE_ISSUED',
          companyId,
          category: 'billing',
          title: `Subscription Invoice Issued — ${invNum}`,
          message: `Invoice ${invNum} has been issued${due ? ` and is due on ${due}` : ''}. Open Billing to review and submit payment proof.`,
          entityType: 'invoice',
          entityId: String((createdInvoice as any).invoiceId || ''),
          actionUrl: '/settings?tab=billing',
          idempotencyKey: `invoice_issued:${companyId}:${String((createdInvoice as any).invoiceId || invNum)}`,
          priority: 'important',
        },
        admins,
        { db }
      );
    }

    return sendJson(res, 200, {
      success: true,
      companyId,
      subscription: savedSub,
      invoice: createdInvoice,
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to assign company subscription.',
    });
  }
}

export async function reissueOnboardingInvoice(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const companyId = normalizeCompanyCode(body.companyId || '');
  if (!COMPANY_ID_REGEX.test(companyId)) {
    return sendJson(res, 400, { error: 'Valid companyId is required.' });
  }

  const db = getAdminDb();
  const companyRef = db.doc(`companies/${companyId}`);
  const supplierRef = db.doc('companies/PLATFORM/billing_config/supplier');
  const todayIst = getIstTodayDateString();
  const nowIso = new Date().toISOString();
  const clientIp = getClientIp(req);

  try {
    let newInvoice: Record<string, any> = {};
    await db.runTransaction(async (tx) => {
      const [compSnap, supSnap] = await Promise.all([tx.get(companyRef), tx.get(supplierRef)]);
      if (!compSnap.exists) throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
      if (!supSnap.exists) throw Object.assign(new Error('Supplier billing configuration is required.'), { statusCode: 400 });

      const compData = compSnap.data() || {};
      const sub = compData.subscription;
      if (!sub || !['Pending Payment', 'Expired'].includes(sub.status)) {
        throw Object.assign(
          new Error('Onboarding invoice reissue is only allowed for Pending Payment or Expired onboarding companies.'),
          { statusCode: 400 }
        );
      }

      const prevInvId = sub.activeOnboardingInvoiceId;
      let prevInvRefToSupersede: FirebaseFirestore.DocumentReference | null = null;
      if (prevInvId) {
        const prevInvRef = db.doc(`companies/PLATFORM/invoices/${prevInvId}`);
        const prevInvSnap = await tx.get(prevInvRef);
        if (prevInvSnap.exists && prevInvSnap.data()?.status !== 'Paid') {
          prevInvRefToSupersede = prevInvRef;
        }
      }

      const custCheck = normalizeCustomerBillingDetails(
        compData.billingDetails,
        String(compData.companyName || companyId)
      );
      if (!custCheck.ok) throw Object.assign(new Error(custCheck.error), { statusCode: 400 });

      const line = computeSubscriptionLineAmountsPaise(sub.contractedMonthlyPricePaise, sub.billingCycle);
      const dueDate = addCalendarDaysIso(todayIst, ONBOARDING_DUE_DAYS);
      const periodEnd = addMonthsAnchored(
        todayIst,
        sub.billingCycle === 'annual' ? 12 : 1,
        Number(todayIst.slice(8, 10))
      );

      // All reads (including allocateInvoiceNumberInTx inside createImmutableInvoiceInTx) happen BEFORE writes
      newInvoice = await createImmutableInvoiceInTx({
        tx,
        db,
        companyId,
        invoiceType: 'Initial',
        supplierConfig: supSnap.data() || {},
        customerBillingDetails: custCheck.details,
        planTier: sub.planTier,
        edition: sub.edition,
        billingCycle: sub.billingCycle,
        periodStart: todayIst,
        periodEnd,
        subtotalPaise: line.subtotalPaise,
        annualDiscountPaise: line.annualDiscountPaise,
        taxablePaise: line.taxablePaise,
        invoiceDate: todayIst,
        dueDate,
        actorId: caller.superAdminId,
        actorRole: 'super_admin',
        ipAddress: clientIp,
        supersedesInvoiceId: prevInvId || null,
      });

      if (prevInvRefToSupersede) {
        tx.update(prevInvRefToSupersede, {
          status: 'Superseded',
          supersededByInvoiceId: newInvoice.invoiceId,
          supersededAt: nowIso,
          supersededBy: caller.superAdminId,
          updatedAt: nowIso,
        });
      }

      tx.update(companyRef, {
        status: 'Pending Payment',
        subscription: {
          ...sub,
          status: 'Pending Payment',
          activeOnboardingInvoiceId: newInvoice.invoiceId,
          updatedAt: nowIso,
        },
        updatedAt: nowIso,
      });
    });

    return sendJson(res, 200, { success: true, invoice: newInvoice });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to reissue onboarding invoice.',
    });
  }
}

export async function reviewOrRecordPayment(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const invoiceId = String(body.invoiceId || '').trim();
  const rawDecision = String(body.decision || 'approve').trim().toLowerCase(); // 'approve' | 'record_verified' | 'reject'
  const decision = rawDecision === 'record_verified' ? 'approve' : rawDecision;
  const remarks = String(body.remarks || body.rejectionReason || body.reason || body.notes || '').trim().slice(0, 500);

  if (!invoiceId) return sendJson(res, 400, { error: 'invoiceId is required.' });
  if (decision !== 'approve' && decision !== 'reject') {
    return sendJson(res, 400, { error: 'decision must be "approve", "record_verified", or "reject".' });
  }
  if (decision === 'reject' && remarks.length < 3) {
    return sendJson(res, 400, { error: 'A rejection reason (at least 3 characters) is required.' });
  }

  const db = getAdminDb();
  const invRef = db.doc(`companies/PLATFORM/invoices/${invoiceId}`);
  const todayIst = getIstTodayDateString();
  const nowIso = new Date().toISOString();
  const clientIp = getClientIp(req);

  try {
    let resultInvoice: Record<string, any> = {};
    let resultCompanyStatus = '';
    let resultCompanyId = '';
    let resultSubmissionCount = 0;

    await db.runTransaction(async (tx) => {
      const invSnap = await tx.get(invRef);
      if (!invSnap.exists) throw Object.assign(new Error('Invoice not found.'), { statusCode: 404 });
      const inv = invSnap.data() || {};

      if (inv.status === 'Paid') {
        throw Object.assign(new Error('Invoice is already paid.'), { statusCode: 409 });
      }
      if (inv.status === 'Superseded' || inv.status === 'Void') {
        throw Object.assign(new Error(`Cannot process payment for a ${inv.status} invoice.`), { statusCode: 400 });
      }

      const companyId = String(inv.companyId || '');
      const compRef = db.doc(`companies/${companyId}`);
      const compSnap = await tx.get(compRef);
      if (!compSnap.exists) throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
      const compData = compSnap.data() || {};
      const sub = compData.subscription || {};

      if (decision === 'reject') {
        const resubmitDueDate = addCalendarDaysIso(todayIst, REJECTION_RESUBMIT_DAYS);
        const submissions = Array.isArray(inv.paymentSubmissions) ? [...inv.paymentSubmissions] : [];
        if (submissions.length > 0) {
          submissions[submissions.length - 1] = {
            ...submissions[submissions.length - 1],
            status: 'Rejected',
            reviewedBy: caller.superAdminId,
            reviewedAt: nowIso,
            remarks,
          };
        }

        const nextInvStatus = todayIst > String(inv.dueDate || '') ? 'Overdue' : 'Issued';
        const paymentRejection = {
          rejectedAt: nowIso,
          rejectedBy: caller.superAdminId,
          reason: remarks,
          resubmitDeadline: resubmitDueDate,
        };
        tx.update(invRef, {
          status: nextInvStatus,
          paymentSubmissions: submissions,
          lastRejectionReason: remarks,
          lastRejectedAt: nowIso,
          resubmitDueDate,
          paymentRejection,
          updatedAt: nowIso,
        });

        const nextSubStatus: SubscriptionStatus =
          inv.invoiceType === 'Initial'
            ? 'Pending Payment'
            : todayIst > String(inv.dueDate || '')
            ? 'Past Due'
            : 'Active';
        tx.update(compRef, {
          subscription: { ...sub, status: nextSubStatus, updatedAt: nowIso },
          updatedAt: nowIso,
        });

        // Platform email dispatch record (in-app notification dispatched per-recipient post-commit)
        resultCompanyId = companyId;
        resultSubmissionCount = submissions.length;
        enqueueBillingEmailInTx(tx, db, {
          idempotencyKey: `payment_rejected_${companyId}_${invoiceId}_${submissions.length}`,
          companyId,
          invoiceId,
          invoiceNumber: inv.invoiceNumber,
          eventType: 'PAYMENT_PROOF_REJECTED',
          recipientEmail: String(compData.billingDetails?.billingContactEmail || ''),
          subject: `Payment Proof Rejected — ${inv.invoiceNumber}`,
          textBody: `Your payment proof was rejected: ${remarks}. Please resubmit valid payment proof or complete payment within 7 calendar days (by ${resubmitDueDate}).`,
          nowIso,
        });

        appendAuditLogInTx(tx, db, {
          companyId: 'PLATFORM',
          actorEmployeeId: caller.superAdminId,
          actorRole: 'super_admin',
          action: 'SAAS_PAYMENT_PROOF_REJECTED',
          targetType: 'invoice',
          targetId: invoiceId,
          ipAddress: clientIp,
          after: { companyId, invoiceNumber: inv.invoiceNumber, remarks, resubmitDueDate },
        });

        resultInvoice = { ...inv, status: nextInvStatus, lastRejectionReason: remarks, resubmitDueDate, paymentRejection };
        resultCompanyStatus = nextSubStatus;
        return;
      }

      // APPROVE / RECORD VERIFIED FULL PAYMENT
      const latestSub =
        Array.isArray(inv.paymentSubmissions) && inv.paymentSubmissions.length > 0
          ? inv.paymentSubmissions[inv.paymentSubmissions.length - 1]
          : null;

      const paidAmountPaise = Math.round(
        Number(body.paidAmountPaise ?? body.amountPaidPaise ?? latestSub?.paidAmountPaise ?? inv.totalPayablePaise)
      );
      if (paidAmountPaise !== Number(inv.totalPayablePaise)) {
        throw Object.assign(
          new Error(
            `Partial payments are not permitted. Full invoice amount (${inv.totalPayablePaise} paise) is required; received ${paidAmountPaise} paise.`
          ),
          { statusCode: 400, code: 'PARTIAL_PAYMENT_DISALLOWED' }
        );
      }

      const paymentMode = String(body.paymentMode || latestSub?.paymentMode || 'NEFT').trim() as PaymentMode;
      if (!VALID_PAYMENT_MODES.includes(paymentMode)) {
        throw Object.assign(new Error('Invalid paymentMode.'), { statusCode: 400 });
      }
      const referenceNumber = String(body.referenceNumber || body.transactionReference || latestSub?.referenceNumber || '').trim();
      if (!referenceNumber) {
        throw Object.assign(new Error('Payment referenceNumber (UTR / UPI Ref / Cheque No) is required.'), {
          statusCode: 400,
        });
      }

      const verifiedPayment = {
        paymentId: `pay_${crypto.randomUUID()}`,
        paidAmountPaise,
        paymentMode,
        referenceNumber,
        paymentDate: String(body.paymentDate || latestSub?.paymentDate || todayIst),
        verifiedBy: caller.superAdminId,
        verifiedAt: nowIso,
        remarks,
      };

      const submissions = Array.isArray(inv.paymentSubmissions) ? [...inv.paymentSubmissions] : [];
      if (submissions.length > 0 && submissions[submissions.length - 1].status === 'Pending') {
        submissions[submissions.length - 1] = {
          ...submissions[submissions.length - 1],
          status: 'Approved',
          reviewedBy: caller.superAdminId,
          reviewedAt: nowIso,
          remarks,
        };
      }

      tx.update(invRef, {
        status: 'Paid',
        paidAt: nowIso,
        verifiedPayment,
        paymentSubmissions: submissions,
        updatedAt: nowIso,
      });

      // Transition company subscription state cleanly
      let nextSub: Record<string, any> = { ...sub, updatedAt: nowIso };
      let nextClaimsEnabled = Boolean(compData.claimsEnabled);
      let nextPackageType = compData.packageType || 'HRMS Standard';
      let nextStorageQuota = compData.storageQuotaBytes;

      if (inv.invoiceType === 'Initial') {
        // Start billing period on activation date!
        const anchorDay = Number(todayIst.slice(8, 10));
        const months = sub.billingCycle === 'annual' ? 12 : 1;
        const periodEnd = addMonthsAnchored(todayIst, months, anchorDay);
        nextSub = {
          ...nextSub,
          status: 'Active',
          activatedAt: nowIso,
          billingAnchorDay: anchorDay,
          currentPeriodStart: todayIst,
          currentPeriodEnd: periodEnd,
          nextRenewalDate: periodEnd,
          manualActivationOverride: null,
        };
      } else if (inv.invoiceType === 'Renewal') {
        // Preserve original billingAnchorDay (never shift anchor on grace payment!)
        const anchorDay = Number(sub.billingAnchorDay || String(sub.currentPeriodStart || todayIst).slice(8, 10));
        const nextPeriodStart = String(inv.periodStart || sub.nextRenewalDate || todayIst);
        const months = sub.billingCycle === 'annual' ? 12 : 1;
        const nextPeriodEnd = addMonthsAnchored(nextPeriodStart, months, anchorDay);

        // Apply any scheduled price change or downgrade
        if (sub.scheduledPriceChange?.nextMonthlyPricePaise) {
          nextSub.contractedMonthlyPricePaise = sub.scheduledPriceChange.nextMonthlyPricePaise;
          nextSub.scheduledPriceChange = null;
        }
        if (sub.pendingDowngrade) {
          nextSub.planTier = sub.pendingDowngrade.targetTier;
          nextSub.edition = sub.pendingDowngrade.targetEdition;
          nextSub.claimsEnabled = Boolean(sub.pendingDowngrade.claimsEnabled);
          nextSub.contractedMonthlyPricePaise = sub.pendingDowngrade.targetMonthlyPricePaise;
          nextSub.maxEmployeeLimit = sub.pendingDowngrade.targetMaxEmployees;
          nextSub.storageQuotaBytes = sub.pendingDowngrade.targetStorageBytes;
          nextClaimsEnabled = Boolean(sub.pendingDowngrade.claimsEnabled);
          nextPackageType = nextClaimsEnabled ? 'HRMS + Claims' : 'HRMS Standard';
          if (sub.pendingDowngrade.targetStorageBytes) {
            nextStorageQuota = sub.pendingDowngrade.targetStorageBytes;
          }
          nextSub.pendingDowngrade = null;
        }

        nextSub = {
          ...nextSub,
          status: 'Active',
          currentPeriodStart: nextPeriodStart,
          currentPeriodEnd: nextPeriodEnd,
          nextRenewalDate: nextPeriodEnd,
          manualActivationOverride: null,
        };
      } else if (inv.invoiceType === 'Upgrade' && inv.upgradeTarget) {
        const upg = inv.upgradeTarget;
        nextClaimsEnabled = Boolean(upg.claimsEnabled);
        nextPackageType = nextClaimsEnabled ? 'HRMS + Claims' : 'HRMS Standard';
        if (typeof upg.targetStorageBytes === 'number' && upg.targetStorageBytes > 0) {
          nextStorageQuota = upg.targetStorageBytes;
        }
        // Preserve original renewal date!
        nextSub = {
          ...nextSub,
          status: 'Active',
          planTier: upg.targetTier,
          edition: upg.targetEdition,
          claimsEnabled: nextClaimsEnabled,
          contractedMonthlyPricePaise: upg.targetMonthlyPricePaise,
          maxEmployeeLimit: upg.targetMaxEmployees ?? nextSub.maxEmployeeLimit,
          storageQuotaBytes: upg.targetStorageBytes ?? nextSub.storageQuotaBytes,
        };
      }

      // Auto-reactivate ONLY if no separate independent non-billing suspension reason remains
      const hasIndependentSuspension =
        compData.status === 'Suspended' &&
        (Boolean(compData.nonBillingSuspended) ||
          (compData.suspensionType !== 'billing_nonpayment' && Boolean(compData.suspensionReason)));

      const nextCompanyTopStatus = hasIndependentSuspension ? 'Suspended' : 'Active';
      const compUpdate: Record<string, any> = {
        subscription: nextSub,
        claimsEnabled: nextClaimsEnabled,
        packageType: nextPackageType,
        status: nextCompanyTopStatus,
        updatedAt: nowIso,
      };
      if (nextStorageQuota !== undefined) {
        compUpdate.storageQuotaBytes = nextStorageQuota;
      }
      if (!hasIndependentSuspension && compData.status === 'Suspended') {
        compUpdate.suspensionReason = FieldValue.delete();
        compUpdate.suspensionType = FieldValue.delete();
        compUpdate.reactivatedAt = nowIso;
      }
      tx.update(compRef, compUpdate);

      appendAuditLogInTx(tx, db, {
        companyId: 'PLATFORM',
        actorEmployeeId: caller.superAdminId,
        actorRole: 'super_admin',
        action: 'SAAS_PAYMENT_VERIFIED',
        targetType: 'invoice',
        targetId: invoiceId,
        ipAddress: clientIp,
        after: {
          companyId,
          invoiceNumber: inv.invoiceNumber,
          paidAmountPaise,
          paymentMode,
          referenceNumber,
          nextCompanyTopStatus,
        },
      });

      resultInvoice = { ...inv, status: 'Paid', verifiedPayment };
      resultCompanyStatus = nextCompanyTopStatus;
      resultCompanyId = companyId;
    });

    if (resultCompanyId) {
      const admins = await resolveCompanyAdminRecipients(db, resultCompanyId);
      const invNum = String(resultInvoice.invoiceNumber || invoiceId);
      if (decision === 'reject') {
        const dueBy = String(resultInvoice.resubmitDueDate || '');
        await dispatchNotificationSafely(
          {
            eventType: 'PAYMENT_PROOF_REJECTED',
            companyId: resultCompanyId,
            category: 'billing',
            title: `Payment Proof Rejected — ${invNum}`,
            message: `Your payment proof for invoice ${invNum} was rejected. Please resubmit valid proof${dueBy ? ` by ${dueBy}` : ''}.`,
            entityType: 'invoice',
            entityId: invoiceId,
            actionUrl: '/settings?tab=billing',
            idempotencyKey: `payment_rejected:${resultCompanyId}:${invoiceId}:${resultSubmissionCount}`,
            priority: 'important',
          },
          admins,
          { db }
        );
      } else {
        await dispatchNotificationSafely(
          {
            eventType: 'PAYMENT_VERIFIED',
            companyId: resultCompanyId,
            category: 'billing',
            title: `Payment Verified — ${invNum}`,
            message: `Payment for invoice ${invNum} has been verified and your subscription is updated.`,
            entityType: 'invoice',
            entityId: invoiceId,
            actionUrl: '/settings?tab=billing',
            idempotencyKey: `payment_verified:${resultCompanyId}:${invoiceId}`,
          },
          admins,
          { db }
        );
      }
    }

    return sendJson(res, 200, {
      success: true,
      invoice: resultInvoice,
      companyStatus: resultCompanyStatus,
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to process payment verification.',
    });
  }
}

export async function cancelCompanySubscription(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const companyId = normalizeCompanyCode(body.companyId || '');
  const reason = String(body.reason || '').trim().slice(0, 400);

  if (!COMPANY_ID_REGEX.test(companyId)) return sendJson(res, 400, { error: 'Invalid companyId.' });
  if (reason.length < 3) return sendJson(res, 400, { error: 'A cancellation reason is required.' });

  const db = getAdminDb();
  const compRef = db.doc(`companies/${companyId}`);
  const nowIso = new Date().toISOString();
  const clientIp = getClientIp(req);

  try {
    let nextSub: Record<string, any> = {};
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(compRef);
      if (!snap.exists) throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
      const data = snap.data() || {};
      const sub = data.subscription;
      if (!sub) throw Object.assign(new Error('Company does not have an assigned subscription.'), { statusCode: 400 });

      nextSub = {
        ...sub,
        status: 'Cancelled',
        cancellation: {
          reason,
          cancelledBy: caller.superAdminId,
          cancelledAt: nowIso,
          accessUntil: sub.currentPeriodEnd || getIstTodayDateString(),
        },
        updatedAt: nowIso,
      };
      // Access continues until end of paid period; data preserved
      tx.update(compRef, { subscription: nextSub, updatedAt: nowIso });
      appendAuditLogInTx(tx, db, {
        companyId: 'PLATFORM',
        actorEmployeeId: caller.superAdminId,
        actorRole: 'super_admin',
        action: 'SAAS_SUBSCRIPTION_CANCELLED',
        targetType: 'company',
        targetId: companyId,
        ipAddress: clientIp,
        after: nextSub.cancellation,
      });
    });

    const [cancelAdmins, cancelSuperAdmins] = await Promise.all([
      resolveCompanyAdminRecipients(db, companyId),
      resolveSuperAdminRecipients(db),
    ]);
    const accessUntil = String((nextSub as any)?.cancellation?.accessUntil || '');
    await Promise.all([
      dispatchNotificationSafely(
        {
          eventType: 'SUBSCRIPTION_CANCELLED',
          companyId,
          category: 'billing',
          title: 'Subscription Cancellation Scheduled',
          message: `Your subscription has been cancelled${accessUntil ? `. Access continues until ${accessUntil}` : ''}.`,
          entityType: 'company',
          entityId: companyId,
          actionUrl: '/settings?tab=billing',
          idempotencyKey: `sub_cancelled_admin:${companyId}:${accessUntil}`,
          priority: 'important',
        },
        cancelAdmins,
        { db }
      ),
      dispatchNotificationSafely(
        {
          eventType: 'SAAS_SUBSCRIPTION_CANCELLED',
          companyId: 'PLATFORM',
          scope: 'platform',
          category: 'billing',
          title: 'Company Subscription Cancelled',
          message: `Subscription for company ${companyId} has been cancelled${accessUntil ? ` (access until ${accessUntil})` : ''}.`,
          entityType: 'company',
          entityId: companyId,
          actionUrl: '/super-admin-dashboard?tab=billing',
          idempotencyKey: `sub_cancelled_sa:${companyId}:${accessUntil}`,
        },
        cancelSuperAdmins,
        { db, excludeUid: caller.uid }
      ),
    ]);

    return sendJson(res, 200, { success: true, companyId, subscription: nextSub });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, { error: err?.message || 'Unable to cancel subscription.' });
  }
}

export async function grantManualActivationOverride(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const companyId = normalizeCompanyCode(body.companyId || '');
  const reason = String(body.reason || '').trim().slice(0, 400);
  const durationDays = Math.round(Number(body.durationDays ?? body.days));

  if (!COMPANY_ID_REGEX.test(companyId)) return sendJson(res, 400, { error: 'Invalid companyId.' });
  if (reason.length < 3) return sendJson(res, 400, { error: 'A manual activation reason is required.' });
  if (!Number.isSafeInteger(durationDays) || durationDays < 1 || durationDays > MAX_MANUAL_OVERRIDE_DAYS) {
    return sendJson(res, 400, {
      error: `durationDays must be between 1 and ${MAX_MANUAL_OVERRIDE_DAYS} calendar days.`,
    });
  }

  const db = getAdminDb();
  const compRef = db.doc(`companies/${companyId}`);
  const nowMs = Date.now();
  const startedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + durationDays * 24 * 60 * 60 * 1000).toISOString();
  const clientIp = getClientIp(req);

  try {
    let overrideObj: Record<string, any> = {};
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(compRef);
      if (!snap.exists) throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
      const data = snap.data() || {};
      const sub = data.subscription || {};

      overrideObj = {
        active: true,
        reason,
        durationDays,
        startedAt,
        expiresAt,
        grantedBy: caller.superAdminId,
        notified24hBefore: false,
      };

      // Never mark any invoice paid or clear outstanding balance!
      tx.update(compRef, {
        status: 'Active',
        subscription: {
          ...sub,
          status: sub.status === 'Suspended' || sub.status === 'Expired' ? 'Active' : (sub.status || 'Active'),
          manualActivationOverride: overrideObj,
          updatedAt: startedAt,
        },
        updatedAt: startedAt,
      });

      appendAuditLogInTx(tx, db, {
        companyId: 'PLATFORM',
        actorEmployeeId: caller.superAdminId,
        actorRole: 'super_admin',
        action: 'SAAS_MANUAL_ACTIVATION_GRANTED',
        targetType: 'company',
        targetId: companyId,
        ipAddress: clientIp,
        after: overrideObj,
      });
    });

    return sendJson(res, 200, { success: true, companyId, manualActivationOverride: overrideObj });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to grant manual activation override.',
    });
  }
}

export async function listSaasInvoices(
  req: VercelRequest,
  res: VercelResponse,
  _caller: SuperAdminCaller
): Promise<void> {
  const db = getAdminDb();
  const q = (req.query || {}) as Record<string, any>;
  const filterCompany = normalizeCompanyCode(String(q.companyId || ''));
  const filterStatus = String(q.status || '').trim();
  const search = String(q.search || '').trim().toUpperCase();

  const snap = await db.collection('companies/PLATFORM/invoices').limit(300).get();
  let invoices = snap.docs
    .map((d) => ({ id: d.id, ...(d.data() || {}) }))
    .sort((a: any, b: any) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

  if (filterCompany) {
    invoices = invoices.filter((i: any) => i.companyId === filterCompany);
  }
  if (filterStatus && filterStatus !== 'All') {
    invoices = invoices.filter((i: any) => String(i.status || '') === filterStatus);
  }
  if (search) {
    invoices = invoices.filter(
      (i: any) =>
        String(i.invoiceNumber || '').toUpperCase().includes(search) ||
        String(i.companyId || '').toUpperCase().includes(search) ||
        String(i.customerSnapshot?.legalCompanyName || '').toUpperCase().includes(search)
    );
  }

  return sendJson(res, 200, { success: true, invoices });
}

export async function getSaasBillingDashboard(
  _req: VercelRequest,
  res: VercelResponse,
  _caller: SuperAdminCaller
): Promise<void> {
  const db = getAdminDb();
  const [compSnap, invSnap] = await Promise.all([
    db.collection('companies').limit(500).get(),
    db.collection('companies/PLATFORM/invoices').limit(500).get(),
  ]);

  let totalCompanies = 0;
  let activeSubscriptions = 0;
  let pendingPaymentCompanies = 0;
  let suspendedCompanies = 0;
  let monthlyRecurringContractedPaise = 0;
  let annualSubscriptionContractedValuePaise = 0;

  for (const d of compSnap.docs) {
    if (d.id === 'PLATFORM' || d.id === 'SUPERADMIN') continue;
    totalCompanies += 1;
    const data = d.data() || {};
    const sub = data.subscription;
    if (data.status === 'Suspended' || sub?.status === 'Suspended') {
      suspendedCompanies += 1;
    } else if (data.status === 'Pending Payment' || sub?.status === 'Pending Payment') {
      pendingPaymentCompanies += 1;
    }
    if (sub && sub.status === 'Active') {
      activeSubscriptions += 1;
      const monthly = Math.max(0, Math.round(Number(sub.contractedMonthlyPricePaise || 0)));
      monthlyRecurringContractedPaise += monthly;
      if (sub.billingCycle === 'annual') {
        annualSubscriptionContractedValuePaise += computeSubscriptionLineAmountsPaise(monthly, 'annual').taxablePaise;
      } else {
        annualSubscriptionContractedValuePaise += monthly * 12;
      }
    }
  }

  let collectedCashPaise = 0;
  let outstandingInvoicesCount = 0;
  let outstandingAmountPaise = 0;
  let pendingVerificationCount = 0;
  let pendingVerificationPaise = 0;
  let expiredCompanies = 0;
  let pastDueCompanies = 0;
  let cancelledCompanies = 0;

  for (const d of compSnap.docs) {
    if (d.id === 'PLATFORM' || d.id === 'SUPERADMIN') continue;
    const data = d.data() || {};
    const sub = data.subscription;
    if (data.status === 'Expired' || sub?.status === 'Expired') expiredCompanies += 1;
    if (data.status === 'Past Due' || sub?.status === 'Past Due') pastDueCompanies += 1;
    if (sub?.status === 'Cancelled') cancelledCompanies += 1;
  }

  for (const d of invSnap.docs) {
    const inv = d.data() || {};
    const total = Math.max(0, Math.round(Number(inv.totalPayablePaise || 0)));
    if (inv.status === 'Paid') {
      collectedCashPaise += Math.max(0, Math.round(Number(inv.verifiedPayment?.paidAmountPaise ?? total)));
    } else if (inv.status === 'Payment Verification Pending') {
      pendingVerificationCount += 1;
      pendingVerificationPaise += total;
      outstandingInvoicesCount += 1;
      outstandingAmountPaise += total;
    } else if (inv.status === 'Issued' || inv.status === 'Overdue' || inv.status === 'Past Due') {
      outstandingInvoicesCount += 1;
      outstandingAmountPaise += total;
    }
  }

  const summary = {
    totalCompanies,
    activeSubscriptions,
    pendingPaymentCompanies,
    suspendedCompanies,
    expiredCompanies,
    pastDueCompanies,
    cancelledCompanies,
    contractedMrrPaise: monthlyRecurringContractedPaise,
    contractedAnnualValuePaise: annualSubscriptionContractedValuePaise,
    collectedCashTotalPaise: collectedCashPaise,
    outstandingInvoicesCount,
    outstandingInvoicesPaise: outstandingAmountPaise,
    pendingPaymentVerificationCount: pendingVerificationCount,
    pendingPaymentVerificationPaise: pendingVerificationPaise,
  };

  return sendJson(res, 200, {
    success: true,
    summary,
    metrics: {
      totalCompanies,
      activeSubscriptions,
      pendingPaymentCompanies,
      suspendedCompanies,
      monthlyRecurringContractedPaise,
      annualSubscriptionContractedValuePaise,
      collectedCashPaise,
      outstandingInvoicesCount,
      outstandingAmountPaise,
      pendingVerificationCount,
    },
  });
}

function inferProofMimeType(storagePath: string): string {
  const lower = storagePath.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

export async function getSaasPaymentProof(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const q = (req.query || {}) as Record<string, any>;
  const invoiceId = String(q.invoiceId || '').trim();
  const submissionId = String(q.submissionId || '').trim();
  if (!invoiceId) {
    return sendJson(res, 400, { error: 'invoiceId is required.' });
  }

  const db = getAdminDb();
  const invSnap = await db.doc(`companies/PLATFORM/invoices/${invoiceId}`).get();
  if (!invSnap.exists) {
    return sendJson(res, 404, { error: 'Invoice not found.' });
  }

  const inv = invSnap.data() || {};
  const companyId = String(inv.companyId || '');
  const submissions: Array<Record<string, any>> = Array.isArray(inv.paymentSubmissions)
    ? inv.paymentSubmissions
    : [];

  let targetSub: Record<string, any> | null = null;
  if (submissionId) {
    targetSub = submissions.find((s) => String(s.submissionId || '') === submissionId) || null;
  } else {
    for (let i = submissions.length - 1; i >= 0; i -= 1) {
      if (submissions[i]?.proofStoragePath) {
        targetSub = submissions[i];
        break;
      }
    }
  }

  if (!targetSub || !targetSub.proofStoragePath) {
    return sendJson(res, 404, { error: 'No payment proof attachment found for this invoice.' });
  }

  const proofStoragePath = String(targetSub.proofStoragePath);
  const expectedPrefix = `platform-billing/${companyId}/proofs/${invoiceId}/`;
  if (!proofStoragePath.startsWith(expectedPrefix) || proofStoragePath.includes('..')) {
    return sendJson(res, 403, { error: 'Invalid payment proof storage path.' });
  }

  try {
    const file = getAdminStorageBucket().file(proofStoragePath);
    const [exists] = await file.exists();
    if (!exists) {
      return sendJson(res, 404, { error: 'Payment proof file no longer exists in Storage.' });
    }
    const [buf] = await file.download();
    const contentType = inferProofMimeType(proofStoragePath);
    const fileName = String(targetSub.proofFileName || proofStoragePath.split('/').pop() || 'payment_proof');

    await writeCompanyAuditLog({
      companyId: 'PLATFORM',
      actorEmployeeId: caller.superAdminId,
      actorRole: 'super_admin',
      action: 'SAAS_PAYMENT_PROOF_VIEWED',
      targetType: 'invoice',
      targetId: invoiceId,
      ipAddress: getClientIp(req),
      after: { companyId, invoiceNumber: inv.invoiceNumber, proofStoragePath },
    });

    return sendJson(res, 200, {
      success: true,
      invoiceId,
      companyId,
      fileName,
      contentType,
      sizeBytes: buf.length,
      dataBase64: buf.toString('base64'),
    });
  } catch (err: any) {
    return sendJson(res, 500, { error: err?.message || 'Unable to load payment proof.' });
  }
}
