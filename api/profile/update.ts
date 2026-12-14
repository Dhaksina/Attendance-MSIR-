import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_REGEX = /^[+\d\s().-]{6,24}$/;
const SAFE_DATA_IMAGE_REGEX = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_DATA_AVATAR_LEN = 750_000;

const FORBIDDEN_PROFILE_KEYS = new Set([
  'role',
  'isManager',
  'status',
  'authUid',
  'authVersion',
  'mustChangePassword',
  'forcePasswordChange',
  'managerEmployeeId',
  'manager',
  'grossSalary',
  'grossSalaryPaise',
  'moneyPrecisionVersion',
  'geofenceEnabled',
  'fieldWorkAuthorized',
  'joiningDate',
  'relievingDate',
  'password',
  'currentPassword',
  'newPassword',
  'internalAuthEmail',
  'claimsEnabled',
  'packageType',
]);

function validateAvatarUrl(raw: unknown): { valid: boolean; value?: string; error?: string } {
  if (typeof raw !== 'string') {
    return { valid: false, error: 'Invalid avatarUrl format.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, error: 'avatarUrl cannot be empty.' };
  }
  if (trimmed.length > MAX_DATA_AVATAR_LEN) {
    return { valid: false, error: 'Profile image exceeds allowed size limit.' };
  }
  if (trimmed.startsWith('data:')) {
    if (!SAFE_DATA_IMAGE_REGEX.test(trimmed)) {
      return { valid: false, error: 'Only PNG, JPEG, or WebP base64 image data URLs are allowed.' };
    }
    return { valid: true, value: trimmed };
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.includes('..') || /[\s<>"'`]/.test(trimmed)) {
      return { valid: false, error: 'Invalid relative avatar path.' };
    }
    return { valid: true, value: trimmed };
  }
  try {
    const parsed = new URL(trimmed);
    const isHttps = parsed.protocol === 'https:';
    const isLocalStorageEmulator =
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
    if (!isHttps && !isLocalStorageEmulator) {
      return { valid: false, error: 'Avatar URL must use HTTPS (or local storage emulator in dev).' };
    }
    if (trimmed.length > 2048) {
      return { valid: false, error: 'Avatar URL is too long.' };
    }
    return { valid: true, value: trimmed };
  } catch {
    return { valid: false, error: 'Invalid avatar URL.' };
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  let caller;
  try {
    caller = await requireVerifiedCaller(req);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Unauthorized',
    });
  }

  const body = (req.body || {}) as Record<string, any>;

  if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company profile updates are denied.' });
  }
  if (body.employeeId && String(body.employeeId).trim().toUpperCase() !== caller.employeeId.toUpperCase()) {
    return sendJson(res, 403, { error: 'Forbidden: you can update only your own profile.' });
  }

  for (const key of Object.keys(body)) {
    if (FORBIDDEN_PROFILE_KEYS.has(key)) {
      return sendJson(res, 403, {
        error: `Forbidden: field "${key}" cannot be modified via profile update.`,
      });
    }
  }

  const updates: Record<string, any> = {};

  if (body.email !== undefined) {
    const email = String(body.email || '').trim().slice(0, 160);
    if (!EMAIL_REGEX.test(email)) {
      return sendJson(res, 400, { error: 'Please provide a valid contact email address.' });
    }
    updates.email = email;
  }

  if (body.phone !== undefined) {
    const phone = String(body.phone || '').trim().slice(0, 24);
    if (!PHONE_REGEX.test(phone)) {
      return sendJson(res, 400, { error: 'Please provide a valid phone number (6–24 digits/symbols).' });
    }
    updates.phone = phone;
  }

  if (body.avatarUrl !== undefined) {
    const avatarCheck = validateAvatarUrl(body.avatarUrl);
    if (!avatarCheck.valid || !avatarCheck.value) {
      return sendJson(res, 400, { error: avatarCheck.error || 'Invalid avatarUrl.' });
    }
    updates.avatarUrl = avatarCheck.value;
  }

  if (Object.keys(updates).length === 0) {
    return sendJson(res, 400, { error: 'Provide at least one profile field (phone, email, or avatarUrl) to update.' });
  }

  const nowIso = new Date().toISOString();
  updates.updatedAt = nowIso;

  const db = getAdminDb();
  const empRef = db.doc(`companies/${caller.companyId}/employees/${caller.employeeId}`);

  try {
    await db.runTransaction(async (tx) => {
      const empSnap = await tx.get(empRef);
      if (!empSnap.exists) {
        const err: any = new Error('Employee profile not found.');
        err.statusCode = 404;
        throw err;
      }
      const prevEmp = empSnap.data() || {};
      const updatedFields = Object.keys(updates).filter((k) => k !== 'updatedAt');
      const beforeSnap: Record<string, any> = {};
      const afterSnap: Record<string, any> = {};
      for (const k of updatedFields) {
        beforeSnap[k] = prevEmp[k] ?? null;
        afterSnap[k] = updates[k] ?? null;
      }

      tx.update(empRef, updates);
      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: caller.role,
        action: 'PROFILE_UPDATED',
        targetType: 'employee',
        targetId: caller.employeeId,
        ipAddress: getClientIp(req),
        before: beforeSnap,
        after: afterSnap,
        details: { updatedFields },
      });
    });

    return sendJson(res, 200, {
      success: true,
      profile: updates,
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to update employee profile.',
    });
  }
}
