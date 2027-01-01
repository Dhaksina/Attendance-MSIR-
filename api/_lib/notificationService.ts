import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { getAdminDb } from './firebaseAdmin';

export type NotificationCategory = 'attendance' | 'leave' | 'claims' | 'billing' | 'system';

export type NotificationRecipientRole = 'super_admin' | 'admin' | 'manager' | 'employee';

export type NotificationScope = 'company' | 'platform';

export interface NotificationRecipient {
  uid: string;
  role: NotificationRecipientRole;
  companyId: string;
  employeeId?: string;
}

export interface NotificationEvent {
  eventType: string;
  companyId: string; // 'PLATFORM' for platform-scoped Super Admin events
  scope?: NotificationScope;
  category: NotificationCategory;
  title: string;
  message: string;
  entityType?: string | null;
  entityId?: string | null;
  /** Internal PageId or safe relative path (e.g. '/admin-approvals'). External URLs are rejected. */
  actionUrl?: string | null;
  idempotencyKey: string;
  createdAt?: string;
  priority?: 'normal' | 'important';
}

export interface NotificationDeliveryResult {
  channel: string;
  attempted: number;
  delivered: number;
  skippedDuplicate: number;
  failed: number;
  errors: string[];
  failedRecipients?: NotificationRecipient[];
}

export interface NotificationChannelAdapter {
  readonly channel: string;
  deliver(
    event: NotificationEvent,
    recipients: NotificationRecipient[]
  ): Promise<NotificationDeliveryResult>;
}

export interface NotificationDocument {
  id: string;
  recipientUid: string;
  companyId: string;
  eventType: string;
  category: NotificationCategory;
  title: string;
  message: string;
  entityType: string | null;
  entityId: string | null;
  actionUrl: string | null;
  read: boolean;
  readAt: string | null;
  createdAt: string;
  idempotencyKey: string;
  priority: 'normal' | 'important';
}

const ALLOWED_INTERNAL_PAGES = new Set<string>([
  'dashboard',
  'attendance',
  'attendance-history',
  'leave',
  'profile',
  'notifications',
  'admin-dashboard',
  'admin-approvals',
  'employee-management',
  'manager-dashboard',
  'manager-approvals',
  'manager-team',
  'monthly-reports',
  'reports',
  'settings',
  'claims',
  'manager-claims',
  'admin-claims',
  'claims-settings',
  'super-admin-dashboard',
]);

const MAX_TITLE_LEN = 160;
const MAX_MESSAGE_LEN = 500;
const MAX_RECIPIENTS_QUERY = 50;
const MAX_DLQ_ATTEMPTS = 5;

export function truncateNotificationText(value: unknown, maxLen: number): string {
  const str = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * Validates that an action URL points strictly to an internal application page.
 * Rejects protocol-relative URLs, external origins, javascript:/data: URIs, and unknown routes.
 */
export function sanitizeInternalActionUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 120) return null;
  if (/[\r\n\t\0\\]/.test(trimmed)) return null;
  if (trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;

  const withoutLeadingSlash = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
  const [pagePart, queryPart] = withoutLeadingSlash.split('?');
  if (!pagePart || !ALLOWED_INTERNAL_PAGES.has(pagePart)) return null;

  if (!queryPart) return `/${pagePart}`;

  // Allow only safe alphanumeric/hyphen/underscore tab parameter
  const params = new URLSearchParams(queryPart);
  const safeParams = new URLSearchParams();
  const tab = params.get('tab');
  if (tab && /^[a-z0-9_-]{1,32}$/i.test(tab)) {
    safeParams.set('tab', tab);
  }
  const qs = safeParams.toString();
  return qs ? `/${pagePart}?${qs}` : `/${pagePart}`;
}

/**
 * Deterministic Firestore document ID keyed by (idempotencyKey, recipientUid).
 * Guarantees duplicate event retries never produce duplicate notifications for the same recipient.
 */
