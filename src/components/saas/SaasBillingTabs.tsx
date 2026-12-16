import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CreditCard,
  Download,
  FileText,
  Layers,
  Play,
  RefreshCw,
  Settings,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import {
  assignSaasCompanySubscriptionApi,
  BillingCycleType,
  cancelSaasCompanySubscriptionApi,
  getSaasBillingConfigApi,
  getSaasBillingDashboardApi,
  getSaasPaymentProofApi,
  grantSaasManualOverrideApi,
  listSaasInvoicesApi,
  listSaasSubscriptionPlansApi,
  PaymentModeType,
  reissueSaasOnboardingInvoiceApi,
  reviewSaasPaymentApi,
  runSaasBillingAutomationApi,
  SaasBillingDashboardSummary,
  SaasCompanySummary,
  saveSaasBillingConfigApi,
  saveSaasSubscriptionPlanApi,
  SubscriptionEdition,
  SubscriptionInvoiceRecord,
  SubscriptionPackageTier,
  SubscriptionPlanTemplate,
  SupplierBillingConfig,
} from '../../services/authApi';
import { formatPaiseAsINR } from '../../utils/moneyEngine';
import { formatStorageBytes } from '../../utils/storageFormat';
import { downloadSubscriptionInvoicePdf } from '../../utils/invoicePdf';

export type SaasPortalTab = 'companies' | 'billing-dashboard' | 'plans' | 'invoices' | 'billing-config';

interface SaasBillingTabsProps {
  activeTab: SaasPortalTab;
  companies: SaasCompanySummary[];
  onRefreshCompanies: () => Promise<void>;
}

const STATUS_BADGE: Record<string, string> = {
  Active: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  Paid: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  'Pending Payment': 'bg-amber-50 text-amber-800 border-amber-200',
  'Payment Verification Pending': 'bg-blue-50 text-blue-700 border-blue-200',
  Issued: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  'Past Due': 'bg-orange-50 text-orange-800 border-orange-200',
  Suspended: 'bg-rose-50 text-rose-700 border-rose-200',
  Expired: 'bg-rose-50 text-rose-700 border-rose-200',
  Superseded: 'bg-slate-100 text-slate-600 border-slate-200',
  Cancelled: 'bg-slate-100 text-slate-600 border-slate-200',
};

