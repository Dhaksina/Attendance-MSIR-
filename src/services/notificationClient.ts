import {
  collection,
  doc,
  DocumentData,
  getCountFromServer,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  QueryDocumentSnapshot,
  startAfter,
  Unsubscribe,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { getFirestoreDb } from '../lib/firebase';
import type { NotificationCategory, PersistentNotification, UserRole } from '../types';

export const NOTIFICATION_PAGE_SIZE = 50;
export const MAX_MARK_ALL_BATCH = 100;
const WRITE_BATCH_CHUNK = 50;

const VALID_CATEGORIES = new Set<NotificationCategory>([
  'attendance',
  'leave',
  'claims',
  'billing',
  'system',
]);

export function resolveClientNotificationCollection(
  role: UserRole,
  companyId: string | null
): string | null {
  if (role === 'super_admin') return 'companies/PLATFORM/notifications';
  if (!companyId || companyId === 'PLATFORM' || companyId === '__PLATFORM__') return null;
  return `companies/${companyId}/notifications`;
}

function mapSnapshotDoc(d: QueryDocumentSnapshot<DocumentData>): PersistentNotification {
  const data = d.data() || {};
  const rawCategory = String(data.category || 'system').toLowerCase() as NotificationCategory;
  return {
    id: d.id,
    recipientUid: String(data.recipientUid || ''),
    companyId: String(data.companyId || ''),
    eventType: String(data.eventType || 'SYSTEM_EVENT'),
    category: VALID_CATEGORIES.has(rawCategory) ? rawCategory : 'system',
    title: String(data.title || 'Notification'),
    message: String(data.message || ''),
    entityType: data.entityType ? String(data.entityType) : null,
    entityId: data.entityId ? String(data.entityId) : null,
    actionUrl: data.actionUrl ? String(data.actionUrl) : null,
    read: Boolean(data.read),
    readAt: data.readAt ? String(data.readAt) : null,
    createdAt: String(data.createdAt || ''),
    idempotencyKey: String(data.idempotencyKey || d.id),
    priority: data.priority === 'important' ? 'important' : 'normal',
  };
}

export interface NotificationPageResult {
  items: PersistentNotification[];
  lastDoc: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
}

export function subscribeToRecentNotifications(
  collectionPath: string,
  recipientUid: string,
  onData: (result: NotificationPageResult) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const db = getFirestoreDb();
  if (!db) {
    onError(new Error('Database connection unavailable.'));
    return () => {};
  }

  const q = query(
    collection(db, collectionPath),
    where('recipientUid', '==', recipientUid),
    orderBy('createdAt', 'desc'),
    limit(NOTIFICATION_PAGE_SIZE)
  );

  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs.map(mapSnapshotDoc);
      const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
      onData({
        items,
        lastDoc,
        hasMore: snap.docs.length === NOTIFICATION_PAGE_SIZE,
      });
    },
    (err) => {
      onError(err instanceof Error ? err : new Error('Failed to load notifications.'));
    }
  );
}

export async function fetchOlderNotifications(
  collectionPath: string,
  recipientUid: string,
  afterDoc: QueryDocumentSnapshot<DocumentData>
): Promise<NotificationPageResult> {
  const db = getFirestoreDb();
  if (!db) throw new Error('Database connection unavailable.');

  const q = query(
    collection(db, collectionPath),
    where('recipientUid', '==', recipientUid),
    orderBy('createdAt', 'desc'),
    startAfter(afterDoc),
    limit(NOTIFICATION_PAGE_SIZE)
  );

  const snap = await getDocs(q);
  const items = snap.docs.map(mapSnapshotDoc);
  const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
  return {
    items,
    lastDoc,
    hasMore: snap.docs.length === NOTIFICATION_PAGE_SIZE,
  };
}

/**
 * Fetches exact unread count via Firestore aggregation query without downloading documents.
 * Uses the (recipientUid ASC, read ASC, createdAt DESC) index.
 */
export async function fetchUnreadNotificationCount(
  collectionPath: string,
  recipientUid: string
): Promise<number> {
  const db = getFirestoreDb();
  if (!db) return 0;

  const q = query(
    collection(db, collectionPath),
    where('recipientUid', '==', recipientUid),
    where('read', '==', false)
  );
  const agg = await getCountFromServer(q);
  return Number(agg.data().count || 0);
}

export async function markNotificationReadInFirestore(
  collectionPath: string,
  notificationId: string
): Promise<void> {
  const db = getFirestoreDb();
  if (!db) throw new Error('Database connection unavailable.');
  const ref = doc(db, collectionPath, notificationId);
  await updateDoc(ref, {
    read: true,
    readAt: new Date().toISOString(),
  });
}

/**
 * Marks up to MAX_MARK_ALL_BATCH unread notifications as read in bounded Firestore write batches.
 */
export async function markNotificationsBatchReadInFirestore(
  collectionPath: string,
  recipientUid: string,
  knownUnreadIds: string[]
): Promise<number> {
  const db = getFirestoreDb();
  if (!db) throw new Error('Database connection unavailable.');

  let targetIds = Array.from(new Set(knownUnreadIds.filter(Boolean))).slice(0, MAX_MARK_ALL_BATCH);
  if (targetIds.length === 0) {
    // Fallback bounded query for unread docs beyond loaded slice
    const q = query(
      collection(db, collectionPath),
      where('recipientUid', '==', recipientUid),
      where('read', '==', false),
      orderBy('createdAt', 'desc'),
      limit(NOTIFICATION_PAGE_SIZE)
    );
    const snap = await getDocs(q);
    targetIds = snap.docs.map((d) => d.id);
  }

  if (targetIds.length === 0) return 0;

  const nowIso = new Date().toISOString();
  let updated = 0;
  for (let i = 0; i < targetIds.length; i += WRITE_BATCH_CHUNK) {
    const chunk = targetIds.slice(i, i + WRITE_BATCH_CHUNK);
    const batch = writeBatch(db);
    for (const id of chunk) {
      batch.update(doc(db, collectionPath, id), { read: true, readAt: nowIso });
    }
    await batch.commit();
    updated += chunk.length;
  }
  return updated;
}
