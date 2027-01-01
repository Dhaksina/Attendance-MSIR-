import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  CheckCircle2,
  CreditCard,
  Download,
  FileText,
  HardDrive,
  Image as ImageIcon,
  KeyRound,
  Layers,
  Pencil,
  Play,
  Plus,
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
  StorageQuotaRequestRecord,
  SubscriptionEdition,
  SubscriptionInvoiceRecord,
  SubscriptionPackageTier,
  SubscriptionPlanTemplate,
  SupplierBillingConfig,
} from '../../services/authApi';
import { formatPaiseAsINR, tryParseRupeesToPaise } from '../../utils/moneyEngine';
import { formatStorageBytes, getStorageWarningMeta } from '../../utils/storageFormat';
import { downloadSubscriptionInvoicePdf } from '../../utils/invoicePdf';
import { BrandLogo } from '../common/BrandLogo';
import {
  DataTableShell,
  ModalShell,
  PageHeader,
  SlideOverDrawer,
  StatCard,
  StateBanner,
  StatusBadge,
  StatusTone,
} from '../ui';

export type SaasPortalTab =
  | 'companies'
  | 'billing-dashboard'
  | 'plans'
  | 'invoices'
  | 'billing-config'
  | 'storage'
  | 'leave-governance';

interface SaasBillingTabsProps {
  activeTab: SaasPortalTab;
  companies: SaasCompanySummary[];
  storageRequests: StorageQuotaRequestRecord[];
  onRefreshCompanies: () => Promise<void>;
  onNavigateTab: (tab: SaasPortalTab) => void;
  onOpenCreateCompany: () => void;
  onOpenStorageModal: (company: SaasCompanySummary) => void;
  onReconcileStorage: (companyId?: string) => Promise<void>;
  onResolveStorageRequest: (
    reqItem: StorageQuotaRequestRecord,
    decision: 'approve' | 'reject'
  ) => Promise<void>;
  actionBusyId: string | null;
  isReconcilingAll: boolean;
}

const getBillingStatusTone = (status: string): StatusTone => {
  switch (status) {
    case 'Active':
    case 'Paid':
    case 'Approved':
      return 'success';
    case 'Pending Payment':
    case 'Past Due':
    case 'Pending':
      return 'warning';
    case 'Payment Verification Pending':
    case 'Issued':
      return 'info';
    case 'Suspended':
    case 'Expired':
    case 'Rejected':
      return 'danger';
    default:
      return 'neutral';
  }
};

const computeAnnualPreviewPaise = (monthlyPaise: number): number => {
  // Exact integer Round Half Up: monthly * 12 * 90%
  return Math.floor((monthlyPaise * 12 * 90 + 50) / 100);
};

const formatRupeesInputFromPaise = (paise: number | null | undefined): string => {
  if (typeof paise !== 'number' || !Number.isFinite(paise)) return '';
  const whole = Math.floor(paise / 100);
  const rem = Math.abs(paise % 100);
  return rem === 0 ? String(whole) : `${whole}.${String(rem).padStart(2, '0')}`;
};

const parseStorageInputToBytes = (
  valueStr: string,
  unit: 'MB' | 'GB'
): { ok: true; bytes: number | null } | { ok: false; error: string } => {
  const trimmed = valueStr.trim();
  if (trimmed === '') return { ok: true, bytes: null };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) {
    return { ok: false, error: 'Storage allowance must be a positive number.' };
  }
  const multiplier = unit === 'GB' ? 1024 * 1024 * 1024 : 1024 * 1024;
  return { ok: true, bytes: Math.round(num * multiplier) };
};