export function makeNotificationId(idempotencyKey: string, recipientUid: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${String(idempotencyKey).trim()}::${String(recipientUid).trim()}`)
    .digest('hex')
    .slice(0, 32);
  return `notif_${digest}`;
}

export function resolveNotificationCollectionPath(event: Pick<NotificationEvent, 'companyId' | 'scope'>): string {
  if (event.scope === 'platform' || event.companyId === 'PLATFORM') {
    return 'companies/PLATFORM/notifications';
  }
  return `companies/${event.companyId}/notifications`;
}

export function dedupeRecipients(
  recipients: NotificationRecipient[],
  excludeUid?: string | null
): NotificationRecipient[] {
  const seen = new Set<string>();
  const out: NotificationRecipient[] = [];
  for (const r of recipients) {
    const uid = String(r?.uid || '').trim();
    if (!uid) continue;
    if (excludeUid && uid === excludeUid) continue;
    if (seen.has(uid)) continue;
    seen.add(uid);
    out.push({ ...r, uid });
  }
  return out;
}

function isAlreadyExistsError(err: any): boolean {
  const code = err?.code;
  if (code === 6 || code === 'already-exists' || code === 'ALREADY_EXISTS') return true;
  const msg = String(err?.message || '').toUpperCase();
  return msg.includes('ALREADY_EXISTS');
}

/**
 * Active In-App Firestore delivery adapter.
 * Writes one independently authorized document per recipient using create-if-absent
 * so retries never overwrite an existing notification's read/readAt state.
 */
export class InAppFirestoreAdapter implements NotificationChannelAdapter {
  readonly channel = 'in_app';
  private readonly db?: Firestore;

  constructor(db?: Firestore) {
    this.db = db;
  }

  async deliver(
    event: NotificationEvent,
    recipients: NotificationRecipient[]
  ): Promise<NotificationDeliveryResult> {
    const result: NotificationDeliveryResult = {
      channel: this.channel,
      attempted: recipients.length,
      delivered: 0,
      skippedDuplicate: 0,
      failed: 0,
      errors: [],
    };

    if (recipients.length === 0) return result;

    const companyId = String(event.companyId || '').trim();
    const idempotencyKey = String(event.idempotencyKey || '').trim();
    const eventType = String(event.eventType || '').trim();
    if (!companyId || !idempotencyKey || !eventType) {
      result.failed = recipients.length;
      result.errors.push('Invalid notification event metadata.');
      return result;
    }

    const db = this.db ?? getAdminDb();
    const collectionPath = resolveNotificationCollectionPath({ companyId, scope: event.scope });
    const createdAt = event.createdAt || new Date().toISOString();
    const title = truncateNotificationText(event.title, MAX_TITLE_LEN);
    const message = truncateNotificationText(event.message, MAX_MESSAGE_LEN);
    const actionUrl = sanitizeInternalActionUrl(event.actionUrl);
    const priority: 'normal' | 'important' = event.priority === 'important' ? 'important' : 'normal';
    const entityType = event.entityType ? String(event.entityType).trim().slice(0, 64) : null;
    const entityId = event.entityId ? String(event.entityId).trim().slice(0, 128) : null;
    const storedCompanyId = event.scope === 'platform' || companyId === 'PLATFORM' ? 'PLATFORM' : companyId;

    const failedRecipients: NotificationRecipient[] = [];

    await Promise.all(
      recipients.map(async (recipient) => {
        const docId = makeNotificationId(idempotencyKey, recipient.uid);
        const docRef = db.doc(`${collectionPath}/${docId}`);
        const payload: NotificationDocument = {
          id: docId,
          recipientUid: recipient.uid,
          companyId: storedCompanyId,
          eventType,
          category: event.category,
          title,
          message,
          entityType,
          entityId,
          actionUrl,
          read: false,
          readAt: null,
          createdAt,
          idempotencyKey,
          priority,
        };
        let lastErr: any = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            await docRef.create(payload);
            result.delivered += 1;
            lastErr = null;
            break;
          } catch (err: any) {
            if (isAlreadyExistsError(err)) {
              result.skippedDuplicate += 1;
              lastErr = null;
              break;
            }
            lastErr = err;
          }
        }
        if (lastErr) {
          result.failed += 1;
          failedRecipients.push(recipient);
          result.errors.push(
            `recipient:${recipient.uid.slice(0, 8)}:${String(lastErr?.code || lastErr?.message || 'write_failed').slice(0, 80)}`
          );
        }
      })
    );

    if (failedRecipients.length > 0) {
      result.failedRecipients = failedRecipients;
    }

    return result;
  }
}

export class NotificationDispatcher {
  private readonly adapters: NotificationChannelAdapter[];

  constructor(adapters: NotificationChannelAdapter[]) {
    this.adapters = [...adapters];
  }

  getChannels(): string[] {
    return this.adapters.map((a) => a.channel);
  }

  async dispatch(
    event: NotificationEvent,
    recipients: NotificationRecipient[],
    options?: { excludeUid?: string | null }
  ): Promise<NotificationDeliveryResult[]> {
    const uniqueRecipients = dedupeRecipients(recipients, options?.excludeUid);
    if (uniqueRecipients.length === 0) {
      return this.adapters.map((a) => ({
        channel: a.channel,
        attempted: 0,
        delivered: 0,
        skippedDuplicate: 0,
        failed: 0,
        errors: [],
      }));
    }

    const results: NotificationDeliveryResult[] = [];
    for (const adapter of this.adapters) {
      try {
        const res = await adapter.deliver(event, uniqueRecipients);
        results.push(res);
      } catch (err: any) {
        results.push({
          channel: adapter.channel,
          attempted: uniqueRecipients.length,
          delivered: 0,
          skippedDuplicate: 0,
          failed: uniqueRecipients.length,
          errors: [String(err?.message || 'adapter_failed').slice(0, 120)],
        });
      }
    }
    return results;
  }
}

/**
 * Factory returning the default dispatcher.
 * Phase B4.1: ONLY the In-App Firestore adapter is registered and active.
 * Future channels (email, SMS, WhatsApp, push) can be appended here behind
 * configuration and user preferences without modifying business workflows.
 */
export function createDefaultNotificationDispatcher(db?: Firestore): NotificationDispatcher {
  return new NotificationDispatcher([new InAppFirestoreAdapter(db)]);
}

export function getRegisteredNotificationChannels(): string[] {
  return ['in_app'];
}

export async function dispatchNotification(
  event: NotificationEvent,
  recipients: NotificationRecipient[],
  options?: { db?: Firestore; excludeUid?: string | null; dispatcher?: NotificationDispatcher }
): Promise<NotificationDeliveryResult[]> {
  const dispatcher = options?.dispatcher ?? createDefaultNotificationDispatcher(options?.db);
  return dispatcher.dispatch(event, recipients, { excludeUid: options?.excludeUid });
}

async function persistNotificationFailureDlq(params: {
  db?: Firestore;
  event: NotificationEvent;
  failedRecipients: NotificationRecipient[];
  errors: string[];
}): Promise<void> {
  const { event, failedRecipients, errors } = params;
  if (failedRecipients.length === 0) return;
  try {
    const db = params.db ?? getAdminDb();
    const storedCompanyId =
      event.scope === 'platform' || event.companyId === 'PLATFORM' ? 'PLATFORM' : event.companyId;
    const dlqId = makeNotificationId(`notif_dlq:${event.idempotencyKey}`, 'dlq');
    const nowIso = new Date().toISOString();
    await db.doc(`companies/${storedCompanyId}/notification_failures/${dlqId}`).set(
      {
        id: dlqId,
        companyId: storedCompanyId,
        scope: event.scope || (storedCompanyId === 'PLATFORM' ? 'platform' : 'tenant'),
        eventType: event.eventType,
        idempotencyKey: event.idempotencyKey,
        event: {
          eventType: event.eventType,
          companyId: storedCompanyId,
          scope: event.scope || (storedCompanyId === 'PLATFORM' ? 'platform' : 'tenant'),
          category: event.category,
          title: event.title,
          message: event.message,
          entityType: event.entityType ?? null,
          entityId: event.entityId ?? null,
          actionUrl: event.actionUrl ?? null,
          idempotencyKey: event.idempotencyKey,
          priority: event.priority === 'important' ? 'important' : 'normal',
        },
        failedRecipients: failedRecipients.map((r) => ({
          uid: r.uid,
          companyId: r.companyId || storedCompanyId,
          ...(r.employeeId ? { employeeId: r.employeeId } : {}),
          ...(r.role ? { role: r.role } : {}),
        })),
        failedCount: failedRecipients.length,
        errors: errors.slice(0, 10),
        status: 'pending_retry',
        attempts: 1,
        createdAt: nowIso,
        lastAttemptAt: nowIso,
      },
      { merge: true }
    );
  } catch (dlqErr: any) {
    console.warn(
      `[notification] unable to persist failure record event=${event.eventType} reason=${String(
        dlqErr?.message || 'unknown'
      ).slice(0, 120)}`
    );
  }
}

/**
 * Retries pending dead-letter notification deliveries idempotently using a
 * short transactional lease so concurrent workers cannot process the same record.
 */
export async function retryFailedNotifications(
  db: Firestore,
  companyId: string,
  limit = 20,
  options?: {
    maxExecutionMs?: number;
    leaseTtlMs?: number;
    dispatcher?: NotificationDispatcher;
  }
): Promise<{
  attempted: number;
  resolved: number;
  stillFailing: number;
  exhausted: number;
  skippedLocked: number;
  delivered: number;
  skippedDuplicate: number;
}> {
  const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
  const startMs = Date.now();
  const maxExecutionMs = Math.max(100, options?.maxExecutionMs ?? 10_000);
  const leaseTtlMs = Math.max(1_000, options?.leaseTtlMs ?? 30_000);

  const snap = await db
    .collection(`companies/${companyId}/notification_failures`)
    .where('status', '==', 'pending_retry')
    .limit(safeLimit)
    .get();

  let attempted = 0;
  let resolved = 0;
  let stillFailing = 0;
  let exhausted = 0;
  let skippedLocked = 0;
  let delivered = 0;
  let skippedDuplicate = 0;

  for (const doc of snap.docs) {
    if (Date.now() - startMs >= maxExecutionMs) {
      break;
    }

    const claimOwnerId = `dlq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const claimResult = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(doc.ref);
      if (!fresh.exists) return { claimed: false as const, data: null };
      const d = fresh.data() || {};
      const nowMs = Date.now();
      if (d.status !== 'pending_retry' || Number(d.retryLeaseUntilMs || 0) > nowMs) {
        return { claimed: false as const, data: null };
      }
      tx.set(
        doc.ref,
        {
          retryClaimedBy: claimOwnerId,
          retryLeaseUntilMs: nowMs + leaseTtlMs,
        },
        { merge: true }
      );
      return { claimed: true as const, data: d };
    });

    if (!claimResult.claimed || !claimResult.data) {
      skippedLocked += 1;
      continue;
    }

    attempted += 1;
    const data = claimResult.data;

    try {
      const event = data.event as NotificationEvent | undefined;
      const recipients = Array.isArray(data.failedRecipients)
        ? (data.failedRecipients as NotificationRecipient[])
        : [];
      if (!event || recipients.length === 0) {
        await db.runTransaction(async (tx) => {
          const fresh = await tx.get(doc.ref);
          if (!fresh.exists || String(fresh.data()?.retryClaimedBy || '') !== claimOwnerId) return;
          tx.set(
            doc.ref,
            {
              status: 'resolved',
              resolvedAt: new Date().toISOString(),
              retryClaimedBy: null,
              retryLeaseUntilMs: 0,
            },
            { merge: true }
          );
        });
        resolved += 1;
        continue;
      }

      const res = await dispatchNotification(event, recipients, {
        db,
        dispatcher: options?.dispatcher,
      });
      const inApp = res[0];
      delivered += inApp?.delivered || 0;
      skippedDuplicate += inApp?.skippedDuplicate || 0;
      const nowIso = new Date().toISOString();

      if ((inApp?.failed || 0) === 0) {
        await db.runTransaction(async (tx) => {
          const fresh = await tx.get(doc.ref);
          if (!fresh.exists || String(fresh.data()?.retryClaimedBy || '') !== claimOwnerId) return;
          tx.set(
            doc.ref,
            {
              status: 'resolved',
              resolvedAt: nowIso,
              lastAttemptAt: nowIso,
              attempts: Number(data.attempts || 1) + 1,
              failedRecipients: [],
              failedCount: 0,
              retryClaimedBy: null,
              retryLeaseUntilMs: 0,
            },
            { merge: true }
          );
        });
        resolved += 1;
      } else {
        const nextAttempts = Number(data.attempts || 1) + 1;
        const isExhausted = nextAttempts >= MAX_DLQ_ATTEMPTS;
        await db.runTransaction(async (tx) => {
          const fresh = await tx.get(doc.ref);
          if (!fresh.exists || String(fresh.data()?.retryClaimedBy || '') !== claimOwnerId) return;
          tx.set(
            doc.ref,
            {
              status: isExhausted ? 'exhausted' : 'pending_retry',
              lastAttemptAt: nowIso,
              attempts: nextAttempts,
              failedRecipients: inApp?.failedRecipients || recipients,
              failedCount: inApp?.failed || recipients.length,
              errors: (inApp?.errors || []).slice(0, 10),
              retryClaimedBy: null,
              retryLeaseUntilMs: 0,
            },
            { merge: true }
          );
        });
        stillFailing += 1;
        if (isExhausted) exhausted += 1;
      }
    } catch (err: any) {
      const nextAttempts = Number(data.attempts || 1) + 1;
      const isExhausted = nextAttempts >= MAX_DLQ_ATTEMPTS;
      const nowIso = new Date().toISOString();
      await db
        .runTransaction(async (tx) => {
          const fresh = await tx.get(doc.ref);
          if (!fresh.exists || String(fresh.data()?.retryClaimedBy || '') !== claimOwnerId) return;
          tx.set(
            doc.ref,
            {
              status: isExhausted ? 'exhausted' : 'pending_retry',
              lastAttemptAt: nowIso,
              attempts: nextAttempts,
              errors: [String(err?.message || 'retry_failed').slice(0, 120)],
              retryClaimedBy: null,
              retryLeaseUntilMs: 0,
            },
            { merge: true }
          );
        })
        .catch(() => {});
      stillFailing += 1;
      if (isExhausted) exhausted += 1;
    }
  }

  return {
    attempted,
    resolved,
    stillFailing,
    exhausted,
    skippedLocked,
    delivered,
    skippedDuplicate,
  };
}

