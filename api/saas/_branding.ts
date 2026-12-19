import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldValue } from 'firebase-admin/firestore';
import {
  appendAuditLogInTx,
  getAdminDb,
  getAdminStorageBucket,
  getClientIp,
  normalizeCompanyCode,
  sendJson,
  SuperAdminCaller,
} from '../_lib/firebaseAdmin.js';
import { normalizeCategoryBytes } from '../_lib/storageQuota.js';

export const MAX_COMPANY_LOGO_BYTES = 2 * 1024 * 1024; // 2 MB
const COMPANY_ID_REGEX = /^[A-Z0-9_-]{2,24}$/;

export interface ValidatedLogoPayload {
  buffer: Buffer;
  contentType: 'image/png' | 'image/jpeg' | 'image/webp';
  extension: 'png' | 'jpg' | 'webp';
  sizeBytes: number;
}

export interface CompanyBrandingMetadata {
  logoPath: string;
  logoVersion: number;
  logoContentType: 'image/png' | 'image/jpeg' | 'image/webp';
  logoSizeBytes: number;
  logoUpdatedAt: string;
  logoUpdatedBy: string;
}

export function detectImageFormatFromBuffer(
  buf: Buffer
): { contentType: 'image/png' | 'image/jpeg' | 'image/webp'; extension: 'png' | 'jpg' | 'webp' } | null {
  if (!buf || buf.length < 12) {
    // JPEG can be as small as 3+ bytes header, PNG is >= 8 bytes
    if (buf && buf.length >= 8) {
      if (
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      ) {
        return { contentType: 'image/png', extension: 'png' };
      }
    }
    if (buf && buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return { contentType: 'image/jpeg', extension: 'jpg' };
    }
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { contentType: 'image/png', extension: 'png' };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { contentType: 'image/jpeg', extension: 'jpg' };
  }

  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { contentType: 'image/webp', extension: 'webp' };
  }

  return null;
}

export function validateAndDecodeLogoPayload(
  rawInput: unknown
): { ok: true; value: ValidatedLogoPayload } | { ok: false; error: string } {
  if (!rawInput || typeof rawInput !== 'object') {
    return { ok: false, error: 'Invalid logo payload.' };
  }
  const input = rawInput as Record<string, unknown>;
  if (typeof input.logoUrl === 'string' || typeof input.externalUrl === 'string' || typeof input.url === 'string') {
    return { ok: false, error: 'External image URLs are not permitted. Upload an image file.' };
  }
  const rawBase64 = typeof input.dataBase64 === 'string' ? input.dataBase64.trim() : '';
  if (!rawBase64) {
    return { ok: false, error: 'Logo image data is required.' };
  }
  if (/^https?:\/\//i.test(rawBase64)) {
    return { ok: false, error: 'External image URLs are not permitted.' };
  }

  const base64Clean = rawBase64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(base64Clean)) {
    return { ok: false, error: 'Invalid base64 image encoding.' };
  }

  const buffer = Buffer.from(base64Clean, 'base64');
  if (buffer.length === 0) {
    return { ok: false, error: 'Logo image file is empty.' };
  }
  if (buffer.length > MAX_COMPANY_LOGO_BYTES) {
    return { ok: false, error: 'Logo file exceeds the 2 MB maximum size limit.' };
  }

  const detected = detectImageFormatFromBuffer(buffer);
  if (!detected) {
    return {
      ok: false,
      error: 'Invalid image content. Only PNG, JPG/JPEG, and WebP images are permitted (SVG and arbitrary files are rejected).',
    };
  }

  return {
    ok: true,
    value: {
      buffer,
      contentType: detected.contentType,
      extension: detected.extension,
      sizeBytes: buffer.length,
    },
  };
}

export function buildCompanyLogoPath(companyId: string, version: number, extension: string): string {
  return `company-branding/${companyId}/logo-${version}.${extension}`;
}