export const SaasBillingTabs: React.FC<SaasBillingTabsProps> = ({
  activeTab,
  companies,
  onRefreshCompanies,
}) => {
  const [summary, setSummary] = useState<SaasBillingDashboardSummary | null>(null);
  const [plans, setPlans] = useState<SubscriptionPlanTemplate[]>([]);
  const [invoices, setInvoices] = useState<SubscriptionInvoiceRecord[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [companyFilter, setCompanyFilter] = useState<string>('');
  const [billingConfig, setBillingConfig] = useState<SupplierBillingConfig>({
    legalName: '',
    brandName: 'AtomSI',
    gstin: '',
    pan: '',
    state: '',
    address: '',
    email: '',
    phone: '',
    bankDetails: '',
    upiId: '',
    gstEnabled: false,
    gstRatePercent: null,
  });
  const [isLoading, setIsLoading] = useState(false);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Plan edit modal
  const [editingPlan, setEditingPlan] = useState<SubscriptionPlanTemplate | null>(null);
  const [planMonthlyRupees, setPlanMonthlyRupees] = useState('');
  const [planEmpLimit, setPlanEmpLimit] = useState('');
  const [planStorageMb, setPlanStorageMb] = useState('');
  const [planActive, setPlanActive] = useState(true);
  const [planReason, setPlanReason] = useState('');
  const [isSavingPlan, setIsSavingPlan] = useState(false);

  // Payment review / record modal
  const [reviewTarget, setReviewTarget] = useState<SubscriptionInvoiceRecord | null>(null);
  const [reviewDecision, setReviewDecision] = useState<'approve' | 'reject' | 'record_verified'>('approve');
  const [reviewMode, setReviewMode] = useState<PaymentModeType>('NEFT');
  const [reviewRef, setReviewRef] = useState('');
  const [reviewDate, setReviewDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [reviewReason, setReviewReason] = useState('');
  const [isReviewing, setIsReviewing] = useState(false);

  const [isRunningAutomation, setIsRunningAutomation] = useState(false);
  const [isSavingConfig, setIsSavingConfig] = useState(false);

  const loadBillingData = useCallback(async () => {
    setIsLoading(true);
    try {
      const [dashRes, plansRes, invRes, cfgRes] = await Promise.all([
        getSaasBillingDashboardApi(),
        listSaasSubscriptionPlansApi(),
        listSaasInvoicesApi({
          companyId: companyFilter || undefined,
          status: statusFilter || undefined,
        }),
        getSaasBillingConfigApi(),
      ]);
      setSummary(dashRes.summary);
      setPlans(plansRes.plans || []);
      setInvoices(invRes.invoices || []);
      if (cfgRes.config) {
        setBillingConfig(cfgRes.config);
      }
    } catch (err: any) {
      setBanner({ type: 'error', text: err?.message || 'Failed to load billing data.' });
    } finally {
      setIsLoading(false);
    }
  }, [companyFilter, statusFilter]);

  useEffect(() => {
    if (activeTab !== 'companies') {
      void loadBillingData();
    }
  }, [activeTab, loadBillingData]);

  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPlan) return;
    setIsSavingPlan(true);
    setBanner(null);
    try {
      const monthlyPaise =
        planMonthlyRupees.trim() === '' ? null : Math.round(Number(planMonthlyRupees) * 100);
      const empLimit = planEmpLimit.trim() === '' ? null : Number(planEmpLimit);
      const storageBytes =
        planStorageMb.trim() === '' ? null : Math.round(Number(planStorageMb) * 1024 * 1024);
      await saveSaasSubscriptionPlanApi({
        tier: editingPlan.tier,
        edition: editingPlan.edition,
        monthlyPricePaise: monthlyPaise,
        employeeLimit: empLimit,
        storageAllowanceBytes: storageBytes,
        isActive: planActive,
        reason: planReason.trim() || undefined,
      });
      setEditingPlan(null);
      setBanner({ type: 'success', text: `Updated ${editingPlan.tierLabel} (${editingPlan.editionLabel}) template.` });
      await loadBillingData();
    } catch (err: any) {
      setBanner({ type: 'error', text: err?.message || 'Failed to update plan template.' });
    } finally {
      setIsSavingPlan(false);
    }
  };

  const handleReviewPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reviewTarget) return;
    setIsReviewing(true);
    setBanner(null);
    try {
      await reviewSaasPaymentApi({
        invoiceId: reviewTarget.invoiceId,
        decision: reviewDecision,
        paymentMode: reviewDecision === 'record_verified' ? reviewMode : undefined,
        transactionReference: reviewDecision === 'record_verified' ? reviewRef.trim() : undefined,
        paymentDate: reviewDecision === 'record_verified' ? reviewDate : undefined,
        amountPaidPaise: reviewDecision === 'record_verified' ? reviewTarget.totalPayablePaise : undefined,
        reason: reviewDecision === 'reject' ? reviewReason.trim() : undefined,
        notes: reviewDecision !== 'reject' ? reviewReason.trim() || undefined : undefined,
      });
      setReviewTarget(null);
      setBanner({
        type: 'success',
        text: `Invoice ${reviewTarget.invoiceNumber} updated (${reviewDecision}).`,
      });
      await Promise.all([loadBillingData(), onRefreshCompanies()]);
    } catch (err: any) {
      setBanner({ type: 'error', text: err?.message || 'Failed to process payment review.' });
    } finally {
      setIsReviewing(false);
    }
  };

  const handleSaveBillingConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingConfig(true);
    setBanner(null);
    try {
      await saveSaasBillingConfigApi(billingConfig);
      setBanner({ type: 'success', text: 'Supplier billing and GST configuration saved.' });
      await loadBillingData();
    } catch (err: any) {
      setBanner({ type: 'error', text: err?.message || 'Failed to save billing configuration.' });
    } finally {
      setIsSavingConfig(false);
    }
  };

  const handleRunAutomation = async () => {
    setIsRunningAutomation(true);
    setBanner(null);
    try {
      const res = await runSaasBillingAutomationApi();
      setBanner({
        type: 'success',
        text: `Billing automation (${res.asOfIstDate}): ${res.renewalInvoicesCreated} renewals, ${res.remindersSent} reminders, ${res.onboardingExpired} onboarding expired, ${res.graceSuspended} grace-suspended, ${res.overridesExpired} overrides expired.`,
      });
      await Promise.all([loadBillingData(), onRefreshCompanies()]);
    } catch (err: any) {
      setBanner({ type: 'error', text: err?.message || 'Billing automation failed.' });
    } finally {
      setIsRunningAutomation(false);
    }
  };

  if (activeTab === 'companies') return null;

  return (
    <div className="space-y-5">
      {banner && (
        <div
          className={`p-3.5 rounded-xl border text-xs font-bold flex items-center gap-2 ${
            banner.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          {banner.type === 'success' ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          <span>{banner.text}</span>
        </div>
      )}

      {/* TAB: BILLING DASHBOARD */}
      {activeTab === 'billing-dashboard' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-black text-[#123B66] flex items-center gap-2">
              <CreditCard className="w-5 h-5 text-[#1E88E5]" /> SaaS Revenue &amp; Subscription Dashboard
            </h2>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void loadBillingData()}
                disabled={isLoading}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-bold text-[#123B66]"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} /> Refresh
              </button>
              <button
                type="button"
                onClick={() => void handleRunAutomation()}
                disabled={isRunningAutomation}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#123B66] text-white text-xs font-bold hover:bg-[#0E2F52] disabled:opacity-60"
              >
                <Play className="w-3.5 h-3.5" />
                {isRunningAutomation ? 'Running...' : 'Run Billing Automation'}
              </button>
            </div>
          </div>

          {summary && (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="bg-white rounded-2xl border border-slate-200 p-4">
                <p className="text-[11px] font-bold uppercase text-[#667085]">Contracted MRR</p>
                <p className="text-xl font-black text-[#123B66] mt-1">{formatPaiseAsINR(summary.contractedMrrPaise)}</p>
                <p className="text-[11px] text-[#667085] mt-1">
                  Annualized: {formatPaiseAsINR(summary.contractedAnnualValuePaise)}
                </p>
              </div>
              <div className="bg-white rounded-2xl border border-slate-200 p-4">
                <p className="text-[11px] font-bold uppercase text-[#667085]">Collected Cash (Paid)</p>
                <p className="text-xl font-black text-emerald-700 mt-1">{formatPaiseAsINR(summary.collectedCashTotalPaise)}</p>
                <p className="text-[11px] text-[#667085] mt-1">Verified full-payment receipts</p>
              </div>
              <div className="bg-white rounded-2xl border border-slate-200 p-4">
                <p className="text-[11px] font-bold uppercase text-[#667085]">Pending Verification</p>
                <p className="text-xl font-black text-blue-700 mt-1">
                  {summary.pendingPaymentVerificationCount} ({formatPaiseAsINR(summary.pendingPaymentVerificationPaise)})
                </p>
                <p className="text-[11px] text-[#667085] mt-1">
                  Outstanding: {summary.outstandingInvoicesCount} ({formatPaiseAsINR(summary.outstandingInvoicesPaise)})
                </p>
              </div>
              <div className="bg-white rounded-2xl border border-slate-200 p-4">
                <p className="text-[11px] font-bold uppercase text-[#667085]">Tenant Statuses</p>
                <p className="text-xl font-black text-[#123B66] mt-1">
                  {summary.activeSubscriptions} Active / {summary.totalCompanies} Total
                </p>
                <p className="text-[11px] text-[#667085] mt-1">
                  Pending: {summary.pendingPaymentCompanies} • Past Due: {summary.pastDueCompanies} • Suspended: {summary.suspendedCompanies}
                </p>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB: SUBSCRIPTION PLANS */}
      {activeTab === 'plans' && (
        <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
            <div>
              <h2 className="text-base font-black text-[#123B66] flex items-center gap-2">
                <Layers className="w-4 h-4 text-[#1E88E5]" /> Subscription Plan Templates (5 Tiers × 2 Editions)
              </h2>
              <p className="text-[11px] text-[#667085]">
                Prices and storage allowances are configurable (never hardcoded). Annual billing automatically applies a 10% discount before GST.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadBillingData()}
              className="px-3 py-1.5 rounded-xl border border-slate-200 text-xs font-bold text-[#123B66]"
            >
              Refresh
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-[#667085] uppercase text-[10px] font-black">
                <tr>
                  <th className="px-4 py-3">Package</th>
                  <th className="px-4 py-3">Edition</th>
                  <th className="px-4 py-3 text-right">Monthly Price</th>
                  <th className="px-4 py-3 text-right">Annual (10% Off)</th>
                  <th className="px-4 py-3 text-right">Employee Limit</th>
                  <th className="px-4 py-3 text-right">Storage</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {plans.map((p) => (
                  <tr key={p.planId} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3 font-black text-[#123B66]">{p.tierLabel}</td>
                    <td className="px-4 py-3 font-bold text-[#344054]">{p.editionLabel}</td>
                    <td className="px-4 py-3 text-right font-bold text-[#123B66]">
                      {p.isCustomPricing
                        ? 'Custom'
                        : p.monthlyPricePaise !== null
                        ? formatPaiseAsINR(p.monthlyPricePaise)
                        : 'Not Set'}
                    </td>
                    <td className="px-4 py-3 text-right text-[#475467]">
                      {p.isCustomPricing
                        ? 'Custom'
                        : p.annualPricePaise !== null
                        ? formatPaiseAsINR(p.annualPricePaise)
                        : '—'}
                    </td>
                    <td className="px-4 py-3 text-right font-semibold">{p.employeeLimit ?? 'Custom'}</td>
                    <td className="px-4 py-3 text-right font-semibold">
                      {p.storageAllowanceBytes ? formatStorageBytes(p.storageAllowanceBytes) : 'Not Set'}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`px-2 py-0.5 rounded-full border text-[10px] font-black ${
                          p.isActive
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : 'bg-slate-100 text-slate-600 border-slate-200'
                        }`}
                      >
                        {p.isActive ? 'Active' : 'Inactive'} (v{p.version})
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingPlan(p);
                          setPlanMonthlyRupees(p.monthlyPricePaise !== null ? String(p.monthlyPricePaise / 100) : '');
                          setPlanEmpLimit(p.employeeLimit !== null ? String(p.employeeLimit) : '');
                          setPlanStorageMb(
                            p.storageAllowanceBytes !== null
                              ? String(Math.round(p.storageAllowanceBytes / (1024 * 1024)))
                              : ''
                          );
                          setPlanActive(p.isActive);
                          setPlanReason('');
                        }}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-200 font-bold text-[#123B66] hover:bg-slate-50"
                      >
                        Configure
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB: INVOICES & PAYMENTS */}
      {activeTab === 'invoices' && (
        <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-black text-[#123B66] flex items-center gap-2">
              <FileText className="w-4 h-4 text-[#1E88E5]" /> Subscription Invoices &amp; Payment Verification
            </h2>
            <div className="flex items-center gap-2 text-xs">
              <select
                value={companyFilter}
                onChange={(e) => setCompanyFilter(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200"
              >
                <option value="">All Companies</option>
                {companies.map((c) => (
                  <option key={c.companyId} value={c.companyId}>
                    {c.companyId} — {c.companyName}
                  </option>
                ))}
              </select>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200"
              >
                <option value="">All Statuses</option>
                <option value="Issued">Issued</option>
                <option value="Payment Verification Pending">Verification Pending</option>
                <option value="Paid">Paid</option>
                <option value="Past Due">Past Due</option>
                <option value="Expired">Expired</option>
                <option value="Superseded">Superseded</option>
              </select>
            </div>
          </div>
          {invoices.length === 0 ? (
            <div className="p-8 text-center text-xs text-[#667085]">No invoices match the selected filters.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-[#667085] uppercase text-[10px] font-black">
                  <tr>
                    <th className="px-4 py-3">Invoice #</th>
                    <th className="px-4 py-3">Company</th>
                    <th className="px-4 py-3">Type / Plan</th>
                    <th className="px-4 py-3">Due Date</th>
                    <th className="px-4 py-3 text-right">Total Payable</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {invoices.map((inv) => (
                    <tr key={inv.invoiceId} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 font-black text-[#123B66]">
                        <div>{inv.invoiceNumber}</div>
                        <div className="text-[10px] font-medium text-[#667085]">{inv.issueDate}</div>
                      </td>
                      <td className="px-4 py-3 font-bold text-[#344054]">
                        {inv.companyName} <span className="text-[#667085]">({inv.companyId})</span>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-bold">{inv.invoiceType} • {inv.packageTierLabel}</div>
                        <div className="text-[10px] text-[#667085]">
                          {inv.billingPeriodStart} to {inv.billingPeriodEnd}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-semibold">{inv.dueDate}</td>
                      <td className="px-4 py-3 text-right font-black text-[#123B66]">
                        {formatPaiseAsINR(inv.totalPayablePaise)}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex px-2 py-0.5 rounded-full border text-[10px] font-black ${
                            STATUS_BADGE[inv.status] || 'bg-slate-100 text-slate-700 border-slate-200'
                          }`}
                        >
                          {inv.status}
                        </span>
                        {inv.paymentSubmission && inv.status === 'Payment Verification Pending' && (
                          <div className="text-[10px] text-blue-700 mt-1">
                            {inv.paymentSubmission.paymentMode} • Ref: {inv.paymentSubmission.transactionReference}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right space-x-1.5 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => downloadSubscriptionInvoicePdf(inv)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-slate-200 font-bold text-[#123B66]"
                        >
                          <Download className="w-3 h-3" /> PDF
                        </button>
                        {((inv as any).paymentSubmissions?.some((s: any) => Boolean(s?.proofStoragePath)) ||
                          Boolean(inv.paymentSubmission?.proofStoragePath)) && (
                          <button
                            type="button"
                            onClick={async () => {
                              setBanner(null);
                              try {
                                const res = await getSaasPaymentProofApi(inv.invoiceId);
                                const raw = atob(res.dataBase64);
                                const bytes = new Uint8Array(raw.length);
                                for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
                                const blob = new Blob([bytes], { type: res.contentType });
                                const url = URL.createObjectURL(blob);
                                window.open(url, '_blank', 'noopener,noreferrer');
                                setTimeout(() => URL.revokeObjectURL(url), 60_000);
                              } catch (err: any) {
                                setBanner({ type: 'error', text: err?.message || 'Unable to open payment proof.' });
                              }
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-blue-200 bg-blue-50 text-blue-700 font-bold"
                          >
                            View Proof
                          </button>
                        )}
                        {inv.status === 'Payment Verification Pending' && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setReviewTarget(inv);
                                setReviewDecision('approve');
                                setReviewReason('');
                              }}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-emerald-600 text-white font-bold"
                            >
                              <CheckCircle2 className="w-3 h-3" /> Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setReviewTarget(inv);
                                setReviewDecision('reject');
                                setReviewReason('');
                              }}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-rose-600 text-white font-bold"
                            >
                              <XCircle className="w-3 h-3" /> Reject
                            </button>
                          </>
                        )}
                        {['Issued', 'Past Due'].includes(inv.status) && (
                          <button
                            type="button"
                            onClick={() => {
                              setReviewTarget(inv);
                              setReviewDecision('record_verified');
                              setReviewRef('');
                              setReviewReason('');
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#123B66] text-white font-bold"
                          >
                            <ShieldCheck className="w-3 h-3" /> Record Paid
                          </button>
                        )}
                        {inv.invoiceType === 'Initial' && ['Expired', 'Issued', 'Past Due'].includes(inv.status) && (
                          <button
                            type="button"
                            onClick={async () => {
                              setBanner(null);
                              try {
                                const res = await reissueSaasOnboardingInvoiceApi({
                                  companyId: inv.companyId,
                                  reason: 'Super Admin reissued onboarding invoice',
                                });
                                setBanner({
                                  type: 'success',
                                  text: `Reissued onboarding invoice ${res.invoice.invoiceNumber} (old invoice marked Superseded).`,
                                });
                                await Promise.all([loadBillingData(), onRefreshCompanies()]);
                              } catch (err: any) {
                                setBanner({ type: 'error', text: err?.message || 'Reissue failed.' });
                              }
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-amber-300 bg-amber-50 text-amber-800 font-bold"
                          >
                            Reissue
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB: SUPPLIER BILLING CONFIG */}
      {activeTab === 'billing-config' && (
        <form onSubmit={handleSaveBillingConfig} className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-black text-[#123B66] flex items-center gap-2">
                <Settings className="w-4 h-4 text-[#1E88E5]" /> AtomSI Supplier Billing &amp; GST Configuration
              </h2>
              <p className="text-[11px] text-[#667085]">
                Used as the immutable supplier snapshot on all generated invoices. Never hardcodes MSIR as the supplier.
              </p>
            </div>
            <button
              type="submit"
              disabled={isSavingConfig}
              className="px-4 py-2 rounded-xl bg-[#123B66] text-white text-xs font-bold hover:bg-[#0E2F52] disabled:opacity-60"
            >
              {isSavingConfig ? 'Saving...' : 'Save Configuration'}
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <div>
              <label className="block font-bold text-[#475467] mb-1">Supplier Legal Name *</label>
              <input
                required
                value={billingConfig.legalName}
                onChange={(e) => setBillingConfig({ ...billingConfig, legalName: e.target.value })}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div>
              <label className="block font-bold text-[#475467] mb-1">Invoice Brand Name</label>
              <input
                value={billingConfig.brandName}
                onChange={(e) => setBillingConfig({ ...billingConfig, brandName: e.target.value })}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div>
              <label className="block font-bold text-[#475467] mb-1">Supplier State *</label>
              <input
                required
                value={billingConfig.state}
                onChange={(e) => setBillingConfig({ ...billingConfig, state: e.target.value })}
                placeholder="e.g. Tamil Nadu"
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div>
              <label className="block font-bold text-[#475467] mb-1">GSTIN</label>
              <input
                value={billingConfig.gstin}
                onChange={(e) => setBillingConfig({ ...billingConfig, gstin: e.target.value.toUpperCase() })}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 uppercase"
              />
            </div>
            <div>
              <label className="block font-bold text-[#475467] mb-1">PAN</label>
              <input
                value={billingConfig.pan}
                onChange={(e) => setBillingConfig({ ...billingConfig, pan: e.target.value.toUpperCase() })}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 uppercase"
              />
            </div>
            <div className="flex items-center gap-3 pt-4">
              <label className="inline-flex items-center gap-2 font-bold text-[#123B66]">
                <input
                  type="checkbox"
                  checked={billingConfig.gstEnabled}
                  onChange={(e) => setBillingConfig({ ...billingConfig, gstEnabled: e.target.checked })}
                />
                Enable GST on Invoices
              </label>
              {billingConfig.gstEnabled && (
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  max="28"
                  required
                  placeholder="GST %"
                  value={billingConfig.gstRatePercent ?? ''}
                  onChange={(e) =>
                    setBillingConfig({
                      ...billingConfig,
                      gstRatePercent: e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                  className="w-24 px-2.5 py-1.5 rounded-lg border border-slate-200"
                />
              )}
            </div>
            <div className="md:col-span-3">
              <label className="block font-bold text-[#475467] mb-1">Registered Address *</label>
              <input
                required
                value={billingConfig.address}
                onChange={(e) => setBillingConfig({ ...billingConfig, address: e.target.value })}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div>
              <label className="block font-bold text-[#475467] mb-1">Billing Email</label>
              <input
                type="email"
                value={billingConfig.email}
                onChange={(e) => setBillingConfig({ ...billingConfig, email: e.target.value })}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div>
              <label className="block font-bold text-[#475467] mb-1">Billing Phone</label>
              <input
                value={billingConfig.phone}
                onChange={(e) => setBillingConfig({ ...billingConfig, phone: e.target.value })}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div>
              <label className="block font-bold text-[#475467] mb-1">UPI ID</label>
              <input
                value={billingConfig.upiId}
                onChange={(e) => setBillingConfig({ ...billingConfig, upiId: e.target.value })}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div className="md:col-span-3">
              <label className="block font-bold text-[#475467] mb-1">Bank Transfer Instructions</label>
              <textarea
                rows={2}
                value={billingConfig.bankDetails}
                onChange={(e) => setBillingConfig({ ...billingConfig, bankDetails: e.target.value })}
                placeholder="Account Name, Bank, A/C No., IFSC"
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
          </div>
        </form>
      )}

      {/* Plan Config Modal */}
      {editingPlan && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <form onSubmit={handleSavePlan} className="bg-white rounded-2xl max-w-md w-full p-5 space-y-4 shadow-xl">
            <h3 className="text-base font-black text-[#123B66]">
              Configure {editingPlan.tierLabel} ({editingPlan.editionLabel})
            </h3>
            <div className="space-y-3 text-xs">
              {!editingPlan.isCustomPricing && (
                <div>
                  <label className="block font-bold text-[#475467] mb-1">Monthly Price (INR)</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={planMonthlyRupees}
                    onChange={(e) => setPlanMonthlyRupees(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200"
                  />
                </div>
              )}
              <div>
                <label className="block font-bold text-[#475467] mb-1">Employee Limit</label>
                <input
                  type="number"
                  min="1"
                  value={planEmpLimit}
                  onChange={(e) => setPlanEmpLimit(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">Storage Allowance (MB)</label>
                <input
                  type="number"
                  min="1"
                  value={planStorageMb}
                  onChange={(e) => setPlanStorageMb(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <label className="inline-flex items-center gap-2 font-bold text-[#123B66]">
                <input type="checkbox" checked={planActive} onChange={(e) => setPlanActive(e.target.checked)} />
                Active Template
              </label>
              <div>
                <label className="block font-bold text-[#475467] mb-1">Audit Reason (Optional)</label>
                <input
                  value={planReason}
                  onChange={(e) => setPlanReason(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingPlan(null)}
                className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSavingPlan}
                className="px-4 py-2 rounded-xl bg-[#123B66] text-white text-xs font-bold"
              >
                {isSavingPlan ? 'Saving...' : 'Save Template'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Payment Review Modal */}
      {reviewTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <form onSubmit={handleReviewPayment} className="bg-white rounded-2xl max-w-md w-full p-5 space-y-4 shadow-xl">
            <h3 className="text-base font-black text-[#123B66]">
              {reviewDecision === 'approve'
                ? 'Approve Payment Proof'
                : reviewDecision === 'reject'
                ? 'Reject Payment Proof'
                : 'Record Verified Full Payment'}
            </h3>
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs space-y-1">
              <p><strong>Invoice:</strong> {reviewTarget.invoiceNumber} ({reviewTarget.companyName})</p>
              <p><strong>Full Payable:</strong> {formatPaiseAsINR(reviewTarget.totalPayablePaise)}</p>
              {reviewTarget.paymentSubmission && (
                <p>
                  <strong>Submitted:</strong> {reviewTarget.paymentSubmission.paymentMode} • Ref:{' '}
                  {reviewTarget.paymentSubmission.transactionReference}
                </p>
              )}
            </div>
            <div className="space-y-3 text-xs">
              {reviewDecision === 'record_verified' && (
                <>
                  <div>
                    <label className="block font-bold text-[#475467] mb-1">Payment Mode</label>
                    <select
                      value={reviewMode}
                      onChange={(e) => setReviewMode(e.target.value as PaymentModeType)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    >
                      <option value="NEFT">NEFT</option>
                      <option value="IMPS">IMPS</option>
                      <option value="RTGS">RTGS</option>
                      <option value="UPI">UPI</option>
                      <option value="Cheque">Cheque</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-bold text-[#475467] mb-1">Transaction Reference *</label>
                    <input
                      required
                      value={reviewRef}
                      onChange={(e) => setReviewRef(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                  <div>
                    <label className="block font-bold text-[#475467] mb-1">Payment Date *</label>
                    <input
                      required
                      type="date"
                      value={reviewDate}
                      onChange={(e) => setReviewDate(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                </>
              )}
              <div>
                <label className="block font-bold text-[#475467] mb-1">
                  {reviewDecision === 'reject' ? 'Rejection Reason *' : 'Verification Notes (Optional)'}
                </label>
                <textarea
                  required={reviewDecision === 'reject'}
                  rows={2}
                  value={reviewReason}
                  onChange={(e) => setReviewReason(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReviewTarget(null)}
                className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isReviewing}
                className={`px-4 py-2 rounded-xl text-white text-xs font-bold ${
                  reviewDecision === 'reject' ? 'bg-rose-600' : 'bg-[#123B66]'
                }`}
              >
                {isReviewing ? 'Processing...' : 'Confirm'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

interface CompanySubscriptionModalProps {
  company: SaasCompanySummary;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export const CompanySubscriptionModal: React.FC<CompanySubscriptionModalProps> = ({
  company,
  onClose,
  onSaved,
}) => {
  const existingSub = (company as any).subscription || null;
  const [mode, setMode] = useState<'assign_existing' | 'onboarding' | 'schedule_price_change' | 'schedule_downgrade'>(
    existingSub ? 'assign_existing' : 'onboarding'
  );
  const [tier, setTier] = useState<SubscriptionPackageTier>(existingSub?.packageTier || 'startup');
  const [edition, setEdition] = useState<SubscriptionEdition>(existingSub?.edition || 'standard');
  const [cycle, setCycle] = useState<BillingCycleType>(existingSub?.billingCycle || 'monthly');
  const [monthlyRupees, setMonthlyRupees] = useState(
    existingSub?.monthlyPricePaise ? String(existingSub.monthlyPricePaise / 100) : ''
  );
  const [empLimit, setEmpLimit] = useState(
    existingSub?.maxEmployeeLimit ? String(existingSub.maxEmployeeLimit) : '10'
  );
  const [storageMb, setStorageMb] = useState(
    existingSub?.storageAllowanceBytes
      ? String(Math.round(existingSub.storageAllowanceBytes / (1024 * 1024)))
      : ''
  );
  const [reason, setReason] = useState('');
  const [overrideDays, setOverrideDays] = useState('7');
  const [overrideReason, setOverrideReason] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleAssign = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await assignSaasCompanySubscriptionApi({
        companyId: company.companyId,
        mode,
        packageTier: tier,
        edition,
        billingCycle: cycle,
        monthlyPricePaise: Math.round(Number(monthlyRupees) * 100),
        maxEmployeeLimit: Number(empLimit),
        storageAllowanceBytes: storageMb.trim() ? Math.round(Number(storageMb) * 1024 * 1024) : undefined,
        reason: reason.trim() || undefined,
      });
      await onSaved();
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to update company subscription.');
    } finally {
      setBusy(false);
    }
  };

  const handleGrantOverride = async () => {
    setBusy(true);
    setError(null);
    try {
      await grantSaasManualOverrideApi({
        companyId: company.companyId,
        days: Number(overrideDays),
        reason: overrideReason.trim() || 'Super Admin temporary activation override',
      });
      await onSaved();
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to grant override.');
    } finally {
      setBusy(false);
    }
  };

  const handleCancelSubscription = async () => {
    if (!cancelReason.trim()) {
      setError('Cancellation reason is required.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await cancelSaasCompanySubscriptionApi({
        companyId: company.companyId,
        reason: cancelReason.trim(),
      });
      await onSaved();
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to cancel subscription.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-white rounded-2xl max-w-lg w-full p-5 space-y-4 shadow-xl my-8">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-black text-[#123B66]">
            Subscription Agreement — {company.companyName} ({company.companyId})
          </h3>
          <button type="button" onClick={onClose} className="text-xs font-bold text-[#667085]">
            Close
          </button>
        </div>
        {error && (
          <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs font-bold text-rose-700">
            {error}
          </div>
        )}
        <form onSubmit={handleAssign} className="space-y-3 text-xs">
          <div>
            <label className="block font-bold text-[#475467] mb-1">Operation Mode</label>
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as any)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200"
            >
              <option value="assign_existing">Assign / Update Commercial Agreement (Immediate)</option>
              <option value="onboarding">Start Onboarding (Pending Payment + Issue Initial Invoice)</option>
              <option value="schedule_price_change">Schedule Price Change (Next Renewal Only)</option>
              <option value="schedule_downgrade">Schedule Package Downgrade (Next Renewal Only)</option>
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-bold text-[#475467] mb-1">Package Tier</label>
              <select
                value={tier}
                onChange={(e) => setTier(e.target.value as SubscriptionPackageTier)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              >
                <option value="startup">Startup (0–10)</option>
                <option value="growth">Growth (11–25)</option>
                <option value="business">Business (26–50)</option>
                <option value="business_plus">Business Plus (51–100)</option>
                <option value="enterprise">Enterprise (100+ Custom)</option>
              </select>
            </div>
            <div>
              <label className="block font-bold text-[#475467] mb-1">Edition</label>
              <select
                value={edition}
                onChange={(e) => setEdition(e.target.value as SubscriptionEdition)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              >
                <option value="standard">Standard</option>
                <option value="standard_plus_claims">Standard + Claims</option>
              </select>
            </div>
            <div>
              <label className="block font-bold text-[#475467] mb-1">Billing Cycle</label>
              <select
                value={cycle}
                onChange={(e) => setCycle(e.target.value as BillingCycleType)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              >
                <option value="monthly">Monthly</option>
                <option value="annual">Annual (10% discount)</option>
              </select>
            </div>
            <div>
              <label className="block font-bold text-[#475467] mb-1">Negotiated Monthly Price (INR) *</label>
              <input
                required
                type="number"
                step="0.01"
                min="0"
                value={monthlyRupees}
                onChange={(e) => setMonthlyRupees(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div>
              <label className="block font-bold text-[#475467] mb-1">Max Employee Limit *</label>
              <input
                required
                type="number"
                min="1"
                value={empLimit}
                onChange={(e) => setEmpLimit(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div>
              <label className="block font-bold text-[#475467] mb-1">Storage Allowance (MB)</label>
              <input
                type="number"
                min="1"
                value={storageMb}
                onChange={(e) => setStorageMb(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
          </div>
          <div>
            <label className="block font-bold text-[#475467] mb-1">Audit Reason (Optional)</label>
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="px-4 py-2 rounded-xl bg-[#123B66] text-white font-bold hover:bg-[#0E2F52] disabled:opacity-60"
            >
              {busy ? 'Saving...' : 'Apply Subscription Action'}
            </button>
          </div>
        </form>

        <div className="border-t border-slate-200 pt-3 space-y-2 text-xs">
          <p className="font-black text-[#123B66]">Manual Activation Override (Max 30 Days — Does Not Mark Invoice Paid)</p>
          <div className="flex items-center gap-2">
            <input
              type="number"
              min="1"
              max="30"
              value={overrideDays}
              onChange={(e) => setOverrideDays(e.target.value)}
              className="w-20 px-2.5 py-1.5 rounded-lg border border-slate-200"
            />
            <input
              placeholder="Override reason"
              value={overrideReason}
              onChange={(e) => setOverrideReason(e.target.value)}
              className="flex-1 px-2.5 py-1.5 rounded-lg border border-slate-200"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleGrantOverride()}
              className="px-3 py-1.5 rounded-lg bg-amber-600 text-white font-bold"
            >
              Grant Override
            </button>
          </div>
        </div>

        <div className="border-t border-slate-200 pt-3 space-y-2 text-xs">
          <p className="font-black text-rose-700">Cancel Subscription (Access Continues Until Paid Period End)</p>
          <div className="flex items-center gap-2">
            <input
              placeholder="Mandatory cancellation reason"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              className="flex-1 px-2.5 py-1.5 rounded-lg border border-slate-200"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCancelSubscription()}
              className="px-3 py-1.5 rounded-lg bg-rose-600 text-white font-bold"
            >
              Cancel Sub
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
