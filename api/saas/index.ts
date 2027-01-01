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
import {
  getSupplierBillingConfig,
  listSubscriptionPlans,
  saveSubscriptionPlan,
  saveSupplierBillingConfig,
} from './_plans.js';
import {
  assignCompanySubscription,
  cancelCompanySubscription,
  getSaasBillingDashboard,
  getSaasPaymentProof,
  grantManualActivationOverride,
  listSaasInvoices,
  reissueOnboardingInvoice,
  reviewOrRecordPayment,
} from './_billing.js';
import { handleBillingCron, runBillingAutomationHandler } from './_billingAutomation.js';
import { getLeaveGovernance, getLeaveSchedulerStatus } from './_leaveGovernance.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const rawUrl = String(req.url || '');
  const query = (req.query || {}) as Record<string, any>;
  const queryOp = String(query.op || '').trim();
  if (queryOp === 'process-billing' || rawUrl.includes('/api/saas/process-billing')) {
    return handleBillingCron(req, res);
  }

  let caller;
  try {
    caller = await requireSuperAdminCaller(req);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden: Super Admin access required.',
    });
  }

  const body = (req.body || {}) as Record<string, any>;
  const action = String(
    body.action || query.action || query.op || (req.method === 'GET' ? 'list_companies' : '')
  ).trim();

  if (req.method === 'GET' && action === 'list_companies') {
    return listCompanies(req, res, caller);
  }
  if (req.method === 'GET' && action === 'list_storage_requests') {
    return listStorageRequests(req, res, caller);
  }
  if (req.method === 'GET' && action === 'list_subscription_plans') {
    return listSubscriptionPlans(req, res, caller);
  }
  if (req.method === 'GET' && action === 'get_billing_config') {
    return getSupplierBillingConfig(req, res, caller);
  }
  if (req.method === 'GET' && action === 'list_invoices') {
    return listSaasInvoices(req, res, caller);
  }
  if (req.method === 'GET' && action === 'get_billing_dashboard') {
    return getSaasBillingDashboard(req, res, caller);
  }
  if (req.method === 'GET' && action === 'get_payment_proof') {
    return getSaasPaymentProof(req, res, caller);
  }
  if (action === 'get_leave_governance') {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'Method not allowed. Leave governance is read-only.' });
    }
    return getLeaveGovernance(req, res, caller);
  }
  if (action === 'get_leave_scheduler_status') {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'Method not allowed. Leave scheduler status is read-only.' });
    }
    return getLeaveSchedulerStatus(req, res, caller);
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
    case 'save_subscription_plan':
      return saveSubscriptionPlan(req, res, caller);
    case 'save_billing_config':
      return saveSupplierBillingConfig(req, res, caller);
    case 'assign_company_subscription':
      return assignCompanySubscription(req, res, caller);
    case 'reissue_onboarding_invoice':
      return reissueOnboardingInvoice(req, res, caller);
    case 'review_payment':
      return reviewOrRecordPayment(req, res, caller);
    case 'cancel_company_subscription':
      return cancelCompanySubscription(req, res, caller);
    case 'grant_manual_activation_override':
      return grantManualActivationOverride(req, res, caller);
    case 'run_billing_automation':
      return runBillingAutomationHandler(req, res, caller);
    default:
      return sendJson(res, 400, { error: `Unknown SaaS action "${action}".` });
  }
}