export async function uploadCompanyLogoObject(
  companyId: string,
  version: number,
  validated: ValidatedLogoPayload
): Promise<string> {
  const logoPath = buildCompanyLogoPath(companyId, version, validated.extension);
  const bucket = getAdminStorageBucket();
  await bucket.file(logoPath).save(validated.buffer, {
    resumable: false,
    metadata: {
      contentType: validated.contentType,
      cacheControl: 'public, max-age=31536000, immutable',
    },
  });
  return logoPath;
}

export async function deleteCompanyLogoObject(companyId: string, logoPath?: string | null): Promise<void> {
  if (!logoPath || typeof logoPath !== 'string') return;
  const expectedPrefix = `company-branding/${companyId}/`;
  if (!logoPath.startsWith(expectedPrefix)) {
    // Prevent cross-tenant deletion
    return;
  }
  try {
    const bucket = getAdminStorageBucket();
    await bucket.file(logoPath).delete({ ignoreNotFound: true });
  } catch {
    // Best-effort cleanup
  }
}

export async function uploadCompanyLogo(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const companyId = normalizeCompanyCode(body.companyId || '');
  if (!COMPANY_ID_REGEX.test(companyId) || companyId === 'PLATFORM' || companyId === 'SUPERADMIN') {
    return sendJson(res, 400, { error: 'Invalid companyId.' });
  }

  const decoded = validateAndDecodeLogoPayload(body.logo || body);
  if (!decoded.ok) {
    return sendJson(res, 400, { error: decoded.error });
  }

  const db = getAdminDb();
  const companyRef = db.doc(`companies/${companyId}`);
  const preSnap = await companyRef.get();
  if (!preSnap.exists) {
    return sendJson(res, 404, { error: `Company "${companyId}" not found.` });
  }

  const preData = preSnap.data() || {};
  const prevQuota =
    typeof preData.storageQuotaBytes === 'number' && preData.storageQuotaBytes > 0
      ? Math.round(preData.storageQuotaBytes)
      : null;
  const preUsed = Math.max(0, Math.round(Number(preData.storageUsedBytes || 0)));
  const preReserved = Math.max(0, Math.round(Number(preData.storageReservedBytes || 0)));
  const preLogoSize = Math.max(0, Math.round(Number(preData.branding?.logoSizeBytes || 0)));
  if (prevQuota !== null && preUsed - preLogoSize + preReserved + decoded.value.sizeBytes > prevQuota) {
    return sendJson(res, 403, {
      error: `Storage quota exceeded for "${companyId}". Increase the company's storage quota before uploading.`,
    });
  }
  const prevVersion = Number(preData.branding?.logoVersion || 0);
  const nextVersion = Number.isFinite(prevVersion) && prevVersion >= 0 ? prevVersion + 1 : 1;
  const nowIso = new Date().toISOString();
  const clientIp = getClientIp(req);

  let uploadedPath: string | null = null;
  try {
    uploadedPath = await uploadCompanyLogoObject(companyId, nextVersion, decoded.value);
  } catch (err: any) {
    return sendJson(res, 500, {
      error: err?.message || 'Failed to upload company logo to storage.',
    });
  }

  const nextBranding: CompanyBrandingMetadata = {
    logoPath: uploadedPath,
    logoVersion: nextVersion,
    logoContentType: decoded.value.contentType,
    logoSizeBytes: decoded.value.sizeBytes,
    logoUpdatedAt: nowIso,
    logoUpdatedBy: caller.superAdminId,
  };

  let previousLogoPathToClean: string | null = null;
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(companyRef);
      if (!snap.exists) {
        throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
      }
      const curData = snap.data() || {};
      const curBranding = curData.branding || null;
      previousLogoPathToClean = typeof curBranding?.logoPath === 'string' ? curBranding.logoPath : null;
      const curLogoBytes = Math.max(0, Math.round(Number(curBranding?.logoSizeBytes || 0)));
      const curUsed = Math.max(0, Math.round(Number(curData.storageUsedBytes || 0)));
      const curCount = Math.max(0, Math.round(Number(curData.storageFileCount || 0)));
      const catBytes = normalizeCategoryBytes(curData.storageCategoryBytes);
      const nextUsed = Math.max(0, curUsed - curLogoBytes) + decoded.value.sizeBytes;
      const nextBrandingBytes = Math.max(0, catBytes.branding - curLogoBytes) + decoded.value.sizeBytes;
      const nextCount = previousLogoPathToClean ? Math.max(1, curCount) : curCount + 1;

      tx.update(companyRef, {
        branding: nextBranding,
        storageUsedBytes: nextUsed,
        storageFileCount: nextCount,
        storageCategoryBytes: { ...catBytes, branding: nextBrandingBytes },
        updatedAt: nowIso,
        updatedBy: caller.superAdminId,
      });

      appendAuditLogInTx(tx, db, {
        companyId: 'PLATFORM',
        actorEmployeeId: caller.superAdminId,
        actorRole: 'super_admin',
        action: 'SAAS_COMPANY_BRANDING_UPDATED',
        targetType: 'company',
        targetId: companyId,
        ipAddress: clientIp,
        before: { branding: curBranding },
        after: { branding: nextBranding },
      });
    });
  } catch (err: any) {
    // Roll back uploaded Storage object so no orphan remains
    await deleteCompanyLogoObject(companyId, uploadedPath);
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Failed to save company branding metadata.',
    });
  }

  if (previousLogoPathToClean && previousLogoPathToClean !== uploadedPath) {
    await deleteCompanyLogoObject(companyId, previousLogoPathToClean);
  }

  return sendJson(res, 200, {
    success: true,
    companyId,
    branding: nextBranding,
  });
}

