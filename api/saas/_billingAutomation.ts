import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldPath, Firestore } from 'firebase-admin/firestore';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  sendJson,
  SuperAdminCaller,
} from '../_lib/firebaseAdmin.js';
import {
  addCalendarDaysIso,
  addMonthsAnchored,
  computeSubscriptionLineAmountsPaise,
  diffCalendarDaysIso,
  getIstTodayDateString,
  GRACE_PERIOD_DAYS,
  RENEWAL_ADVANCE_DAYS,
} from '../_lib/billingEngine.js';
import { createImmutableInvoiceInTx, normalizeCustomerBillingDetails } from './_billing.js';
import { enqueueBillingEmailInTx } from '../_lib/billingEmailQueue.js';

const REMINDER_OFFSETS: Array<{ key: string; deltaDaysFromDue: number; title: string }> = [
  { key: 'before_7d', deltaDaysFromDue: -7, title: 'Renewal Invoice Issued (Due in 7 Days)' },
  { key: 'before_3d', deltaDaysFromDue: -3, title: 'Subscription Renewal Reminder (Due in 3 Days)' },
  { key: 'due_0d', deltaDaysFromDue: 0, title: 'Subscription Payment Due Today' },
  { key: 'after_3d', deltaDaysFromDue: 3, title: 'Grace-Period Warning (3 Days Past Due)' },
  { key: 'after_7d', deltaDaysFromDue: 7, title: 'Final Warning — Suspension Notice (7 Days Past Due)' },
];

