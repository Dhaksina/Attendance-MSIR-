import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldPath, Firestore } from 'firebase-admin/firestore';
import {
  dispatchNotificationSafely,
  resolveCompanyAdminRecipients,
  resolveSuperAdminRecipients,
} from '../_lib/notificationService';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  sendJson,
  SuperAdminCaller,
} from '../_lib/firebaseAdmin.js';
import { verifyCronAuthorization } from '../_lib/cronAuth.js';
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

export const BILLING_LOCK_DOC_PATH = 'companies/PLATFORM/locks/billing_automation';
export const BILLING_STATE_DOC_PATH = 'companies/PLATFORM/billing_automation_state/daily_run';
export const DEFAULT_BILLING_LEASE_MS = 90_000;
export const DEFAULT_BILLING_MAX_EXECUTION_MS = 45_000;

export async function acquireBillingLock(
  db: Firestore,
  ownerRunId: string,
  actorId: string,
  nowMs: number = Date.now(),
  leaseMs: number = DEFAULT_BILLING_LEASE_MS
): Promise<{ acquired: boolean; existingOwnerRunId?: string; expiresAtMs?: number }> {
  const lockRef = db.doc(BILLING_LOCK_DOC_PATH);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    const data = snap.exists ? snap.data() || {} : null;
    if (
      data &&
      data.status === 'running' &&
      Number(data.expiresAtMs || 0) > nowMs &&
      String(data.ownerRunId || '') !== ownerRunId
    ) {
      return {
        acquired: false,
        existingOwnerRunId: String(data.ownerRunId || ''),
        expiresAtMs: Number(data.expiresAtMs || 0),
      };
    }
    const expiresAtMs = nowMs + Math.max(1_000, leaseMs);
    tx.set(lockRef, {
      lockId: 'billing_automation',
      ownerRunId,
      actorId,
      acquiredAtMs: nowMs,
      expiresAtMs,
      status: 'running',
      updatedAt: new Date(nowMs).toISOString(),
    });
    return { acquired: true, expiresAtMs };
  });
}

export async function releaseBillingLock(
  db: Firestore,
  ownerRunId: string,
  finalStatus: string,
  nowMs: number = Date.now()
): Promise<boolean> {
  const lockRef = db.doc(BILLING_LOCK_DOC_PATH);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    if (!snap.exists) return false;
    const data = snap.data() || {};
    if (String(data.ownerRunId || '') !== ownerRunId) {
      return false;
    }
    tx.update(lockRef, {
      status: finalStatus,
      releasedAtMs: nowMs,
      updatedAt: new Date(nowMs).toISOString(),
    });
    return true;
  });
}

