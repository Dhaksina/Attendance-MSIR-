import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Building2,
  CheckCircle2,
  CreditCard,
  Download,
  FileText,
  HardDrive,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Upload,
  Users,
} from 'lucide-react';
import {
  CompanyBillingOverviewResponse,
  CustomerBillingDetails,
  getCompanyBillingOverviewApi,
  PaymentModeType,
  requestCompanySubscriptionUpgradeApi,
  submitCompanyBillingPaymentApi,
  SubscriptionEdition,
  SubscriptionInvoiceRecord,
  SubscriptionPackageTier,
  updateCompanyBillingDetailsApi,
} from '../services/authApi';
import { formatPaiseAsINR } from '../utils/moneyEngine';
import { formatStorageBytes } from '../utils/storageFormat';
import { downloadSubscriptionInvoicePdf } from '../utils/invoicePdf';
import { readFileAsBase64 } from '../utils/brandingValidation';
import { useAuth } from '../context/AuthContext';
import { BrandLogo } from '../components/common/BrandLogo';
import { ModalPortal, StateBanner, StatusBadge } from '../components/ui';

interface CompanyBillingPageProps {
  restrictedMode?: boolean;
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

const TIER_LABELS: Record<string, string> = {
  startup: 'Startup (0–10)',
  growth: 'Growth (11–25)',
  business: 'Business (26–50)',
  business_plus: 'Business Plus (51–100)',
  enterprise: 'Enterprise (100+ Custom)',
};

export const CompanyBillingPage: React.FC<CompanyBillingPageProps> = ({ restrictedMode = false }) => {
  const { logout, companyBranding } = useAuth();
  const [overview, setOverview] = useState<CompanyBillingOverviewResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Customer Billing Details form
  const [billingForm, setBillingForm] = useState<CustomerBillingDetails>({
    legalName: '',
    billingContactName: '',
    billingEmail: '',
    billingPhone: '',
    address: '',
    city: '',
    state: '',
    pincode: '',
    gstin: '',
    pan: '',
  });
  const [isSavingDetails, setIsSavingDetails] = useState(false);

  // Payment submission modal
  const [payTarget, setPayTarget] = useState<SubscriptionInvoiceRecord | null>(null);
  const [paymentMode, setPaymentMode] = useState<PaymentModeType>('NEFT');
  const [transactionRef, setTransactionRef] = useState('');
  const [paymentDate, setPaymentDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [paymentNotes, setPaymentNotes] = useState('');
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [isSubmittingPayment, setIsSubmittingPayment] = useState(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);

  // Upgrade request modal
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [upgradeTier, setUpgradeTier] = useState<SubscriptionPackageTier>('growth');
  const [upgradeEdition, setUpgradeEdition] = useState<SubscriptionEdition>('standard_plus_claims');
  const [upgradeNotes, setUpgradeNotes] = useState('');
  const [isRequestingUpgrade, setIsRequestingUpgrade] = useState(false);

  const loadOverview = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const data = await getCompanyBillingOverviewApi();
      setOverview(data);
      if (data.billingDetails) {
        setBillingForm({
          legalName: data.billingDetails.legalName || data.companyName || '',
          billingContactName: data.billingDetails.billingContactName || '',
          billingEmail: data.billingDetails.billingEmail || '',
          billingPhone: data.billingDetails.billingPhone || '',
          address: data.billingDetails.address || '',
          city: data.billingDetails.city || '',
          state: data.billingDetails.state || '',
          pincode: data.billingDetails.pincode || '',
          gstin: data.billingDetails.gstin || '',
          pan: data.billingDetails.pan || '',
        });
      } else {
        setBillingForm((prev) => ({
          ...prev,
          legalName: prev.legalName || data.companyName || '',
        }));
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to load company billing overview.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const handleSaveBillingDetails = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingDetails(true);
    setBanner(null);
    try {
      await updateCompanyBillingDetailsApi(billingForm);
      setBanner({ type: 'success', text: 'Company billing and GST details saved.' });
      await loadOverview();
    } catch (err: any) {
      setBanner({ type: 'error', text: err?.message || 'Failed to save billing details.' });
    } finally {
      setIsSavingDetails(false);
    }
  };

  const handleSubmitPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payTarget) return;
    setPaymentError(null);
    if (!transactionRef.trim()) {
      setPaymentError('Transaction reference / UTR number is required.');
      return;
    }
    if (proofFile && proofFile.size > 5 * 1024 * 1024) {
      setPaymentError('Payment proof file must be 5 MB or smaller.');
      return;
    }
    setIsSubmittingPayment(true);
    try {
      let proofPayload: { fileName: string; contentType: string; dataBase64: string } | null = null;
      if (proofFile) {
        const dataBase64 = await readFileAsBase64(proofFile);
        proofPayload = {
          fileName: proofFile.name,
          contentType: proofFile.type || 'application/octet-stream',
          dataBase64,
        };
      }
      await submitCompanyBillingPaymentApi({
        invoiceId: payTarget.invoiceId,
        paymentMode,
        transactionReference: transactionRef.trim(),
        paymentDate,
        amountPaidPaise: payTarget.totalPayablePaise,
        notes: paymentNotes.trim() || undefined,
        proof: proofPayload,
      });
      setPayTarget(null);
      setTransactionRef('');
      setPaymentNotes('');
      setProofFile(null);
      setBanner({
        type: 'success',
        text: `Payment proof submitted for ${payTarget.invoiceNumber}. Super Admin verification is now pending.`,
      });
      await loadOverview();
    } catch (err: any) {
      setPaymentError(err?.message || 'Failed to submit payment proof.');
    } finally {
      setIsSubmittingPayment(false);
    }
  };

