import type { VercelRequest, VercelResponse } from '@vercel/node';
import { sendJson } from '../_lib/firebaseAdmin.js';
import handleProfileUpdate from './_profileUpdate.js';
import handleChangePassword from './_changePassword.js';
import handleStorageQuota from './_storageQuota.js';
import handleCompanyBilling from './_companyBilling.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const op = String((req.query as any)?.op || (req.body as any)?.op || '').trim().toLowerCase();
  const rawUrl = String(req.url || '').toLowerCase();

  if (op === 'profile-update' || rawUrl.includes('/api/profile/update')) {
    return handleProfileUpdate(req, res);
  }
  if (op === 'change-password' || rawUrl.includes('/api/auth/change-password')) {
    return handleChangePassword(req, res);
  }
  if (op.startsWith('storage-')) {
    return handleStorageQuota(req, res);
  }
  if (op.startsWith('billing-')) {
    return handleCompanyBilling(req, res);
  }

  return sendJson(res, 400, {
    error: 'Invalid account operation.',
  });
}
