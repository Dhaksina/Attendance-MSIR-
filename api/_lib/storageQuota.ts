import crypto from 'node:crypto';
import { FieldValue, Firestore } from 'firebase-admin/firestore';
import {
  dispatchNotificationSafely,
  resolveCompanyAdminRecipients,
} from './notificationService';
import {
  appendAuditLogInTx,
  getAdminStorageBucket,
  sha256,
} from './firebaseAdmin.js';

export type StorageCategory = 'branding' | 'claims' | 'avatars' | 'leaves' | 'other';
export type StorageWarningLevel = 'none' | 'warning_80' | 'warning_90' | 'blocked_100';

export interface StorageCategoryBytes {
  branding: number;
  claims: number;
  avatars: number;
  leaves: number;
  other: number;
}

export const EMPTY_CATEGORY_BYTES: StorageCategoryBytes = {
  branding: 0,
  claims: 0,
  avatars: 0,
  leaves: 0,
  other: 0,
};

export const RESERVATION_TTL_MS = 120 * 1000; // 2 minutes

export function normalizeCategoryBytes(raw: any): StorageCategoryBytes {
  return {
    branding: Math.max(0, Math.round(Number(raw?.branding || 0))) || 0,
    claims: Math.max(0, Math.round(Number(raw?.claims || 0))) || 0,
    avatars: Math.max(0, Math.round(Number(raw?.avatars || 0))) || 0,
    leaves: Math.max(0, Math.round(Number(raw?.leaves || 0))) || 0,
    other: Math.max(0, Math.round(Number(raw?.other || 0))) || 0,
  };
}

export function classifyCompanyStoragePath(
  companyId: string,
  storagePath: string
): StorageCategory | null {
  if (!storagePath || storagePath.includes('..') || storagePath.includes('//')) return null;
  if (storagePath.startsWith(`company-branding/${companyId}/`)) return 'branding';
  if (storagePath.startsWith(`companies/${companyId}/claims/`)) return 'claims';
  if (storagePath.startsWith(`companies/${companyId}/avatars/`)) return 'avatars';
  if (storagePath.startsWith(`companies/${companyId}/leaves/`)) return 'leaves';
  if (storagePath.startsWith(`companies/${companyId}/`)) return 'other';
  return null;
}

export function computeStorageWarningLevel(
  usedBytes: number,
  quotaBytes: number | null | undefined
): { usagePercent: number; warningLevel: StorageWarningLevel } {
  if (typeof quotaBytes !== 'number' || !Number.isFinite(quotaBytes) || quotaBytes <= 0) {
    return { usagePercent: 0, warningLevel: 'none' };
  }
  const safeUsed = Math.max(0, usedBytes);
  const pct = Math.min(999, Math.round((safeUsed / quotaBytes) * 1000) / 10);
  if (safeUsed >= quotaBytes) {
    return { usagePercent: pct, warningLevel: 'blocked_100' };
  }
  if (safeUsed >= quotaBytes * 0.9) {
    return { usagePercent: pct, warningLevel: 'warning_90' };
  }
  if (safeUsed >= quotaBytes * 0.8) {
    return { usagePercent: pct, warningLevel: 'warning_80' };
  }
  return { usagePercent: pct, warningLevel: 'none' };
}