  const handleRequestUpgrade = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsRequestingUpgrade(true);
    setBanner(null);
    try {
      const res = await requestCompanySubscriptionUpgradeApi({
        targetTier: upgradeTier,
        targetEdition: upgradeEdition,
        notes: upgradeNotes.trim() || undefined,
      });
      setShowUpgradeModal(false);
      setUpgradeNotes('');
      setBanner({
        type: 'success',
        text: `Prorated upgrade invoice ${res.invoice.invoiceNumber} (${formatPaiseAsINR(res.invoice.totalPayablePaise)}) generated. Submit payment proof to activate immediately upon verification.`,
      });
      await loadOverview();
    } catch (err: any) {
      setBanner({ type: 'error', text: err?.message || 'Unable to generate upgrade invoice.' });
    } finally {
      setIsRequestingUpgrade(false);
    }
  };

  const sub = overview?.subscription || null;
  const empUsage = overview?.employeeUsage;
  const storage = overview?.storage;
  const storagePercent =
    storage && storage.quotaBytes && storage.quotaBytes > 0
      ? Math.min(100, Math.round((storage.usedBytes / storage.quotaBytes) * 100))
      : 0;

  const content = (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-black text-[#123B66] flex items-center gap-2">
            <CreditCard className="w-5 h-5 text-[#1E88E5]" />
            Subscription &amp; Billing Portal
          </h2>
          <p className="text-xs text-[#667085] mt-0.5">
            Manage invoices, payment proofs, GST billing details, and employee/storage allowances.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadOverview()}
            disabled={isLoading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-bold text-[#123B66] hover:bg-slate-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          {sub && overview?.companyStatus === 'Active' && (
            <button
              type="button"
              onClick={() => setShowUpgradeModal(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#123B66] text-white text-xs font-bold hover:bg-[#0E2F52]"
            >
              <ArrowUpRight className="w-3.5 h-3.5" />
              Request Package Upgrade
            </button>
          )}
        </div>
      </div>

      {overview?.restrictedBillingOnly && (() => {
        const initialInv =
          overview.invoices.find((i) => i.invoiceType === 'Initial' && i.status !== 'Superseded') ||
          overview.invoices[0] ||
          null;
        const isExpired = overview.companyStatus === 'Expired' || sub?.status === 'Expired';
        const isVerifying =
          sub?.status === 'Payment Verification Pending' ||
          initialInv?.status === 'Payment Verification Pending';
        const rejection = initialInv?.paymentRejection || null;
        const step1Done = Boolean(initialInv);
        const step2Done = isVerifying;
        const step3Done = overview.companyStatus === 'Active';

        const steps = [
          {
            num: 1,
            title: 'Invoice Issued',
            detail: initialInv ? `${initialInv.invoiceNumber} • Due ${initialInv.dueDate}` : 'Awaiting onboarding invoice',
            done: step1Done,
            active: !step1Done,
          },
          {
            num: 2,
            title: 'Payment Proof Submitted',
            detail: isVerifying
              ? 'Submitted — under Super Admin verification'
              : rejection
              ? `Rejected — resubmit by ${rejection.resubmitDeadline}`
              : isExpired
              ? 'Onboarding deadline expired'
              : 'Submit full payment proof below',
            done: step2Done,
            active: step1Done && !step2Done,
          },
          {
            num: 3,
            title: 'Verified & Active',
            detail: step3Done ? 'Full HRMS access unlocked' : 'Activates automatically on approval',
            done: step3Done,
            active: step2Done && !step3Done,
          },
        ];

        return (
          <div className="space-y-4">
            {/* Onboarding Progress Stepper */}
            <section
              aria-label="Onboarding activation progress"
              className="bg-white rounded-[12px] border border-[#E2E8F0] p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                <div>
                  <h3 className="text-[15px] font-semibold text-[#0F172A]">Account Activation Progress</h3>
                  <p className="text-xs text-[#5B6B7F] mt-0.5">
                    Complete full invoice payment verification to unlock employee &amp; manager HRMS access.
                  </p>
                </div>
                <StatusBadge
                  label={isExpired ? 'Expired' : isVerifying ? 'Payment Verification Pending' : 'Pending Payment'}
                  tone={isExpired ? 'danger' : isVerifying ? 'info' : 'warning'}
                />
              </div>
              <ol className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {steps.map((st) => (
                  <li
                    key={st.num}
                    className={`rounded-[10px] border p-3.5 flex items-start gap-3 ${
                      st.done
                        ? 'bg-[#ECFDF5] border-[#A7F3D0]'
                        : st.active
                        ? 'bg-[#EFF6FF] border-[#BFDBFE]'
                        : 'bg-[#F6F8FB] border-[#E2E8F0]'
                    }`}
                  >
                    <span
                      className={`w-6 h-6 rounded-full text-xs font-bold flex items-center justify-center shrink-0 mt-0.5 ${
                        st.done
                          ? 'bg-[#047857] text-white'
                          : st.active
                          ? 'bg-[#0F2D52] text-white'
                          : 'bg-[#CBD5E1] text-[#334155]'
                      }`}
                    >
                      {st.done ? '✓' : st.num}
                    </span>
                    <div className="min-w-0">
                      <p className="text-[13px] font-semibold text-[#0F172A]">{st.title}</p>
                      <p className="text-xs text-[#475569] mt-0.5 leading-snug">{st.detail}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </section>

            <StateBanner
              variant={isExpired ? 'error' : isVerifying ? 'info' : 'warning'}
              title={
                isExpired
                  ? 'Onboarding Payment Deadline Expired — Restricted Billing Access'
                  : isVerifying
                  ? 'Payment Proof Under Verification — Restricted Billing Access'
                  : 'Account Pending Initial Payment Verification — Restricted Billing Access'
              }
              message={
                isExpired
                  ? 'Operational HRMS features and employee/manager logins remain disabled because the 7-day onboarding deadline passed. Contact your AtomSI platform billing administrator to reissue your onboarding invoice.'
                  : isVerifying
                  ? 'Your payment proof has been received and is awaiting Super Admin verification. Full operational HRMS access will activate automatically once approved.'
                  : 'Operational HRMS features and employee/manager logins remain disabled until your onboarding invoice is paid in full and verified by AtomSI Super Admin. Download your invoice below and submit payment proof.'
              }
            />

            {rejection && !isVerifying && (
              <StateBanner
                variant="error"
                title="Previous Payment Proof Rejected — Action Required"
                message={`Reason: ${rejection.reason}. Please submit a valid full payment proof by ${rejection.resubmitDeadline}.`}
              />
            )}
          </div>
        );
      })()}

      {sub?.manualOverride?.active && (
        <div className="p-3.5 rounded-2xl border border-blue-200 bg-blue-50 text-blue-900 text-xs font-medium flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 shrink-0 text-blue-700" />
          <span>
            Temporary Manual Activation Override active until <strong>{sub.manualOverride.expiresIstDate}</strong>. Please clear your pending invoice before expiry.
          </span>
        </div>
      )}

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

      {error && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-xs font-bold text-rose-700">
          {error}
        </div>
      )}

      {isLoading && !overview ? (
        <div className="py-16 text-center text-xs font-bold text-[#667085]">Loading billing overview...</div>
      ) : overview ? (
        <>
          {/* Summary Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-wider text-[#667085]">Subscription Plan</span>
                <span
                  className={`px-2 py-0.5 rounded-full border text-[10px] font-black ${
                    STATUS_BADGE[overview.companyStatus] || 'bg-slate-100 text-slate-700 border-slate-200'
                  }`}
                >
                  {sub?.status || overview.companyStatus}
                </span>
              </div>
              {sub ? (
                <>
                  <p className="text-lg font-black text-[#0F2D52]">
                    {TIER_LABELS[sub.planTier || sub.packageTier] || sub.planTier || sub.packageTier}
                  </p>
                  <p className="text-xs font-semibold text-[#1D4ED8]">
                    {sub.edition === 'standard_plus_claims' ? 'Standard + Claims' : 'Standard'} •{' '}
                    {sub.billingCycle === 'annual' ? 'Annual (10% off)' : 'Monthly'}
                  </p>
                  <div className="pt-2 border-t border-[#E2E8F0] text-xs text-[#475569] space-y-0.5">
                    <p>
                      Contracted Base:{' '}
                      <strong className="text-[#0F172A] tabular-nums">
                        {formatPaiseAsINR(Number(sub.contractedMonthlyPricePaise ?? sub.monthlyPricePaise ?? 0))}/mo
                      </strong>
                    </p>
                    {sub.currentPeriodEnd && (
                      <p>
                        Next Renewal / Period End:{' '}
                        <strong className="text-[#0F172A] tabular-nums">{sub.currentPeriodEnd}</strong>
                      </p>
                    )}
                    {(sub.pendingDowngrade || sub.pendingRenewalChange) && (() => {
                      const pending = sub.pendingDowngrade || sub.pendingRenewalChange;
                      const pTier = pending.targetTier || pending.packageTier;
                      const pPrice = pending.targetMonthlyPricePaise ?? pending.monthlyPricePaise ?? 0;
                      return (
                        <p className="text-[#92400E] font-semibold">
                          Scheduled Next Renewal: {TIER_LABELS[pTier] || pTier} ({formatPaiseAsINR(Number(pPrice))}/mo)
                        </p>
                      );
                    })()}
                  </div>
                </>
              ) : (
                <div className="text-xs text-[#667085] pt-1">
                  <p className="font-bold text-[#123B66]">Legacy Tenant Agreement</p>
                  <p className="mt-1">No commercial subscription template assigned yet. Existing access is preserved.</p>
                </div>
              )}
            </div>

            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-wider text-[#667085] flex items-center gap-1.5">
                  <Users className="w-3.5 h-3.5 text-[#1E88E5]" /> Employee Allowance
                </span>
                {empUsage?.warningLevel === 'blocked_100' && (
                  <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 text-[10px] font-black">100% Full</span>
                )}
                {empUsage?.warningLevel === 'warning_80' && (
                  <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-black">80%+ Warning</span>
                )}
              </div>
              <p className="text-2xl font-black text-[#123B66]">
                {empUsage?.activeCount ?? 0}
                <span className="text-sm font-bold text-[#667085]">
                  {' '}/ {empUsage?.maxLimit ?? 'Unrestricted'}
                </span>
              </p>
              {empUsage?.maxLimit ? (
                <>
                  <div className="w-full h-2 rounded-full bg-slate-100 overflow-hidden">
                    <div
                      className={`h-full rounded-full ${
                        empUsage.warningLevel === 'blocked_100'
                          ? 'bg-rose-500'
                          : empUsage.warningLevel === 'warning_80'
                          ? 'bg-amber-500'
                          : 'bg-emerald-500'
                      }`}
                      style={{ width: `${Math.min(100, empUsage.usagePercent)}%` }}
                    />
                  </div>
                  <p className="text-[11px] text-[#667085]">
                    {empUsage.remainingSlots} remaining slot(s) • {empUsage.usagePercent}% used (Company Admin excluded)
                  </p>
                </>
              ) : (
                <p className="text-[11px] text-[#667085]">Active employees &amp; managers (Company Admin excluded).</p>
              )}
            </div>

            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-wider text-[#667085] flex items-center gap-1.5">
                  <HardDrive className="w-3.5 h-3.5 text-[#1E88E5]" /> Storage Allowance
                </span>
              </div>
              <p className="text-2xl font-black text-[#123B66]">
                {formatStorageBytes(storage?.usedBytes || 0)}
                <span className="text-sm font-bold text-[#667085]">
                  {' '}/ {storage?.quotaBytes ? formatStorageBytes(storage.quotaBytes) : 'Unrestricted'}
                </span>
              </p>
              {storage?.quotaBytes ? (
                <>
                  <div className="w-full h-2 rounded-full bg-slate-100 overflow-hidden">
                    <div
                      className={`h-full rounded-full ${
                        storagePercent >= 100 ? 'bg-rose-500' : storagePercent >= 80 ? 'bg-amber-500' : 'bg-[#1E88E5]'
                      }`}
                      style={{ width: `${storagePercent}%` }}
                    />
                  </div>
                  <p className="text-[11px] text-[#667085]">{storagePercent}% of company storage quota used.</p>
                </>
              ) : (
                <p className="text-[11px] text-[#667085]">Quota managed by AtomSI Super Admin.</p>
              )}
            </div>
          </div>

          {/* Supplier Payment Instructions & Verified Support Contact (only when configured) */}
          {overview.supplierSummary &&
            (overview.supplierSummary.bankDetails ||
              overview.supplierSummary.upiId ||
              overview.supplierSummary.email ||
              overview.supplierSummary.phone) && (
              <div className="bg-white border border-[#E2E8F0] rounded-[12px] p-4 text-xs text-[#475569] space-y-1.5">
                <p className="font-semibold text-[#0F2D52] uppercase tracking-[0.04em] text-[11px]">
                  Payment Instructions &amp; Billing Support ({overview.supplierSummary.brandName || 'AtomSI'} — Full Invoice Payment Only)
                </p>
                {overview.supplierSummary.bankDetails && (
                  <p>
                    <strong className="text-[#0F172A]">Bank:</strong> {overview.supplierSummary.bankDetails}
                  </p>
                )}
                {overview.supplierSummary.upiId && (
                  <p>
                    <strong className="text-[#0F172A]">UPI ID:</strong> {overview.supplierSummary.upiId}
                  </p>
                )}
                {(overview.supplierSummary.email || overview.supplierSummary.phone) && (
                  <p>
                    <strong className="text-[#0F172A]">Billing Support:</strong>{' '}
                    {[overview.supplierSummary.email, overview.supplierSummary.phone].filter(Boolean).join(' • ')}
                  </p>
                )}
              </div>
            )}

          {/* Invoices & Payment History */}
          <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
              <h3 className="text-sm font-black text-[#123B66] flex items-center gap-2">
                <FileText className="w-4 h-4 text-[#1E88E5]" /> Invoices &amp; Payment Verification
              </h3>
              <span className="text-xs font-bold text-[#667085]">{overview.invoices.length} invoice(s)</span>
            </div>
            {overview.invoices.length === 0 ? (
              <div className="p-8 text-center text-xs text-[#667085]">No subscription invoices issued yet.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 text-[#667085] uppercase text-[10px] font-black">
                    <tr>
                      <th className="px-4 py-3">Invoice #</th>
                      <th className="px-4 py-3">Type / Period</th>
                      <th className="px-4 py-3">Due Date</th>
                      <th className="px-4 py-3 text-right">Total Payable</th>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {overview.invoices.map((inv) => {
                      const canPay = ['Issued', 'Past Due'].includes(inv.status);
                      return (
                        <tr key={inv.invoiceId} className="hover:bg-slate-50/70">
                          <td className="px-4 py-3 font-black text-[#123B66]">
                            <div>{inv.invoiceNumber}</div>
                            <div className="text-[10px] font-medium text-[#667085]">Issued {inv.issueDate}</div>
                          </td>
                          <td className="px-4 py-3">
                            <div className="font-bold text-[#344054]">
                              {inv.invoiceType} • {inv.packageTierLabel || inv.packageTier}
                            </div>
                            <div className="text-[10px] text-[#667085]">
                              {inv.billingPeriodStart} to {inv.billingPeriodEnd}
                            </div>
                          </td>
                          <td className="px-4 py-3 font-semibold text-[#344054]">{inv.dueDate}</td>
                          <td className="px-4 py-3 text-right font-black text-[#123B66]">
                            {formatPaiseAsINR(inv.totalPayablePaise)}
                            {inv.totalTaxPaise > 0 && (
                              <div className="text-[10px] font-medium text-[#667085]">
                                incl. {formatPaiseAsINR(inv.totalTaxPaise)} GST
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`inline-flex px-2 py-0.5 rounded-full border text-[10px] font-black ${
                                STATUS_BADGE[inv.status] || 'bg-slate-100 text-slate-700 border-slate-200'
                              }`}
                            >
                              {inv.status}
                            </span>
                            {inv.paymentRejection && inv.status !== 'Paid' && (
                              <div className="text-[10px] text-rose-700 mt-1 max-w-[200px]">
                                Rejected: {inv.paymentRejection.reason} (Resubmit by {inv.paymentRejection.resubmitDeadline})
                              </div>
                            )}
                            {inv.paymentVerification && (
                              <div className="text-[10px] text-emerald-700 mt-1">
                                Ref: {inv.paymentVerification.transactionReference}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right space-x-2 whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => downloadSubscriptionInvoicePdf(inv)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 text-[#123B66] font-bold hover:bg-slate-50"
                            >
                              <Download className="w-3.5 h-3.5" /> PDF
                            </button>
                            {canPay && (
                              <button
                                type="button"
                                onClick={() => {
                                  setPayTarget(inv);
                                  setPaymentError(null);
                                  setTransactionRef('');
                                  setPaymentNotes('');
                                  setProofFile(null);
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#1E88E5] text-white font-bold hover:bg-[#1976D2]"
                              >
                                <Upload className="w-3.5 h-3.5" /> Submit Payment
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Customer Billing & GST Details */}
          <form onSubmit={handleSaveBillingDetails} className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-black text-[#123B66] flex items-center gap-2">
                <Building2 className="w-4 h-4 text-[#1E88E5]" /> Company Billing &amp; GST Details
              </h3>
              <button
                type="submit"
                disabled={isSavingDetails}
                className="px-4 py-2 rounded-xl bg-[#123B66] text-white text-xs font-bold hover:bg-[#0E2F52] disabled:opacity-60"
              >
                {isSavingDetails ? 'Saving...' : 'Save Billing Details'}
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              <div>
                <label className="block font-bold text-[#475467] mb-1">Company Legal Name *</label>
                <input
                  required
                  value={billingForm.legalName}
                  onChange={(e) => setBillingForm({ ...billingForm, legalName: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">Billing Contact Name *</label>
                <input
                  required
                  value={billingForm.billingContactName}
                  onChange={(e) => setBillingForm({ ...billingForm, billingContactName: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">Billing Email *</label>
                <input
                  required
                  type="email"
                  value={billingForm.billingEmail}
                  onChange={(e) => setBillingForm({ ...billingForm, billingEmail: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">Billing Phone</label>
                <input
                  value={billingForm.billingPhone}
                  onChange={(e) => setBillingForm({ ...billingForm, billingPhone: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">State (for CGST/SGST vs IGST) *</label>
                <input
                  required
                  value={billingForm.state}
                  onChange={(e) => setBillingForm({ ...billingForm, state: e.target.value })}
                  placeholder="e.g. Tamil Nadu"
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">City</label>
                <input
                  value={billingForm.city}
                  onChange={(e) => setBillingForm({ ...billingForm, city: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <div className="md:col-span-2">
                <label className="block font-bold text-[#475467] mb-1">Billing Address *</label>
                <input
                  required
                  value={billingForm.address}
                  onChange={(e) => setBillingForm({ ...billingForm, address: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">Pincode</label>
                <input
                  value={billingForm.pincode}
                  onChange={(e) => setBillingForm({ ...billingForm, pincode: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">GSTIN (Optional)</label>
                <input
                  value={billingForm.gstin || ''}
                  onChange={(e) => setBillingForm({ ...billingForm, gstin: e.target.value.toUpperCase() })}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 uppercase"
                />
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">PAN (Optional)</label>
                <input
                  value={billingForm.pan || ''}
                  onChange={(e) => setBillingForm({ ...billingForm, pan: e.target.value.toUpperCase() })}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 uppercase"
                />
              </div>
            </div>
          </form>
        </>
      ) : null}

      {/* Submit Payment Modal */}
      {payTarget && (
        <ModalPortal>
        <div className="fixed inset-0 z-[60] bg-slate-900/50 flex items-center justify-center p-4">
          <form onSubmit={handleSubmitPayment} className="bg-white rounded-2xl max-w-md w-full p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-black text-[#123B66]">Submit Payment Proof</h3>
              <button type="button" onClick={() => setPayTarget(null)} className="text-xs font-bold text-[#667085]">
                Close
              </button>
            </div>
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs space-y-1">
              <p><strong>Invoice:</strong> {payTarget.invoiceNumber}</p>
              <p><strong>Full Amount Payable:</strong> {formatPaiseAsINR(payTarget.totalPayablePaise)} (Partial payments not accepted)</p>
            </div>
            {paymentError && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs font-bold text-rose-700">
                {paymentError}
              </div>
            )}
            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-bold text-[#475467] mb-1">Payment Mode *</label>
                <select
                  value={paymentMode}
                  onChange={(e) => setPaymentMode(e.target.value as PaymentModeType)}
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
                <label className="block font-bold text-[#475467] mb-1">Transaction Reference / UTR *</label>
                <input
                  required
                  value={transactionRef}
                  onChange={(e) => setTransactionRef(e.target.value)}
                  placeholder="UTR / IMPS / UPI / Cheque No."
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">Payment Date *</label>
                <input
                  required
                  type="date"
                  value={paymentDate}
                  onChange={(e) => setPaymentDate(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">Payment Proof (PDF/PNG/JPG, max 5 MB)</label>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,application/pdf"
                  onChange={(e) => setProofFile(e.target.files?.[0] || null)}
                  className="w-full text-xs"
                />
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">Notes (Optional)</label>
                <textarea
                  rows={2}
                  value={paymentNotes}
                  onChange={(e) => setPaymentNotes(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setPayTarget(null)}
                className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold text-[#475467]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSubmittingPayment}
                className="px-4 py-2 rounded-xl bg-[#123B66] text-white text-xs font-bold hover:bg-[#0E2F52] disabled:opacity-60"
              >
                {isSubmittingPayment ? 'Submitting...' : 'Submit Full Payment'}
              </button>
            </div>
          </form>
        </div>
        </ModalPortal>
      )}

      {/* Upgrade Modal */}
      {showUpgradeModal && (
        <ModalPortal>
        <div className="fixed inset-0 z-[60] bg-slate-900/50 flex items-center justify-center p-4">
          <form onSubmit={handleRequestUpgrade} className="bg-white rounded-2xl max-w-md w-full p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-black text-[#123B66]">Request Mid-Cycle Package Upgrade</h3>
              <button type="button" onClick={() => setShowUpgradeModal(false)} className="text-xs font-bold text-[#667085]">
                Close
              </button>
            </div>
            <p className="text-xs text-[#667085]">
              A prorated Upgrade invoice will be generated for the remaining days of your current billing period. Your upgraded limits activate immediately once payment is verified.
            </p>
            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-bold text-[#475467] mb-1">Target Package</label>
                <select
                  value={upgradeTier}
                  onChange={(e) => setUpgradeTier(e.target.value as SubscriptionPackageTier)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                >
                  <option value="startup">Startup (0–10)</option>
                  <option value="growth">Growth (11–25)</option>
                  <option value="business">Business (26–50)</option>
                  <option value="business_plus">Business Plus (51–100)</option>
                </select>
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">Target Edition</label>
                <select
                  value={upgradeEdition}
                  onChange={(e) => setUpgradeEdition(e.target.value as SubscriptionEdition)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                >
                  <option value="standard">Standard</option>
                  <option value="standard_plus_claims">Standard + Claims</option>
                </select>
              </div>
              <div>
                <label className="block font-bold text-[#475467] mb-1">Notes (Optional)</label>
                <input
                  value={upgradeNotes}
                  onChange={(e) => setUpgradeNotes(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowUpgradeModal(false)}
                className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold text-[#475467]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isRequestingUpgrade}
                className="px-4 py-2 rounded-xl bg-[#123B66] text-white text-xs font-bold hover:bg-[#0E2F52] disabled:opacity-60"
              >
                {isRequestingUpgrade ? 'Generating...' : 'Generate Prorated Invoice'}
              </button>
            </div>
          </form>
        </div>
        </ModalPortal>
      )}
    </div>
  );

  if (restrictedMode) {
    return (
      <div className="min-h-screen bg-[#F6F8FB]">
        <header className="sticky top-0 z-20 h-14 bg-white/95 backdrop-blur-md border-b border-[#E2E8F0] px-4 sm:px-6 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <BrandLogo
              logoUrl={companyBranding?.logoUrl}
              companyName={companyBranding?.displayName || overview?.companyName || 'AtomSI'}
              variant="compact"
            />
            <span className="hidden sm:inline-flex">
              <StatusBadge
                label={overview?.companyStatus === 'Expired' ? 'Onboarding Expired' : 'Restricted Billing Access'}
                tone={overview?.companyStatus === 'Expired' ? 'danger' : 'warning'}
              />
            </span>
          </div>
          <button
            type="button"
            onClick={() => void logout()}
            className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A] hover:bg-[#F1F5F9] transition-colors shrink-0"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </header>
        <main className="max-w-5xl mx-auto px-4 sm:px-6 py-6">{content}</main>
      </div>
    );
  }

  return content;
};
