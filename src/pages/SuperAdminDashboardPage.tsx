import React, { useCallback, useEffect, useState } from 'react';
import {
  Building2,
  CheckCircle2,
  Copy,
  CreditCard,
  HardDrive,
  Image as ImageIcon,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import {
  activateSaasCompanyApi,
  createSaasCompanyApi,
  listSaasCompaniesApi,
  listSaasStorageRequestsApi,
  reconcileSaasCompanyStorageApi,
  removeSaasCompanyLogoApi,
  resetSaasCompanyAdminPasswordApi,
  resolveSaasStorageRequestApi,
  SaasCompanySummary,
  setSaasCompanyStorageQuotaApi,
  StorageQuotaRequestRecord,
  suspendSaasCompanyApi,
  uploadSaasCompanyLogoApi,
} from '../services/authApi';
import {
  readFileAsBase64,
  resolveCompanyLogoDownloadUrl,
  validateCompanyLogoFile,
} from '../utils/brandingValidation';
import { formatStorageBytes, getStorageWarningMeta } from '../utils/storageFormat';
import { BrandLogo } from '../components/common/BrandLogo';
import {
  CompanySubscriptionModal,
  SaasBillingTabs,
  SaasPortalTab,
} from '../components/saas/SaasBillingTabs';

export const SuperAdminDashboardPage: React.FC = () => {
  const [activeTab, setActiveTab] = useState<SaasPortalTab>('companies');
  const [subscriptionTarget, setSubscriptionTarget] = useState<SaasCompanySummary | null>(null);
  const [companies, setCompanies] = useState<SaasCompanySummary[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);

  // Create Company modal
  const [showCreate, setShowCreate] = useState(false);
  const [companyId, setCompanyId] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [packageType, setPackageType] = useState<'HRMS Standard' | 'HRMS + Claims'>('HRMS Standard');
  const [adminEmployeeId, setAdminEmployeeId] = useState('ADMIN');
  const [adminName, setAdminName] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [createLogoFile, setCreateLogoFile] = useState<File | null>(null);
  const [createLogoPreviewUrl, setCreateLogoPreviewUrl] = useState<string | null>(null);
  const [createLogoError, setCreateLogoError] = useState<string | null>(null);
  const [createUploadStatus, setCreateUploadStatus] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);

  // Branding modal for existing companies
  const [brandingTarget, setBrandingTarget] = useState<SaasCompanySummary | null>(null);
  const [brandingCurrentUrl, setBrandingCurrentUrl] = useState<string | null>(null);
  const [brandingPendingFile, setBrandingPendingFile] = useState<File | null>(null);
  const [brandingPendingPreviewUrl, setBrandingPendingPreviewUrl] = useState<string | null>(null);
  const [brandingError, setBrandingError] = useState<string | null>(null);
  const [brandingProgress, setBrandingProgress] = useState<string | null>(null);
  const [isBrandingSaving, setIsBrandingSaving] = useState(false);
  const [logoUrlsByCompany, setLogoUrlsByCompany] = useState<Record<string, string | null>>({});

  // Storage quota & requests state
  const [storageRequests, setStorageRequests] = useState<StorageQuotaRequestRecord[]>([]);
  const [storageTarget, setStorageTarget] = useState<SaasCompanySummary | null>(null);
  const [quotaUnit, setQuotaUnit] = useState<'MB' | 'GB'>('MB');
  const [quotaValueInput, setQuotaValueInput] = useState('');
  const [isStorageSaving, setIsStorageSaving] = useState(false);
  const [storageModalError, setStorageModalError] = useState<string | null>(null);
  const [isReconcilingAll, setIsReconcilingAll] = useState(false);

  // One-time credential display
  const [oneTimeCreds, setOneTimeCreds] = useState<{
    companyCode: string;
    employeeId: string;
    tempPassword: string;
    label: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  // Suspend modal
  const [suspendTarget, setSuspendTarget] = useState<SaasCompanySummary | null>(null);
  const [suspendReason, setSuspendReason] = useState('');

  const loadCompanies = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const [data, reqData] = await Promise.all([
        listSaasCompaniesApi(),
        listSaasStorageRequestsApi().catch(() => ({ success: true, requests: [] })),
      ]);
      const list = data.companies || [];
      setCompanies(list);
      setStorageRequests(reqData.requests || []);
      const resolvedEntries = await Promise.all(
        list.map(async (c) => [c.companyId, await resolveCompanyLogoDownloadUrl(c.branding?.logoPath)] as const)
      );
      setLogoUrlsByCompany(Object.fromEntries(resolvedEntries));
    } catch (err: any) {
      setError(err?.message || 'Unable to load tenant directory.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCompanies();
  }, [loadCompanies]);

  const clearCreateLogo = () => {
    if (createLogoPreviewUrl) URL.revokeObjectURL(createLogoPreviewUrl);
    setCreateLogoFile(null);
    setCreateLogoPreviewUrl(null);
    setCreateLogoError(null);
    setCreateUploadStatus(null);
  };

  const handleCreateLogoSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    setCreateLogoError(null);
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const check = validateCompanyLogoFile(file);
    if (!check.valid) {
      setCreateLogoError(check.error);
      return;
    }
    if (createLogoPreviewUrl) URL.revokeObjectURL(createLogoPreviewUrl);
    setCreateLogoFile(file);
    setCreateLogoPreviewUrl(URL.createObjectURL(file));
  };

  const handleCreateCompany = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsCreating(true);
    setError(null);
    setCreateLogoError(null);
    setCreateUploadStatus(createLogoFile ? 'Encoding and uploading company logo...' : null);
    try {
      let logoPayload: { fileName: string; contentType: string; dataBase64: string } | undefined;
      if (createLogoFile) {
        const dataBase64 = await readFileAsBase64(createLogoFile);
        logoPayload = {
          fileName: createLogoFile.name,
          contentType: createLogoFile.type,
          dataBase64,
        };
      }
      const res = await createSaasCompanyApi({
        companyId: companyId.trim().toUpperCase(),
        companyName: companyName.trim(),
        packageType,
        adminEmployeeId: adminEmployeeId.trim().toUpperCase() || 'ADMIN',
        adminName: adminName.trim() || undefined,
        adminEmail: adminEmail.trim() || undefined,
        timezone: timezone.trim() || 'Asia/Kolkata',
        ...(logoPayload ? { logo: logoPayload } : {}),
      });
      setShowCreate(false);
      setCompanyId('');
      setCompanyName('');
      setAdminName('');
      setAdminEmail('');
      clearCreateLogo();
      setOneTimeCreds({
        companyCode: res.adminProvisioning.companyCode,
        employeeId: res.adminProvisioning.employeeId,
        tempPassword: res.adminProvisioning.tempPassword,
        label: `Company "${res.company.companyName}" created`,
      });
      await loadCompanies();
    } catch (err: any) {
      setError(err?.message || 'Failed to create company.');
      setCreateLogoError(err?.message || 'Failed to create company.');
    } finally {
      setCreateUploadStatus(null);
      setIsCreating(false);
    }
  };

  const openBrandingModal = (c: SaasCompanySummary) => {
    if (brandingPendingPreviewUrl) URL.revokeObjectURL(brandingPendingPreviewUrl);
    setBrandingTarget(c);
    setBrandingCurrentUrl(logoUrlsByCompany[c.companyId] || null);
    setBrandingPendingFile(null);
    setBrandingPendingPreviewUrl(null);
    setBrandingError(null);
    setBrandingProgress(null);
  };

  const closeBrandingModal = () => {
    if (brandingPendingPreviewUrl) URL.revokeObjectURL(brandingPendingPreviewUrl);
    setBrandingTarget(null);
    setBrandingCurrentUrl(null);
    setBrandingPendingFile(null);
    setBrandingPendingPreviewUrl(null);
    setBrandingError(null);
    setBrandingProgress(null);
  };

  const handleBrandingFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    setBrandingError(null);
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const check = validateCompanyLogoFile(file);
    if (!check.valid) {
      setBrandingError(check.error);
      return;
    }
    if (brandingPendingPreviewUrl) URL.revokeObjectURL(brandingPendingPreviewUrl);
    setBrandingPendingFile(file);
    setBrandingPendingPreviewUrl(URL.createObjectURL(file));
  };

  const handleSaveCompanyLogo = async () => {
    if (!brandingTarget || !brandingPendingFile) return;
    setIsBrandingSaving(true);
    setBrandingError(null);
    setBrandingProgress('Validating and uploading logo...');
    try {
      const dataBase64 = await readFileAsBase64(brandingPendingFile);
      const res = await uploadSaasCompanyLogoApi(brandingTarget.companyId, {
        fileName: brandingPendingFile.name,
        contentType: brandingPendingFile.type,
        dataBase64,
      });
      setBrandingProgress('Refreshing branding preview...');
      const updatedUrl = await resolveCompanyLogoDownloadUrl(res.branding.logoPath);
      setBrandingCurrentUrl(updatedUrl);
      if (brandingPendingPreviewUrl) URL.revokeObjectURL(brandingPendingPreviewUrl);
      setBrandingPendingFile(null);
      setBrandingPendingPreviewUrl(null);
      setBrandingTarget({ ...brandingTarget, branding: res.branding });
      await loadCompanies();
      setBrandingProgress(null);
    } catch (err: any) {
      setBrandingProgress(null);
      setBrandingError(err?.message || 'Failed to upload company logo.');
    } finally {
      setIsBrandingSaving(false);
    }
  };

  const handleRemoveCompanyLogo = async () => {
    if (!brandingTarget) return;
    setIsBrandingSaving(true);
    setBrandingError(null);
    setBrandingProgress('Removing custom logo and restoring AtomSI default...');
    try {
      await removeSaasCompanyLogoApi(brandingTarget.companyId);
      setBrandingCurrentUrl(null);
      if (brandingPendingPreviewUrl) URL.revokeObjectURL(brandingPendingPreviewUrl);
      setBrandingPendingFile(null);
      setBrandingPendingPreviewUrl(null);
      setBrandingTarget({ ...brandingTarget, branding: null });
      await loadCompanies();
      setBrandingProgress(null);
    } catch (err: any) {
      setBrandingProgress(null);
      setBrandingError(err?.message || 'Failed to remove company logo.');
    } finally {
      setIsBrandingSaving(false);
    }
  };

  const handleActivate = async (cid: string) => {
    setActionBusyId(cid);
    setError(null);
    try {
      await activateSaasCompanyApi(cid);
      await loadCompanies();
    } catch (err: any) {
      setError(err?.message || 'Failed to activate company.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleSuspendConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!suspendTarget) return;
    setActionBusyId(suspendTarget.companyId);
    setError(null);
    try {
      await suspendSaasCompanyApi(suspendTarget.companyId, suspendReason.trim());
      setSuspendTarget(null);
      setSuspendReason('');
      await loadCompanies();
    } catch (err: any) {
      setError(err?.message || 'Failed to suspend company.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleResetAdminPassword = async (c: SaasCompanySummary) => {
    setActionBusyId(c.companyId);
    setError(null);
    try {
      const res = await resetSaasCompanyAdminPasswordApi(c.companyId, c.adminEmployeeId || 'ADMIN');
      setOneTimeCreds({
        companyCode: res.companyId,
        employeeId: res.adminEmployeeId,
        tempPassword: res.tempPassword,
        label: `Admin password reset for "${c.companyName}"`,
      });
    } catch (err: any) {
      setError(err?.message || 'Failed to reset Company Admin password.');
    } finally {
      setActionBusyId(null);
    }
  };

  const openStorageModal = (c: SaasCompanySummary) => {
    setStorageTarget(c);
    setStorageModalError(null);
    const q = c.storageQuotaBytes;
    if (typeof q === 'number' && q > 0) {
      if (q >= 1024 * 1024 * 1024 && q % (1024 * 1024 * 1024) === 0) {
        setQuotaUnit('GB');
        setQuotaValueInput(String(q / (1024 * 1024 * 1024)));
      } else {
        setQuotaUnit('MB');
        setQuotaValueInput(String(Math.round((q / (1024 * 1024)) * 100) / 100));
      }
    } else {
      setQuotaUnit('MB');
      setQuotaValueInput('');
    }
  };

  const handleSaveCompanyQuota = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!storageTarget) return;
    setStorageModalError(null);
    const trimmed = quotaValueInput.trim();
    let quotaBytes: number | null = null;
    if (trimmed !== '') {
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num <= 0) {
        setStorageModalError('Enter a positive storage quota or leave blank to clear.');
        return;
      }
      quotaBytes = Math.round(num * (quotaUnit === 'GB' ? 1024 * 1024 * 1024 : 1024 * 1024));
    }
    setIsStorageSaving(true);
    try {
      await setSaasCompanyStorageQuotaApi(storageTarget.companyId, quotaBytes);
      setStorageTarget(null);
      await loadCompanies();
    } catch (err: any) {
      setStorageModalError(err?.message || 'Failed to update storage quota.');
    } finally {
      setIsStorageSaving(false);
    }
  };

  const handleReconcileStorage = async (companyId?: string) => {
    if (companyId) setIsStorageSaving(true);
    else setIsReconcilingAll(true);
    setError(null);
    setStorageModalError(null);
    try {
      await reconcileSaasCompanyStorageApi(companyId);
      await loadCompanies();
      if (companyId) setStorageTarget(null);
    } catch (err: any) {
      const msg = err?.message || 'Failed to reconcile storage.';
      if (companyId) setStorageModalError(msg);
      else setError(msg);
    } finally {
      setIsStorageSaving(false);
      setIsReconcilingAll(false);
    }
  };

  const handleResolveStorageRequest = async (
    reqItem: StorageQuotaRequestRecord,
    decision: 'approve' | 'reject'
  ) => {
    const reqId = reqItem.requestId || reqItem.id || '';
    if (!reqId) return;
    setActionBusyId(reqId);
    setError(null);
    try {
      await resolveSaasStorageRequestApi({
        requestId: reqId,
        decision,
        ...(decision === 'approve' ? { approvedQuotaBytes: reqItem.requestedQuotaBytes } : { resolutionNote: 'Declined by Platform Super Admin' }),
      });
      await loadCompanies();
    } catch (err: any) {
      setError(err?.message || 'Failed to resolve storage request.');
    } finally {
      setActionBusyId(null);
    }
  };

  const totalPlatformUsedBytes = companies.reduce((sum, c) => sum + (c.storageUsedBytes || 0), 0);
  const totalAllocatedQuotaBytes = companies.reduce(
    (sum, c) => sum + (typeof c.storageQuotaBytes === 'number' && c.storageQuotaBytes > 0 ? c.storageQuotaBytes : 0),
    0
  );
  const companiesNearOrAtLimit = companies.filter(
    (c) => c.warningLevel && c.warningLevel !== 'none'
  ).length;
  const pendingStorageRequests = storageRequests.filter((r) => r.status === 'Pending');

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold text-[#172033]">Platform Super Admin Console</h1>
          <p className="text-sm text-[#667085] mt-1">
            Manage multi-tenant companies, activation status, and initial Company Admin onboarding.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={isReconcilingAll}
            onClick={() => void handleReconcileStorage()}
            className="px-3.5 py-2.5 rounded-xl border border-[#E4EAF1] bg-white text-xs font-bold text-[#123B66] hover:bg-[#F8FAFC] inline-flex items-center gap-2"
          >
            <HardDrive className="w-4 h-4" />
            <span>{isReconcilingAll ? 'Reconciling...' : 'Reconcile All Storage'}</span>
          </button>
          <button
            type="button"
            onClick={() => void loadCompanies()}
            className="px-3.5 py-2.5 rounded-xl border border-[#E4EAF1] bg-white text-xs font-bold text-[#172033] hover:bg-[#F8FAFC] inline-flex items-center gap-2"
          >
            <RefreshCw className="w-4 h-4" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="px-4 py-2.5 rounded-xl bg-[#123B66] text-white text-xs font-bold hover:bg-[#1a4a7f] inline-flex items-center gap-2"
          >
            <Plus className="w-4 h-4 text-[#F5C542]" />
            <span>Create Company</span>
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-b border-[#E4EAF1] pb-3">
        {(
          [
            { id: 'companies', label: 'Companies & Storage' },
            { id: 'billing-dashboard', label: 'Billing Dashboard' },
            { id: 'plans', label: 'Subscription Plans' },
            { id: 'invoices', label: 'Invoices & Payments' },
            { id: 'billing-config', label: 'Billing Config' },
          ] as Array<{ id: SaasPortalTab; label: string }>
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-colors ${
              activeTab === tab.id
                ? 'bg-[#123B66] text-white'
                : 'bg-white border border-[#E4EAF1] text-[#475467] hover:bg-[#F8FAFC]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab !== 'companies' && (
        <SaasBillingTabs
          activeTab={activeTab}
          companies={companies}
          onRefreshCompanies={loadCompanies}
        />
      )}

      {activeTab === 'companies' && (
      <div className="space-y-6">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white rounded-2xl border border-[#E4EAF1] p-4 shadow-sm">
          <p className="text-[11px] font-bold uppercase tracking-wider text-[#667085]">Total Platform Storage Used</p>
          <p className="text-xl font-extrabold text-[#172033] mt-1">{formatStorageBytes(totalPlatformUsedBytes)}</p>
          <p className="text-[11px] text-[#667085] mt-0.5">Across {companies.length} companies</p>
        </div>
        <div className="bg-white rounded-2xl border border-[#E4EAF1] p-4 shadow-sm">
          <p className="text-[11px] font-bold uppercase tracking-wider text-[#667085]">Allocated Quotas</p>
          <p className="text-xl font-extrabold text-[#123B66] mt-1">{formatStorageBytes(totalAllocatedQuotaBytes)}</p>
          <p className="text-[11px] text-[#667085] mt-0.5">Sum of configured company limits</p>
        </div>
        <div className="bg-white rounded-2xl border border-[#E4EAF1] p-4 shadow-sm">
          <p className="text-[11px] font-bold uppercase tracking-wider text-[#667085]">Near / At Quota (&ge;80%)</p>
          <p className={`text-xl font-extrabold mt-1 ${companiesNearOrAtLimit > 0 ? 'text-amber-600' : 'text-emerald-700'}`}>
            {companiesNearOrAtLimit}
          </p>
          <p className="text-[11px] text-[#667085] mt-0.5">Companies requiring attention</p>
        </div>
        <div className="bg-white rounded-2xl border border-[#E4EAF1] p-4 shadow-sm">
          <p className="text-[11px] font-bold uppercase tracking-wider text-[#667085]">Storage Requests</p>
          <p className={`text-xl font-extrabold mt-1 ${pendingStorageRequests.length > 0 ? 'text-[#123B66]' : 'text-[#667085]'}`}>
            {pendingStorageRequests.length} Pending
          </p>
          <p className="text-[11px] text-[#667085] mt-0.5">{storageRequests.length} total requests</p>
        </div>
      </div>

      {error && (
        <div className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-semibold text-red-700 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {oneTimeCreds && (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-emerald-900 font-bold text-sm">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              <span>{oneTimeCreds.label}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setOneTimeCreds(null);
                setCopied(false);
              }}
              className="text-xs font-bold text-emerald-800 hover:underline"
            >
              Dismiss
            </button>
          </div>
          <p className="text-xs text-emerald-800">
            One-time Company Admin credentials (displayed once; password rotation is enforced on first login):
          </p>
          <div className="flex flex-wrap items-center gap-4 bg-white rounded-xl border border-emerald-200 px-4 py-3 text-xs font-mono">
            <span>Company: <strong>{oneTimeCreds.companyCode}</strong></span>
            <span>Admin ID: <strong>{oneTimeCreds.employeeId}</strong></span>
            <span>Temp Password: <strong>{oneTimeCreds.tempPassword}</strong></span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(
                  `Company: ${oneTimeCreds.companyCode} | Admin ID: ${oneTimeCreds.employeeId} | Password: ${oneTimeCreds.tempPassword}`
                );
                setCopied(true);
              }}
              className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#123B66] text-white font-sans font-bold"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
          </div>
        </div>
      )}

      <div className="bg-white rounded-3xl border border-[#E4EAF1] shadow-sm overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E4EAF1] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Building2 className="w-4 h-4 text-[#123B66]" />
            <h2 className="text-sm font-extrabold text-[#172033]">Tenant Directory ({companies.length})</h2>
          </div>
        </div>

        {isLoading ? (
          <div className="p-8 text-center text-xs font-semibold text-[#667085]">Loading companies...</div>
        ) : companies.length === 0 ? (
          <div className="p-8 text-center text-xs font-semibold text-[#667085]">No companies provisioned yet.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F8FAFC] text-[#667085] uppercase tracking-wider text-[11px]">
                <tr>
                  <th className="px-6 py-3">Company</th>
                  <th className="px-6 py-3">Branding</th>
                  <th className="px-6 py-3">Storage Usage / Quota</th>
                  <th className="px-6 py-3">Package</th>
                  <th className="px-6 py-3">Admin ID</th>
                  <th className="px-6 py-3">Status</th>
                  <th className="px-6 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4EAF1]">
                {companies.map((c) => (
                  <tr key={c.companyId} className="hover:bg-[#F8FAFC]">
                    <td className="px-6 py-4">
                      <div className="font-bold text-[#172033]">{c.companyName}</div>
                      <div className="text-[11px] font-mono text-[#667085]">{c.companyId}</div>
                    </td>
                    <td className="px-6 py-4">
                      {logoUrlsByCompany[c.companyId] ? (
                        <div className="flex items-center gap-2">
                          <img
                            src={logoUrlsByCompany[c.companyId]!}
                            alt={`${c.companyName} logo`}
                            className="h-7 w-auto max-w-[90px] object-contain rounded border border-[#E4EAF1] bg-white p-0.5"
                          />
                          <span className="text-[11px] font-semibold text-emerald-700">Custom</span>
                        </div>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#667085]">
                          <img src="/atomsi-icon.svg" alt="AtomSI" className="h-4 w-4 rounded" />
                          AtomSI Default
                        </span>
                      )}
                    </td>
                    <td className="px-6 py-4 min-w-[180px]">
                      {(() => {
                        const used = c.storageUsedBytes || 0;
                        const quota = c.storageQuotaBytes;
                        const pct = c.usagePercent || 0;
                        const meta = getStorageWarningMeta(c.warningLevel || 'none');
                        return (
                          <div className="space-y-1">
                            <div className="flex items-center justify-between gap-2 text-[11px]">
                              <span className="font-bold text-[#172033]">{formatStorageBytes(used)}</span>
                              <span className="text-[#667085]">
                                {quota ? `/ ${formatStorageBytes(quota)} (${pct}%)` : '/ Not configured'}
                              </span>
                            </div>
                            {quota ? (
                              <div className="w-full h-1.5 bg-[#E4EAF1] rounded-full overflow-hidden">
                                <div
                                  className={`h-full ${meta.barClass}`}
                                  style={{ width: `${Math.min(100, pct)}%` }}
                                />
                              </div>
                            ) : null}
                          </div>
                        );
                      })()}
                    </td>
                    <td className="px-6 py-4 font-semibold text-[#172033]">{c.packageType}</td>
                    <td className="px-6 py-4 font-mono text-[#667085]">{c.adminEmployeeId}</td>
                    <td className="px-6 py-4">
                      <span
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold ${
                          c.status === 'Suspended'
                            ? 'bg-red-50 text-red-700'
                            : 'bg-emerald-50 text-emerald-700'
                        }`}
                      >
                        {c.status === 'Suspended' ? (
                          <XCircle className="w-3.5 h-3.5" />
                        ) : (
                          <ShieldCheck className="w-3.5 h-3.5" />
                        )}
                        {c.status}
                      </span>
                    </td>
                    <td className="px-6 py-4 text-right space-x-2">
                      <button
                        type="button"
                        disabled={actionBusyId === c.companyId}
                        onClick={() => setSubscriptionTarget(c)}
                        className="px-3 py-1.5 rounded-lg border border-[#E4EAF1] bg-white text-[#123B66] font-bold hover:bg-[#F8FAFC] inline-flex items-center gap-1"
                      >
                        <CreditCard className="w-3.5 h-3.5" />
                        <span>Subscription</span>
                      </button>
                      <button
                        type="button"
                        disabled={actionBusyId === c.companyId}
                        onClick={() => openStorageModal(c)}
                        className="px-3 py-1.5 rounded-lg border border-[#E4EAF1] bg-white text-[#123B66] font-bold hover:bg-[#F8FAFC] inline-flex items-center gap-1"
                      >
                        <HardDrive className="w-3.5 h-3.5" />
                        <span>Storage</span>
                      </button>
                      <button
                        type="button"
                        disabled={actionBusyId === c.companyId}
                        onClick={() => openBrandingModal(c)}
                        className="px-3 py-1.5 rounded-lg border border-[#E4EAF1] bg-white text-[#123B66] font-bold hover:bg-[#F8FAFC] inline-flex items-center gap-1"
                      >
                        <ImageIcon className="w-3.5 h-3.5" />
                        <span>Branding</span>
                      </button>
                      <button
                        type="button"
                        disabled={actionBusyId === c.companyId}
                        onClick={() => void handleResetAdminPassword(c)}
                        className="px-3 py-1.5 rounded-lg border border-[#E4EAF1] bg-white text-[#172033] font-bold hover:bg-[#F8FAFC] inline-flex items-center gap-1"
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                        <span>Reset Admin Pwd</span>
                      </button>
                      {c.status === 'Suspended' ? (
                        <button
                          type="button"
                          disabled={actionBusyId === c.companyId}
                          onClick={() => void handleActivate(c.companyId)}
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-bold hover:bg-emerald-700"
                        >
                          Activate
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={actionBusyId === c.companyId}
                          onClick={() => {
                            setSuspendTarget(c);
                            setSuspendReason('');
                          }}
                          className="px-3 py-1.5 rounded-lg bg-red-600 text-white font-bold hover:bg-red-700"
                        >
                          Suspend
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

      {storageRequests.length > 0 && (
        <div className="bg-white rounded-3xl border border-[#E4EAF1] shadow-sm overflow-hidden">
          <div className="px-6 py-4 border-b border-[#E4EAF1] flex items-center justify-between">
            <div className="flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-[#123B66]" />
              <h2 className="text-sm font-extrabold text-[#172033]">
                Storage Increase Requests ({storageRequests.length})
              </h2>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F8FAFC] text-[#667085] uppercase tracking-wider text-[11px]">
                <tr>
                  <th className="px-6 py-3">Company</th>
                  <th className="px-6 py-3">Current Quota</th>
                  <th className="px-6 py-3">Requested Quota</th>
                  <th className="px-6 py-3">Reason</th>
                  <th className="px-6 py-3">Status</th>
                  <th className="px-6 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4EAF1]">
                {storageRequests.map((reqItem) => {
                  const reqId = reqItem.requestId || reqItem.id || '';
                  return (
                    <tr key={reqId} className="hover:bg-[#F8FAFC]">
                      <td className="px-6 py-3.5">
                        <div className="font-bold text-[#172033]">{reqItem.companyName}</div>
                        <div className="text-[11px] font-mono text-[#667085]">{reqItem.companyId}</div>
                      </td>
                      <td className="px-6 py-3.5 text-[#667085]">
                        {reqItem.currentQuotaBytes ? formatStorageBytes(reqItem.currentQuotaBytes) : 'Not configured'}
                      </td>
                      <td className="px-6 py-3.5 font-bold text-[#123B66]">
                        {formatStorageBytes(reqItem.requestedQuotaBytes)}
                      </td>
                      <td className="px-6 py-3.5 text-[#172033] max-w-xs truncate" title={reqItem.reason}>
                        {reqItem.reason}
                      </td>
                      <td className="px-6 py-3.5">
                        <span
                          className={`inline-flex px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
                            reqItem.status === 'Approved'
                              ? 'bg-emerald-50 text-emerald-700'
                              : reqItem.status === 'Rejected'
                              ? 'bg-red-50 text-red-700'
                              : 'bg-amber-50 text-amber-700'
                          }`}
                        >
                          {reqItem.status}
                        </span>
                      </td>
                      <td className="px-6 py-3.5 text-right space-x-2">
                        {reqItem.status === 'Pending' ? (
                          <>
                            <button
                              type="button"
                              disabled={actionBusyId === reqId}
                              onClick={() => void handleResolveStorageRequest(reqItem, 'approve')}
                              className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-bold hover:bg-emerald-700"
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              disabled={actionBusyId === reqId}
                              onClick={() => void handleResolveStorageRequest(reqItem, 'reject')}
                              className="px-3 py-1.5 rounded-lg bg-red-600 text-white font-bold hover:bg-red-700"
                            >
                              Reject
                            </button>
                          </>
                        ) : (
                          <span className="text-[11px] text-[#667085]">Resolved</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {storageTarget && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveCompanyQuota}
            className="bg-white rounded-3xl max-w-md w-full p-6 space-y-4 shadow-xl border border-[#E4EAF1]"
          >
            <div>
              <h3 className="text-lg font-extrabold text-[#172033]">
                Storage Allocation — {storageTarget.companyName}
              </h3>
              <p className="text-xs font-mono text-[#667085]">{storageTarget.companyId}</p>
            </div>

            <div className="rounded-2xl border border-[#E4EAF1] bg-[#F8FAFC] p-4 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-bold text-[#172033]">Used Storage</span>
                <span className="font-extrabold text-[#123B66]">
                  {formatStorageBytes(storageTarget.storageUsedBytes)} ({storageTarget.storageFileCount || 0} files)
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 pt-1 text-[11px] text-[#667085]">
                <span>Claims: {formatStorageBytes(storageTarget.storageCategoryBytes?.claims)}</span>
                <span>Avatars: {formatStorageBytes(storageTarget.storageCategoryBytes?.avatars)}</span>
                <span>Branding: {formatStorageBytes(storageTarget.storageCategoryBytes?.branding)}</span>
                <span>Leaves: {formatStorageBytes(storageTarget.storageCategoryBytes?.leaves)}</span>
              </div>
            </div>

            <div className="space-y-2 text-xs">
              <label className="block font-bold text-[#172033]">
                Storage Quota Allocation (leave blank to unconfigure limit)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={quotaValueInput}
                  onChange={(e) => setQuotaValueInput(e.target.value)}
                  placeholder="e.g. 500"
                  className="flex-1 rounded-xl border border-[#E4EAF1] px-3 py-2 font-mono"
                />
                <select
                  value={quotaUnit}
                  onChange={(e) => setQuotaUnit(e.target.value as 'MB' | 'GB')}
                  className="rounded-xl border border-[#E4EAF1] px-3 py-2 font-bold"
                >
                  <option value="MB">MB</option>
                  <option value="GB">GB</option>
                </select>
              </div>
              {storageModalError && (
                <p className="text-[11px] font-semibold text-red-600">{storageModalError}</p>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 pt-2 border-t border-[#E4EAF1]">
              <button
                type="button"
                disabled={isStorageSaving}
                onClick={() => void handleReconcileStorage(storageTarget.companyId)}
                className="px-3 py-2 rounded-xl border border-[#E4EAF1] text-xs font-bold text-[#123B66] hover:bg-[#F8FAFC]"
              >
                Reconcile Files
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isStorageSaving}
                  onClick={() => setStorageTarget(null)}
                  className="px-4 py-2 rounded-xl border border-[#E4EAF1] text-xs font-bold text-[#667085]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isStorageSaving}
                  className="px-4 py-2 rounded-xl bg-[#123B66] text-white text-xs font-bold hover:bg-[#1a4a7f]"
                >
                  {isStorageSaving ? 'Saving...' : 'Save Quota'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {showCreate && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <form
            onSubmit={handleCreateCompany}
            className="bg-white rounded-3xl max-w-lg w-full p-6 space-y-4 shadow-xl border border-[#E4EAF1]"
          >
            <h3 className="text-lg font-extrabold text-[#172033]">Create Tenant Company</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <label className="space-y-1">
                <span className="font-bold text-[#172033]">Company Code *</span>
                <input
                  required
                  value={companyId}
                  onChange={(e) => setCompanyId(e.target.value.toUpperCase())}
                  placeholder="ACME"
                  className="w-full rounded-xl border border-[#E4EAF1] px-3 py-2 font-mono"
                />
              </label>
              <label className="space-y-1">
                <span className="font-bold text-[#172033]">Company Name *</span>
                <input
                  required
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  placeholder="Acme Calibration Pvt Ltd"
                  className="w-full rounded-xl border border-[#E4EAF1] px-3 py-2"
                />
              </label>
              <label className="space-y-1">
                <span className="font-bold text-[#172033]">Package</span>
                <select
                  value={packageType}
                  onChange={(e) => setPackageType(e.target.value as any)}
                  className="w-full rounded-xl border border-[#E4EAF1] px-3 py-2"
                >
                  <option value="HRMS Standard">HRMS Standard</option>
                  <option value="HRMS + Claims">HRMS + Claims</option>
                </select>
              </label>
              <label className="space-y-1">
                <span className="font-bold text-[#172033]">Timezone</span>
                <input
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  className="w-full rounded-xl border border-[#E4EAF1] px-3 py-2"
                />
              </label>
              <label className="space-y-1">
                <span className="font-bold text-[#172033]">Admin Login ID</span>
                <input
                  value={adminEmployeeId}
                  onChange={(e) => setAdminEmployeeId(e.target.value.toUpperCase())}
                  className="w-full rounded-xl border border-[#E4EAF1] px-3 py-2 font-mono"
                />
              </label>
              <label className="space-y-1">
                <span className="font-bold text-[#172033]">Admin Full Name</span>
                <input
                  value={adminName}
                  onChange={(e) => setAdminName(e.target.value)}
                  placeholder="Company Administrator"
                  className="w-full rounded-xl border border-[#E4EAF1] px-3 py-2"
                />
              </label>
              <label className="space-y-1 sm:col-span-2">
                <span className="font-bold text-[#172033]">Admin Contact Email (Optional)</span>
                <input
                  type="email"
                  value={adminEmail}
                  onChange={(e) => setAdminEmail(e.target.value)}
                  placeholder="admin@company.com"
                  className="w-full rounded-xl border border-[#E4EAF1] px-3 py-2"
                />
              </label>

              <div className="sm:col-span-2 space-y-2 pt-1 border-t border-[#E4EAF1]">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-[#172033]">Company Logo (Optional)</span>
                  <span className="text-[11px] text-[#667085]">PNG, JPG, WebP • Max 2 MB • Default: AtomSI</span>
                </div>
                {createLogoPreviewUrl ? (
                  <div className="flex items-center justify-between gap-3 p-3 rounded-xl border border-[#E4EAF1] bg-[#F8FAFC]">
                    <div className="flex items-center gap-3 min-w-0">
                      <img
                        src={createLogoPreviewUrl}
                        alt="New company logo preview"
                        className="h-11 w-auto max-w-[140px] object-contain rounded-lg bg-white border border-[#E4EAF1] p-1"
                      />
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-[#172033] truncate">{createLogoFile?.name}</p>
                        <p className="text-[11px] text-[#667085]">
                          {createLogoFile ? `${Math.round(createLogoFile.size / 1024)} KB` : ''}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <label className="px-2.5 py-1.5 rounded-lg border border-[#E4EAF1] bg-white text-[11px] font-bold text-[#123B66] cursor-pointer hover:bg-[#F8FAFC]">
                        Replace
                        <input
                          type="file"
                          accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                          onChange={handleCreateLogoSelect}
                          className="hidden"
                        />
                      </label>
                      <button
                        type="button"
                        onClick={clearCreateLogo}
                        className="px-2.5 py-1.5 rounded-lg border border-red-200 bg-red-50 text-[11px] font-bold text-red-700 hover:bg-red-100"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ) : (
                  <label className="flex items-center justify-center gap-2 p-3 rounded-xl border-2 border-dashed border-[#D6E0EC] bg-[#F8FAFC] hover:bg-[#EAF2FB]/40 cursor-pointer text-xs font-semibold text-[#123B66]">
                    <Upload className="w-4 h-4" />
                    <span>Upload Company Logo (optional)</span>
                    <input
                      type="file"
                      accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                      onChange={handleCreateLogoSelect}
                      className="hidden"
                    />
                  </label>
                )}
                {createLogoError && (
                  <p className="text-[11px] font-semibold text-red-600">{createLogoError}</p>
                )}
                {createUploadStatus && (
                  <p className="text-[11px] font-semibold text-[#123B66]">{createUploadStatus}</p>
                )}
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  clearCreateLogo();
                  setShowCreate(false);
                }}
                className="px-4 py-2 rounded-xl border border-[#E4EAF1] text-xs font-bold text-[#667085]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isCreating}
                className="px-4 py-2 rounded-xl bg-[#123B66] text-white text-xs font-bold hover:bg-[#1a4a7f]"
              >
                {isCreating ? 'Provisioning...' : 'Create & Provision Admin'}
              </button>
            </div>
          </form>
        </div>
      )}

      {brandingTarget && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 space-y-4 shadow-xl border border-[#E4EAF1]">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-lg font-extrabold text-[#172033]">
                  Company Branding — {brandingTarget.companyName}
                </h3>
                <p className="text-xs text-[#667085] font-mono">{brandingTarget.companyId}</p>
              </div>
            </div>

            <div className="rounded-2xl border border-[#E4EAF1] bg-[#F8FAFC] p-4 space-y-2">
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#667085]">
                Active Branding Preview
              </p>
              <BrandLogo
                logoUrl={brandingPendingPreviewUrl || brandingCurrentUrl}
                companyName={brandingTarget.companyName}
                variant="light"
              />
              {!brandingPendingPreviewUrl && !brandingCurrentUrl && (
                <p className="text-[11px] text-[#667085]">
                  Using AtomSI default platform branding (no custom logo uploaded).
                </p>
              )}
              {brandingPendingPreviewUrl && (
                <p className="text-[11px] font-semibold text-[#123B66]">
                  New logo staged: {brandingPendingFile?.name} (click Save Logo to publish)
                </p>
              )}
            </div>

            <div className="space-y-2">
              <label className="flex items-center justify-center gap-2 p-3 rounded-xl border-2 border-dashed border-[#D6E0EC] bg-[#F8FAFC] hover:bg-[#EAF2FB]/40 cursor-pointer text-xs font-semibold text-[#123B66]">
                <Upload className="w-4 h-4" />
                <span>{brandingCurrentUrl ? 'Replace Company Logo' : 'Upload Company Logo'}</span>
                <input
                  type="file"
                  accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                  onChange={handleBrandingFileSelect}
                  disabled={isBrandingSaving}
                  className="hidden"
                />
              </label>
              <p className="text-[11px] text-[#667085]">
                Supported: PNG, JPG/JPEG, WebP up to 2 MB. SVG files are rejected.
              </p>
              {brandingError && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700">
                  {brandingError}
                </div>
              )}
              {brandingProgress && (
                <div className="rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-xs font-semibold text-[#123B66]">
                  {brandingProgress}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E4EAF1]">
              {(brandingCurrentUrl || brandingTarget.branding?.logoPath) ? (
                <button
                  type="button"
                  disabled={isBrandingSaving}
                  onClick={() => void handleRemoveCompanyLogo()}
                  className="px-3 py-2 rounded-xl border border-red-200 bg-red-50 text-xs font-bold text-red-700 hover:bg-red-100 inline-flex items-center gap-1.5"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Remove Logo</span>
                </button>
              ) : (
                <span />
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isBrandingSaving}
                  onClick={closeBrandingModal}
                  className="px-4 py-2 rounded-xl border border-[#E4EAF1] text-xs font-bold text-[#667085]"
                >
                  Close
                </button>
                {brandingPendingFile && (
                  <button
                    type="button"
                    disabled={isBrandingSaving}
                    onClick={() => void handleSaveCompanyLogo()}
                    className="px-4 py-2 rounded-xl bg-[#123B66] text-white text-xs font-bold hover:bg-[#1a4a7f]"
                  >
                    {isBrandingSaving ? 'Uploading...' : 'Save Logo'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {suspendTarget && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <form
            onSubmit={handleSuspendConfirm}
            className="bg-white rounded-3xl max-w-md w-full p-6 space-y-4 shadow-xl border border-[#E4EAF1]"
          >
            <h3 className="text-lg font-extrabold text-[#172033]">
              Suspend {suspendTarget.companyName} ({suspendTarget.companyId})
            </h3>
            <p className="text-xs text-[#667085]">
              All logins, APIs, Firestore, and Storage access for this tenant will be blocked immediately without deleting data.
            </p>
            <label className="block space-y-1 text-xs">
              <span className="font-bold text-[#172033]">Suspension Reason *</span>
              <input
                required
                value={suspendReason}
                onChange={(e) => setSuspendReason(e.target.value)}
                placeholder="Reason for suspension"
                className="w-full rounded-xl border border-[#E4EAF1] px-3 py-2"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setSuspendTarget(null)}
                className="px-4 py-2 rounded-xl border border-[#E4EAF1] text-xs font-bold text-[#667085]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={actionBusyId === suspendTarget.companyId}
                className="px-4 py-2 rounded-xl bg-red-600 text-white text-xs font-bold hover:bg-red-700"
              >
                Confirm Suspension
              </button>
            </div>
          </form>
        </div>
      )}

      {subscriptionTarget && (
        <CompanySubscriptionModal
          company={subscriptionTarget}
          onClose={() => setSubscriptionTarget(null)}
          onSaved={loadCompanies}
        />
      )}
      </div>
      )}
    </div>
  );
};