export const SaasBillingTabs: React.FC<SaasBillingTabsProps> = ({
  activeTab,
  companies,
  storageRequests,
  onRefreshCompanies,
  onNavigateTab,
  onOpenCreateCompany,
  onOpenStorageModal,
  onReconcileStorage,
  onResolveStorageRequest,
  actionBusyId,
  isReconcilingAll,
}) => {
  const [summary, setSummary] = useState<SaasBillingDashboardSummary | null>(null);
  const [plans, setPlans] = useState<SubscriptionPlanTemplate[]>([]);
  const [invoices, setInvoices] = useState<SubscriptionInvoiceRecord[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [companyFilter, setCompanyFilter] = useState<string>('');
  const [storageCompanyFilter, setStorageCompanyFilter] = useState<string>('');
  const [storageStatusFilter, setStorageStatusFilter] = useState<string>('all');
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
  const [planStorageValue, setPlanStorageValue] = useState('');
  const [planStorageUnit, setPlanStorageUnit] = useState<'MB' | 'GB'>('MB');
  const [planActive, setPlanActive] = useState(true);
  const [planReason, setPlanReason] = useState('');
  const [planError, setPlanError] = useState<string | null>(null);
  const [planConfirmStep, setPlanConfirmStep] = useState(false);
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
    if (activeTab !== 'companies' && activeTab !== 'storage') {
      void loadBillingData();
    }
  }, [activeTab, loadBillingData]);

  // Storage KPI aggregates
  const storageStats = useMemo(() => {
    let totalUsed = 0;
    let totalAllocated = 0;
    let warningCount = 0;
    let criticalCount = 0;
    let fullCount = 0;
    for (const c of companies) {
      totalUsed += c.storageUsedBytes || 0;
      if (typeof c.storageQuotaBytes === 'number' && c.storageQuotaBytes > 0) {
        totalAllocated += c.storageQuotaBytes;
      }
      if (c.warningLevel === 'blocked_100') fullCount += 1;
      else if (c.warningLevel === 'warning_90') criticalCount += 1;
      else if (c.warningLevel === 'warning_80') warningCount += 1;
    }
    const pendingRequests = storageRequests.filter((r) => r.status === 'Pending');
    return {
      totalUsed,
      totalAllocated,
      warningCount,
      criticalCount,
      fullCount,
      atRiskCount: warningCount + criticalCount + fullCount,
      pendingRequests,
    };
  }, [companies, storageRequests]);

  const filteredStorageCompanies = useMemo(() => {
    return companies.filter((c) => {
      if (storageCompanyFilter && c.companyId !== storageCompanyFilter) return false;
      const quota = c.storageQuotaBytes;
      const level = c.warningLevel || 'none';
      if (storageStatusFilter === 'unconfigured') return !quota || quota <= 0;
      if (storageStatusFilter === 'normal') return Boolean(quota && quota > 0 && level === 'none');
      if (storageStatusFilter === 'warning') return level === 'warning_80';
      if (storageStatusFilter === 'critical') return level === 'warning_90';
      if (storageStatusFilter === 'blocked') return level === 'blocked_100';
      return true;
    });
  }, [companies, storageCompanyFilter, storageStatusFilter]);

  const openPlanEditor = (p: SubscriptionPlanTemplate) => {
    setEditingPlan(p);
    setPlanMonthlyRupees(p.monthlyPricePaise !== null ? formatRupeesInputFromPaise(p.monthlyPricePaise) : '');
    setPlanEmpLimit(p.employeeLimit !== null ? String(p.employeeLimit) : '');
    if (typeof p.storageAllowanceBytes === 'number' && p.storageAllowanceBytes > 0) {
      if (
        p.storageAllowanceBytes >= 1024 * 1024 * 1024 &&
        p.storageAllowanceBytes % (1024 * 1024 * 1024) === 0
      ) {
        setPlanStorageUnit('GB');
        setPlanStorageValue(String(p.storageAllowanceBytes / (1024 * 1024 * 1024)));
      } else {
        setPlanStorageUnit('MB');
        setPlanStorageValue(String(Math.round((p.storageAllowanceBytes / (1024 * 1024)) * 100) / 100));
      }
    } else {
      setPlanStorageUnit('MB');
      setPlanStorageValue('');
    }
    setPlanActive(p.isActive);
    setPlanReason('');
    setPlanError(null);
    setPlanConfirmStep(false);
  };

  const parsedPlanDraft = useMemo<
    | { ok: false; error: string }
    | {
        ok: true;
        monthlyPaise: number | null;
        annualPreviewPaise: number | null;
        empLimit: number | null;
        storageBytes: number | null;
      }
    | null
  >(() => {
    if (!editingPlan) return null;
    let monthlyPaise: number | null = null;
    if (!editingPlan.isCustomPricing && planMonthlyRupees.trim() !== '') {
      const parsed = tryParseRupeesToPaise(planMonthlyRupees.trim());
      if (!parsed.ok || parsed.paise < 0) {
        return { ok: false, error: parsed.ok ? 'Monthly price cannot be negative.' : parsed.error };
      }
      monthlyPaise = parsed.paise;
    }

    let empLimit: number | null = null;
    if (planEmpLimit.trim() !== '') {
      const num = Number(planEmpLimit.trim());
      if (!Number.isInteger(num) || num < 1) {
        return { ok: false, error: 'Employee limit must be a positive whole number.' };
      }
      empLimit = num;
    }

    const storageParsed = parseStorageInputToBytes(planStorageValue, planStorageUnit);
    if (!storageParsed.ok) {
      return { ok: false, error: storageParsed.error };
    }

    return {
      ok: true,
      monthlyPaise,
      annualPreviewPaise: monthlyPaise !== null ? computeAnnualPreviewPaise(monthlyPaise) : null,
      empLimit,
      storageBytes: storageParsed.bytes,
    };
  }, [editingPlan, planMonthlyRupees, planEmpLimit, planStorageValue, planStorageUnit]);

  const handlePlanFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPlan) return;
    if (!parsedPlanDraft || !parsedPlanDraft.ok) {
      setPlanError(parsedPlanDraft ? parsedPlanDraft.error : 'Please correct invalid inputs.');
      return;
    }
    setPlanError(null);
    if (!planConfirmStep) {
      setPlanConfirmStep(true);
      return;
    }

    setIsSavingPlan(true);
    setBanner(null);
    try {
      await saveSaasSubscriptionPlanApi({
        tier: editingPlan.tier,
        edition: editingPlan.edition,
        monthlyPricePaise: editingPlan.isCustomPricing ? null : parsedPlanDraft.monthlyPaise,
        employeeLimit: parsedPlanDraft.empLimit,
        storageAllowanceBytes: parsedPlanDraft.storageBytes,
        isActive: planActive,
        reason: planReason.trim() || undefined,
      });
      setEditingPlan(null);
      setPlanConfirmStep(false);
      setBanner({
        type: 'success',
        text: `Updated ${editingPlan.tierLabel} (${editingPlan.editionLabel}) plan template. Applies to new customers only.`,
      });
      await loadBillingData();
    } catch (err: any) {
      setPlanError(err?.message || 'Failed to update plan template.');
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
        <StateBanner
          variant={banner.type === 'success' ? 'success' : 'error'}
          message={banner.text}
          onDismiss={() => setBanner(null)}
        />
      )}

      {/* TAB: PLATFORM OVERVIEW */}
      {activeTab === 'billing-dashboard' && (
        <div className="space-y-5">
          <PageHeader
            title="Platform Overview"
            subtitle="Commercial KPIs, tenant subscription health, storage utilization, and daily billing operations."
            actions={
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void Promise.all([loadBillingData(), onRefreshCompanies()])}
                  disabled={isLoading}
                  className="inline-flex items-center gap-1.5 min-h-[38px] px-3.5 py-2 rounded-[8px] border border-[#E2E8F0] bg-white text-xs font-semibold text-[#0F172A] hover:bg-[#F1F5F9] transition-colors"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
                <button
                  type="button"
                  onClick={() => void handleRunAutomation()}
                  disabled={isRunningAutomation}
                  className="inline-flex items-center gap-1.5 min-h-[38px] px-3.5 py-2 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73] disabled:opacity-60 transition-colors"
                >
                  <Play className="w-3.5 h-3.5" />
                  {isRunningAutomation ? 'Running...' : 'Run Billing Automation'}
                </button>
              </div>
            }
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
            <StatCard
              label="Contracted MRR"
              value={summary ? formatPaiseAsINR(summary.contractedMrrPaise) : '—'}
              meta={
                summary ? `Annualized: ${formatPaiseAsINR(summary.contractedAnnualValuePaise)}` : 'Loading...'
              }
              icon={<CreditCard className="w-4 h-4" />}
              tone="info"
            />
            <StatCard
              label="Collected Cash (Paid)"
              value={summary ? formatPaiseAsINR(summary.collectedCashTotalPaise) : '—'}
              meta="Verified full-payment receipts"
              icon={<CheckCircle2 className="w-4 h-4" />}
              tone="success"
            />
            <StatCard
              label="Pending Verification"
              value={
                summary
                  ? `${summary.pendingPaymentVerificationCount} (${formatPaiseAsINR(
                      summary.pendingPaymentVerificationPaise
                    )})`
                  : '—'
              }
              meta={
                summary
                  ? `Outstanding invoices: ${summary.outstandingInvoicesCount} (${formatPaiseAsINR(
                      summary.outstandingInvoicesPaise
                    )})`
                  : 'Loading...'
              }
              icon={<FileText className="w-4 h-4" />}
              tone={summary && summary.pendingPaymentVerificationCount > 0 ? 'warning' : 'neutral'}
            />
            <StatCard
              label="Active Tenants"
              value={summary ? `${summary.activeSubscriptions} / ${summary.totalCompanies}` : `${companies.length}`}
              meta={
                summary
                  ? `Pending: ${summary.pendingPaymentCompanies} · Past Due: ${summary.pastDueCompanies} · Suspended: ${summary.suspendedCompanies}`
                  : 'All provisioned companies'
              }
              icon={<Building2 className="w-4 h-4" />}
              tone="neutral"
            />
            <StatCard
              label="Platform Storage Used"
              value={formatStorageBytes(storageStats.totalUsed)}
              meta={`Allocated quotas: ${formatStorageBytes(storageStats.totalAllocated)}`}
              icon={<HardDrive className="w-4 h-4" />}
              tone={storageStats.atRiskCount > 0 ? 'warning' : 'neutral'}
            />
            <StatCard
              label="Storage Requests"
              value={`${storageStats.pendingRequests.length} Pending`}
              meta={`${storageStats.atRiskCount} tenants at ≥80% quota`}
              icon={<AlertTriangle className="w-4 h-4" />}
              tone={storageStats.pendingRequests.length > 0 ? 'warning' : 'neutral'}
            />
          </div>

          {/* Actionable Alerts */}
          {summary && summary.pendingPaymentVerificationCount > 0 && (
            <StateBanner
              variant="info"
              title="Payment proofs awaiting verification"
              message={`${summary.pendingPaymentVerificationCount} submitted payment proof(s) totaling ${formatPaiseAsINR(
                summary.pendingPaymentVerificationPaise
              )} require Super Admin review.`}
              action={
                <button
                  type="button"
                  onClick={() => {
                    setStatusFilter('Payment Verification Pending');
                    onNavigateTab('invoices');
                  }}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73]"
                >
                  Review Proofs <ArrowRight className="w-3.5 h-3.5" />
                </button>
              }
            />
          )}

          {/* Quick Actions */}
          <section className="bg-white rounded-[12px] border border-[#E2E8F0] p-5 space-y-4">
            <div>
              <h2 className="text-[15px] font-semibold text-[#0F172A]">Quick Actions</h2>
              <p className="text-xs text-[#5B6B7F] mt-0.5">
                Jump directly to tenant provisioning, plan pricing, storage quotas, or billing configuration.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {[
                {
                  label: 'Create Company',
                  desc: 'Provision a new tenant workspace & Admin',
                  icon: <Plus className="w-4 h-4" />,
                  onClick: () => {
                    onNavigateTab('companies');
                    onOpenCreateCompany();
                  },
                },
                {
                  label: 'Companies & Tenants',
                  desc: 'Manage contracts, branding & access',
                  icon: <Building2 className="w-4 h-4" />,
                  onClick: () => onNavigateTab('companies'),
                },
                {
                  label: 'Subscription Plans',
                  desc: 'Edit package pricing, limits & storage',
                  icon: <Layers className="w-4 h-4" />,
                  onClick: () => onNavigateTab('plans'),
                },
                {
                  label: 'Invoices & Payments',
                  desc: 'Verify receipts, download PDFs & reissue',
                  icon: <FileText className="w-4 h-4" />,
                  onClick: () => onNavigateTab('invoices'),
                },
                {
                  label: 'Storage Management',
                  desc: 'Allocate quotas & approve increase requests',
                  icon: <HardDrive className="w-4 h-4" />,
                  onClick: () => onNavigateTab('storage'),
                },
                {
                  label: 'Billing Configuration',
                  desc: 'Supplier legal info, GSTIN & bank details',
                  icon: <Settings className="w-4 h-4" />,
                  onClick: () => onNavigateTab('billing-config'),
                },
              ].map((item) => (
                <button
                  key={item.label}
                  type="button"
                  onClick={item.onClick}
                  className="flex items-start gap-3 p-3.5 rounded-[10px] border border-[#E2E8F0] bg-[#F6F8FB]/60 hover:bg-[#F1F5F9] hover:border-[#CBD5E1] text-left transition-colors group"
                >
                  <div className="w-9 h-9 rounded-[8px] bg-white border border-[#E2E8F0] flex items-center justify-center text-[#0F2D52] shrink-0 group-hover:border-[#CBD5E1]">
                    {item.icon}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-semibold text-[#0F172A] flex items-center justify-between gap-2">
                      <span>{item.label}</span>
                      <ArrowRight className="w-3.5 h-3.5 text-[#5B6B7F] group-hover:text-[#0F2D52] transition-colors shrink-0" />
                    </p>
                    <p className="text-[11px] text-[#5B6B7F] mt-0.5">{item.desc}</p>
                  </div>
                </button>
              ))}
            </div>
          </section>
        </div>
      )}

      {/* TAB: SUBSCRIPTION PLANS */}
      {activeTab === 'plans' && (
        <div className="space-y-4">
          <PageHeader
            title="Subscription Plan Templates"
            subtitle="Configure monthly pricing, employee capacity limits, storage allowances, and availability across all 5 packages and 2 editions."
            actions={
              <button
                type="button"
                onClick={() => void loadBillingData()}
                disabled={isLoading}
                className="inline-flex items-center gap-1.5 min-h-[38px] px-3.5 py-2 rounded-[8px] border border-[#E2E8F0] bg-white text-xs font-semibold text-[#0F172A] hover:bg-[#F1F5F9]"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                Refresh Plans
              </button>
            }
          />

          <StateBanner
            variant="info"
            message="Master plan edits apply to new customer agreements only and never silently alter existing negotiated company contracts. Annual billing automatically applies a 10% discount before GST. Unconfigured prices and storage allowances remain unset until configured."
          />

          <DataTableShell
            title="Package & Edition Matrix (5 Tiers × 2 Editions)"
            subtitle="Startup (0–10), Growth (11–25), Business (26–50), Business Plus (51–100), and Enterprise (101+ Custom)"
            isLoading={isLoading && plans.length === 0}
            isEmpty={!isLoading && plans.length === 0}
            emptyTitle="No plan templates found"
            emptyDescription="Refresh to load the 10 AtomSI subscription plan templates."
          >
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F6F8FB] text-[#5B6B7F] uppercase tracking-wider text-[11px] font-semibold border-b border-[#E2E8F0]">
                <tr>
                  <th className="px-4 py-3">Package</th>
                  <th className="px-4 py-3">Edition</th>
                  <th className="px-4 py-3 text-right">Monthly Price</th>
                  <th className="px-4 py-3 text-right">Annual (10% Off)</th>
                  <th className="px-4 py-3 text-right">Employee Limit</th>
                  <th className="px-4 py-3 text-right">Storage Allowance</th>
                  <th className="px-4 py-3">Claims Module</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {plans.map((p) => (
                  <tr key={p.planId} className="hover:bg-[#F6F8FB]/70 transition-colors">
                    <td className="px-4 py-3.5 font-semibold text-[#0F172A]">{p.tierLabel}</td>
                    <td className="px-4 py-3.5 text-[#475569] font-medium">{p.editionLabel}</td>
                    <td className="px-4 py-3.5 text-right font-semibold tabular-nums text-[#0F172A]">
                      {p.isCustomPricing ? (
                        <StatusBadge label="Custom" tone="info" />
                      ) : p.monthlyPricePaise !== null ? (
                        formatPaiseAsINR(p.monthlyPricePaise)
                      ) : (
                        <span className="text-[#5B6B7F] font-normal">Not configured</span>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-right tabular-nums text-[#475569]">
                      {p.isCustomPricing ? (
                        <span className="text-[#5B6B7F]">Custom</span>
                      ) : p.annualPricePaise !== null ? (
                        formatPaiseAsINR(p.annualPricePaise)
                      ) : (
                        <span className="text-[#5B6B7F]">Not configured</span>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-right font-semibold tabular-nums text-[#0F172A]">
                      {p.employeeLimit !== null ? p.employeeLimit : 'Custom (101+)'}
                    </td>
                    <td className="px-4 py-3.5 text-right font-medium tabular-nums text-[#0F172A]">
                      {p.storageAllowanceBytes ? (
                        formatStorageBytes(p.storageAllowanceBytes)
                      ) : (
                        <span className="text-[#5B6B7F] font-normal">Not configured</span>
                      )}
                    </td>
                    <td className="px-4 py-3.5">
                      <StatusBadge
                        label={p.edition === 'standard_plus_claims' ? 'Included' : 'Standard Only'}
                        tone={p.edition === 'standard_plus_claims' ? 'info' : 'neutral'}
                      />
                    </td>
                    <td className="px-4 py-3.5">
                      <StatusBadge
                        label={`${p.isActive ? 'Active' : 'Inactive'} · v${p.version}`}
                        tone={p.isActive ? 'success' : 'neutral'}
                      />
                    </td>
                    <td className="px-4 py-3.5 text-right">
                      <button
                        type="button"
                        onClick={() => openPlanEditor(p)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F2D52] hover:bg-[#F1F5F9] transition-colors"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                        Edit Plan
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </DataTableShell>
        </div>
      )}

      {/* TAB: STORAGE MANAGEMENT */}
      {activeTab === 'storage' && (
        <div className="space-y-5">
          <PageHeader
            title="Storage Management"
            subtitle="Monitor platform-wide storage utilization, allocate per-company quotas, reconcile files, and review additional storage requests."
            actions={
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isReconcilingAll}
                  onClick={() => void onReconcileStorage()}
                  className="inline-flex items-center gap-1.5 min-h-[38px] px-3.5 py-2 rounded-[8px] border border-[#E2E8F0] bg-white text-xs font-semibold text-[#0F2D52] hover:bg-[#F1F5F9] disabled:opacity-60"
                >
                  <HardDrive className="w-3.5 h-3.5" />
                  {isReconcilingAll ? 'Reconciling...' : 'Reconcile All Storage'}
                </button>
                <button
                  type="button"
                  onClick={() => void onRefreshCompanies()}
                  className="inline-flex items-center gap-1.5 min-h-[38px] px-3.5 py-2 rounded-[8px] border border-[#E2E8F0] bg-white text-xs font-semibold text-[#0F172A] hover:bg-[#F1F5F9]"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Refresh
                </button>
              </div>
            }
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <StatCard
              label="Total Consumed Storage"
              value={formatStorageBytes(storageStats.totalUsed)}
              meta={`Across ${companies.length} companies`}
              icon={<HardDrive className="w-4 h-4" />}
              tone="info"
            />
            <StatCard
              label="Total Allocated Quotas"
              value={formatStorageBytes(storageStats.totalAllocated)}
              meta="Sum of configured tenant limits"
              icon={<Layers className="w-4 h-4" />}
              tone="neutral"
            />
            <StatCard
              label="Near / At Limit (≥80%)"
              value={storageStats.atRiskCount}
              meta={`≥80%: ${storageStats.warningCount} · ≥90%: ${storageStats.criticalCount} · 100%: ${storageStats.fullCount}`}
              icon={<AlertTriangle className="w-4 h-4" />}
              tone={storageStats.atRiskCount > 0 ? 'warning' : 'success'}
            />
            <StatCard
              label="Pending Requests"
              value={storageStats.pendingRequests.length}
              meta={`${storageRequests.length} total increase requests`}
              icon={<CheckCircle2 className="w-4 h-4" />}
              tone={storageStats.pendingRequests.length > 0 ? 'warning' : 'neutral'}
            />
          </div>

          <DataTableShell
            title="Per-Company Storage Allocation"
            subtitle="Upload blocking enforces at 100% quota with proactive warnings at 80% and 90%."
            toolbar={
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <select
                  aria-label="Filter storage by company"
                  value={storageCompanyFilter}
                  onChange={(e) => setStorageCompanyFilter(e.target.value)}
                  className="px-3 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white text-[#0F172A]"
                >
                  <option value="">All Companies</option>
                  {companies.map((c) => (
                    <option key={c.companyId} value={c.companyId}>
                      {c.companyId} — {c.companyName}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Filter storage by threshold status"
                  value={storageStatusFilter}
                  onChange={(e) => setStorageStatusFilter(e.target.value)}
                  className="px-3 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white text-[#0F172A]"
                >
                  <option value="all">All Statuses</option>
                  <option value="normal">Healthy (&lt;80%)</option>
                  <option value="warning">Warning (≥80%)</option>
                  <option value="critical">Critical (≥90%)</option>
                  <option value="blocked">Limit Reached (100%)</option>
                  <option value="unconfigured">Not Configured</option>
                </select>
              </div>
            }
            isEmpty={filteredStorageCompanies.length === 0}
            emptyTitle="No companies match the selected storage filter"
            emptyDescription="Adjust the company or threshold filter to inspect other tenants."
          >
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F6F8FB] text-[#5B6B7F] uppercase tracking-wider text-[11px] font-semibold border-b border-[#E2E8F0]">
                <tr>
                  <th className="px-4 py-3">Company</th>
                  <th className="px-4 py-3">Package</th>
                  <th className="px-4 py-3 text-right">Allocated</th>
                  <th className="px-4 py-3 text-right">Used</th>
                  <th className="px-4 py-3 text-right">Remaining</th>
                  <th className="px-4 py-3 min-w-[140px]">Usage %</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {filteredStorageCompanies.map((c) => {
                  const used = c.storageUsedBytes || 0;
                  const quota = c.storageQuotaBytes;
                  const remaining = typeof quota === 'number' && quota > 0 ? Math.max(0, quota - used) : null;
                  const pct = c.usagePercent || 0;
                  const meta = getStorageWarningMeta(c.warningLevel || 'none');
                  const statusTone: StatusTone = !quota
                    ? 'neutral'
                    : c.warningLevel === 'blocked_100'
                    ? 'danger'
                    : c.warningLevel === 'warning_90' || c.warningLevel === 'warning_80'
                    ? 'warning'
                    : 'success';
                  const statusLabel = !quota
                    ? 'Not configured'
                    : c.warningLevel === 'blocked_100'
                    ? 'Limit Reached'
                    : c.warningLevel === 'warning_90'
                    ? 'Critical (≥90%)'
                    : c.warningLevel === 'warning_80'
                    ? 'Warning (≥80%)'
                    : 'Healthy';

                  return (
                    <tr key={c.companyId} className="hover:bg-[#F6F8FB]/70 transition-colors">
                      <td className="px-4 py-3.5">
                        <div className="font-semibold text-[#0F172A]">{c.companyName}</div>
                        <div className="text-[11px] font-mono text-[#5B6B7F]">{c.companyId}</div>
                      </td>
                      <td className="px-4 py-3.5 text-[#475569] font-medium">{c.packageType}</td>
                      <td className="px-4 py-3.5 text-right font-semibold tabular-nums text-[#0F172A]">
                        {quota ? formatStorageBytes(quota) : <span className="text-[#5B6B7F] font-normal">Not configured</span>}
                      </td>
                      <td className="px-4 py-3.5 text-right tabular-nums">
                        <div className="font-semibold text-[#0F172A]">{formatStorageBytes(used)}</div>
                        <div className="text-[11px] text-[#5B6B7F]">{c.storageFileCount || 0} files</div>
                      </td>
                      <td className="px-4 py-3.5 text-right tabular-nums text-[#475569]">
                        {remaining !== null ? formatStorageBytes(remaining) : '—'}
                      </td>
                      <td className="px-4 py-3.5">
                        {quota ? (
                          <div className="space-y-1">
                            <div className="flex justify-between text-[11px] font-semibold tabular-nums text-[#0F172A]">
                              <span>{pct}%</span>
                            </div>
                            <div className="w-full h-1.5 bg-[#E2E8F0] rounded-full overflow-hidden">
                              <div className={`h-full ${meta.barClass}`} style={{ width: `${Math.min(100, pct)}%` }} />
                            </div>
                          </div>
                        ) : (
                          <span className="text-[11px] text-[#5B6B7F]">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3.5">
                        <StatusBadge label={statusLabel} tone={statusTone} />
                      </td>
                      <td className="px-4 py-3.5 text-right whitespace-nowrap space-x-1.5">
                        <button
                          type="button"
                          onClick={() => onOpenStorageModal(c)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F2D52] hover:bg-[#F1F5F9]"
                        >
                          <Pencil className="w-3 h-3" /> Edit Quota
                        </button>
                        <button
                          type="button"
                          onClick={() => void onReconcileStorage(c.companyId)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[8px] border border-[#E2E8F0] bg-white text-xs font-semibold text-[#475569] hover:bg-[#F1F5F9]"
                        >
                          Reconcile
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </DataTableShell>

          <DataTableShell
            title={`Additional Storage Requests (${storageRequests.length})`}
            subtitle="Approve or decline storage expansion requests submitted by Company Admins."
            isEmpty={storageRequests.length === 0}
            emptyTitle="No storage requests yet"
            emptyDescription="When a Company Admin requests additional storage from Settings → Storage & Usage, it will appear here."
          >
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F6F8FB] text-[#5B6B7F] uppercase tracking-wider text-[11px] font-semibold border-b border-[#E2E8F0]">
                <tr>
                  <th className="px-4 py-3">Company</th>
                  <th className="px-4 py-3 text-right">Current Quota</th>
                  <th className="px-4 py-3 text-right">Requested Quota</th>
                  <th className="px-4 py-3">Business Justification</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {storageRequests.map((reqItem) => {
                  const reqId = reqItem.requestId || reqItem.id || '';
                  return (
                    <tr key={reqId} className="hover:bg-[#F6F8FB]/70">
                      <td className="px-4 py-3.5">
                        <div className="font-semibold text-[#0F172A]">{reqItem.companyName}</div>
                        <div className="text-[11px] font-mono text-[#5B6B7F]">{reqItem.companyId}</div>
                      </td>
                      <td className="px-4 py-3.5 text-right tabular-nums text-[#5B6B7F]">
                        {reqItem.currentQuotaBytes ? formatStorageBytes(reqItem.currentQuotaBytes) : 'Not configured'}
                      </td>
                      <td className="px-4 py-3.5 text-right font-semibold tabular-nums text-[#0F2D52]">
                        {formatStorageBytes(reqItem.requestedQuotaBytes)}
                      </td>
                      <td className="px-4 py-3.5 text-[#475569] max-w-xs truncate" title={reqItem.reason}>
                        {reqItem.reason}
                      </td>
                      <td className="px-4 py-3.5">
                        <StatusBadge label={reqItem.status} tone={getBillingStatusTone(reqItem.status)} />
                      </td>
                      <td className="px-4 py-3.5 text-right whitespace-nowrap space-x-1.5">
                        {reqItem.status === 'Pending' ? (
                          <>
                            <button
                              type="button"
                              disabled={actionBusyId === reqId}
                              onClick={() => void onResolveStorageRequest(reqItem, 'approve')}
                              className="px-3 py-1.5 rounded-[8px] bg-[#15803D] text-white text-xs font-semibold hover:bg-[#166534] disabled:opacity-60"
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              disabled={actionBusyId === reqId}
                              onClick={() => void onResolveStorageRequest(reqItem, 'reject')}
                              className="px-3 py-1.5 rounded-[8px] bg-[#B91C1C] text-white text-xs font-semibold hover:bg-[#991B1B] disabled:opacity-60"
                            >
                              Reject
                            </button>
                          </>
                        ) : (
                          <span className="text-[11px] text-[#5B6B7F]">Resolved</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </DataTableShell>
        </div>
      )}

      {/* TAB: INVOICES & PAYMENTS */}
      {activeTab === 'invoices' && (
        <div className="space-y-4">
          <PageHeader
            title="Invoices & Payments"
            subtitle="Review submitted payment proofs, record verified full payments, download GST PDF invoices, and reissue expired onboarding invoices."
            actions={
              <button
                type="button"
                onClick={() => void loadBillingData()}
                disabled={isLoading}
                className="inline-flex items-center gap-1.5 min-h-[38px] px-3.5 py-2 rounded-[8px] border border-[#E2E8F0] bg-white text-xs font-semibold text-[#0F172A] hover:bg-[#F1F5F9]"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            }
          />

          <DataTableShell
            title={`Subscription Invoices (${invoices.length})`}
            subtitle="Filter by tenant or payment status to verify receipts."
            toolbar={
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <select
                  aria-label="Filter invoices by company"
                  value={companyFilter}
                  onChange={(e) => setCompanyFilter(e.target.value)}
                  className="px-3 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white text-[#0F172A]"
                >
                  <option value="">All Companies</option>
                  {companies.map((c) => (
                    <option key={c.companyId} value={c.companyId}>
                      {c.companyId} — {c.companyName}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Filter invoices by status"
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className="px-3 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white text-[#0F172A]"
                >
                  <option value="">All Statuses</option>
                  <option value="Issued">Issued (Unpaid)</option>
                  <option value="Payment Verification Pending">Verification Pending</option>
                  <option value="Paid">Paid</option>
                  <option value="Past Due">Past Due</option>
                  <option value="Expired">Expired</option>
                  <option value="Superseded">Superseded</option>
                </select>
              </div>
            }
            isLoading={isLoading && invoices.length === 0}
            isEmpty={!isLoading && invoices.length === 0}
            emptyTitle="No invoices match the selected filters"
            emptyDescription="Try clearing the company or status filter, or assign a subscription to generate an initial invoice."
          >
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F6F8FB] text-[#5B6B7F] uppercase tracking-wider text-[11px] font-semibold border-b border-[#E2E8F0]">
                <tr>
                  <th className="px-4 py-3">Invoice #</th>
                  <th className="px-4 py-3">Company</th>
                  <th className="px-4 py-3">Package &amp; Period</th>
                  <th className="px-4 py-3 text-right">Amount + GST</th>
                  <th className="px-4 py-3">Due Date</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {invoices.map((inv) => (
                  <tr key={inv.invoiceId} className="hover:bg-[#F6F8FB]/70">
                    <td className="px-4 py-3.5">
                      <div className="font-semibold text-[#0F2D52]">{inv.invoiceNumber}</div>
                      <div className="text-[11px] text-[#5B6B7F]">Issued {inv.issueDate}</div>
                    </td>
                    <td className="px-4 py-3.5">
                      <div className="font-semibold text-[#0F172A]">{inv.companyName}</div>
                      <div className="text-[11px] font-mono text-[#5B6B7F]">{inv.companyId}</div>
                    </td>
                    <td className="px-4 py-3.5">
                      <div className="font-medium text-[#0F172A]">
                        {inv.invoiceType} · {inv.packageTierLabel}
                      </div>
                      <div className="text-[11px] text-[#5B6B7F]">
                        {inv.billingPeriodStart} to {inv.billingPeriodEnd}
                      </div>
                    </td>
                    <td className="px-4 py-3.5 text-right tabular-nums">
                      <div className="font-semibold text-[#0F172A]">
                        {formatPaiseAsINR(inv.totalPayablePaise)}
                      </div>
                      {inv.totalTaxPaise > 0 && (
                        <div className="text-[11px] text-[#5B6B7F]">
                          incl. {formatPaiseAsINR(inv.totalTaxPaise)} GST
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3.5 font-medium text-[#475569] tabular-nums">{inv.dueDate}</td>
                    <td className="px-4 py-3.5">
                      <StatusBadge label={inv.status} tone={getBillingStatusTone(inv.status)} />
                      {inv.paymentSubmission && inv.status === 'Payment Verification Pending' && (
                        <div className="text-[11px] text-[#1D4ED8] mt-1 font-medium">
                          {inv.paymentSubmission.paymentMode} · Ref: {inv.paymentSubmission.transactionReference}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-right whitespace-nowrap space-x-1.5">
                      <button
                        type="button"
                        onClick={() => downloadSubscriptionInvoicePdf(inv)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F2D52] hover:bg-[#F1F5F9]"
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
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[8px] border border-[#BFDBFE] bg-[#EFF6FF] text-xs font-semibold text-[#1D4ED8] hover:bg-[#DBEAFE]"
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
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[8px] bg-[#15803D] text-white text-xs font-semibold hover:bg-[#166534]"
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
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[8px] bg-[#B91C1C] text-white text-xs font-semibold hover:bg-[#991B1B]"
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
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73]"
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
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[8px] border border-[#FDE68A] bg-[#FEF3C7] text-xs font-semibold text-[#92400E] hover:bg-[#FDE68A]"
                        >
                          Reissue
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </DataTableShell>
        </div>
      )}

      {/* TAB: SUPPLIER BILLING CONFIG */}
      {activeTab === 'billing-config' && (
        <div className="space-y-4">
          <PageHeader
            title="Billing Configuration"
            subtitle="Configure AtomSI supplier legal details, GST registration, and payment instructions embedded as an immutable snapshot on generated invoices."
          />

          <StateBanner
            variant="info"
            message="Valid supplier legal name, registered address, state, and GSTIN (whenever GST is enabled) are mandatory before production invoices can be issued."
          />

          <form
            onSubmit={handleSaveBillingConfig}
            className="bg-white rounded-[12px] border border-[#E2E8F0] p-6 space-y-6"
          >
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-[#0F172A] border-b border-[#E2E8F0] pb-2">
                Supplier Identity &amp; Tax Registration
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
                <div>
                  <label className="block font-semibold text-[#475569] mb-1">Supplier Legal Name *</label>
                  <input
                    required
                    value={billingConfig.legalName}
                    onChange={(e) => setBillingConfig({ ...billingConfig, legalName: e.target.value })}
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-[#475569] mb-1">Invoice Brand Name</label>
                  <input
                    value={billingConfig.brandName}
                    onChange={(e) => setBillingConfig({ ...billingConfig, brandName: e.target.value })}
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-[#475569] mb-1">Supplier State *</label>
                  <input
                    required
                    value={billingConfig.state}
                    onChange={(e) => setBillingConfig({ ...billingConfig, state: e.target.value })}
                    placeholder="e.g. Tamil Nadu"
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-[#475569] mb-1">
                    GSTIN {billingConfig.gstEnabled ? '*' : '(Optional)'}
                  </label>
                  <input
                    required={billingConfig.gstEnabled}
                    value={billingConfig.gstin}
                    onChange={(e) => setBillingConfig({ ...billingConfig, gstin: e.target.value.toUpperCase() })}
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A] uppercase font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-[#475569] mb-1">PAN</label>
                  <input
                    value={billingConfig.pan}
                    onChange={(e) => setBillingConfig({ ...billingConfig, pan: e.target.value.toUpperCase() })}
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A] uppercase font-mono"
                  />
                </div>
                <div className="flex items-center gap-3 pt-5">
                  <label className="inline-flex items-center gap-2 font-semibold text-[#0F172A] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={billingConfig.gstEnabled}
                      onChange={(e) => setBillingConfig({ ...billingConfig, gstEnabled: e.target.checked })}
                      className="rounded border-[#CBD5E1]"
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
                      className="w-24 px-2.5 py-1.5 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
                    />
                  )}
                </div>
              </div>
            </div>

            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-[#0F172A] border-b border-[#E2E8F0] pb-2">
                Registered Address &amp; Support Contact
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
                <div className="md:col-span-3">
                  <label className="block font-semibold text-[#475569] mb-1">Registered Address *</label>
                  <input
                    required
                    value={billingConfig.address}
                    onChange={(e) => setBillingConfig({ ...billingConfig, address: e.target.value })}
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-[#475569] mb-1">Billing Email</label>
                  <input
                    type="email"
                    value={billingConfig.email}
                    onChange={(e) => setBillingConfig({ ...billingConfig, email: e.target.value })}
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-[#475569] mb-1">Billing Phone</label>
                  <input
                    value={billingConfig.phone}
                    onChange={(e) => setBillingConfig({ ...billingConfig, phone: e.target.value })}
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-[#475569] mb-1">UPI ID</label>
                  <input
                    value={billingConfig.upiId}
                    onChange={(e) => setBillingConfig({ ...billingConfig, upiId: e.target.value })}
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
                  />
                </div>
                <div className="md:col-span-3">
                  <label className="block font-semibold text-[#475569] mb-1">Bank Transfer Instructions</label>
                  <textarea
                    rows={2}
                    value={billingConfig.bankDetails}
                    onChange={(e) => setBillingConfig({ ...billingConfig, bankDetails: e.target.value })}
                    placeholder="Account Name, Bank, A/C No., IFSC"
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
                  />
                </div>
              </div>
            </div>

            <div className="flex justify-end pt-2 border-t border-[#E2E8F0]">
              <button
                type="submit"
                disabled={isSavingConfig}
                className="min-h-[40px] px-5 py-2 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73] disabled:opacity-60 transition-colors"
              >
                {isSavingConfig ? 'Saving...' : 'Save Configuration'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Plan Config Modal with Explicit Confirmation Step */}
      <ModalShell
        open={Boolean(editingPlan)}
        onClose={() => {
          setEditingPlan(null);
          setPlanConfirmStep(false);
          setPlanError(null);
        }}
        title={
          editingPlan
            ? `Edit Plan — ${editingPlan.tierLabel} (${editingPlan.editionLabel})`
            : 'Edit Subscription Plan'
        }
        subtitle="Changes apply to new customers only. Existing negotiated company contracts remain untouched."
        size="md"
        footer={
          editingPlan && (
            <>
              <button
                type="button"
                onClick={() => {
                  if (planConfirmStep) {
                    setPlanConfirmStep(false);
                  } else {
                    setEditingPlan(null);
                  }
                }}
                className="min-h-[38px] px-4 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#475569] hover:bg-[#F1F5F9]"
              >
                {planConfirmStep ? 'Back to Edit' : 'Cancel'}
              </button>
              <button
                type="submit"
                form="plan-template-form"
                disabled={isSavingPlan}
                className="min-h-[38px] px-4 py-2 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73] disabled:opacity-60"
              >
                {isSavingPlan
                  ? 'Saving...'
                  : planConfirmStep
                  ? 'Confirm & Save Plan'
                  : 'Review Changes'}
              </button>
            </>
          )
        }
      >
        {editingPlan && (
          <form id="plan-template-form" onSubmit={handlePlanFormSubmit} className="space-y-4 text-xs">
            {planError && <StateBanner variant="error" message={planError} />}

            {!planConfirmStep ? (
              <>
                {editingPlan.isCustomPricing ? (
                  <StateBanner
                    variant="info"
                    message="Enterprise (101+ employees) uses individually negotiated custom pricing per company contract."
                  />
                ) : (
                  <div className="space-y-1.5">
                    <label className="block font-semibold text-[#475569]">
                      Monthly Price (INR) — leave blank for Not Configured
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={planMonthlyRupees}
                      onChange={(e) => setPlanMonthlyRupees(e.target.value)}
                      placeholder="e.g. 2999 or 2999.50"
                      className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A] font-mono"
                    />
                    {parsedPlanDraft && parsedPlanDraft.ok && parsedPlanDraft.annualPreviewPaise !== null && (
                      <p className="text-[11px] text-[#15803D] font-medium">
                        Annual price preview (10% discount before GST):{' '}
                        <strong>{formatPaiseAsINR(parsedPlanDraft.annualPreviewPaise)}</strong> / year
                      </p>
                    )}
                  </div>
                )}

                <div>
                  <label className="block font-semibold text-[#475569] mb-1">
                    Employee Limit {editingPlan.isCustomPricing ? '(Optional for Enterprise)' : ''}
                  </label>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={planEmpLimit}
                    onChange={(e) => setPlanEmpLimit(e.target.value)}
                    placeholder={editingPlan.isCustomPricing ? 'Custom (101+)' : 'e.g. 10'}
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A] font-mono"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-[#475569] mb-1">
                    Storage Allowance — leave blank for Not Configured
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min="1"
                      step="any"
                      value={planStorageValue}
                      onChange={(e) => setPlanStorageValue(e.target.value)}
                      placeholder="e.g. 500"
                      className="flex-1 px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A] font-mono"
                    />
                    <select
                      aria-label="Storage unit"
                      value={planStorageUnit}
                      onChange={(e) => setPlanStorageUnit(e.target.value as 'MB' | 'GB')}
                      className="px-3 py-2 rounded-[8px] border border-[#CBD5E1] bg-white font-semibold text-[#0F172A]"
                    >
                      <option value="MB">MB</option>
                      <option value="GB">GB</option>
                    </select>
                  </div>
                </div>

                <label className="inline-flex items-center gap-2 font-semibold text-[#0F172A] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={planActive}
                    onChange={(e) => setPlanActive(e.target.checked)}
                    className="rounded border-[#CBD5E1]"
                  />
                  Active Template (available for new customer onboarding)
                </label>

                <div>
                  <label className="block font-semibold text-[#475569] mb-1">Audit Reason (Optional)</label>
                  <input
                    value={planReason}
                    onChange={(e) => setPlanReason(e.target.value)}
                    placeholder="e.g. Q2 catalog pricing update"
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
                  />
                </div>
              </>
            ) : (
              <div className="space-y-3">
                <StateBanner
                  variant="warning"
                  title="Confirm Plan Template Update"
                  message="This updates the master template for new customers only. Existing companies keep their contracted prices and limits."
                />
                <div className="rounded-[10px] border border-[#E2E8F0] bg-[#F6F8FB] p-4 space-y-2 text-xs">
                  <div className="flex justify-between">
                    <span className="text-[#5B6B7F]">Package &amp; Edition</span>
                    <span className="font-semibold text-[#0F172A]">
                      {editingPlan.tierLabel} ({editingPlan.editionLabel})
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#5B6B7F]">Monthly Price</span>
                    <span className="font-semibold text-[#0F172A] tabular-nums">
                      {editingPlan.isCustomPricing
                        ? 'Custom'
                        : parsedPlanDraft && parsedPlanDraft.ok && parsedPlanDraft.monthlyPaise !== null
                        ? formatPaiseAsINR(parsedPlanDraft.monthlyPaise)
                        : 'Not configured'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#5B6B7F]">Annual (10% Off)</span>
                    <span className="font-semibold text-[#0F172A] tabular-nums">
                      {editingPlan.isCustomPricing
                        ? 'Custom'
                        : parsedPlanDraft && parsedPlanDraft.ok && parsedPlanDraft.annualPreviewPaise !== null
                        ? formatPaiseAsINR(parsedPlanDraft.annualPreviewPaise)
                        : 'Not configured'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#5B6B7F]">Employee Limit</span>
                    <span className="font-semibold text-[#0F172A] tabular-nums">
                      {parsedPlanDraft && parsedPlanDraft.ok && parsedPlanDraft.empLimit !== null
                        ? parsedPlanDraft.empLimit
                        : 'Custom (101+)'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#5B6B7F]">Storage Allowance</span>
                    <span className="font-semibold text-[#0F172A] tabular-nums">
                      {parsedPlanDraft && parsedPlanDraft.ok && parsedPlanDraft.storageBytes !== null
                        ? formatStorageBytes(parsedPlanDraft.storageBytes)
                        : 'Not configured'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#5B6B7F]">Status</span>
                    <StatusBadge label={planActive ? 'Active' : 'Inactive'} tone={planActive ? 'success' : 'neutral'} />
                  </div>
                </div>
              </div>
            )}
          </form>
        )}
      </ModalShell>

      {/* Payment Review Modal */}
      <ModalShell
        open={Boolean(reviewTarget)}
        onClose={() => setReviewTarget(null)}
        title={
          reviewDecision === 'approve'
            ? 'Approve Payment Proof'
            : reviewDecision === 'reject'
            ? 'Reject Payment Proof'
            : 'Record Verified Full Payment'
        }
        subtitle={reviewTarget ? `${reviewTarget.invoiceNumber} — ${reviewTarget.companyName}` : undefined}
        size="sm"
        footer={
          <>
            <button
              type="button"
              onClick={() => setReviewTarget(null)}
              className="min-h-[38px] px-4 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#475569] hover:bg-[#F1F5F9]"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="payment-review-form"
              disabled={isReviewing}
              className={`min-h-[38px] px-4 py-2 rounded-[8px] text-white text-xs font-semibold disabled:opacity-60 ${
                reviewDecision === 'reject'
                  ? 'bg-[#B91C1C] hover:bg-[#991B1B]'
                  : 'bg-[#0F2D52] hover:bg-[#163F73]'
              }`}
            >
              {isReviewing ? 'Processing...' : 'Confirm'}
            </button>
          </>
        }
      >
        {reviewTarget && (
          <form id="payment-review-form" onSubmit={handleReviewPayment} className="space-y-4 text-xs">
            <div className="p-3.5 rounded-[10px] bg-[#F6F8FB] border border-[#E2E8F0] space-y-1">
              <p>
                <strong>Invoice:</strong> {reviewTarget.invoiceNumber} ({reviewTarget.companyName})
              </p>
              <p>
                <strong>Full Payable:</strong> {formatPaiseAsINR(reviewTarget.totalPayablePaise)}
              </p>
              {reviewTarget.paymentSubmission && (
                <p>
                  <strong>Submitted:</strong> {reviewTarget.paymentSubmission.paymentMode} · Ref:{' '}
                  {reviewTarget.paymentSubmission.transactionReference}
                </p>
              )}
            </div>
            {reviewDecision === 'record_verified' && (
              <>
                <div>
                  <label className="block font-semibold text-[#475569] mb-1">Payment Mode</label>
                  <select
                    value={reviewMode}
                    onChange={(e) => setReviewMode(e.target.value as PaymentModeType)}
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-[#0F172A]"
                  >
                    <option value="NEFT">NEFT</option>
                    <option value="IMPS">IMPS</option>
                    <option value="RTGS">RTGS</option>
                    <option value="UPI">UPI</option>
                    <option value="Cheque">Cheque</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-[#475569] mb-1">Transaction Reference *</label>
                  <input
                    required
                    value={reviewRef}
                    onChange={(e) => setReviewRef(e.target.value)}
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-[#475569] mb-1">Payment Date *</label>
                  <input
                    required
                    type="date"
                    value={reviewDate}
                    onChange={(e) => setReviewDate(e.target.value)}
                    className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
                  />
                </div>
              </>
            )}
            <div>
              <label className="block font-semibold text-[#475569] mb-1">
                {reviewDecision === 'reject' ? 'Rejection Reason *' : 'Verification Notes (Optional)'}
              </label>
              <textarea
                required={reviewDecision === 'reject'}
                rows={2}
                value={reviewReason}
                onChange={(e) => setReviewReason(e.target.value)}
                className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
              />
            </div>
          </form>
        )}
      </ModalShell>
    </div>
  );
};

interface CompanyManageDrawerProps {
  company: SaasCompanySummary;
  logoUrl?: string | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onOpenBranding?: (company: SaasCompanySummary) => void;
  onOpenStorage?: (company: SaasCompanySummary) => void;
  onResetAdminPassword?: (company: SaasCompanySummary) => void;
  onToggleSuspend?: (company: SaasCompanySummary) => void;
}

export const CompanySubscriptionModal: React.FC<CompanyManageDrawerProps> = ({
  company,
  logoUrl,
  onClose,
  onSaved,
  onOpenBranding,
  onOpenStorage,
  onResetAdminPassword,
  onToggleSuspend,
}) => {
  const existingSub = (company as any).subscription || null;
  const [plans, setPlans] = useState<SubscriptionPlanTemplate[]>([]);
  const [mode, setMode] = useState<
    'assign_existing' | 'onboarding' | 'schedule_price_change' | 'schedule_downgrade'
  >(existingSub ? 'assign_existing' : 'onboarding');
  const [tier, setTier] = useState<SubscriptionPackageTier>(existingSub?.packageTier || 'startup');
  const [edition, setEdition] = useState<SubscriptionEdition>(existingSub?.edition || 'standard');
  const [cycle, setCycle] = useState<BillingCycleType>(existingSub?.billingCycle || 'monthly');
  const [monthlyRupees, setMonthlyRupees] = useState(
    existingSub?.monthlyPricePaise !== undefined && existingSub?.monthlyPricePaise !== null
      ? formatRupeesInputFromPaise(existingSub.monthlyPricePaise)
      : ''
  );
  const [empLimit, setEmpLimit] = useState(
    existingSub?.maxEmployeeLimit ? String(existingSub.maxEmployeeLimit) : ''
  );
  const [storageValue, setStorageValue] = useState(() => {
    const bytes = existingSub?.storageAllowanceBytes ?? company.storageQuotaBytes;
    if (typeof bytes === 'number' && bytes > 0) {
      if (bytes >= 1024 * 1024 * 1024 && bytes % (1024 * 1024 * 1024) === 0) {
        return String(bytes / (1024 * 1024 * 1024));
      }
      return String(Math.round((bytes / (1024 * 1024)) * 100) / 100);
    }
    return '';
  });
  const [storageUnit, setStorageUnit] = useState<'MB' | 'GB'>(() => {
    const bytes = existingSub?.storageAllowanceBytes ?? company.storageQuotaBytes;
    return typeof bytes === 'number' &&
      bytes >= 1024 * 1024 * 1024 &&
      bytes % (1024 * 1024 * 1024) === 0
      ? 'GB'
      : 'MB';
  });
  const [reason, setReason] = useState('');
  const [confirmContractStep, setConfirmContractStep] = useState(false);
  const [overrideDays, setOverrideDays] = useState('7');
  const [overrideReason, setOverrideReason] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    listSaasSubscriptionPlansApi()
      .then((res) => {
        if (active) setPlans(res.plans || []);
      })
      .catch((err: any) => {
        console.warn('SaaS subscription plan templates load failed:', err?.status || 'unknown');
        if (active) {
          setError((prev) => prev || 'Plan comparison templates could not be loaded. Manual limits remain editable.');
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const matchedTemplate = useMemo(
    () => plans.find((p) => p.tier === tier && p.edition === edition) || null,
    [plans, tier, edition]
  );

  const parsedContract = useMemo<
    | { ok: false; error: string }
    | {
        ok: true;
        monthlyPaise: number;
        annualPreviewPaise: number;
        empLimit: number;
        storageBytes: number | null;
      }
  >(() => {
    const priceRes = tryParseRupeesToPaise(monthlyRupees.trim());
    if (!priceRes.ok || priceRes.paise < 0) {
      return { ok: false, error: priceRes.ok ? 'Negotiated monthly price cannot be negative.' : priceRes.error };
    }
    const empNum = Number(empLimit.trim());
    if (!Number.isInteger(empNum) || empNum < 1) {
      return { ok: false, error: 'Max employee limit must be a positive whole number.' };
    }
    const storageRes = parseStorageInputToBytes(storageValue, storageUnit);
    if (!storageRes.ok) {
      return { ok: false, error: storageRes.error };
    }
    return {
      ok: true,
      monthlyPaise: priceRes.paise,
      annualPreviewPaise: computeAnnualPreviewPaise(priceRes.paise),
      empLimit: empNum,
      storageBytes: storageRes.bytes,
    };
  }, [monthlyRupees, empLimit, storageValue, storageUnit]);

  const isPriceOverridden =
    matchedTemplate !== null &&
    matchedTemplate.monthlyPricePaise !== null &&
    parsedContract.ok &&
    parsedContract.monthlyPaise !== matchedTemplate.monthlyPricePaise;
  const isEmpOverridden =
    matchedTemplate !== null &&
    matchedTemplate.employeeLimit !== null &&
    parsedContract.ok &&
    parsedContract.empLimit !== matchedTemplate.employeeLimit;
  const isStorageOverridden =
    matchedTemplate !== null &&
    matchedTemplate.storageAllowanceBytes !== null &&
    parsedContract.ok &&
    parsedContract.storageBytes !== null &&
    parsedContract.storageBytes !== matchedTemplate.storageAllowanceBytes;

  const handleAssign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!parsedContract.ok) {
      setError(parsedContract.error);
      return;
    }
    setError(null);
    if (!confirmContractStep) {
      setConfirmContractStep(true);
      return;
    }
    setBusy(true);
    try {
      await assignSaasCompanySubscriptionApi({
        companyId: company.companyId,
        mode,
        packageTier: tier,
        edition,
        billingCycle: cycle,
        monthlyPricePaise: parsedContract.monthlyPaise,
        maxEmployeeLimit: parsedContract.empLimit,
        storageAllowanceBytes: parsedContract.storageBytes ?? undefined,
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

  const storageUsed = company.storageUsedBytes || 0;
  const storageQuota = company.storageQuotaBytes;
  const storagePct = company.usagePercent || 0;
  const storageMeta = getStorageWarningMeta(company.warningLevel || 'none');

  return (
    <SlideOverDrawer
      open
      onClose={onClose}
      side="right"
      widthClass="w-[620px]"
      title={`Manage Company — ${company.companyName}`}
      header={
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-[15px] font-semibold text-[#0F172A] truncate">{company.companyName}</h3>
            <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-[#F1F5F9] text-[#475569]">
              {company.companyId}
            </span>
            <StatusBadge
              label={company.status}
              tone={getBillingStatusTone(company.status)}
            />
          </div>
          <p className="text-xs text-[#5B6B7F] mt-0.5">
            Company agreement, employee limit, storage quota, and workspace controls
          </p>
        </div>
      }
    >
      <div className="space-y-5 text-xs">
        {error && <StateBanner variant="error" message={error} onDismiss={() => setError(null)} />}

        {/* SECTION A: COMPANY INFORMATION & BRANDING */}
        <section className="rounded-[12px] border border-[#E2E8F0] bg-[#F6F8FB]/70 p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[#5B6B7F]">
              Company Overview &amp; Branding
            </h4>
            <span className="text-[11px] font-mono text-[#5B6B7F]">Admin ID: {company.adminEmployeeId}</span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <BrandLogo logoUrl={logoUrl || null} companyName={company.companyName} variant="light" />
            <div className="flex flex-wrap items-center gap-2">
              {onOpenBranding && (
                <button
                  type="button"
                  onClick={() => onOpenBranding(company)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white font-semibold text-[#0F2D52] hover:bg-[#F1F5F9]"
                >
                  <ImageIcon className="w-3.5 h-3.5" /> Branding
                </button>
              )}
              {onResetAdminPassword && (
                <button
                  type="button"
                  onClick={() => onResetAdminPassword(company)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white font-semibold text-[#0F172A] hover:bg-[#F1F5F9]"
                >
                  <KeyRound className="w-3.5 h-3.5" /> Reset Admin Pwd
                </button>
              )}
              {onToggleSuspend && (
                <button
                  type="button"
                  onClick={() => onToggleSuspend(company)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[8px] font-semibold text-white ${
                    company.status === 'Suspended'
                      ? 'bg-[#15803D] hover:bg-[#166534]'
                      : 'bg-[#B91C1C] hover:bg-[#991B1B]'
                  }`}
                >
                  {company.status === 'Suspended' ? 'Activate' : 'Suspend'}
                </button>
              )}
            </div>
          </div>
        </section>

        {/* SECTION B: COMMERCIAL CONTRACT & OVERRIDES */}
        <section className="rounded-[12px] border border-[#E2E8F0] bg-white p-4 space-y-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-[#0F172A]">
                Commercial Contract &amp; Employee Allowance
              </h4>
              <p className="text-[11px] text-[#5B6B7F] mt-0.5">
                Configure company-specific negotiated price, employee limit, and storage allowance. Employee limits count active Employees and Managers (Company Admin excluded) and are enforced server-side.
              </p>
            </div>
            {matchedTemplate && (
              <button
                type="button"
                onClick={() => {
                  if (matchedTemplate.monthlyPricePaise !== null) {
                    setMonthlyRupees(formatRupeesInputFromPaise(matchedTemplate.monthlyPricePaise));
                  }
                  if (matchedTemplate.employeeLimit !== null) {
                    setEmpLimit(String(matchedTemplate.employeeLimit));
                  }
                  if (matchedTemplate.storageAllowanceBytes) {
                    if (
                      matchedTemplate.storageAllowanceBytes >= 1024 * 1024 * 1024 &&
                      matchedTemplate.storageAllowanceBytes % (1024 * 1024 * 1024) === 0
                    ) {
                      setStorageUnit('GB');
                      setStorageValue(String(matchedTemplate.storageAllowanceBytes / (1024 * 1024 * 1024)));
                    } else {
                      setStorageUnit('MB');
                      setStorageValue(String(Math.round(matchedTemplate.storageAllowanceBytes / (1024 * 1024))));
                    }
                  }
                  setConfirmContractStep(false);
                }}
                className="shrink-0 px-2.5 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-[#F6F8FB] text-[11px] font-semibold text-[#0F2D52] hover:bg-[#E2E8F0]"
              >
                Copy Package Defaults
              </button>
            )}
          </div>

          {matchedTemplate && (
            <div className="rounded-[10px] border border-[#E2E8F0] bg-[#F6F8FB] p-3 grid grid-cols-3 gap-3 text-[11px]">
              <div>
                <p className="text-[#5B6B7F]">Package Monthly</p>
                <p className="font-semibold text-[#0F172A] mt-0.5 tabular-nums">
                  {matchedTemplate.isCustomPricing
                    ? 'Custom'
                    : matchedTemplate.monthlyPricePaise !== null
                    ? formatPaiseAsINR(matchedTemplate.monthlyPricePaise)
                    : 'Not configured'}
                </p>
                <div className="mt-1">
                  <StatusBadge
                    label={isPriceOverridden ? 'Custom Override' : 'Package Default'}
                    tone={isPriceOverridden ? 'warning' : 'neutral'}
                  />
                </div>
              </div>
              <div>
                <p className="text-[#5B6B7F]">Package Employee Limit</p>
                <p className="font-semibold text-[#0F172A] mt-0.5 tabular-nums">
                  {matchedTemplate.employeeLimit ?? 'Custom (101+)'}
                </p>
                <div className="mt-1">
                  <StatusBadge
                    label={isEmpOverridden ? 'Custom Override' : 'Package Default'}
                    tone={isEmpOverridden ? 'warning' : 'neutral'}
                  />
                </div>
              </div>
              <div>
                <p className="text-[#5B6B7F]">Package Storage</p>
                <p className="font-semibold text-[#0F172A] mt-0.5 tabular-nums">
                  {matchedTemplate.storageAllowanceBytes
                    ? formatStorageBytes(matchedTemplate.storageAllowanceBytes)
                    : 'Not configured'}
                </p>
                <div className="mt-1">
                  <StatusBadge
                    label={isStorageOverridden ? 'Custom Override' : 'Package Default'}
                    tone={isStorageOverridden ? 'warning' : 'neutral'}
                  />
                </div>
              </div>
            </div>
          )}

          <form onSubmit={handleAssign} className="space-y-3">
            <div>
              <label className="block font-semibold text-[#475569] mb-1">Operation Mode</label>
              <select
                value={mode}
                onChange={(e) => {
                  setMode(e.target.value as any);
                  setConfirmContractStep(false);
                }}
                className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-[#0F172A]"
              >
                <option value="assign_existing">Assign / Update Commercial Agreement (Immediate)</option>
                <option value="onboarding">Start Onboarding (Pending Payment + Issue Initial Invoice)</option>
                <option value="schedule_price_change">Schedule Price Change (Next Renewal Only)</option>
                <option value="schedule_downgrade">Schedule Package Downgrade (Next Renewal Only)</option>
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-[#475569] mb-1">Package Tier</label>
                <select
                  value={tier}
                  onChange={(e) => {
                    setTier(e.target.value as SubscriptionPackageTier);
                    setConfirmContractStep(false);
                  }}
                  className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-[#0F172A]"
                >
                  <option value="startup">Startup (0–10)</option>
                  <option value="growth">Growth (11–25)</option>
                  <option value="business">Business (26–50)</option>
                  <option value="business_plus">Business Plus (51–100)</option>
                  <option value="enterprise">Enterprise (101+ Custom)</option>
                </select>
              </div>
              <div>
                <label className="block font-semibold text-[#475569] mb-1">Edition</label>
                <select
                  value={edition}
                  onChange={(e) => {
                    setEdition(e.target.value as SubscriptionEdition);
                    setConfirmContractStep(false);
                  }}
                  className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-[#0F172A]"
                >
                  <option value="standard">Standard</option>
                  <option value="standard_plus_claims">Standard + Claims</option>
                </select>
              </div>
              <div>
                <label className="block font-semibold text-[#475569] mb-1">Billing Cycle</label>
                <select
                  value={cycle}
                  onChange={(e) => {
                    setCycle(e.target.value as BillingCycleType);
                    setConfirmContractStep(false);
                  }}
                  className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-[#0F172A]"
                >
                  <option value="monthly">Monthly</option>
                  <option value="annual">Annual (10% discount)</option>
                </select>
              </div>
              <div>
                <label className="block font-semibold text-[#475569] mb-1">
                  Negotiated Monthly Price (INR) *
                </label>
                <input
                  required
                  type="text"
                  inputMode="decimal"
                  value={monthlyRupees}
                  onChange={(e) => {
                    setMonthlyRupees(e.target.value);
                    setConfirmContractStep(false);
                  }}
                  placeholder="e.g. 4999"
                  className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A] font-mono"
                />
              </div>
              <div>
                <label className="block font-semibold text-[#475569] mb-1">Max Employee Limit *</label>
                <input
                  required
                  type="number"
                  min="1"
                  step="1"
                  value={empLimit}
                  onChange={(e) => {
                    setEmpLimit(e.target.value);
                    setConfirmContractStep(false);
                  }}
                  placeholder="e.g. 25"
                  className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A] font-mono"
                />
              </div>
              <div>
                <label className="block font-semibold text-[#475569] mb-1">Storage Allowance</label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min="1"
                    step="any"
                    value={storageValue}
                    onChange={(e) => {
                      setStorageValue(e.target.value);
                      setConfirmContractStep(false);
                    }}
                    placeholder="Optional"
                    className="flex-1 min-w-0 px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A] font-mono"
                  />
                  <select
                    aria-label="Contract storage unit"
                    value={storageUnit}
                    onChange={(e) => {
                      setStorageUnit(e.target.value as 'MB' | 'GB');
                      setConfirmContractStep(false);
                    }}
                    className="px-2.5 py-2 rounded-[8px] border border-[#CBD5E1] bg-white font-semibold text-[#0F172A]"
                  >
                    <option value="MB">MB</option>
                    <option value="GB">GB</option>
                  </select>
                </div>
              </div>
            </div>

            <div>
              <label className="block font-semibold text-[#475569] mb-1">Audit Reason (Optional)</label>
              <input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Reason for agreement change or override"
                className="w-full px-3 py-2 rounded-[8px] border border-[#CBD5E1] text-[#0F172A]"
              />
            </div>

            {confirmContractStep && parsedContract.ok && (
              <div className="rounded-[10px] border border-[#FDE68A] bg-[#FEF3C7]/60 p-3.5 space-y-1.5 text-xs text-[#92400E]">
                <p className="font-semibold">Proposed Change Summary</p>
                <p>
                  Action: <strong>{mode.replace(/_/g, ' ')}</strong> · {tier} ({edition}) · {cycle}
                </p>
                <p>
                  Contracted Monthly: <strong>{formatPaiseAsINR(parsedContract.monthlyPaise)}</strong>
                  {cycle === 'annual' && (
                    <> · Annual (10% off): <strong>{formatPaiseAsINR(parsedContract.annualPreviewPaise)}</strong></>
                  )}{' '}
                  · Max Employees: <strong>{parsedContract.empLimit}</strong>
                  {parsedContract.storageBytes !== null && (
                    <> · Storage: <strong>{formatStorageBytes(parsedContract.storageBytes)}</strong></>
                  )}
                </p>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              {confirmContractStep && (
                <button
                  type="button"
                  onClick={() => setConfirmContractStep(false)}
                  className="px-3.5 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#475569]"
                >
                  Edit Values
                </button>
              )}
              <button
                type="submit"
                disabled={busy}
                className="min-h-[38px] px-4 py-2 rounded-[8px] bg-[#0F2D52] text-white font-semibold hover:bg-[#163F73] disabled:opacity-60"
              >
                {busy
                  ? 'Saving...'
                  : confirmContractStep
                  ? 'Confirm & Apply Agreement'
                  : 'Review Agreement Changes'}
              </button>
            </div>
          </form>
        </section>

        {/* SECTION C: STORAGE QUOTA SNAPSHOT */}
        <section className="rounded-[12px] border border-[#E2E8F0] bg-white p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-sm font-semibold text-[#0F172A]">Storage Usage &amp; Quota</h4>
            {onOpenStorage && (
              <button
                type="button"
                onClick={() => onOpenStorage(company)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F2D52] hover:bg-[#F1F5F9]"
              >
                <HardDrive className="w-3.5 h-3.5" /> Edit Storage Quota
              </button>
            )}
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[#0F172A] tabular-nums">
                {formatStorageBytes(storageUsed)} used ({company.storageFileCount || 0} files)
              </span>
              <span className="text-[#5B6B7F] tabular-nums">
                {storageQuota ? `of ${formatStorageBytes(storageQuota)} (${storagePct}%)` : 'Quota not configured'}
              </span>
            </div>
            {storageQuota ? (
              <div className="w-full h-2 bg-[#E2E8F0] rounded-full overflow-hidden">
                <div className={`h-full ${storageMeta.barClass}`} style={{ width: `${Math.min(100, storagePct)}%` }} />
              </div>
            ) : null}
          </div>
        </section>

        {/* MANUAL OVERRIDE & CANCELLATION */}
        <section className="rounded-[12px] border border-[#E2E8F0] bg-[#F6F8FB]/70 p-4 space-y-4">
          <div className="space-y-2">
            <p className="font-semibold text-[#0F172A]">
              Manual Activation Override (Max 30 Days — Does Not Mark Invoice Paid)
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="number"
                min="1"
                max="30"
                value={overrideDays}
                onChange={(e) => setOverrideDays(e.target.value)}
                className="w-20 px-2.5 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white font-mono"
              />
              <input
                placeholder="Override reason"
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
                className="flex-1 min-w-[160px] px-2.5 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleGrantOverride()}
                className="px-3 py-1.5 rounded-[8px] bg-[#B45309] text-white font-semibold hover:bg-[#92400E]"
              >
                Grant Override
              </button>
            </div>
          </div>

          <div className="border-t border-[#E2E8F0] pt-3 space-y-2">
            <p className="font-semibold text-[#B91C1C]">
              Cancel Subscription (Access Continues Until Paid Period End)
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <input
                placeholder="Mandatory cancellation reason"
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                className="flex-1 min-w-[160px] px-2.5 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCancelSubscription()}
                className="px-3 py-1.5 rounded-[8px] bg-[#B91C1C] text-white font-semibold hover:bg-[#991B1B]"
              >
                Cancel Sub
              </button>
            </div>
          </div>
        </section>
      </div>
    </SlideOverDrawer>
  );
};
