import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireSuperAdminCaller, sendJson } from '../_lib/firebaseAdmin.js';
import {
  createCompany,
  listCompanies,
  resetCompanyAdminPassword,
  setCompanyStatus,
} from './_tenants.js';
import { removeCompanyLogo, uploadCompanyLogo } from './_branding.js';
import {
  listStorageRequests,
  reconcileSaasStorage,
  resolveStorageRequest,
  setCompanyStorageQuota,
} from './_storage.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  let caller;
  try {
    caller = await requireSuperAdminCaller(req);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden: Super Admin access required.',
    });
  }

  const body = (req.body || {}) as Record<string, any>;
  const query = (req.query || {}) as Record<string, any>;
  const action = String(
    body.action || query.action || query.op || (req.method === 'GET' ? 'list_companies' : '')
  ).trim();

  if (req.method === 'GET' && action === 'list_companies') {
    return listCompanies(req, res, caller);
  }
  if (req.method === 'GET' && action === 'list_storage_requests') {
    return listStorageRequests(req, res, caller);
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  switch (action) {
    case 'create_company':
      return createCompany(req, res, caller);
    case 'activate_company':
      return setCompanyStatus(req, res, caller, 'Active');
    case 'suspend_company':
      return setCompanyStatus(req, res, caller, 'Suspended');
    case 'reset_company_admin_password':
      return resetCompanyAdminPassword(req, res, caller);
    case 'upload_company_logo':
      return uploadCompanyLogo(req, res, caller);
    case 'remove_company_logo':
      return removeCompanyLogo(req, res, caller);
    case 'set_company_storage_quota':
      return setCompanyStorageQuota(req, res, caller);
    case 'reconcile_company_storage':
      return reconcileSaasStorage(req, res, caller);
    case 'resolve_storage_request':
      return resolveStorageRequest(req, res, caller);
    default:
      return sendJson(res, 400, { error: `Unknown SaaS action "${action}".` });
  }
}