export async function expireStaleReservationsForCompany(
  db: Firestore,
  companyId: string,
  nowMs: number = Date.now()
): Promise<number> {
  const resSnap = await db
    .collection(`companies/${companyId}/storage_reservations`)
    .where('status', '==', 'reserved')
    .limit(100)
    .get();

  let reclaimedBytes = 0;
  const expiredDocs = resSnap.docs.filter((d) => Number(d.data()?.expiresAtMs || 0) <= nowMs);
  if (expiredDocs.length === 0) return 0;

  await db.runTransaction(async (tx) => {
    const companyRef = db.doc(`companies/${companyId}`);
    const compSnap = await tx.get(companyRef);
    const curReserved = Math.max(0, Math.round(Number(compSnap.data()?.storageReservedBytes || 0)));

    let reclaimedInTx = 0;
    for (const d of expiredDocs) {
      const fresh = await tx.get(d.ref);
      const data = fresh.data();
      if (fresh.exists && data?.status === 'reserved' && Number(data?.expiresAtMs || 0) <= nowMs) {
        const expBytes = Math.max(0, Math.round(Number(data?.expectedBytes || 0)));
        reclaimedInTx += expBytes;
        tx.update(d.ref, {
          status: 'expired',
          expiredAtMs: nowMs,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    }

    reclaimedBytes = reclaimedInTx;
    if (compSnap.exists && reclaimedInTx > 0) {
      tx.update(companyRef, {
        storageReservedBytes: Math.max(0, curReserved - reclaimedInTx),
      });
    }
  });

  return reclaimedBytes;
}

export async function reserveStorageQuota(params: {
  db: Firestore;
  companyId: string;
  employeeId: string;
  category: StorageCategory;
  storagePath: string;
  expectedBytes: number;
}): Promise<{
  reservationId: string;
  usedBytes: number;
  reservedBytes: number;
  quotaBytes: number | null;
  usagePercent: number;
  warningLevel: StorageWarningLevel;
}> {
  const { db, companyId, employeeId, category, storagePath, expectedBytes } = params;
  const nowMs = Date.now();
  const reservationId = `sres_${crypto.randomUUID()}`;
  const companyRef = db.doc(`companies/${companyId}`);
  const resRef = db.doc(`companies/${companyId}/storage_reservations/${reservationId}`);

  // Best-effort reclaim of any expired reservations before evaluating quota
  await expireStaleReservationsForCompany(db, companyId, nowMs).catch(() => 0);

  let outQuota: number | null = null;
  let outUsed = 0;
  let outReserved = 0;

  await db.runTransaction(async (tx) => {
    const compSnap = await tx.get(companyRef);
    if (!compSnap.exists) {
      throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
    }
    const compData = compSnap.data() || {};
    const rawQuota = compData.storageQuotaBytes;
    const quotaBytes =
      typeof rawQuota === 'number' && Number.isFinite(rawQuota) && rawQuota > 0
        ? Math.round(rawQuota)
        : null;
    const usedBytes = Math.max(0, Math.round(Number(compData.storageUsedBytes || 0)));
    const reservedBytes = Math.max(0, Math.round(Number(compData.storageReservedBytes || 0)));

    if (quotaBytes !== null && usedBytes + reservedBytes + expectedBytes > quotaBytes) {
      throw Object.assign(
        new Error(
          `Storage quota exceeded (100% limit reached). Used ${usedBytes} of ${quotaBytes} bytes. Contact your Company Admin or request additional storage.`
        ),
        { statusCode: 403, code: 'STORAGE_QUOTA_EXCEEDED' }
      );
    }

    const nextReserved = reservedBytes + expectedBytes;
    tx.update(companyRef, {
      storageReservedBytes: nextReserved,
    });
    tx.set(resRef, {
      reservationId,
      companyId,
      employeeId,
      category,
      storagePath,
      expectedBytes,
      status: 'reserved',
      createdAtMs: nowMs,
      expiresAtMs: nowMs + RESERVATION_TTL_MS,
      updatedAt: FieldValue.serverTimestamp(),
    });

    outQuota = quotaBytes;
    outUsed = usedBytes;
    outReserved = nextReserved;
  });

  const { usagePercent, warningLevel } = computeStorageWarningLevel(outUsed + outReserved, outQuota);
  return {
    reservationId,
    usedBytes: outUsed,
    reservedBytes: outReserved,
    quotaBytes: outQuota,
    usagePercent,
    warningLevel,
  };
}

export async function commitStorageReservation(params: {
  db: Firestore;
  companyId: string;
  employeeId: string;
  reservationId: string;
  storagePath: string;
}): Promise<{
  alreadyCommitted: boolean;
  actualBytes: number;
  usedBytes: number;
  quotaBytes: number | null;
}> {
  const { db, companyId, employeeId, reservationId, storagePath } = params;
  const category = classifyCompanyStoragePath(companyId, storagePath);
  if (!category) {
    throw Object.assign(new Error('Invalid or cross-tenant storage path.'), { statusCode: 403 });
  }

  const bucket = getAdminStorageBucket();
  const file = bucket.file(storagePath);
  const [exists] = await file.exists();
  if (!exists) {
    throw Object.assign(new Error('Uploaded storage object was not found.'), { statusCode: 404 });
  }
  const [metadata] = await file.getMetadata();
  const actualBytes = Math.max(0, Math.round(Number(metadata?.size || 0)));
  if (actualBytes <= 0) {
    throw Object.assign(new Error('Uploaded storage object is empty.'), { statusCode: 400 });
  }

  const companyRef = db.doc(`companies/${companyId}`);
  const resRef = db.doc(`companies/${companyId}/storage_reservations/${reservationId}`);
  const objRef = db.doc(`companies/${companyId}/storage_objects/${sha256(storagePath)}`);
  const nowIso = new Date().toISOString();

  let alreadyCommitted = false;
  let outUsed = 0;
  let outQuota: number | null = null;
  let cleanupReason: { statusCode: number; message: string; code?: string } | null = null;
  const nowMs = Date.now();

  await db.runTransaction(async (tx) => {
    const [compSnap, resSnap, objSnap] = await Promise.all([
      tx.get(companyRef),
      tx.get(resRef),
      tx.get(objRef),
    ]);
    if (!compSnap.exists) {
      throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
    }
    const compData = compSnap.data() || {};
    const rawQuota = compData.storageQuotaBytes;
    outQuota =
      typeof rawQuota === 'number' && Number.isFinite(rawQuota) && rawQuota > 0
        ? Math.round(rawQuota)
        : null;
    const curUsed = Math.max(0, Math.round(Number(compData.storageUsedBytes || 0)));
    const curReserved = Math.max(0, Math.round(Number(compData.storageReservedBytes || 0)));
    const curCount = Math.max(0, Math.round(Number(compData.storageFileCount || 0)));
    const catBytes = normalizeCategoryBytes(compData.storageCategoryBytes);

    if (!resSnap.exists) {
      throw Object.assign(new Error('Storage reservation not found.'), { statusCode: 404 });
    }
    const resData = resSnap.data() || {};
    if (resData.companyId !== companyId || resData.storagePath !== storagePath) {
      throw Object.assign(new Error('Storage reservation does not match company or path.'), { statusCode: 403 });
    }

    // Idempotent commit check
    if (resData.status === 'committed' || objSnap.exists) {
      alreadyCommitted = true;
      outUsed = curUsed;
      return;
    }

    const expectedBytes =
      resData.status === 'reserved'
        ? Math.max(0, Math.round(Number(resData.expectedBytes || 0)))
        : 0;
    const nextReserved = Math.max(0, curReserved - expectedBytes);

    // Reject late commit after expiration or abort
    if (resData.status !== 'reserved' || Number(resData.expiresAtMs || 0) <= nowMs) {
      if (resData.status === 'reserved') {
        tx.update(resRef, {
          status: 'expired',
          expiredAtMs: nowMs,
          updatedAt: FieldValue.serverTimestamp(),
        });
        tx.update(companyRef, { storageReservedBytes: nextReserved });
      }
      cleanupReason = {
        statusCode: 410,
        message: 'Storage reservation expired or aborted. Please retry the upload.',
        code: 'RESERVATION_EXPIRED',
      };
      return;
    }

    // Reject if actual uploaded bytes exceed configured quota
    if (outQuota !== null && curUsed + nextReserved + actualBytes > outQuota) {
      tx.update(resRef, {
        status: 'aborted',
        abortedAt: nowIso,
        updatedAt: FieldValue.serverTimestamp(),
      });
      tx.update(companyRef, { storageReservedBytes: nextReserved });
      cleanupReason = {
        statusCode: 403,
        message: 'Uploaded file exceeds remaining company storage quota.',
        code: 'STORAGE_QUOTA_EXCEEDED',
      };
      return;
    }

    const nextUsed = curUsed + actualBytes;
    const nextCat: StorageCategoryBytes = {
      ...catBytes,
      [category]: catBytes[category] + actualBytes,
    };

    tx.update(resRef, {
      status: 'committed',
      actualBytes,
      committedAt: nowIso,
      updatedAt: FieldValue.serverTimestamp(),
    });
    tx.set(objRef, {
      companyId,
      employeeId,
      category,
      storagePath,
      sizeBytes: actualBytes,
      reservationId,
      createdAt: nowIso,
    });
    tx.update(companyRef, {
      storageUsedBytes: nextUsed,
      storageReservedBytes: nextReserved,
      storageFileCount: curCount + 1,
      storageCategoryBytes: nextCat,
    });

    outUsed = nextUsed;
  });

  if (cleanupReason) {
    await file.delete({ ignoreNotFound: true }).catch(() => {});
    const cr = cleanupReason as { statusCode: number; message: string; code?: string };
    throw Object.assign(new Error(cr.message), { statusCode: cr.statusCode, code: cr.code });
  }

  if (!alreadyCommitted && outQuota !== null && outQuota > 0) {
    const { usagePercent, warningLevel } = computeStorageWarningLevel(outUsed, outQuota);
    if (warningLevel !== 'none') {
      const admins = await resolveCompanyAdminRecipients(db, companyId);
      const todayKey = new Date().toISOString().slice(0, 10);
      await dispatchNotificationSafely(
        {
          eventType: 'STORAGE_QUOTA_WARNING',
          companyId,
          category: 'system',
          title:
            warningLevel === 'blocked_100'
              ? 'Storage Quota Reached (100%)'
              : `Storage Quota Warning (${usagePercent}%)`,
          message:
            warningLevel === 'blocked_100'
              ? 'Your company storage quota is full. Request additional storage to continue uploading files.'
              : `Your company has used ${usagePercent}% of its allocated storage quota.`,
          entityType: 'company',
          entityId: companyId,
          actionUrl: '/settings?tab=storage',
          idempotencyKey: `storage_warn:${companyId}:${warningLevel}:${todayKey}`,
          priority: 'important',
        },
        admins,
        { db }
      );
    }
  }

  return {
    alreadyCommitted,
    actualBytes,
    usedBytes: outUsed,
    quotaBytes: outQuota,
  };
}

export async function abortStorageReservation(params: {
  db: Firestore;
  companyId: string;
  reservationId: string;
}): Promise<{ aborted: boolean }> {
  const { db, companyId, reservationId } = params;
  const companyRef = db.doc(`companies/${companyId}`);
  const resRef = db.doc(`companies/${companyId}/storage_reservations/${reservationId}`);
  let pathToCleanup: string | null = null;
  let aborted = false;

  await db.runTransaction(async (tx) => {
    const [compSnap, resSnap] = await Promise.all([tx.get(companyRef), tx.get(resRef)]);
    if (!resSnap.exists) return;
    const resData = resSnap.data() || {};
    if (resData.companyId !== companyId) {
      throw Object.assign(new Error('Cross-tenant reservation abort denied.'), { statusCode: 403 });
    }
    if (resData.status !== 'reserved') return;

    const expectedBytes = Math.max(0, Math.round(Number(resData.expectedBytes || 0)));
    const curReserved = Math.max(0, Math.round(Number(compSnap.data()?.storageReservedBytes || 0)));
    pathToCleanup = typeof resData.storagePath === 'string' ? resData.storagePath : null;
    aborted = true;

    tx.update(resRef, {
      status: 'aborted',
      abortedAt: new Date().toISOString(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (compSnap.exists) {
      tx.update(companyRef, {
        storageReservedBytes: Math.max(0, curReserved - expectedBytes),
      });
    }
  });

  if (pathToCleanup && classifyCompanyStoragePath(companyId, pathToCleanup)) {
    try {
      await getAdminStorageBucket().file(pathToCleanup).delete({ ignoreNotFound: true });
    } catch {
      // Best-effort cleanup
    }
  }

  return { aborted };
}

export async function deleteTenantStorageObject(params: {
  db: Firestore;
  companyId: string;
  storagePath: string;
  actorId: string;
  actorRole: 'admin' | 'manager' | 'employee';
  ipAddress?: string;
}): Promise<{ deleted: boolean; releasedBytes: number; storageUsedBytes: number }> {
  const { db, companyId, storagePath, actorId, actorRole, ipAddress = '' } = params;
  const category = classifyCompanyStoragePath(companyId, storagePath);
  if (!category || category === 'branding') {
    throw Object.assign(new Error('Forbidden: invalid or protected storage path.'), { statusCode: 403 });
  }
  const expectedEmpPrefix = `companies/${companyId}/${category}/${actorId}/`;
  if (actorRole !== 'admin' && !storagePath.startsWith(expectedEmpPrefix)) {
    throw Object.assign(new Error('Forbidden: cannot delete another employee\'s file.'), { statusCode: 403 });
  }

  const bucket = getAdminStorageBucket();
  const file = bucket.file(storagePath);
  let storageSize = 0;
  let existedInStorage = false;
  try {
    const [exists] = await file.exists();
    if (exists) {
      existedInStorage = true;
      const [meta] = await file.getMetadata();
      storageSize = Math.max(0, Math.round(Number(meta?.size || 0)));
      await file.delete({ ignoreNotFound: true });
    }
  } catch (err: any) {
    throw Object.assign(new Error(err?.message || 'Failed to delete storage object.'), { statusCode: 500 });
  }

  const companyRef = db.doc(`companies/${companyId}`);
  const objRef = db.doc(`companies/${companyId}/storage_objects/${sha256(storagePath)}`);
  const delGuardRef = db.doc(`companies/${companyId}/storage_deletions/${sha256(storagePath)}`);

  let releasedBytes = 0;
  let outUsed = 0;
  let didDecrement = false;

  await db.runTransaction(async (tx) => {
    const [compSnap, objSnap, delSnap] = await Promise.all([
      tx.get(companyRef),
      tx.get(objRef),
      tx.get(delGuardRef),
    ]);
    if (!compSnap.exists) {
      throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
    }
    const compData = compSnap.data() || {};
    const curUsed = Math.max(0, Math.round(Number(compData.storageUsedBytes || 0)));
    const curCount = Math.max(0, Math.round(Number(compData.storageFileCount || 0)));
    const catBytes = normalizeCategoryBytes(compData.storageCategoryBytes);

    // Idempotency: if neither Storage file nor tracked metadata exists, or already deleted once, do not double-decrement
    if (delSnap.exists && !existedInStorage && !objSnap.exists) {
      outUsed = curUsed;
      return;
    }

    const trackedBytes = objSnap.exists ? Math.max(0, Math.round(Number(objSnap.data()?.sizeBytes || 0))) : 0;
    releasedBytes = trackedBytes > 0 ? trackedBytes : storageSize;
    if (existedInStorage || objSnap.exists) {
      didDecrement = true;
      outUsed = Math.max(0, curUsed - releasedBytes);
      tx.update(companyRef, {
        storageUsedBytes: outUsed,
        storageFileCount: Math.max(0, curCount - 1),
        storageCategoryBytes: {
          ...catBytes,
          [category]: Math.max(0, catBytes[category] - releasedBytes),
        },
      });
      if (objSnap.exists) tx.delete(objRef);
      tx.set(delGuardRef, {
        storagePath,
        releasedBytes,
        deletedBy: actorId,
        deletedAt: new Date().toISOString(),
      });
      appendAuditLogInTx(tx, db, {
        companyId,
        actorEmployeeId: actorId,
        actorRole,
        action: 'STORAGE_OBJECT_DELETED',
        targetType: 'storage_object',
        targetId: storagePath,
        ipAddress,
        after: { releasedBytes, category },
      });
    } else {
      outUsed = curUsed;
    }
  });

  return { deleted: didDecrement, releasedBytes, storageUsedBytes: outUsed };
}

export async function reconcileCompanyStorage(params: {
  db: Firestore;
  companyId: string;
  actorId: string;
  actorRole: 'super_admin' | 'admin';
  ipAddress?: string;
}): Promise<{
  companyId: string;
  storageUsedBytes: number;
  storageFileCount: number;
  storageCategoryBytes: StorageCategoryBytes;
  missingObjects: string[];
  untrackedObjects: string[];
  reconciledAt: string;
}> {
  const { db, companyId, actorId, actorRole, ipAddress = '' } = params;
  const companyRef = db.doc(`companies/${companyId}`);
  const preSnap = await companyRef.get();
  if (!preSnap.exists) {
    throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
  }

  const bucket = getAdminStorageBucket();
  const [companyFiles] = await bucket.getFiles({ prefix: `companies/${companyId}/` });
  const [brandingFiles] = await bucket.getFiles({ prefix: `company-branding/${companyId}/` });

  const seenPaths = new Set<string>();
  const categoryBytes: StorageCategoryBytes = { ...EMPTY_CATEGORY_BYTES };
  let totalBytes = 0;
  let fileCount = 0;

  for (const f of [...companyFiles, ...brandingFiles]) {
    if (!f.name || f.name.endsWith('/') || seenPaths.has(f.name)) continue;
    const cat = classifyCompanyStoragePath(companyId, f.name);
    if (!cat) continue;
    seenPaths.add(f.name);
    let size = Number(f.metadata?.size || 0);
    if (!Number.isFinite(size) || size === 0) {
      try {
        const [meta] = await f.getMetadata();
        size = Number(meta?.size || 0);
      } catch {
        size = 0;
      }
    }
    const safeSize = Math.max(0, Math.round(size));
    totalBytes += safeSize;
    categoryBytes[cat] += safeSize;
    fileCount += 1;
  }

  // Compare with tracked storage_objects metadata to report missingObjects & untrackedObjects
  const trackedSnap = await db.collection(`companies/${companyId}/storage_objects`).limit(500).get();
  const trackedPaths = new Set<string>();
  const missingObjects: string[] = [];
  for (const d of trackedSnap.docs) {
    const p = String(d.data()?.storagePath || '');
    if (p) {
      trackedPaths.add(p);
      if (!seenPaths.has(p)) {
        missingObjects.push(p);
      }
    }
  }
  const untrackedObjects = [...seenPaths].filter((p) => !trackedPaths.has(p));

  // Expire any lingering reservations before resetting storageReservedBytes
  await expireStaleReservationsForCompany(db, companyId, Date.now() + RESERVATION_TTL_MS + 1).catch(() => 0);

  const nowIso = new Date().toISOString();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(companyRef);
    if (!snap.exists) {
      throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
    }
    const prev = snap.data() || {};
    tx.update(companyRef, {
      storageUsedBytes: totalBytes,
      storageReservedBytes: 0,
      storageFileCount: fileCount,
      storageCategoryBytes: categoryBytes,
      storageReconciledAt: nowIso,
      updatedAt: nowIso,
    });

    appendAuditLogInTx(tx, db, {
      companyId: actorRole === 'super_admin' ? 'PLATFORM' : companyId,
      actorEmployeeId: actorId,
      actorRole,
      action: 'STORAGE_USAGE_RECONCILED',
      targetType: 'company',
      targetId: companyId,
      ipAddress,
      before: {
        storageUsedBytes: Number(prev.storageUsedBytes || 0),
        storageFileCount: Number(prev.storageFileCount || 0),
      },
      after: {
        storageUsedBytes: totalBytes,
        storageFileCount: fileCount,
        storageCategoryBytes: categoryBytes,
        missingObjectsCount: missingObjects.length,
        untrackedObjectsCount: untrackedObjects.length,
      },
    });
  });

  return {
    companyId,
    storageUsedBytes: totalBytes,
    storageFileCount: fileCount,
    storageCategoryBytes: categoryBytes,
    missingObjects,
    untrackedObjects,
    reconciledAt: nowIso,
  };
}