/**
 * Non-blocking, failure-isolated wrapper for calling from API handlers after a
 * primary business transaction succeeds. Persists failed deliveries for retry.
 */
export async function dispatchNotificationSafely(
  event: NotificationEvent,
  recipients: NotificationRecipient[],
  options?: { db?: Firestore; excludeUid?: string | null; dispatcher?: NotificationDispatcher }
): Promise<NotificationDeliveryResult[] | null> {
  try {
    const results = await dispatchNotification(event, recipients, options);
    const failed = results.filter((r) => r.failed > 0);
    if (failed.length > 0) {
      console.warn(
        `[notification] partial delivery failure event=${event.eventType} company=${event.companyId} channels=${failed
          .map((f) => `${f.channel}:${f.failed}`)
          .join(',')}`
      );
      const remaining = failed.flatMap((f) => f.failedRecipients || []);
      const errors = failed.flatMap((f) => f.errors || []);
      await persistNotificationFailureDlq({
        db: options?.db,
        event,
        failedRecipients: remaining.length > 0 ? remaining : recipients,
        errors,
      });
    }
    return results;
  } catch (err: any) {
    const errMsg = String(err?.message || 'unknown').slice(0, 120);
    console.warn(
      `[notification] dispatch skipped after error event=${event.eventType} company=${event.companyId} reason=${errMsg}`
    );
    await persistNotificationFailureDlq({
      db: options?.db,
      event,
      failedRecipients: recipients,
      errors: [errMsg],
    });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Recipient Resolvers (bounded, tenant-scoped, Firebase Auth UID based)
// ---------------------------------------------------------------------------

function toEmployeeRole(raw: unknown): 'admin' | 'manager' | 'employee' {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'admin') return 'admin';
  if (val === 'manager') return 'manager';
  return 'employee';
}

export async function resolveEmployeeRecipient(
  db: Firestore,
  companyId: string,
  employeeId: string
): Promise<NotificationRecipient | null> {
  const cleanCompany = String(companyId || '').trim();
  const cleanEmp = String(employeeId || '').trim();
  if (!cleanCompany || !cleanEmp) return null;

  const snap = await db.doc(`companies/${cleanCompany}/employees/${cleanEmp}`).get();
  if (!snap.exists) return null;
  const data = snap.data() || {};
  if (data.status === 'Inactive') return null;
  const uid = String(data.authUid || '').trim();
  if (!uid) return null;

  return {
    uid,
    role: toEmployeeRole(data.role),
    companyId: cleanCompany,
    employeeId: cleanEmp,
  };
}

export async function resolveCompanyAdminRecipients(
  db: Firestore,
  companyId: string
): Promise<NotificationRecipient[]> {
  const cleanCompany = String(companyId || '').trim();
  if (!cleanCompany || cleanCompany === 'PLATFORM') return [];

  const snap = await db
    .collection(`companies/${cleanCompany}/employees`)
    .where('role', '==', 'admin')
    .limit(MAX_RECIPIENTS_QUERY)
    .get();

  const recipients: NotificationRecipient[] = [];
  for (const d of snap.docs) {
    const data = d.data() || {};
    if (data.status === 'Inactive') continue;
    const uid = String(data.authUid || '').trim();
    if (!uid) continue;
    recipients.push({
      uid,
      role: 'admin',
      companyId: cleanCompany,
      employeeId: d.id,
    });
  }
  return dedupeRecipients(recipients);
}

/**
 * Resolves the assigned active manager for an employee. If `fallbackToAdmins` is true
 * and no active manager is assigned, returns active Company Admins instead.
 */
export async function resolveApproverRecipients(
  db: Firestore,
  companyId: string,
  employeeId: string,
  options?: { managerEmployeeIdHint?: string | null; fallbackToAdmins?: boolean }
): Promise<NotificationRecipient[]> {
  const cleanCompany = String(companyId || '').trim();
  if (!cleanCompany) return [];

  let managerEmpId = String(options?.managerEmployeeIdHint || '').trim();
  if (!managerEmpId && employeeId) {
    const empSnap = await db.doc(`companies/${cleanCompany}/employees/${employeeId}`).get();
    if (empSnap.exists) {
      managerEmpId = String(empSnap.data()?.managerEmployeeId || '').trim();
    }
  }

  if (managerEmpId) {
    const manager = await resolveEmployeeRecipient(db, cleanCompany, managerEmpId);
    if (manager) return [manager];
  }

  if (options?.fallbackToAdmins !== false) {
    return resolveCompanyAdminRecipients(db, cleanCompany);
  }
  return [];
}

export async function resolveSuperAdminRecipients(db: Firestore): Promise<NotificationRecipient[]> {
  const snap = await db
    .collection('sys_super_admins')
    .where('status', '==', 'Active')
    .limit(MAX_RECIPIENTS_QUERY)
    .get();

  const recipients: NotificationRecipient[] = [];
  for (const d of snap.docs) {
    const data = d.data() || {};
    const uid = String(data.authUid || '').trim();
    if (!uid) continue;
    recipients.push({
      uid,
      role: 'super_admin',
      companyId: 'PLATFORM',
      employeeId: d.id,
    });
  }
  return dedupeRecipients(recipients);
}
