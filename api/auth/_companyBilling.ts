import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  dispatchNotificationSafely,
  resolveCompanyAdminRecipients,
  resolveSuperAdminRecipients,
} from '../_lib/notificationService';
import {
  appendAuditLogInTx,
  getAdminAuth,
  getAdminDb,
  getAdminStorageBucket,
  getClientIp,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import {
  addCalendarDaysIso,
  computeEmployeeUsage,
  computeSubscriptionLineAmountsPaise,
  computeUpgradeProrationPaise,
  countActiveSubscriptionEmployees,
  diffCalendarDaysIso,
  getIstTodayDateString,
  makePlanTemplateId,
  ONBOARDING_DUE_DAYS,
  PaymentMode,
  PLAN_EDITION_LABELS,
  PLAN_TIER_CATALOG,
  PlanEdition,
  PlanTier,
  VALID_PAYMENT_MODES,
  VALID_PLAN_EDITIONS,
  VALID_PLAN_TIERS,
} from '../_lib/billingEngine.js';
import { createImmutableInvoiceInTx, normalizeCustomerBillingDetails } from '../saas/_billing.js';
import { buildCompanyStorageSummary } from '../saas/_storage.js';

const MAX_PROOF_BYTES = 5 * 1024 * 1024;

function detectProofFormat(buf: Buffer): { contentType: string; ext: string } | null {
  if (!buf || buf.length < 4) return null;
  // PDF: %PDF
  if (buf.subarray(0, 4).toString('ascii') === '%PDF') {
    return { contentType: 'application/pdf', ext: 'pdf' };
  }
  // PNG
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return { contentType: 'image/png', ext: 'png' };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { contentType: 'image/jpeg', ext: 'jpg' };
  }
  // WebP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { contentType: 'image/webp', ext: 'webp' };
  }
  return null;
}

/**
 * Verifies a Company Admin caller for the Billing & Payment Portal.
 * Unlike operational APIs, allows access during Pending Payment, Expired, Past Due,
 * or billing_nonpayment Suspended states so the Company Admin can settle invoices.
 */
async function requireCompanyAdminForBilling(req: VercelRequest): Promise<{
  uid: string;
  companyId: string;
  employeeId: string;
  role: 'admin';
  companyData: Record<string, any>;
}> {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    throw Object.assign(new Error('Authentication required.'), { statusCode: 401 });
  }
  const idToken = authHeader.slice('Bearer '.length).trim();
  const auth = getAdminAuth();
  const db = getAdminDb();

  let decoded: any;
  try {
    decoded = await auth.verifyIdToken(idToken, true);
  } catch {
    throw Object.assign(new Error('Session expired or revoked. Please sign in again.'), { statusCode: 401 });
  }

  const companyId = typeof decoded.companyId === 'string' ? decoded.companyId.trim() : '';
  const employeeId = typeof decoded.employeeId === 'string' ? decoded.employeeId.trim() : '';
  const role = decoded.role;

  if (!companyId || !employeeId || role !== 'admin') {
    throw Object.assign(new Error('Forbidden: Company Admin access required for billing.'), { statusCode: 403 });
  }

  const [compSnap, empSnap] = await Promise.all([
    db.doc(`companies/${companyId}`).get(),
    db.doc(`companies/${companyId}/employees/${employeeId}`).get(),
  ]);
  if (!compSnap.exists || !empSnap.exists) {
    throw Object.assign(new Error('Company or Admin profile not found.'), { statusCode: 403 });
  }
  const compData = compSnap.data() || {};
  if (compData.status === 'Suspended' && compData.suspensionReason !== 'billing_nonpayment') {
    throw Object.assign(
      new Error('Company account is administratively suspended. Contact platform support.'),
      { statusCode: 403 }
    );
  }
  const empData = empSnap.data() || {};
  if (empData.status === 'Inactive' || empData.authUid !== decoded.uid) {
    throw Object.assign(new Error('Account is inactive or credential mismatch.'), { statusCode: 403 });
  }
  if (typeof empData.authVersion === 'number' && decoded.authVersion !== empData.authVersion) {
    throw Object.assign(new Error('Session invalidated due to credential change.'), { statusCode: 401 });
  }

  return {
    uid: decoded.uid,
    companyId,
    employeeId,
    role: 'admin',
    companyData: compSnap.data() || {},
  };
}

