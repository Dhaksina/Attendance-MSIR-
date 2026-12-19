import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import {
  dispatchNotificationSafely,
  resolveCompanyAdminRecipients,
} from '../_lib/notificationService';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  normalizeCompanyCode,
  sendJson,
  SuperAdminCaller,
} from '../_lib/firebaseAdmin.js';
import {
  computeStorageWarningLevel,
  normalizeCategoryBytes,
  reconcileCompanyStorage,
} from '../_lib/storageQuota.js';

const COMPANY_ID_REGEX = /^[A-Z0-9_-]{2,24}$/;

export async function setCompanyStorageQuota(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const companyId = normalizeCompanyCode(body.companyId || '');
  if (!COMPANY_ID_REGEX.test(companyId) || companyId === 'PLATFORM' || companyId === 'SUPERADMIN') {
    return sendJson(res, 400, { error: 'Invalid companyId.' });
  }

  let nextQuotaBytes: number | null = null;
  if (body.storageQuotaBytes !== null && body.storageQuotaBytes !== undefined && body.storageQuotaBytes !== '') {
    const parsed = Math.round(Number(body.storageQuotaBytes));
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return sendJson(res, 400, {
        error: 'storageQuotaBytes must be a positive integer or null to clear.',
      });
    }
    nextQuotaBytes = parsed;
  }

  const db = getAdminDb();
  const companyRef = db.doc(`companies/${companyId}`);
  const nowIso = new Date().toISOString();
  const clientIp = getClientIp(req);

  try {
    let usedBytes = 0;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(companyRef);
      if (!snap.exists) {
        throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
      }
      const prev = snap.data() || {};
      const prevQuota =
        typeof prev.storageQuotaBytes === 'number' && prev.storageQuotaBytes > 0
          ? Math.round(prev.storageQuotaBytes)
          : null;
      usedBytes = Math.max(0, Math.round(Number(prev.storageUsedBytes || 0)));

      tx.update(companyRef, {
        storageQuotaBytes: nextQuotaBytes === null ? FieldValue.delete() : nextQuotaBytes,
        updatedAt: nowIso,
        updatedBy: caller.superAdminId,
      });

      appendAuditLogInTx(tx, db, {
        companyId: 'PLATFORM',
        actorEmployeeId: caller.superAdminId,
        actorRole: 'super_admin',
        action: 'SAAS_COMPANY_STORAGE_QUOTA_UPDATED',
        targetType: 'company',
        targetId: companyId,
        ipAddress: clientIp,
        before: { storageQuotaBytes: prevQuota },
        after: { storageQuotaBytes: nextQuotaBytes },
      });
    });

    const quotaAdmins = await resolveCompanyAdminRecipients(db, companyId);
    await dispatchNotificationSafely(
      {
        eventType: 'STORAGE_QUOTA_UPDATED',
        companyId,
        category: 'system',
        title: 'Storage Quota Updated',
        message:
          nextQuotaBytes === null
            ? 'Your company storage quota has been updated to unlimited.'
            : 'Your company storage quota allocation has been updated by the platform administrator.',
        entityType: 'company',
        entityId: companyId,
        actionUrl: '/settings?tab=storage',
        idempotencyKey: `storage_quota_set:${companyId}:${String(nextQuotaBytes)}:${new Date().toISOString().slice(0, 16)}`,
      },
      quotaAdmins,
      { db }
    );

    const { usagePercent, warningLevel } = computeStorageWarningLevel(usedBytes, nextQuotaBytes);
    return sendJson(res, 200, {
      success: true,
      companyId,
      storageQuotaBytes: nextQuotaBytes,
      storageUsedBytes: usedBytes,
      overQuota: nextQuotaBytes !== null && usedBytes > nextQuotaBytes,
      usagePercent,
      warningLevel,
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to update company storage quota.',
    });
  }
}

export async function reconcileSaasStorage(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const rawCompanyId = String(body.companyId || '').trim();
  const db = getAdminDb();
  const clientIp = getClientIp(req);

  if (rawCompanyId) {
    const companyId = normalizeCompanyCode(rawCompanyId);
    if (!COMPANY_ID_REGEX.test(companyId) || companyId === 'PLATFORM' || companyId === 'SUPERADMIN') {
      return sendJson(res, 400, { error: 'Invalid companyId.' });
    }
    try {
      const result = await reconcileCompanyStorage({
        db,
        companyId,
        actorId: caller.superAdminId,
        actorRole: 'super_admin',
        ipAddress: clientIp,
      });
      return sendJson(res, 200, { success: true, results: [result] });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Failed to reconcile company storage.',
      });
    }
  }

  // Reconcile all companies (bounded cursor loop)
  const results: Array<Record<string, any>> = [];
  let lastDocId: string | null = null;
  while (true) {
    let q = db.collection('companies').orderBy(FieldPath.documentId()).limit(50);
    if (lastDocId) {
      q = db.collection('companies').orderBy(FieldPath.documentId()).startAfter(lastDocId).limit(50);
    }
    const snap = await q.get();
    if (snap.empty) break;
    for (const d of snap.docs) {
      if (d.id === 'PLATFORM' || d.id === 'SUPERADMIN') continue;
      const r = await reconcileCompanyStorage({
        db,
        companyId: d.id,
        actorId: caller.superAdminId,
        actorRole: 'super_admin',
        ipAddress: clientIp,
      });
      results.push(r);
    }
    if (snap.docs.length < 50) break;
    lastDocId = snap.docs[snap.docs.length - 1].id;
  }

  return sendJson(res, 200, {
    success: true,
    reconciledCount: results.length,
    results,
  });
}

