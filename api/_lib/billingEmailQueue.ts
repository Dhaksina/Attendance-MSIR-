import crypto from 'node:crypto';
import { FieldPath, Firestore, Transaction } from 'firebase-admin/firestore';

export type BillingEmailDeliveryStatus =
  | 'queued'
  | 'retrying'
  | 'delivered'
  | 'failed'
  | 'provider_not_configured';

export interface BillingEmailQueueRecord {
  idempotencyKey: string;
  companyId: string;
  invoiceId?: string | null;
  invoiceNumber?: string | null;
  eventType: string;
  recipientEmail: string;
  subject: string;
  textBody: string;
  deliveryStatus: BillingEmailDeliveryStatus;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: string | null;
  lastAttemptAt: string | null;
  deliveredAt: string | null;
  providerMessageId: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EmailProviderAdapter {
  providerName: string;
  sendEmail(input: {
    to: string;
    subject: string;
    text: string;
    idempotencyKey: string;
  }): Promise<{ messageId: string }>;
}

const DEFAULT_MAX_ATTEMPTS = 5;

export function makeBillingEmailIdempotencyKey(parts: string[]): string {
  const raw = parts.map((p) => String(p || '').trim()).join('::');
  const safe = raw.replace(/[^A-Za-z0-9_.-]/g, '_');
  if (safe.length <= 120) return safe;
  return `em_${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 48)}`;
}

/**
 * Enqueues a durable billing email record inside an existing Firestore transaction.
 * Uses deterministic document ID (`idempotencyKey`) so duplicate emails are prevented.
 * Note: Never marks a queued record as delivered; delivery happens exclusively when a
 * confirmed email provider adapter succeeds.
 */
export function enqueueBillingEmailInTx(
  tx: Transaction,
  db: Firestore,
  params: {
    idempotencyKey: string;
    companyId: string;
    invoiceId?: string | null;
    invoiceNumber?: string | null;
    eventType: string;
    recipientEmail: string;
    subject: string;
    textBody: string;
    nowIso?: string;
    maxAttempts?: number;
  }
): BillingEmailQueueRecord {
  const nowIso = params.nowIso || new Date().toISOString();
  const key = makeBillingEmailIdempotencyKey([params.idempotencyKey]);
  const docRef = db.doc(`companies/PLATFORM/billing_email_queue/${key}`);
  const record: BillingEmailQueueRecord = {
    idempotencyKey: key,
    companyId: params.companyId,
    invoiceId: params.invoiceId ?? null,
    invoiceNumber: params.invoiceNumber ?? null,
    eventType: params.eventType,
    recipientEmail: String(params.recipientEmail || '').trim(),
    subject: String(params.subject || '').slice(0, 200),
    textBody: String(params.textBody || '').slice(0, 4000),
    deliveryStatus: 'queued',
    attemptCount: 0,
    maxAttempts: params.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    nextRetryAt: nowIso,
    lastAttemptAt: null,
    deliveredAt: null,
    providerMessageId: null,
    lastError: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  // tx.create fails if key already exists — callers that want idempotent-skip should check or use enqueueBillingEmailIdempotent
  tx.set(docRef, record, { merge: false });
  return record;
}

/**
 * Idempotent standalone enqueue (safe to call repeatedly with the same idempotencyKey).
 * Returns `{ enqueued: false }` if an email with this idempotencyKey already exists.
 */
export async function enqueueBillingEmailIdempotent(
  db: Firestore,
  params: {
    idempotencyKey: string;
    companyId: string;
    invoiceId?: string | null;
    invoiceNumber?: string | null;
    eventType: string;
    recipientEmail: string;
    subject: string;
    textBody: string;
    nowIso?: string;
    maxAttempts?: number;
  }
): Promise<{ enqueued: boolean; record: BillingEmailQueueRecord }> {
  const key = makeBillingEmailIdempotencyKey([params.idempotencyKey]);
  const docRef = db.doc(`companies/PLATFORM/billing_email_queue/${key}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    if (snap.exists) {
      return { enqueued: false, record: snap.data() as BillingEmailQueueRecord };
    }
    const rec = enqueueBillingEmailInTx(tx, db, { ...params, idempotencyKey: key });
    return { enqueued: true, record: rec };
  });
}

/**
 * Processes pending/retrying email queue records with exponential backoff, failure logging,
 * and idempotent delivery guards. When no provider adapter is configured, marks records
 * explicitly as `provider_not_configured` (never falsely claiming delivery).
 */
export async function processBillingEmailQueue(params: {
  db: Firestore;
  provider?: EmailProviderAdapter | null;
  nowMs?: number;
  batchLimit?: number;
}): Promise<{
  scanned: number;
  delivered: number;
  retrying: number;
  failed: number;
  providerNotConfigured: number;
}> {
  const { db, provider = null, nowMs = Date.now(), batchLimit = 100 } = params;
  const nowIso = new Date(nowMs).toISOString();

  let scanned = 0;
  let delivered = 0;
  let retrying = 0;
  let failed = 0;
  let providerNotConfigured = 0;

  let lastDocId: string | null = null;
  while (scanned < batchLimit) {
    const pageSize = Math.min(50, batchLimit - scanned);
    let q = db
      .collection('companies/PLATFORM/billing_email_queue')
      .where('deliveryStatus', 'in', ['queued', 'retrying'])
      .orderBy(FieldPath.documentId())
      .limit(pageSize);
    if (lastDocId) {
      q = q.startAfter(lastDocId);
    }
    const snap = await q.get();
    if (snap.empty) break;

    for (const d of snap.docs) {
      scanned += 1;
      const rec = d.data() as BillingEmailQueueRecord;
      if (rec.deliveryStatus === 'delivered') continue;
      if (rec.nextRetryAt && Date.parse(rec.nextRetryAt) > nowMs) continue;

      if (!rec.recipientEmail) {
        await d.ref.update({
          deliveryStatus: 'failed',
          attemptCount: (rec.attemptCount || 0) + 1,
          lastAttemptAt: nowIso,
          lastError: 'Missing recipient billing email address.',
          updatedAt: nowIso,
        });
        failed += 1;
        continue;
      }

      if (!provider) {
        await d.ref.update({
          deliveryStatus: 'provider_not_configured',
          lastAttemptAt: nowIso,
          lastError: 'Email provider not yet configured. Awaiting provider selection.',
          updatedAt: nowIso,
        });
        providerNotConfigured += 1;
        continue;
      }

      const nextAttempt = (rec.attemptCount || 0) + 1;
      try {
        const res = await provider.sendEmail({
          to: rec.recipientEmail,
          subject: rec.subject,
          text: rec.textBody,
          idempotencyKey: rec.idempotencyKey,
        });
        await d.ref.update({
          deliveryStatus: 'delivered',
          attemptCount: nextAttempt,
          lastAttemptAt: nowIso,
          deliveredAt: nowIso,
          providerMessageId: res.messageId || null,
          lastError: null,
          nextRetryAt: null,
          updatedAt: nowIso,
        });
        delivered += 1;
      } catch (err: any) {
        const errMsg = String(err?.message || 'Email delivery failed').slice(0, 500);
        const maxAttempts = rec.maxAttempts || DEFAULT_MAX_ATTEMPTS;
        const exhausted = nextAttempt >= maxAttempts;
        const backoffMs = Math.min(6 * 60 * 60 * 1000, Math.pow(2, nextAttempt) * 60 * 1000);
        await d.ref.update({
          deliveryStatus: exhausted ? 'failed' : 'retrying',
          attemptCount: nextAttempt,
          lastAttemptAt: nowIso,
          nextRetryAt: exhausted ? null : new Date(nowMs + backoffMs).toISOString(),
          lastError: errMsg,
          updatedAt: nowIso,
        });
        if (exhausted) failed += 1;
        else retrying += 1;
      }
    }

    if (snap.docs.length < pageSize) break;
    lastDocId = snap.docs[snap.docs.length - 1].id;
  }

  return { scanned, delivered, retrying, failed, providerNotConfigured };
}
