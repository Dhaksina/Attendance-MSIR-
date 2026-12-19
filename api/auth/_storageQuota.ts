import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  dispatchNotificationSafely,
  resolveSuperAdminRecipients,
} from '../_lib/notificationService';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import {
  abortStorageReservation,
  classifyCompanyStoragePath,
  commitStorageReservation,
  computeStorageWarningLevel,
  deleteTenantStorageObject,
  normalizeCategoryBytes,
  reconcileCompanyStorage,
  reserveStorageQuota,
} from '../_lib/storageQuota.js';

const MAX_BYTES_BY_CATEGORY: Record<'avatars' | 'claims' | 'leaves', number> = {
  avatars: 2 * 1024 * 1024,
  claims: 5 * 1024 * 1024,
  leaves: 5 * 1024 * 1024,
};

export default async function handleStorageQuota(req: VercelRequest, res: VercelResponse) {
  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin', 'manager', 'employee']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Authentication required.',
    });
  }

  const op = String((req.query as any)?.op || (req.body as any)?.op || '').trim().toLowerCase();
  const body = (req.body || {}) as Record<string, any>;
  const db = getAdminDb();

  if (body.companyId && String(body.companyId).trim().toUpperCase() !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company storage access denied.' });
  }

  if (op === 'storage-status') {
    if (req.method !== 'GET' && req.method !== 'POST') {
      return sendJson(res, 405, { error: 'Method not allowed.' });
    }
    const compSnap = await db.doc(`companies/${caller.companyId}`).get();
    if (!compSnap.exists) {
      return sendJson(res, 404, { error: `Company "${caller.companyId}" not found.` });
    }
    const data = compSnap.data() || {};
    const quotaBytes =
      typeof data.storageQuotaBytes === 'number' && Number.isFinite(data.storageQuotaBytes) && data.storageQuotaBytes > 0
        ? Math.round(data.storageQuotaBytes)
        : null;
    const usedBytes = Math.max(0, Math.round(Number(data.storageUsedBytes || 0)));
    const reservedBytes = Math.max(0, Math.round(Number(data.storageReservedBytes || 0)));
    const fileCount = Math.max(0, Math.round(Number(data.storageFileCount || 0)));
    const categoryBytes = normalizeCategoryBytes(data.storageCategoryBytes);
    const { usagePercent, warningLevel } = computeStorageWarningLevel(usedBytes, quotaBytes);

    let requests: Array<Record<string, any>> = [];
    if (caller.role === 'admin') {
      const reqSnap = await db
        .collection('companies/PLATFORM/storage_requests')
        .where('companyId', '==', caller.companyId)
        .limit(50)
        .get();
      requests = reqSnap.docs
        .map((d) => ({ id: d.id, ...(d.data() || {}) }))
        .sort((a: any, b: any) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    }

    return sendJson(res, 200, {
      success: true,
      companyId: caller.companyId,
      storageQuotaBytes: quotaBytes,
      storageUsedBytes: usedBytes,
      storageReservedBytes: reservedBytes,
      storageFileCount: fileCount,
      storageCategoryBytes: categoryBytes,
      storageReconciledAt: data.storageReconciledAt || null,
      usagePercent,
      warningLevel,
      requests,
    });
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  if (op === 'storage-reserve') {
    const category = String(body.category || '').trim().toLowerCase() as 'avatars' | 'claims' | 'leaves';
    const storagePath = String(body.storagePath || '').trim();
    const expectedBytes = Math.round(Number(body.fileSizeBytes));

    if (!['avatars', 'claims', 'leaves'].includes(category)) {
      return sendJson(res, 400, { error: 'Invalid upload category.' });
    }
    const maxAllowed = MAX_BYTES_BY_CATEGORY[category];
    if (!Number.isFinite(expectedBytes) || expectedBytes <= 0 || expectedBytes > maxAllowed) {
      return sendJson(res, 400, {
        error: `Invalid fileSizeBytes. Must be between 1 and ${maxAllowed} bytes for ${category}.`,
      });
    }

    const detectedCategory = classifyCompanyStoragePath(caller.companyId, storagePath);
    if (detectedCategory !== category) {
      return sendJson(res, 403, { error: 'Forbidden: storagePath does not match company or category.' });
    }

    // Enforce employee-level ownership on path (Admin may upload avatars for employees)
    const empPrefix = `companies/${caller.companyId}/${category}/${caller.employeeId}/`;
    if (!(storagePath.startsWith(empPrefix) || (category === 'avatars' && caller.role === 'admin'))) {
      return sendJson(res, 403, { error: 'Forbidden: cannot reserve upload path for another employee.' });
    }

    try {
      const result = await reserveStorageQuota({
        db,
        companyId: caller.companyId,
        employeeId: caller.employeeId,
        category,
        storagePath,
        expectedBytes,
      });
      return sendJson(res, 200, { success: true, ...result });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Unable to reserve storage quota.',
        code: err?.code,
      });
    }
  }

  if (op === 'storage-commit') {
    const reservationId = String(body.reservationId || '').trim();
    const storagePath = String(body.storagePath || '').trim();
    if (!reservationId || !storagePath) {
      return sendJson(res, 400, { error: 'reservationId and storagePath are required.' });
    }
    try {
      const result = await commitStorageReservation({
        db,
        companyId: caller.companyId,
        employeeId: caller.employeeId,
        reservationId,
        storagePath,
      });
      return sendJson(res, 200, { success: true, ...result });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Unable to commit storage upload.',
      });
    }
  }

  if (op === 'storage-abort') {
    const reservationId = String(body.reservationId || '').trim();
    if (!reservationId) {
      return sendJson(res, 400, { error: 'reservationId is required.' });
    }
    try {
      const result = await abortStorageReservation({
        db,
        companyId: caller.companyId,
        reservationId,
      });
      return sendJson(res, 200, { success: true, ...result });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Unable to abort storage reservation.',
      });
    }
  }

  if (op === 'storage-request') {
    if (caller.role !== 'admin') {
      return sendJson(res, 403, { error: 'Forbidden: Company Admin access required.' });
    }
    const requestedQuotaBytes = Math.round(Number(body.requestedQuotaBytes));
    const reason = String(body.reason || '').trim().slice(0, 500);
    if (!Number.isSafeInteger(requestedQuotaBytes) || requestedQuotaBytes <= 0) {
      return sendJson(res, 400, { error: 'requestedQuotaBytes must be a positive integer.' });
    }
    if (reason.length < 5) {
      return sendJson(res, 400, { error: 'Please provide a reason (at least 5 characters).' });
    }

    const compRef = db.doc(`companies/${caller.companyId}`);
    const existingPendingSnap = await db
      .collection('companies/PLATFORM/storage_requests')
      .where('companyId', '==', caller.companyId)
      .where('status', '==', 'Pending')
      .limit(1)
      .get();
    if (!existingPendingSnap.empty) {
      return sendJson(res, 409, {
        error: 'A pending storage increase request already exists for this company.',
      });
    }

    const requestId = `sreq_${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();
    const clientIp = getClientIp(req);

    try {
      let createdReq: Record<string, any> = {};
      await db.runTransaction(async (tx) => {
        const compSnap = await tx.get(compRef);
        if (!compSnap.exists) {
          throw Object.assign(new Error(`Company "${caller.companyId}" not found.`), { statusCode: 404 });
        }
        const compData = compSnap.data() || {};
        const currentQuotaBytes =
          typeof compData.storageQuotaBytes === 'number' && compData.storageQuotaBytes > 0
            ? Math.round(compData.storageQuotaBytes)
            : null;
        if (currentQuotaBytes !== null && requestedQuotaBytes <= currentQuotaBytes) {
          throw Object.assign(
            new Error('Requested quota must be greater than your current storage allocation.'),
            { statusCode: 400 }
          );
        }

        createdReq = {
          requestId,
          companyId: caller.companyId,
          companyName: String(compData.companyName || compData.name || caller.companyId),
          requestedByEmployeeId: caller.employeeId,
          currentQuotaBytes,
          currentUsedBytes: Math.max(0, Math.round(Number(compData.storageUsedBytes || 0))),
          requestedQuotaBytes,
          reason,
          status: 'Pending',
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        tx.set(db.doc(`companies/PLATFORM/storage_requests/${requestId}`), createdReq);
        appendAuditLogInTx(tx, db, {
          companyId: caller.companyId,
          actorEmployeeId: caller.employeeId,
          actorRole: caller.role,
          action: 'STORAGE_QUOTA_REQUESTED',
          targetType: 'storage_request',
          targetId: requestId,
          ipAddress: clientIp,
          after: {
            currentQuotaBytes,
            requestedQuotaBytes,
            reason,
          },
        });
      });

      const superAdmins = await resolveSuperAdminRecipients(db);
      await dispatchNotificationSafely(
        {
          eventType: 'STORAGE_QUOTA_REQUESTED',
          companyId: 'PLATFORM',
          scope: 'platform',
          category: 'system',
          title: 'Storage Quota Increase Requested',
          message: `${createdReq.companyName || caller.companyId} requested an additional storage quota increase.`,
          entityType: 'storage_request',
          entityId: requestId,
          actionUrl: '/super-admin-dashboard?tab=storage',
          idempotencyKey: `storage_req:${requestId}`,
        },
        superAdmins,
        { db }
      );

      return sendJson(res, 201, { success: true, request: createdReq });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Unable to submit storage request.',
      });
    }
  }

  if (op === 'storage-delete') {
    const storagePath = String(body.storagePath || '').trim();
    if (!storagePath) {
      return sendJson(res, 400, { error: 'storagePath is required.' });
    }
    try {
      const result = await deleteTenantStorageObject({
        db,
        companyId: caller.companyId,
        storagePath,
        actorId: caller.employeeId,
        actorRole: caller.role,
        ipAddress: getClientIp(req),
      });
      return sendJson(res, 200, { success: true, ...result });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Unable to delete storage object.',
      });
    }
  }

  if (op === 'storage-reconcile') {
    if (caller.role !== 'admin') {
      return sendJson(res, 403, { error: 'Forbidden: Company Admin access required.' });
    }
    try {
      const result = await reconcileCompanyStorage({
        db,
        companyId: caller.companyId,
        actorId: caller.employeeId,
        actorRole: 'admin',
        ipAddress: getClientIp(req),
      });
      return sendJson(res, 200, { success: true, ...result });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Unable to reconcile storage usage.',
      });
    }
  }

  return sendJson(res, 400, { error: `Unknown storage operation "${op}".` });
}