export async function runBillingAutomationCore(params: {
  db: Firestore;
  asOfIstDate?: string;
  asOfUtcMs?: number;
  actorId: string;
  ipAddress?: string;
  leaseMs?: number;
  maxExecutionMs?: number;
  maxCompaniesPerRun?: number;
  maxInvoicesPerRun?: number;
  forceRestart?: boolean;
  simulateCrash?: boolean;
}): Promise<{
  status: 'completed' | 'partial_failure' | 'paused_for_continuation' | 'already_running';
  runId: string;
  paused: boolean;
  resumedFromCheckpoint: boolean;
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
  const startWallMs = Date.now();
  const nowMs = typeof params.asOfUtcMs === 'number' ? params.asOfUtcMs : startWallMs;
  const requestedIstDate = params.asOfIstDate || getIstTodayDateString(new Date(nowMs));
  const runId = `bill_run_${crypto.randomUUID()}`;
  const leaseMs = typeof params.leaseMs === 'number' && params.leaseMs > 0 ? params.leaseMs : DEFAULT_BILLING_LEASE_MS;
  const maxExecutionMs =
    typeof params.maxExecutionMs === 'number' && params.maxExecutionMs >= 0
      ? params.maxExecutionMs
      : DEFAULT_BILLING_MAX_EXECUTION_MS;

  const lockRes = await acquireBillingLock(db, runId, actorId, Date.now(), leaseMs);
  if (!lockRes.acquired) {
    return {
      status: 'already_running',
      runId,
      paused: false,
      resumedFromCheckpoint: false,
      asOfIstDate: requestedIstDate,
      renewalsGenerated: 0,
      renewalInvoicesCreated: 0,
      remindersSent: 0,
      onboardingExpired: 0,
      graceSuspended: 0,
      timelyVerificationPaused: 0,
      overrideWarningsSent: 0,
      overridesExpired: 0,
      overridesWarned: 0,
      errors: [],
    };
  }

  const stateRef = db.doc(BILLING_STATE_DOC_PATH);
  let todayIst = requestedIstDate;
  let nowIso = new Date(nowMs).toISOString();
  let phase: 'companies' | 'invoices' | 'completed' = 'companies';
  let lastCompanyId: string | null = null;
  let lastInvoiceId: string | null = null;
  let resumedFromCheckpoint = false;

  let renewalsGenerated = 0;
  let remindersSent = 0;
  let onboardingExpired = 0;
  let graceSuspended = 0;
  let timelyVerificationPaused = 0;
  let overrideWarningsSent = 0;
  let overridesExpired = 0;
  const errors: Array<{ companyId: string; error: string }> = [];
  let paused = false;
  let finalStatus: 'completed' | 'partial_failure' | 'paused_for_continuation' = 'completed';

  const hasTimedOut = () => Date.now() - startWallMs >= maxExecutionMs;

  const saveCheckpoint = async (
    cpStatus: 'running' | 'paused_for_continuation' | 'completed' | 'partial_failure',
    cpPhase: 'companies' | 'invoices' | 'completed',
    compCursor: string | null,
    invCursor: string | null
  ) => {
    await stateRef.set({
      runId,
      logicalIstDate: todayIst,
      phase: cpPhase,
      lastCompanyId: compCursor,
      lastInvoiceId: invCursor,
      status: cpStatus,
      updatedAt: new Date().toISOString(),
    });
  };

  try {
    const existingStateSnap = await stateRef.get();
    const existingState = existingStateSnap.exists ? existingStateSnap.data() || {} : null;
    if (
      !params.forceRestart &&
      existingState &&
      existingState.logicalIstDate === requestedIstDate &&
      (existingState.status === 'paused_for_continuation' ||
        existingState.status === 'running' ||
        existingState.status === 'partial_failure') &&
      existingState.phase !== 'completed'
    ) {
      resumedFromCheckpoint = true;
      todayIst = String(existingState.logicalIstDate);
      phase = existingState.phase === 'invoices' ? 'invoices' : 'companies';
      lastCompanyId = existingState.lastCompanyId ? String(existingState.lastCompanyId) : null;
      lastInvoiceId = existingState.lastInvoiceId ? String(existingState.lastInvoiceId) : null;
    }

    await saveCheckpoint('running', phase, lastCompanyId, lastInvoiceId);

    const supplierSnap = await db.doc('companies/PLATFORM/billing_config/supplier').get();
    const supplierConfig = supplierSnap.exists ? supplierSnap.data() || null : null;

    // 1. Scan companies (bounded cursor loop with durable checkpoint & time guard)
    let processedCompaniesInRun = 0;
    let companyErrorHaltedCursor = false;
    while (phase === 'companies' && !paused) {
      let q = db.collection('companies').orderBy(FieldPath.documentId()).limit(50);
      if (lastCompanyId) {
        q = db.collection('companies').orderBy(FieldPath.documentId()).startAfter(lastCompanyId).limit(50);
      }
      const compSnap = await q.get();
      if (compSnap.empty) {
        phase = 'invoices';
        lastInvoiceId = null;
        await saveCheckpoint('running', 'invoices', lastCompanyId, null);
        break;
      }

      for (const docSnap of compSnap.docs) {
        if (
          hasTimedOut() ||
          (typeof params.maxCompaniesPerRun === 'number' &&
            processedCompaniesInRun >= params.maxCompaniesPerRun)
        ) {
          paused = true;
          await saveCheckpoint('paused_for_continuation', 'companies', lastCompanyId, null);
          break;
        }

        const companyId = docSnap.id;
        processedCompaniesInRun += 1;
        if (companyId === 'PLATFORM' || companyId === 'SUPERADMIN') {
          if (!companyErrorHaltedCursor) {
            lastCompanyId = companyId;
            await saveCheckpoint('running', 'companies', lastCompanyId, null);
          }
          continue;
        }
        const compData = docSnap.data() || {};
        const sub = compData.subscription;
        // Preserve legacy tenants with no assigned subscription
        if (!sub || sub.legacyPreserved === true) {
          if (!companyErrorHaltedCursor) {
            lastCompanyId = companyId;
            await saveCheckpoint('running', 'companies', lastCompanyId, null);
          }
          continue;
        }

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

                const issuedInv = await db.runTransaction(async (tx) => {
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
                  return inv;
                });
                const renewalAdmins = await resolveCompanyAdminRecipients(db, companyId);
                await dispatchNotificationSafely(
                  {
                    eventType: 'RENEWAL_INVOICE_ISSUED',
                    companyId,
                    category: 'billing',
                    title: `Renewal Invoice Issued — ${issuedInv.invoiceNumber}`,
                    message: `Your renewal invoice ${issuedInv.invoiceNumber} is due on ${sub.nextRenewalDate}.`,
                    entityType: 'invoice',
                    entityId: String(issuedInv.invoiceId),
                    actionUrl: '/settings?tab=billing',
                    idempotencyKey: `renewal_issued:${companyId}:${issuedInv.invoiceId}`,
                    priority: 'important',
                  },
                  renewalAdmins,
                  { db }
                );
                renewalsGenerated += 1;
              }
            }
          }
        }
        if (!companyErrorHaltedCursor) {
          lastCompanyId = companyId;
          await saveCheckpoint('running', 'companies', lastCompanyId, null);
        }
      } catch (err: any) {
        errors.push({ companyId, error: err?.message || 'Company automation failed' });
        // Do not advance checkpoint past failed work
        companyErrorHaltedCursor = true;
      }
    }

    if (paused) break;
    if (compSnap.docs.length < 50) {
      if (!companyErrorHaltedCursor) {
        phase = 'invoices';
        lastInvoiceId = null;
        await saveCheckpoint('running', 'invoices', lastCompanyId, null);
      }
      break;
    }
    if (companyErrorHaltedCursor) break;
    lastCompanyId = compSnap.docs[compSnap.docs.length - 1].id;
  }

  // 2. Process unpaid invoices using filtered, cursor-paginated queries (no 500-doc truncation)
  let processedInvoicesInRun = 0;
  let invoiceErrorHaltedCursor = false;
  while (phase === 'invoices' && !paused) {
    let invQuery = db
      .collection('companies/PLATFORM/invoices')
      .where('status', 'in', ['Issued', 'Overdue', 'Payment Verification Pending'])
      .orderBy(FieldPath.documentId())
      .limit(100);
    if (lastInvoiceId) {
      invQuery = invQuery.startAfter(lastInvoiceId);
    }
    const invSnap = await invQuery.get();
    if (invSnap.empty) {
      phase = 'completed';
      break;
    }

    for (const d of invSnap.docs) {
      if (
        hasTimedOut() ||
        (typeof params.maxInvoicesPerRun === 'number' &&
          processedInvoicesInRun >= params.maxInvoicesPerRun)
      ) {
        paused = true;
        await saveCheckpoint('paused_for_continuation', 'invoices', lastCompanyId, lastInvoiceId);
        break;
      }

      processedInvoicesInRun += 1;
      const inv = d.data() || {};
      const companyId = String(inv.companyId || '');
      const dueDate = String(inv.dueDate || '');
      if (!companyId || !dueDate) {
        if (!invoiceErrorHaltedCursor) {
          lastInvoiceId = d.id;
          await saveCheckpoint('running', 'invoices', lastCompanyId, lastInvoiceId);
        }
        continue;
      }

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
          const expSuperAdmins = await resolveSuperAdminRecipients(db);
          await dispatchNotificationSafely(
            {
              eventType: 'SAAS_ONBOARDING_EXPIRED',
              companyId: 'PLATFORM',
              scope: 'platform',
              category: 'billing',
              title: `Onboarding Expired — ${companyId}`,
              message: `${String(compData.companyName || companyId)} did not complete initial payment by ${dueDate}.`,
              entityType: 'company',
              entityId: companyId,
              actionUrl: '/super-admin-dashboard?tab=billing',
              idempotencyKey: `onboarding_expired:${companyId}:${inv.invoiceId || d.id}`,
              priority: 'important',
            },
            expSuperAdmins,
            { db }
          );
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
            const sentReminder = await db.runTransaction(async (tx) => {
              const freshInv = await tx.get(d.ref);
              const freshSent: string[] = Array.isArray(freshInv.data()?.remindersSent)
                ? freshInv.data()!.remindersSent
                : [];
              if (freshSent.includes(rem.key)) return false;
              tx.update(d.ref, {
                remindersSent: [...freshSent, rem.key],
                ...(delta > 0 && inv.status === 'Issued' ? { status: 'Overdue' } : {}),
                updatedAt: nowIso,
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
              return true;
            });
            if (sentReminder) {
              const remAdmins = await resolveCompanyAdminRecipients(db, companyId);
              await dispatchNotificationSafely(
                {
                  eventType: `BILLING_REMINDER_${rem.key.toUpperCase()}`,
                  companyId,
                  category: 'billing',
                  title: `${rem.title} — ${inv.invoiceNumber}`,
                  message: `Invoice ${inv.invoiceNumber} due date: ${dueDate}.`,
                  entityType: 'invoice',
                  entityId: String(inv.invoiceId || d.id),
                  actionUrl: '/settings?tab=billing',
                  idempotencyKey: `billing_reminder:${companyId}:${inv.invoiceId}:${rem.key}`,
                  priority: delta >= 0 ? 'important' : 'normal',
                },
                remAdmins,
                { db }
              );
              remindersSent += 1;
            }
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
            const [suspAdmins, suspSuperAdmins] = await Promise.all([
              resolveCompanyAdminRecipients(db, companyId),
              resolveSuperAdminRecipients(db),
            ]);
            await Promise.all([
              dispatchNotificationSafely(
                {
                  eventType: 'GRACE_PERIOD_SUSPENDED',
                  companyId,
                  category: 'billing',
                  title: `Account Suspended — Unpaid Invoice ${inv.invoiceNumber}`,
                  message: `Your subscription has been suspended after the 7-day grace period expired on ${effectiveGraceBase}. Submit full payment to reactivate.`,
                  entityType: 'invoice',
                  entityId: String(inv.invoiceId || d.id),
                  actionUrl: '/settings?tab=billing',
                  idempotencyKey: `grace_suspended_admin:${companyId}:${inv.invoiceId}`,
                  priority: 'important',
                },
                suspAdmins,
                { db }
              ),
              dispatchNotificationSafely(
                {
                  eventType: 'SAAS_GRACE_PERIOD_SUSPENDED',
                  companyId: 'PLATFORM',
                  scope: 'platform',
                  category: 'billing',
                  title: `Company Auto-Suspended — ${companyId}`,
                  message: `${String(compData.companyName || companyId)} was suspended due to unpaid invoice ${inv.invoiceNumber}.`,
                  entityType: 'company',
                  entityId: companyId,
                  actionUrl: '/super-admin-dashboard?tab=billing',
                  idempotencyKey: `grace_suspended_sa:${companyId}:${inv.invoiceId}`,
                  priority: 'important',
                },
                suspSuperAdmins,
                { db }
              ),
            ]);
            graceSuspended += 1;
          }
        }
      }
      if (!invoiceErrorHaltedCursor) {
        lastInvoiceId = d.id;
        await saveCheckpoint('running', 'invoices', lastCompanyId, lastInvoiceId);
      }
    } catch (err: any) {
      errors.push({ companyId, error: err?.message || 'Invoice automation failed' });
      invoiceErrorHaltedCursor = true;
    }
    }

    if (paused) break;
    if (invSnap.docs.length < 100) {
      if (!invoiceErrorHaltedCursor) {
        phase = 'completed';
      }
      break;
    }
    if (invoiceErrorHaltedCursor) break;
    lastInvoiceId = invSnap.docs[invSnap.docs.length - 1].id;
  }

  if (errors.length > 0) {
    const superAdmins = await resolveSuperAdminRecipients(db);
    await dispatchNotificationSafely(
      {
        eventType: 'BILLING_AUTOMATION_ERRORS',
        companyId: 'PLATFORM',
        scope: 'platform',
        category: 'billing',
        title: `Billing Automation Completed with ${errors.length} Issue${errors.length === 1 ? '' : 's'}`,
        message: `${errors.length} billing processing error(s) occurred during the ${todayIst} run. Review billing logs.`,
        entityType: 'billing_run',
        entityId: todayIst,
        actionUrl: '/super-admin-dashboard?tab=billing',
        idempotencyKey: `billing_auto_err:${todayIst}:${errors.length}`,
        priority: 'important',
      },
      superAdmins,
      { db }
    );
  }

  if (paused) {
    finalStatus = 'paused_for_continuation';
  } else if (errors.length > 0) {
    finalStatus = 'partial_failure';
    await saveCheckpoint('partial_failure', phase, lastCompanyId, lastInvoiceId);
  } else {
    finalStatus = 'completed';
    await saveCheckpoint('completed', 'completed', null, null);
  }

  if (params.simulateCrash) {
    throw new Error('Simulated billing automation crash');
  }

  return {
    status: finalStatus,
    runId,
    paused,
    resumedFromCheckpoint,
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
  } finally {
    if (!params.simulateCrash) {
      await releaseBillingLock(db, runId, finalStatus, Date.now()).catch(() => {});
    }
  }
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
  return sendJson(res, result.status === 'already_running' ? 409 : 200, {
    success: result.status !== 'already_running',
    ...result,
  });
}

export async function handleBillingCron(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }
  const cronAuth = verifyCronAuthorization(req);
  if (!cronAuth.authorized) {
    return sendJson(res, 401, { error: 'Unauthorized billing cron invocation.' });
  }
  try {
    const result = await runBillingAutomationCore({
      db: getAdminDb(),
      actorId: 'BILLING_CRON',
      ipAddress: getClientIp(req),
    });
    return sendJson(res, result.status === 'already_running' ? 409 : 200, {
      success: result.status !== 'already_running',
      ...result,
    });
  } catch (err: any) {
    console.warn(`[billing-cron] execution error: ${String(err?.message || 'unknown').slice(0, 120)}`);
    return sendJson(res, 500, { error: 'Billing automation execution failed.' });
  }
}
