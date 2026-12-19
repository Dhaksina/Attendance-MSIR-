import type { VercelRequest, VercelResponse } from '@vercel/node';
import { sendJson } from '../_lib/firebaseAdmin.js';
import paymentsHandler from './_payments.js';
import siteAllowanceHandler from './_siteAllowance.js';
import settingsHandler from './_settings.js';

function resolveClaimsAdminOp(req: VercelRequest): 'payments' | 'site-allowance' | 'settings' | null {
  const qOp = Array.isArray(req.query?.op) ? req.query?.op[0] : req.query?.op;
  const normalizedQ = String(qOp || '').trim().toLowerCase();
  if (normalizedQ === 'payments' || normalizedQ === 'site-allowance' || normalizedQ === 'settings') {
    return normalizedQ;
  }

  const rawUrl = String(req.url || '').split('?')[0].toLowerCase();
  if (rawUrl.endsWith('/payments')) return 'payments';
  if (rawUrl.endsWith('/site-allowance')) return 'site-allowance';
  if (rawUrl.endsWith('/settings')) return 'settings';

  return null;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const op = resolveClaimsAdminOp(req);
  if (op === 'payments') {
    return paymentsHandler(req, res);
  }
  if (op === 'site-allowance') {
    return siteAllowanceHandler(req, res);
  }
  if (op === 'settings') {
    return settingsHandler(req, res);
  }

  return sendJson(res, 404, {
    error: 'Unknown Claims admin operation.',
  });
}