export default async function handleCompanyBilling(req: VercelRequest, res: VercelResponse) {
  let caller;
  try {
    caller = await requireCompanyAdminForBilling(req);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden: Company Admin billing access required.',
    });
  }

  const op = String((req.query as any)?.op || (req.body as any)?.op || '').trim().toLowerCase();
  const body = (req.body || {}) as Record<string, any>;
  const db = getAdminDb();

  if (body.companyId && String(body.companyId).trim().toUpperCase() !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company billing access denied.' });
  }

  if (op === 'billing-overview') {
    if (req.method !== 'GET' && req.method !== 'POST') {
      return sendJson(res, 405, { error: 'Method not allowed.' });
    }
    const [activeEmpCount, invSnap, plansSnap] = await Promise.all([
      countActiveSubscriptionEmployees(db, caller.companyId),
      db.collection('companies/PLATFORM/invoices').where('companyId', '==', caller.companyId).limit(100).get(),
      db.collection('companies/PLATFORM/subscription_plans').get(),
    ]);

    const sub = caller.companyData.subscription || null;
    const employeeUsage = computeEmployeeUsage(activeEmpCount, sub?.maxEmployeeLimit ?? null);
    const storageSummary = buildCompanyStorageSummary(caller.companyData);
    const invoices = invSnap.docs
      .map((d) => ({ id: d.id, ...(d.data() || {}) }))
      .sort((a: any, b: any) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

    const availablePlans = plansSnap.docs
      .map((d) => d.data() || {})
      .filter((p) => p.isActive !== false && typeof p.monthlyPricePaise === 'number' && p.monthlyPricePaise > 0)
      .map((p) => ({
        planId: p.planId,
        tier: p.tier,
        tierLabel: PLAN_TIER_CATALOG[p.tier as PlanTier]?.label || p.tier,
        edition: p.edition,
        editionLabel: PLAN_EDITION_LABELS[p.edition as PlanEdition]?.label || p.edition,
        monthlyPricePaise: p.monthlyPricePaise,
        employeeLimit: p.employeeLimit ?? null,
        storageAllowanceBytes: p.storageAllowanceBytes ?? null,
        claimsEnabled: Boolean(p.claimsEnabled),
      }));

    const companyStatus = String(caller.companyData.status || 'Active');
    const restrictedBillingOnly =
      companyStatus === 'Pending Payment' ||
      companyStatus === 'Expired' ||
      sub?.status === 'Pending Payment' ||
      sub?.status === 'Expired';

    const supSnap = await db.doc('companies/PLATFORM/billing_config/supplier').get();
    const supData = supSnap.exists ? supSnap.data() || {} : null;

    return sendJson(res, 200, {
      success: true,
      companyId: caller.companyId,
      companyName: caller.companyData.companyName || caller.companyId,
      companyStatus,
      restrictedBillingOnly,
      subscription: sub,
      billingDetails: caller.companyData.billingDetails || null,
      employeeUsage,
      storage: {
        usedBytes: storageSummary.storageUsedBytes,
        quotaBytes: storageSummary.storageQuotaBytes,
      },
      storageSummary,
      supplierSummary: supData
        ? {
            legalName: supData.legalBusinessName || supData.legalName || 'AtomSI',
            brandName: supData.invoiceBranding || supData.brandName || 'AtomSI',
            bankDetails: supData.bankDetails || '',
            upiId: supData.upiId || '',
            email: supData.contactEmail || supData.email || '',
            phone: supData.contactPhone || supData.phone || '',
            gstEnabled: Boolean(supData.gstEnabled),
            gstRatePercent: supData.gstRatePercent ?? null,
          }
        : null,
      invoices,
      availablePlans,
    });
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  if (op === 'billing-update-details') {
    const normalizedBody = {
      ...body,
      legalCompanyName: body.legalCompanyName || body.legalName,
      billingAddress: body.billingAddress || body.address,
      billingContactEmail: body.billingContactEmail || body.billingEmail,
    };
    const check = normalizeCustomerBillingDetails(normalizedBody, String(caller.companyData.companyName || caller.companyId));
    if (!check.ok) {
      return sendJson(res, 400, { error: check.error });
    }
    const compRef = db.doc(`companies/${caller.companyId}`);
    const nowIso = new Date().toISOString();
    const clientIp = getClientIp(req);

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(compRef);
      tx.update(compRef, {
        billingDetails: check.details,
        updatedAt: nowIso,
      });
      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: 'admin',
        action: 'COMPANY_BILLING_DETAILS_UPDATED',
        targetType: 'company',
        targetId: caller.companyId,
        ipAddress: clientIp,
        before: snap.data()?.billingDetails || null,
        after: check.details,
      });
    });

    return sendJson(res, 200, { success: true, billingDetails: check.details });
  }

  if (op === 'billing-submit-payment') {
    const invoiceId = String(body.invoiceId || '').trim();
    const paymentMode = String(body.paymentMode || '').trim() as PaymentMode;
    const referenceNumber = String(body.referenceNumber || body.transactionReference || '').trim().slice(0, 120);
    const paidAmountPaise = Math.round(Number(body.paidAmountPaise ?? body.amountPaidPaise));
    const todayIst = getIstTodayDateString();
    const paymentDate =
      typeof body.paymentDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.paymentDate.trim())
        ? body.paymentDate.trim()
        : todayIst;

    if (!invoiceId || !referenceNumber) {
      return sendJson(res, 400, { error: 'invoiceId and referenceNumber are required.' });
    }
    if (!VALID_PAYMENT_MODES.includes(paymentMode)) {
      return sendJson(res, 400, { error: 'Invalid paymentMode. Allowed: NEFT, IMPS, RTGS, UPI, Cheque.' });
    }
    if (!Number.isSafeInteger(paidAmountPaise) || paidAmountPaise <= 0) {
      return sendJson(res, 400, { error: 'paidAmountPaise must be a positive integer.' });
    }

    const invRef = db.doc(`companies/PLATFORM/invoices/${invoiceId}`);
    const preSnap = await invRef.get();
    if (!preSnap.exists) return sendJson(res, 404, { error: 'Invoice not found.' });
    const preInv = preSnap.data() || {};
    if (preInv.companyId !== caller.companyId) {
      return sendJson(res, 403, { error: 'Forbidden: invoice belongs to another company.' });
    }
    if (preInv.status === 'Paid' || preInv.status === 'Superseded' || preInv.status === 'Void') {
      return sendJson(res, 400, { error: `Cannot submit payment for a ${preInv.status} invoice.` });
    }
    if (paidAmountPaise !== Number(preInv.totalPayablePaise)) {
      return sendJson(res, 400, {
        error: `Partial payments are not permitted. Full invoice amount (${preInv.totalPayablePaise} paise) is required.`,
      });
    }

    // Optional payment proof upload to platform-billing/ (does NOT consume company storage quota!)
    let proofStoragePath: string | null = null;
    let proofFileName: string | null = null;
    const proofInput = body.proofFile || body.proof;
    if (proofInput && typeof proofInput === 'object' && proofInput.dataBase64) {
      const rawB64 = String(proofInput.dataBase64).replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
      const buf = Buffer.from(rawB64, 'base64');
      if (buf.length === 0 || buf.length > MAX_PROOF_BYTES) {
        return sendJson(res, 400, { error: 'Payment proof file must be between 1 byte and 5 MB.' });
      }
      const fmt = detectProofFormat(buf);
      if (!fmt) {
        return sendJson(res, 400, { error: 'Invalid payment proof format. Allowed: PNG, JPG, WebP, or PDF.' });
      }
      const proofId = `proof_${crypto.randomUUID()}`;
      proofStoragePath = `platform-billing/${caller.companyId}/proofs/${invoiceId}/${proofId}.${fmt.ext}`;
      proofFileName = String(proofInput.fileName || `${proofId}.${fmt.ext}`).slice(0, 120);
      await getAdminStorageBucket().file(proofStoragePath).save(buf, {
        resumable: false,
        metadata: { contentType: fmt.contentType },
      });
    }

    const nowIso = new Date().toISOString();
    const clientIp = getClientIp(req);
    const submission = {
      submissionId: `psub_${crypto.randomUUID()}`,
      submittedBy: caller.employeeId,
      submittedAt: nowIso,
      submittedIstDate: todayIst,
      paymentMode,
      referenceNumber,
      paidAmountPaise,
      paymentDate,
      proofStoragePath,
      proofFileName,
      status: 'Pending',
    };

    try {
      await db.runTransaction(async (tx) => {
        const compRef = db.doc(`companies/${caller.companyId}`);
        const [invSnap, compSnap] = await Promise.all([tx.get(invRef), tx.get(compRef)]);
        const inv = invSnap.data() || {};
        if (inv.status === 'Paid' || inv.status === 'Superseded' || inv.status === 'Void') {
          throw Object.assign(new Error(`Invoice is already ${inv.status}.`), { statusCode: 400 });
        }
        const prevSubs = Array.isArray(inv.paymentSubmissions) ? inv.paymentSubmissions : [];
        tx.update(invRef, {
          status: 'Payment Verification Pending',
          paymentSubmissions: [...prevSubs, submission],
          updatedAt: nowIso,
        });

        const sub = compSnap.data()?.subscription;
        if (sub && sub.status !== 'Active') {
          // For onboarding Pending Payment, keep company top-level status Pending Payment so HRMS stays locked
          tx.update(compRef, {
            subscription: {
              ...sub,
              status: inv.invoiceType === 'Initial' ? 'Payment Verification Pending' : sub.status,
              updatedAt: nowIso,
            },
            updatedAt: nowIso,
          });
        }

        appendAuditLogInTx(tx, db, {
          companyId: caller.companyId,
          actorEmployeeId: caller.employeeId,
          actorRole: 'admin',
          action: 'COMPANY_PAYMENT_PROOF_SUBMITTED',
          targetType: 'invoice',
          targetId: invoiceId,
          ipAddress: clientIp,
          after: {
            invoiceNumber: inv.invoiceNumber,
            paymentMode,
            referenceNumber,
            paidAmountPaise,
            hasProof: Boolean(proofStoragePath),
          },
        });
      });

      const invNum = String(preInv.invoiceNumber || invoiceId);
      const [superAdmins, companyAdmins] = await Promise.all([
        resolveSuperAdminRecipients(db),
        resolveCompanyAdminRecipients(db, caller.companyId),
      ]);
      await Promise.all([
        dispatchNotificationSafely(
          {
            eventType: 'PAYMENT_VERIFICATION_REQUIRED',
            companyId: 'PLATFORM',
            scope: 'platform',
            category: 'billing',
            title: `Payment Verification Required — ${invNum}`,
            message: `${String(preInv.companyName || caller.companyId)} submitted payment proof for invoice ${invNum}.`,
            entityType: 'invoice',
            entityId: invoiceId,
            actionUrl: '/super-admin-dashboard?tab=billing',
            idempotencyKey: `payment_proof_sa:${invoiceId}:${String((submission as any)?.submissionId || (submission as any)?.submittedAt || nowIso)}`,
            priority: 'important',
          },
          superAdmins,
          { db }
        ),
        dispatchNotificationSafely(
          {
            eventType: 'PAYMENT_PROOF_SUBMITTED',
            companyId: caller.companyId,
            category: 'billing',
            title: `Payment Proof Submitted — ${invNum}`,
            message: `Payment proof for invoice ${invNum} was submitted and is awaiting verification.`,
            entityType: 'invoice',
            entityId: invoiceId,
            actionUrl: '/settings?tab=billing',
            idempotencyKey: `payment_proof_admin:${caller.companyId}:${invoiceId}:${String((submission as any)?.submissionId || (submission as any)?.submittedAt || nowIso)}`,
          },
          companyAdmins,
          { db, excludeUid: caller.uid }
        ),
      ]);

      return sendJson(res, 200, {
        success: true,
        submission,
        invoice: {
          ...preInv,
          invoiceId,
          status: 'Payment Verification Pending',
          paymentSubmission: submission,
        },
      });
    } catch (err: any) {
      if (proofStoragePath) {
        await getAdminStorageBucket().file(proofStoragePath).delete({ ignoreNotFound: true }).catch(() => {});
      }
      return sendJson(res, err?.statusCode || 500, { error: err?.message || 'Unable to submit payment proof.' });
    }
  }

  if (op === 'billing-request-upgrade') {
    const targetTier = String(body.targetTier || '').trim().toLowerCase() as PlanTier;
    const targetEdition = String(body.targetEdition || '').trim().toLowerCase() as PlanEdition;
    if (!VALID_PLAN_TIERS.includes(targetTier) || !VALID_PLAN_EDITIONS.includes(targetEdition)) {
      return sendJson(res, 400, { error: 'Valid targetTier and targetEdition are required.' });
    }

    const sub = caller.companyData.subscription;
    if (!sub || sub.status !== 'Active') {
      return sendJson(res, 400, { error: 'Package upgrades require an Active subscription.' });
    }

    const planSnap = await db
      .doc(`companies/PLATFORM/subscription_plans/${makePlanTemplateId(targetTier, targetEdition)}`)
      .get();
    if (!planSnap.exists) {
      return sendJson(res, 404, { error: 'Target subscription plan is not configured.' });
    }
    const tpl = planSnap.data() || {};
    if (tpl.isActive === false || typeof tpl.monthlyPricePaise !== 'number' || tpl.monthlyPricePaise <= 0) {
      return sendJson(res, 400, { error: 'Target subscription plan is inactive or requires custom Enterprise pricing.' });
    }

    const oldLine = computeSubscriptionLineAmountsPaise(sub.contractedMonthlyPricePaise, sub.billingCycle);
    const newLine = computeSubscriptionLineAmountsPaise(tpl.monthlyPricePaise, sub.billingCycle);
    if (newLine.taxablePaise <= oldLine.taxablePaise) {
      return sendJson(res, 400, {
        error: 'Mid-cycle upgrade requires a higher-priced plan. Contact Super Admin for next-renewal downgrades.',
      });
    }

    const todayIst = getIstTodayDateString();
    const periodStart = String(sub.currentPeriodStart || todayIst);
    const periodEnd = String(sub.currentPeriodEnd || sub.nextRenewalDate || todayIst);
    const totalPeriodDays = Math.max(1, diffCalendarDaysIso(periodStart, periodEnd));
    const remainingDays = Math.max(1, diffCalendarDaysIso(todayIst, periodEnd));

    const proratedTaxablePaise = computeUpgradeProrationPaise({
      oldPeriodTaxablePaise: oldLine.taxablePaise,
      newPeriodTaxablePaise: newLine.taxablePaise,
      remainingDays,
      totalPeriodDays,
    });

    const supplierRef = db.doc('companies/PLATFORM/billing_config/supplier');
    const clientIp = getClientIp(req);

    try {
      let upgradeInvoice: Record<string, any> = {};
      await db.runTransaction(async (tx) => {
        const supSnap = await tx.get(supplierRef);
        if (!supSnap.exists) {
          throw Object.assign(new Error('Supplier billing configuration is required.'), { statusCode: 400 });
        }
        const custCheck = normalizeCustomerBillingDetails(
          caller.companyData.billingDetails,
          String(caller.companyData.companyName || caller.companyId)
        );
        if (!custCheck.ok) throw Object.assign(new Error(custCheck.error), { statusCode: 400 });

        upgradeInvoice = await createImmutableInvoiceInTx({
          tx,
          db,
          companyId: caller.companyId,
          invoiceType: 'Upgrade',
          supplierConfig: supSnap.data() || {},
          customerBillingDetails: custCheck.details,
          planTier: targetTier,
          edition: targetEdition,
          billingCycle: sub.billingCycle,
          periodStart: todayIst,
          periodEnd,
          subtotalPaise: proratedTaxablePaise,
          annualDiscountPaise: 0,
          taxablePaise: proratedTaxablePaise,
          invoiceDate: todayIst,
          dueDate: addCalendarDaysIso(todayIst, ONBOARDING_DUE_DAYS),
          actorId: caller.employeeId,
          actorRole: 'admin',
          ipAddress: clientIp,
          upgradeTarget: {
            targetTier,
            targetEdition,
            claimsEnabled: PLAN_EDITION_LABELS[targetEdition].claimsEnabled,
            targetMonthlyPricePaise: tpl.monthlyPricePaise,
            targetMaxEmployees: tpl.employeeLimit ?? PLAN_TIER_CATALOG[targetTier].defaultMaxEmployees,
            targetStorageBytes: tpl.storageAllowanceBytes ?? null,
            remainingDays,
            totalPeriodDays,
          },
        });
      });

      return sendJson(res, 201, {
        success: true,
        invoice: upgradeInvoice,
        proration: { remainingDays, totalPeriodDays, proratedTaxablePaise },
      });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, { error: err?.message || 'Unable to generate upgrade invoice.' });
    }
  }

  return sendJson(res, 400, { error: `Unknown billing operation "${op}".` });
}