export async function removeCompanyLogo(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const companyId = normalizeCompanyCode(body.companyId || '');
  if (!COMPANY_ID_REGEX.test(companyId) || companyId === 'PLATFORM' || companyId === 'SUPERADMIN') {
    return sendJson(res, 400, { error: 'Invalid companyId.' });
  }

  const db = getAdminDb();
  const companyRef = db.doc(`companies/${companyId}`);
  const nowIso = new Date().toISOString();
  const clientIp = getClientIp(req);

  let previousLogoPathToClean: string | null = null;
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(companyRef);
      if (!snap.exists) {
        throw Object.assign(new Error(`Company "${companyId}" not found.`), { statusCode: 404 });
      }
      const curData = snap.data() || {};
      const curBranding = curData.branding || null;
      previousLogoPathToClean = typeof curBranding?.logoPath === 'string' ? curBranding.logoPath : null;
      const curLogoBytes = Math.max(0, Math.round(Number(curBranding?.logoSizeBytes || 0)));
      const curUsed = Math.max(0, Math.round(Number(curData.storageUsedBytes || 0)));
      const curCount = Math.max(0, Math.round(Number(curData.storageFileCount || 0)));
      const catBytes = normalizeCategoryBytes(curData.storageCategoryBytes);

      tx.update(companyRef, {
        branding: FieldValue.delete(),
        storageUsedBytes: Math.max(0, curUsed - curLogoBytes),
        storageFileCount: previousLogoPathToClean ? Math.max(0, curCount - 1) : curCount,
        storageCategoryBytes: {
          ...catBytes,
          branding: Math.max(0, catBytes.branding - curLogoBytes),
        },
        updatedAt: nowIso,
        updatedBy: caller.superAdminId,
      });

      appendAuditLogInTx(tx, db, {
        companyId: 'PLATFORM',
        actorEmployeeId: caller.superAdminId,
        actorRole: 'super_admin',
        action: 'SAAS_COMPANY_BRANDING_REMOVED',
        targetType: 'company',
        targetId: companyId,
        ipAddress: clientIp,
        before: { branding: curBranding },
        after: { branding: null },
      });
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Failed to remove company branding.',
    });
  }

  if (previousLogoPathToClean) {
    await deleteCompanyLogoObject(companyId, previousLogoPathToClean);
  }

  return sendJson(res, 200, {
    success: true,
    companyId,
    branding: null,
  });
}