export async function listStorageRequests(
  _req: VercelRequest,
  res: VercelResponse,
  _caller: SuperAdminCaller
): Promise<void> {
  const db = getAdminDb();
  const snap = await db.collection('companies/PLATFORM/storage_requests').limit(100).get();
  const requests = snap.docs
    .map((d) => ({ id: d.id, ...(d.data() || {}) }))
    .sort((a: any, b: any) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return sendJson(res, 200, { success: true, requests });
}

export async function resolveStorageRequest(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const requestId = String(body.requestId || '').trim();
  const decision = String(body.decision || '').trim().toLowerCase();
  const note = String(body.resolutionNote || '').trim().slice(0, 400);

  if (!requestId) {
    return sendJson(res, 400, { error: 'requestId is required.' });
  }
  if (decision !== 'approve' && decision !== 'reject') {
    return sendJson(res, 400, { error: 'decision must be "approve" or "reject".' });
  }

  const db = getAdminDb();
  const reqRef = db.doc(`companies/PLATFORM/storage_requests/${requestId}`);
  const nowIso = new Date().toISOString();
  const clientIp = getClientIp(req);

  try {
    let resolvedRequest: Record<string, any> = {};
    await db.runTransaction(async (tx) => {
      const reqSnap = await tx.get(reqRef);
      if (!reqSnap.exists) {
        throw Object.assign(new Error('Storage request not found.'), { statusCode: 404 });
      }
      const reqData = reqSnap.data() || {};
      if (reqData.status !== 'Pending') {
        throw Object.assign(new Error(`Storage request is already ${reqData.status}.`), { statusCode: 409 });
      }

      const companyId = String(reqData.companyId || '');
      const companyRef = db.doc(`companies/${companyId}`);
      const compSnap = await tx.get(companyRef);
      if (!compSnap.exists) {
        throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
      }

      const compData = compSnap.data() || {};
      const prevQuota =
        typeof compData.storageQuotaBytes === 'number' && compData.storageQuotaBytes > 0
          ? Math.round(compData.storageQuotaBytes)
          : null;

      let approvedQuotaBytes: number | null = prevQuota;
      if (decision === 'approve') {
        const rawApproved =
          body.approvedQuotaBytes !== undefined && body.approvedQuotaBytes !== null
            ? Number(body.approvedQuotaBytes)
            : Number(reqData.requestedQuotaBytes);
        if (!Number.isSafeInteger(rawApproved) || rawApproved <= 0) {
          throw Object.assign(new Error('approvedQuotaBytes must be a positive integer.'), { statusCode: 400 });
        }
        approvedQuotaBytes = rawApproved;
        tx.update(companyRef, {
          storageQuotaBytes: approvedQuotaBytes,
          updatedAt: nowIso,
          updatedBy: caller.superAdminId,
        });
      }

      const nextStatus = decision === 'approve' ? 'Approved' : 'Rejected';
      const updateFields = {
        status: nextStatus,
        approvedQuotaBytes: decision === 'approve' ? approvedQuotaBytes : null,
        resolutionNote: note,
        resolvedBy: caller.superAdminId,
        resolvedAt: nowIso,
        updatedAt: nowIso,
      };
      tx.update(reqRef, updateFields);
      resolvedRequest = { id: reqSnap.id, ...reqData, ...updateFields };

      appendAuditLogInTx(tx, db, {
        companyId: 'PLATFORM',
        actorEmployeeId: caller.superAdminId,
        actorRole: 'super_admin',
        action: 'SAAS_STORAGE_REQUEST_RESOLVED',
        targetType: 'storage_request',
        targetId: requestId,
        ipAddress: clientIp,
        before: { status: 'Pending', companyQuotaBytes: prevQuota },
        after: { status: nextStatus, companyQuotaBytes: approvedQuotaBytes, resolutionNote: note },
      });
    });

    const reqCompanyId = String((resolvedRequest as any)?.companyId || '');
    if (reqCompanyId) {
      const reqAdmins = await resolveCompanyAdminRecipients(db, reqCompanyId);
      const reqStatus = String((resolvedRequest as any)?.status || 'Updated');
      await dispatchNotificationSafely(
        {
          eventType: 'STORAGE_REQUEST_RESOLVED',
          companyId: reqCompanyId,
          category: 'system',
          title: `Storage Request ${reqStatus}`,
          message: `Your storage quota increase request has been ${reqStatus.toLowerCase()}.`,
          entityType: 'storage_request',
          entityId: requestId,
          actionUrl: '/settings?tab=storage',
          idempotencyKey: `storage_req_resolved:${requestId}:${reqStatus}`,
        },
        reqAdmins,
        { db }
      );
    }

    return sendJson(res, 200, { success: true, request: resolvedRequest });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to resolve storage request.',
    });
  }
}

export function buildCompanyStorageSummary(data: Record<string, any>) {
  const storageQuotaBytes =
    typeof data.storageQuotaBytes === 'number' && Number.isFinite(data.storageQuotaBytes) && data.storageQuotaBytes > 0
      ? Math.round(data.storageQuotaBytes)
      : null;
  const storageUsedBytes = Math.max(0, Math.round(Number(data.storageUsedBytes || 0)));
  const storageReservedBytes = Math.max(0, Math.round(Number(data.storageReservedBytes || 0)));
  const storageFileCount = Math.max(0, Math.round(Number(data.storageFileCount || 0)));
  const storageCategoryBytes = normalizeCategoryBytes(data.storageCategoryBytes);
  const { usagePercent, warningLevel } = computeStorageWarningLevel(storageUsedBytes, storageQuotaBytes);
  return {
    storageQuotaBytes,
    storageUsedBytes,
    storageReservedBytes,
    storageFileCount,
    storageCategoryBytes,
    storageReconciledAt: data.storageReconciledAt || null,
    usagePercent,
    warningLevel,
  };
}