export async function runBillingAutomationCore(params: {
  db: Firestore;
  asOfIstDate?: string;
  asOfUtcMs?: number;
  actorId: string;
  ipAddress?: string;
}): Promise<{
  asOfIstDate: string;
  renewalsGenerated: number;
  renewalInvoicesCreated: number;
  remindersSent: number;
  onboardingExpired: number;
  graceSuspended: number;
  timelyVerificationPaused: number;
  overrideWarningsSent: number;
  overridesExpired: number;
  overridesWarned: number;
  errors: Array<{ companyId: string; error: string }>;
}> {
  const { db, actorId, ipAddress = '' } = params;
  const nowMs = typeof params.asOfUtcMs === 'number' ? params.asOfUtcMs : Date.now();
  const todayIst = params.asOfIstDate || getIstTodayDateString(new Date(nowMs));
  const nowIso = new Date(nowMs).toISOString();

  const supplierSnap = await db.doc('companies/PLATFORM/billing_config/supplier').get();
  const supplierConfig = supplierSnap.exists ? supplierSnap.data() || null : null;

  let renewalsGenerated = 0;
  let remindersSent = 0;
  let onboardingExpired = 0;
  let graceSuspended = 0;
  let timelyVerificationPaused = 0;
  let overrideWarningsSent = 0;
  let overridesExpired = 0;
  const errors: Array<{ companyId: string; error: string }> = [];

  // 1. Scan companies (bounded cursor loop)
  let lastCompanyId: string | null = null;
  while (true) {
    let q = db.collection('companies').orderBy(FieldPath.documentId()).limit(50);
    if (lastCompanyId) {
      q = db.collection('companies').orderBy(FieldPath.documentId()).startAfter(lastCompanyId).limit(50);
    }
    const compSnap = await q.get();
    if (compSnap.empty) break;

    for (const docSnap of compSnap.docs) {
      const companyId = docSnap.id;
      if (companyId === 'PLATFORM' || companyId === 'SUPERADMIN') continue;
      const compData = docSnap.data() || {};
      const sub = compData.subscription;
      // Preserve legacy tenants with no assigned subscription
      if (!sub || sub.legacyPreserved === true) continue;

      try {
        // A. Manual activation override 24h warning & expiry
        const ov = sub.manualActivationOverride;
        if (ov && ov.active && ov.expiresAt) {
          const expMs = Date.parse(String(ov.expiresAt));
          if (Number.isFinite(expMs)) {
            const msRemaining = expMs - nowMs;
            if (msRemaining <= 0) {
              // Check if company still has unpaid invoices
              const unpaidSnap = await db
                .collection('companies/PLATFORM/invoices')
                .where('companyId', '==', companyId)
                .limit(20)
                .get();
              const hasUnpaid = unpaidSnap.docs.some((d) =>
                ['Issued', 'Overdue', 'Payment Verification Pending'].includes(String(d.data()?.status || ''))
              );
              await db.runTransaction(async (tx) => {
                const fresh = await tx.get(docSnap.ref);
                const freshSub = fresh.data()?.subscription || {};
                const nextOverride = { ...ov, active: false, expiredAt: nowIso };
                if (hasUnpaid) {
                  tx.update(docSnap.ref, {
                    status: 'Suspended',
                    suspensionType: 'billing_nonpayment',
                    suspensionReason: 'Temporary manual activation override expired with unpaid balance.',
                    subscription: {
                      ...freshSub,
                      status: 'Suspended',
                      manualActivationOverride: nextOverride,
                      updatedAt: nowIso,
                    },
                    updatedAt: nowIso,
                  });
                } else {
                  tx.update(docSnap.ref, {
                    subscription: { ...freshSub, manualActivationOverride: nextOverride, updatedAt: nowIso },
                    updatedAt: nowIso,
                  });
                }
                appendAuditLogInTx(tx, db, {
                  companyId: 'PLATFORM',
                  actorEmployeeId: actorId,
                  actorRole: 'system',
                  action: 'SAAS_MANUAL_OVERRIDE_EXPIRED',
                  targetType: 'company',
                  targetId: companyId,
                  ipAddress,
                  after: { suspended: hasUnpaid },
                });
              });
              overridesExpired += 1;
              continue;
            } else if (msRemaining <= 24 * 60 * 60 * 1000 && !ov.notified24hBefore) {
              await db.runTransaction(async (tx) => {
                const fresh = await tx.get(docSnap.ref);
                const freshSub = fresh.data()?.subscription || {};
                tx.update(docSnap.ref, {
                  subscription: {
                    ...freshSub,
                    manualActivationOverride: { ...ov, notified24hBefore: true },
                    updatedAt: nowIso,
                  },
                });
                enqueueBillingEmailInTx(tx, db, {
                  idempotencyKey: `override_24h_${companyId}_${ov.expiresAt}`,
                  companyId,
                  eventType: 'MANUAL_OVERRIDE_EXPIRING_24H',
                  recipientEmail: String(compData.billingDetails?.billingContactEmail || ''),
                  subject: `Action Required: Temporary Access Override Expiring (${companyId})`,
                  textBody: `Temporary manual activation for ${companyId} expires within 24 hours (${ov.expiresAt}).`,
                  nowIso,
                });
              });
              overrideWarningsSent += 1;
            }
          }
        }

        // B. Auto-generate renewal invoice 7 calendar days before nextRenewalDate (for Active companies)
        if (sub.status === 'Active' && sub.nextRenewalDate && supplierConfig) {
          const daysUntilRenewal = diffCalendarDaysIso(todayIst, String(sub.nextRenewalDate));
          if (daysUntilRenewal <= RENEWAL_ADVANCE_DAYS && daysUntilRenewal >= 0) {
            const renewalPeriodKey = `${companyId}__${sub.nextRenewalDate}`;
            const existingRenSnap = await db
              .collection('companies/PLATFORM/invoices')
              .where('renewalPeriodKey', '==', renewalPeriodKey)
              .limit(1)
              .get();

            if (existingRenSnap.empty) {
              const custCheck = normalizeCustomerBillingDetails(
                compData.billingDetails,
                String(compData.companyName || companyId)
              );
              if (custCheck.ok) {
                const effectiveTier = sub.pendingDowngrade?.targetTier || sub.planTier;
                const effectiveEdition = sub.pendingDowngrade?.targetEdition || sub.edition;
                const effectiveMonthly =
                  sub.pendingDowngrade?.targetMonthlyPricePaise ??
                  sub.scheduledPriceChange?.nextMonthlyPricePaise ??
                  sub.contractedMonthlyPricePaise;
                const line = computeSubscriptionLineAmountsPaise(effectiveMonthly, sub.billingCycle);
                const anchorDay = Number(sub.billingAnchorDay || String(sub.nextRenewalDate).slice(8, 10));
                const nextPeriodEnd = addMonthsAnchored(
                  String(sub.nextRenewalDate),
                  sub.billingCycle === 'annual' ? 12 : 1,
                  anchorDay
                );

                await db.runTransaction(async (tx) => {
                  const inv = await createImmutableInvoiceInTx({
                    tx,
                    db,
                    companyId,
                    invoiceType: 'Renewal',
                    supplierConfig,
                    customerBillingDetails: custCheck.details,
                    planTier: effectiveTier,
                    edition: effectiveEdition,
                    billingCycle: sub.billingCycle,
                    periodStart: String(sub.nextRenewalDate),
                    periodEnd: nextPeriodEnd,
                    subtotalPaise: line.subtotalPaise,
                    annualDiscountPaise: line.annualDiscountPaise,
                    taxablePaise: line.taxablePaise,
                    invoiceDate: todayIst,
                    dueDate: String(sub.nextRenewalDate),
                    actorId,
                    actorRole: 'system',
                    ipAddress,
                    renewalPeriodKey,
                  });
                  // Mark before_7d reminder as sent when issued 7 days prior
                  const notifId = `notif_${crypto.randomUUID()}`;
                  tx.set(db.doc(`companies/${companyId}/notifications/${notifId}`), {
                    id: notifId,
                    companyId,
                    title: `Renewal Invoice Issued — ${inv.invoiceNumber}`,
                    message: `Your renewal invoice ${inv.invoiceNumber} is due on ${sub.nextRenewalDate}.`,
                    type: 'billing',
                    read: false,
                    createdAt: nowIso,
                  });
                  enqueueBillingEmailInTx(tx, db, {
                    idempotencyKey: `renewal_issued_${companyId}_${inv.invoiceId}`,
                    companyId,
                    invoiceId: inv.invoiceId,
                    invoiceNumber: inv.invoiceNumber,
                    eventType: 'RENEWAL_INVOICE_ISSUED',
                    recipientEmail: String(custCheck.details.billingContactEmail || ''),
                    subject: `Renewal Invoice Issued — ${inv.invoiceNumber}`,
                    textBody: `Your AtomSI subscription renewal invoice ${inv.invoiceNumber} is due on ${sub.nextRenewalDate}.`,
                    nowIso,
                  });
                });
                renewalsGenerated += 1;
              }
            }
          }
        }
      } catch (err: any) {
        errors.push({ companyId, error: err?.message || 'Company automation failed' });
      }
    }

    if (compSnap.docs.length < 50) break;
    lastCompanyId = compSnap.docs[compSnap.docs.length - 1].id;
  }

  // 2. Process unpaid invoices using filtered, cursor-paginated queries (no 500-doc truncation)
  let lastInvoiceId: string | null = null;
  while (true) {
    let invQuery = db
      .collection('companies/PLATFORM/invoices')
      .where('status', 'in', ['Issued', 'Overdue', 'Payment Verification Pending'])
      .orderBy(FieldPath.documentId())
      .limit(100);
    if (lastInvoiceId) {
      invQuery = invQuery.startAfter(lastInvoiceId);
    }
    const invSnap = await invQuery.get();
    if (invSnap.empty) break;

    for (const d of invSnap.docs) {
      const inv = d.data() || {};
      const companyId = String(inv.companyId || '');
      const dueDate = String(inv.dueDate || '');
      if (!companyId || !dueDate) continue;

    try {
      const compRef = db.doc(`companies/${companyId}`);
      const compSnap = await compRef.get();
      if (!compSnap.exists) continue;
      const compData = compSnap.data() || {};
      const sub = compData.subscription || {};

      // Skip suspension if manual activation override is active
      const hasActiveOverride =
        Boolean(sub.manualActivationOverride?.active) &&
        Date.parse(String(sub.manualActivationOverride?.expiresAt || '')) > nowMs;

      // A. Onboarding 7-day expiry (todayIst > dueDate)
      if (inv.invoiceType === 'Initial' && inv.status !== 'Payment Verification Pending') {
        if (todayIst > dueDate) {
          await db.runTransaction(async (tx) => {
            tx.update(d.ref, { status: 'Overdue', updatedAt: nowIso });
            tx.update(compRef, {
              status: 'Expired',
              subscription: { ...sub, status: 'Expired', updatedAt: nowIso },
              updatedAt: nowIso,
            });
            appendAuditLogInTx(tx, db, {
              companyId: 'PLATFORM',
              actorEmployeeId: actorId,
              actorRole: 'system',
              action: 'SAAS_ONBOARDING_EXPIRED',
              targetType: 'company',
              targetId: companyId,
              ipAddress,
              after: { invoiceId: inv.invoiceId, dueDate },
            });
          });
          onboardingExpired += 1;
        }
        continue;
      }

      // B. Renewal reminders (idempotent by remindersSent[])
      if (inv.invoiceType === 'Renewal') {
        const delta = diffCalendarDaysIso(dueDate, todayIst); // negative = before due, positive = after due
        const sentList: string[] = Array.isArray(inv.remindersSent) ? inv.remindersSent : [];
        for (const rem of REMINDER_OFFSETS) {
          if (delta === rem.deltaDaysFromDue && !sentList.includes(rem.key)) {
            await db.runTransaction(async (tx) => {
              const freshInv = await tx.get(d.ref);
              const freshSent: string[] = Array.isArray(freshInv.data()?.remindersSent)
                ? freshInv.data()!.remindersSent
                : [];
              if (freshSent.includes(rem.key)) return;
              tx.update(d.ref, {
                remindersSent: [...freshSent, rem.key],
                ...(delta > 0 && inv.status === 'Issued' ? { status: 'Overdue' } : {}),
                updatedAt: nowIso,
              });
              const notifId = `notif_${crypto.randomUUID()}`;
              tx.set(db.doc(`companies/${companyId}/notifications/${notifId}`), {
                id: notifId,
                companyId,
                title: `${rem.title} — ${inv.invoiceNumber}`,
                message: `Invoice ${inv.invoiceNumber} due date: ${dueDate}.`,
                type: 'billing',
                read: false,
                createdAt: nowIso,
              });
              enqueueBillingEmailInTx(tx, db, {
                idempotencyKey: `reminder_${companyId}_${inv.invoiceId}_${rem.key}`,
                companyId,
                invoiceId: inv.invoiceId,
                invoiceNumber: inv.invoiceNumber,
                eventType: `BILLING_REMINDER_${rem.key.toUpperCase()}`,
                recipientEmail: String(compData.billingDetails?.billingContactEmail || ''),
                subject: `${rem.title} — ${inv.invoiceNumber}`,
                textBody: `Invoice ${inv.invoiceNumber} due date: ${dueDate}. Please submit full payment proof in the AtomSI Billing Portal.`,
                nowIso,
              });
            });
            remindersSent += 1;
          }
        }

        // C. Grace period expiry: dueDate + 7 grace days -> suspend at 00:00 IST on dueDate + 8 days
        // Respect 7-day resubmission window if payment proof was rejected
        const effectiveGraceBase =
          inv.resubmitDueDate && String(inv.resubmitDueDate) > addCalendarDaysIso(dueDate, GRACE_PERIOD_DAYS)
            ? String(inv.resubmitDueDate)
            : addCalendarDaysIso(dueDate, GRACE_PERIOD_DAYS);
        const suspensionDateIst = addCalendarDaysIso(effectiveGraceBase, 1);

        if (todayIst >= suspensionDateIst && !hasActiveOverride) {
          // Pause automatic suspension if timely payment proof (submitted on or before dueDate) is under review
          const latestSub =
            Array.isArray(inv.paymentSubmissions) && inv.paymentSubmissions.length > 0
              ? inv.paymentSubmissions[inv.paymentSubmissions.length - 1]
              : null;
          const timelyProofPending =
            inv.status === 'Payment Verification Pending' &&
            latestSub &&
            latestSub.status === 'Pending' &&
            String(latestSub.submittedIstDate || '') <= dueDate;

          if (timelyProofPending) {
            timelyVerificationPaused += 1;
            continue;
          }

          if (compData.status !== 'Suspended') {
            await db.runTransaction(async (tx) => {
              tx.update(d.ref, { status: 'Overdue', updatedAt: nowIso });
              tx.update(compRef, {
                status: 'Suspended',
                suspensionType: 'billing_nonpayment',
                suspensionReason: `Subscription invoice ${inv.invoiceNumber} remained unpaid past the 7-day grace period.`,
                subscription: { ...sub, status: 'Suspended', updatedAt: nowIso },
                updatedAt: nowIso,
              });
              const notifId = `notif_${crypto.randomUUID()}`;
              tx.set(db.doc(`companies/${companyId}/notifications/${notifId}`), {
                id: notifId,
                companyId,
                title: `Account Suspended — Unpaid Invoice ${inv.invoiceNumber}`,
                message: `Your subscription has been suspended after the 7-day grace period expired on ${effectiveGraceBase}. Submit full payment to reactivate.`,
                type: 'billing',
                read: false,
                createdAt: nowIso,
              });
              enqueueBillingEmailInTx(tx, db, {
                idempotencyKey: `grace_suspended_${companyId}_${inv.invoiceId}`,
                companyId,
                invoiceId: inv.invoiceId,
                invoiceNumber: inv.invoiceNumber,
                eventType: 'GRACE_PERIOD_SUSPENDED',
                recipientEmail: String(compData.billingDetails?.billingContactEmail || ''),
                subject: `Account Suspended — Unpaid Invoice ${inv.invoiceNumber}`,
                textBody: `Your subscription has been suspended after the 7-day grace period expired on ${effectiveGraceBase}. Submit full payment to reactivate.`,
                nowIso,
              });
              appendAuditLogInTx(tx, db, {
                companyId: 'PLATFORM',
                actorEmployeeId: actorId,
                actorRole: 'system',
                action: 'SAAS_GRACE_PERIOD_SUSPENDED',
                targetType: 'company',
                targetId: companyId,
                ipAddress,
                after: { invoiceId: inv.invoiceId, invoiceNumber: inv.invoiceNumber, suspensionDateIst },
              });
            });
            graceSuspended += 1;
          }
        }
      }
    } catch (err: any) {
      errors.push({ companyId, error: err?.message || 'Invoice automation failed' });
    }
    }

    if (invSnap.docs.length < 100) break;
    lastInvoiceId = invSnap.docs[invSnap.docs.length - 1].id;
  }

  return {
    asOfIstDate: todayIst,
    renewalsGenerated,
    renewalInvoicesCreated: renewalsGenerated,
    remindersSent,
    onboardingExpired,
    graceSuspended,
    timelyVerificationPaused,
    overrideWarningsSent,
    overridesExpired,
    overridesWarned: overrideWarningsSent,
    errors,
  };
}

export async function runBillingAutomationHandler(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const asOfIstDate =
    typeof body.asOfIstDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.asOfIstDate.trim())
      ? body.asOfIstDate.trim()
      : undefined;
  const asOfUtcMs =
    typeof body.asOfUtcMs === 'number' && Number.isFinite(body.asOfUtcMs)
      ? body.asOfUtcMs
      : undefined;

  const result = await runBillingAutomationCore({
    db: getAdminDb(),
    asOfIstDate,
    asOfUtcMs,
    actorId: caller.superAdminId,
    ipAddress: getClientIp(req),
  });
  return sendJson(res, 200, { success: true, ...result });
}

export async function handleBillingCron(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }
  const cronSecret = String(process.env.CRON_SECRET || '').trim();
  const authHeader = String(req.headers.authorization || '').trim();
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!cronSecret || bearer !== cronSecret) {
    return sendJson(res, 401, { error: 'Unauthorized billing cron invocation.' });
  }
  const result = await runBillingAutomationCore({
    db: getAdminDb(),
    actorId: 'BILLING_CRON',
    ipAddress: getClientIp(req),
  });
  return sendJson(res, 200, { success: true, ...result });
}
