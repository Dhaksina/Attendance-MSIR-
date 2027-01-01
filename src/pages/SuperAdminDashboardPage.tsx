import React, { useCallback, useEffect, useState } from 'react';
import {
  Building2,
  CheckCircle2,
  Copy,
  HardDrive,
  Image as ImageIcon,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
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
import { LeaveGovernanceTab } from '../components/saas/LeaveGovernanceTab';
import { dispatchSaasTab, getActiveSaasTab, SAAS_TAB_EVENT } from '../config/navigation';
import {
  ActionMenu,
  DataTableShell,
  ModalShell,
  PageHeader,
  StatCard,
  StateBanner,
  StatusBadge,
} from '../components/ui';

export const SuperAdminDashboardPage: React.FC = () => {
  const [activeTab, setActiveTab] = useState<SaasPortalTab>(() => getActiveSaasTab());
  useEffect(() => {
    const onTab = (e: Event) => {
      const next = (e as CustomEvent<SaasPortalTab>).detail;
      if (next) setActiveTab(next);
    };
    window.addEventListener(SAAS_TAB_EVENT, onTab);
    return () => window.removeEventListener(SAAS_TAB_EVENT, onTab);
  }, []);

  const navigateTab = useCallback((tab: SaasPortalTab) => {
    setActiveTab(tab);
    dispatchSaasTab(tab);
  }, []);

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
        listSaasStorageRequestsApi().catch((err: any) => {
          console.warn('SaaS storage requests load failed:', err?.status || 'unknown');
          return { success: false, requests: [], error: err?.message || 'Unable to load storage quota requests.' };
        }),
      ]);
      const list = data.companies || [];
      setCompanies(list);
      setStorageRequests(reqData.requests || []);
      if (!reqData.success && (reqData as any).error) {
        setError((prev) => prev || (reqData as any).error);
      }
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

  const handleReconcileStorage = async (targetCompanyId?: string) => {
    if (targetCompanyId) setIsStorageSaving(true);
    else setIsReconcilingAll(true);
    setError(null);
    setStorageModalError(null);
    try {
      await reconcileSaasCompanyStorageApi(targetCompanyId);
      await loadCompanies();
      if (targetCompanyId) setStorageTarget(null);
    } catch (err: any) {
      const msg = err?.message || 'Failed to reconcile storage.';
      if (targetCompanyId) setStorageModalError(msg);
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
        ...(decision === 'approve'
          ? { approvedQuotaBytes: reqItem.requestedQuotaBytes }
          : { resolutionNote: 'Declined by Platform Super Admin' }),
      });
      await loadCompanies();
    } catch (err: any) {
      setError(err?.message || 'Failed to resolve storage request.');
    } finally {
      setActionBusyId(null);
    }
  };

  const totalPlatformUsedBytes = companies.reduce((sum, c) => sum + (c.storageUsedBytes || 0), 0);
  const activeCompaniesCount = companies.filter((c) => c.status === 'Active').length;
  const suspendedCompaniesCount = companies.filter((c) => c.status === 'Suspended').length;
  const pendingStorageRequests = storageRequests.filter((r) => r.status === 'Pending');

  return (
    <div className="space-y-5">
      {error && <StateBanner variant="error" message={error} onDismiss={() => setError(null)} />}

      {oneTimeCreds && (
        <div className="rounded-[12px] border border-[#BBF7D0] bg-[#ECFDF5] p-5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[#15803D] font-semibold text-sm">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{oneTimeCreds.label}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setOneTimeCreds(null);
                setCopied(false);
              }}
              className="text-xs font-semibold text-[#15803D] hover:underline"
            >
              Dismiss
            </button>
          </div>
          <p className="text-xs text-[#166534]">
            One-time Company Admin credentials (displayed once; password rotation is enforced on first login):
          </p>
          <div className="flex flex-wrap items-center gap-4 bg-white rounded-[8px] border border-[#BBF7D0] px-4 py-3 text-xs font-mono text-[#0F172A]">
            <span>
              Company: <strong>{oneTimeCreds.companyCode}</strong>
            </span>
            <span>
              Admin ID: <strong>{oneTimeCreds.employeeId}</strong>
            </span>
            <span>
              Temp Password: <strong>{oneTimeCreds.tempPassword}</strong>
            </span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(
                  `Company: ${oneTimeCreds.companyCode} | Admin ID: ${oneTimeCreds.employeeId} | Password: ${oneTimeCreds.tempPassword}`
                );
                setCopied(true);
              }}
              className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[8px] bg-[#0F2D52] text-white font-sans font-semibold hover:bg-[#163F73]"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
          </div>
        </div>
      )}

      {activeTab === 'leave-governance' && <LeaveGovernanceTab />}

      {activeTab !== 'companies' && activeTab !== 'leave-governance' && (
        <SaasBillingTabs
          activeTab={activeTab}
          companies={companies}
          storageRequests={storageRequests}
          onRefreshCompanies={loadCompanies}
          onNavigateTab={navigateTab}
          onOpenCreateCompany={() => setShowCreate(true)}
          onOpenStorageModal={openStorageModal}
          onReconcileStorage={handleReconcileStorage}
          onResolveStorageRequest={handleResolveStorageRequest}
          actionBusyId={actionBusyId}
          isReconcilingAll={isReconcilingAll}
        />
      )}

      {activeTab === 'companies' && (
        <div className="space-y-5">
          <PageHeader
            title="Platform Super Admin Console"
            subtitle="Manage multi-tenant companies, commercial agreements, employee limits, branding, and storage quotas."
            actions={
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadCompanies()}
                  className="inline-flex items-center gap-1.5 min-h-[38px] px-3.5 py-2 rounded-[8px] border border-[#E2E8F0] bg-white text-xs font-semibold text-[#0F172A] hover:bg-[#F1F5F9] transition-colors"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowCreate(true)}
                  className="inline-flex items-center gap-1.5 min-h-[38px] px-4 py-2 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73] transition-colors"
                >
                  <Plus className="w-4 h-4" />
                  <span>Create Company</span>
                </button>
              </div>
            }
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <StatCard
              label="Total Companies"
              value={companies.length}
              meta="Provisioned tenant workspaces"
              icon={<Building2 className="w-4 h-4" />}
              tone="info"
            />
            <StatCard
              label="Active Tenants"
              value={activeCompaniesCount}
              meta={suspendedCompaniesCount > 0 ? `${suspendedCompaniesCount} suspended` : 'All active workspaces healthy'}
              icon={<ShieldCheck className="w-4 h-4" />}
              tone="success"
            />
            <StatCard
              label="Platform Storage Used"
              value={formatStorageBytes(totalPlatformUsedBytes)}
              meta="Open Storage Management for details"
              icon={<HardDrive className="w-4 h-4" />}
              tone="neutral"
            />
            <StatCard
              label="Storage Requests"
              value={`${pendingStorageRequests.length} Pending`}
              meta={`${storageRequests.length} total requests`}
              icon={<SlidersHorizontal className="w-4 h-4" />}
              tone={pendingStorageRequests.length > 0 ? 'warning' : 'neutral'}
            />
          </div>

          <DataTableShell
            title={`Tenant Directory (${companies.length})`}
            subtitle="Select Manage Company to edit subscription contracts, employee limits, branding, or storage quotas."
            isLoading={isLoading && companies.length === 0}
            isEmpty={!isLoading && companies.length === 0}
            emptyTitle="No companies provisioned yet"
            emptyDescription="Create your first tenant workspace to provision an isolated HRMS environment and Company Admin."
            emptyAction={
              <button
                type="button"
                onClick={() => setShowCreate(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73]"
              >
                <Plus className="w-4 h-4" /> Create Company
              </button>
            }
          >
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F6F8FB] text-[#5B6B7F] uppercase tracking-wider text-[11px] font-semibold border-b border-[#E2E8F0]">
                <tr>
                  <th className="px-4 py-3">Company</th>
                  <th className="px-4 py-3">Branding</th>
                  <th className="px-4 py-3">Plan &amp; Allowance</th>
                  <th className="px-4 py-3 min-w-[170px]">Storage Usage</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {companies.map((c) => {
                  const sub = (c as any).subscription;
                  const used = c.storageUsedBytes || 0;
                  const quota = c.storageQuotaBytes;
                  const pct = c.usagePercent || 0;
                  const meta = getStorageWarningMeta(c.warningLevel || 'none');

                  return (
                    <tr key={c.companyId} className="hover:bg-[#F6F8FB]/70 transition-colors">
                      <td className="px-4 py-3.5">
                        <div className="font-semibold text-[#0F172A]">{c.companyName}</div>
                        <div className="text-[11px] font-mono text-[#5B6B7F]">
                          {c.companyId} · Admin: {c.adminEmployeeId}
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        {logoUrlsByCompany[c.companyId] ? (
                          <div className="flex items-center gap-2">
                            <img
                              src={logoUrlsByCompany[c.companyId]!}
                              alt={`${c.companyName} logo`}
                              className="h-7 w-auto max-w-[84px] object-contain rounded border border-[#E2E8F0] bg-white p-0.5"
                            />
                            <span className="text-[11px] font-medium text-[#15803D]">Custom</span>
                          </div>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#5B6B7F]">
                            <img src="/atomsi-icon.svg" alt="AtomSI" className="h-4 w-4 rounded" />
                            AtomSI Default
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="font-semibold text-[#0F172A]">
                          {sub?.packageTierLabel || c.packageType}
                        </div>
                        <div className="text-[11px] text-[#5B6B7F]">
                          {sub?.maxEmployeeLimit
                            ? `Limit: ${sub.maxEmployeeLimit} employees`
                            : 'Commercial plan not assigned'}
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                            <span className="font-semibold text-[#0F172A]">{formatStorageBytes(used)}</span>
                            <span className="text-[#5B6B7F]">
                              {quota ? `/ ${formatStorageBytes(quota)} (${pct}%)` : '/ Not configured'}
                            </span>
                          </div>
                          {quota ? (
                            <div className="w-full h-1.5 bg-[#E2E8F0] rounded-full overflow-hidden">
                              <div className={`h-full ${meta.barClass}`} style={{ width: `${Math.min(100, pct)}%` }} />
                            </div>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        <StatusBadge
                          label={c.status}
                          tone={c.status === 'Suspended' ? 'danger' : 'success'}
                        />
                      </td>
                      <td className="px-4 py-3.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={actionBusyId === c.companyId}
                            onClick={() => setSubscriptionTarget(c)}
                            className="inline-flex items-center gap-1.5 min-h-[36px] px-3 py-1.5 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73] disabled:opacity-60 transition-colors"
                          >
                            <SlidersHorizontal className="w-3.5 h-3.5" />
                            <span>Manage Company</span>
                          </button>
                          <ActionMenu
                            ariaLabel={`More actions for ${c.companyName}`}
                            items={[
                              {
                                id: 'branding',
                                label: 'Manage Branding',
                                icon: <ImageIcon className="w-4 h-4 text-[#475569]" />,
                                disabled: actionBusyId === c.companyId,
                                onSelect: () => openBrandingModal(c),
                              },
                              {
                                id: 'storage',
                                label: 'Edit Storage Quota',
                                icon: <HardDrive className="w-4 h-4 text-[#475569]" />,
                                disabled: actionBusyId === c.companyId,
                                onSelect: () => openStorageModal(c),
                              },
                              {
                                id: 'reset-pwd',
                                label: 'Reset Admin Password',
                                icon: <KeyRound className="w-4 h-4 text-[#475569]" />,
                                disabled: actionBusyId === c.companyId,
                                onSelect: () => void handleResetAdminPassword(c),
                              },
                              c.status === 'Suspended'
                                ? {
                                    id: 'activate',
                                    label: 'Activate Company',
                                    icon: <ShieldCheck className="w-4 h-4 text-[#15803D]" />,
                                    disabled: actionBusyId === c.companyId,
                                    onSelect: () => void handleActivate(c.companyId),
                                  }
                                : {
                                    id: 'suspend',
                                    label: 'Suspend Company',
                                    icon: <XCircle className="w-4 h-4 text-[#B91C1C]" />,
                                    danger: true,
                                    disabled: actionBusyId === c.companyId,
                                    onSelect: () => {
                                      setSuspendTarget(c);
                                      setSuspendReason('');
                                    },
                                  },
                            ]}
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </DataTableShell>
        </div>
      )}

      {/* Storage Quota Modal (available from Companies, Storage tab, and Company Drawer) */}
      <ModalShell
        open={Boolean(storageTarget)}
        onClose={() => setStorageTarget(null)}
        title={storageTarget ? `Storage Allocation — ${storageTarget.companyName}` : 'Storage Allocation'}
        subtitle={storageTarget ? storageTarget.companyId : undefined}
        size="sm"
        footer={
          storageTarget && (
            <div className="w-full flex items-center justify-between gap-2">
              <button
                type="button"
                disabled={isStorageSaving}
                onClick={() => void handleReconcileStorage(storageTarget.companyId)}
                className="min-h-[38px] px-3 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F2D52] hover:bg-[#F1F5F9]"
              >
                Reconcile Files
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isStorageSaving}
                  onClick={() => setStorageTarget(null)}
                  className="min-h-[38px] px-4 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#475569]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  form="storage-quota-form"
                  disabled={isStorageSaving}
                  className="min-h-[38px] px-4 py-2 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73]"
                >
                  {isStorageSaving ? 'Saving...' : 'Save Quota'}
                </button>
              </div>
            </div>
          )
        }
      >
        {storageTarget && (
          <form id="storage-quota-form" onSubmit={handleSaveCompanyQuota} className="space-y-4 text-xs">
            <div className="rounded-[10px] border border-[#E2E8F0] bg-[#F6F8FB] p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[#0F172A]">Used Storage</span>
                <span className="font-semibold text-[#0F2D52] tabular-nums">
                  {formatStorageBytes(storageTarget.storageUsedBytes)} ({storageTarget.storageFileCount || 0} files)
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 pt-1 text-[11px] text-[#5B6B7F]">
                <span>Claims: {formatStorageBytes(storageTarget.storageCategoryBytes?.claims)}</span>
                <span>Avatars: {formatStorageBytes(storageTarget.storageCategoryBytes?.avatars)}</span>
                <span>Branding: {formatStorageBytes(storageTarget.storageCategoryBytes?.branding)}</span>
                <span>Leaves: {formatStorageBytes(storageTarget.storageCategoryBytes?.leaves)}</span>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="block font-semibold text-[#475569]">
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
                  className="flex-1 rounded-[8px] border border-[#CBD5E1] px-3 py-2 font-mono text-[#0F172A]"
                />
                <select
                  aria-label="Quota unit"
                  value={quotaUnit}
                  onChange={(e) => setQuotaUnit(e.target.value as 'MB' | 'GB')}
                  className="rounded-[8px] border border-[#CBD5E1] bg-white px-3 py-2 font-semibold text-[#0F172A]"
                >
                  <option value="MB">MB</option>
                  <option value="GB">GB</option>
                </select>
              </div>
              {storageModalError && <StateBanner variant="error" message={storageModalError} />}
            </div>
          </form>
        )}
      </ModalShell>

      {/* Create Company Modal */}
      <ModalShell
        open={showCreate}
        onClose={() => {
          clearCreateLogo();
          setShowCreate(false);
        }}
        title="Create Tenant Company"
        subtitle="Provision an isolated company workspace and initial Company Admin account."
        size="md"
        footer={
          <>
            <button
              type="button"
              onClick={() => {
                clearCreateLogo();
                setShowCreate(false);
              }}
              className="min-h-[38px] px-4 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#475569]"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="create-company-form"
              disabled={isCreating}
              className="min-h-[38px] px-4 py-2 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73] disabled:opacity-60"
            >
              {isCreating ? 'Provisioning...' : 'Create & Provision Admin'}
            </button>
          </>
        }
      >
        <form id="create-company-form" onSubmit={handleCreateCompany} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="font-semibold text-[#475569]">Company Code *</span>
              <input
                required
                value={companyId}
                onChange={(e) => setCompanyId(e.target.value.toUpperCase())}
                placeholder="ACME"
                className="w-full rounded-[8px] border border-[#CBD5E1] px-3 py-2 font-mono text-[#0F172A]"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-[#475569]">Company Name *</span>
              <input
                required
                value={companyName}
                onChange={(e) => setCompanyName(e.target.value)}
                placeholder="Acme Calibration Pvt Ltd"
                className="w-full rounded-[8px] border border-[#CBD5E1] px-3 py-2 text-[#0F172A]"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-[#475569]">Package</span>
              <select
                value={packageType}
                onChange={(e) => setPackageType(e.target.value as any)}
                className="w-full rounded-[8px] border border-[#CBD5E1] bg-white px-3 py-2 text-[#0F172A]"
              >
                <option value="HRMS Standard">HRMS Standard</option>
                <option value="HRMS + Claims">HRMS + Claims</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-[#475569]">Timezone</span>
              <input
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
                className="w-full rounded-[8px] border border-[#CBD5E1] px-3 py-2 text-[#0F172A]"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-[#475569]">Admin Login ID</span>
              <input
                value={adminEmployeeId}
                onChange={(e) => setAdminEmployeeId(e.target.value.toUpperCase())}
                className="w-full rounded-[8px] border border-[#CBD5E1] px-3 py-2 font-mono text-[#0F172A]"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-[#475569]">Admin Full Name</span>
              <input
                value={adminName}
                onChange={(e) => setAdminName(e.target.value)}
                placeholder="Company Administrator"
                className="w-full rounded-[8px] border border-[#CBD5E1] px-3 py-2 text-[#0F172A]"
              />
            </label>
            <label className="space-y-1 sm:col-span-2">
              <span className="font-semibold text-[#475569]">Admin Contact Email (Optional)</span>
              <input
                type="email"
                value={adminEmail}
                onChange={(e) => setAdminEmail(e.target.value)}
                placeholder="admin@company.com"
                className="w-full rounded-[8px] border border-[#CBD5E1] px-3 py-2 text-[#0F172A]"
              />
            </label>

            <div className="sm:col-span-2 space-y-2 pt-2 border-t border-[#E2E8F0]">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[#0F172A]">Company Logo (Optional)</span>
                <span className="text-[11px] text-[#5B6B7F]">PNG, JPG, WebP · Max 2 MB · Default: AtomSI</span>
              </div>
              {createLogoPreviewUrl ? (
                <div className="flex items-center justify-between gap-3 p-3 rounded-[10px] border border-[#E2E8F0] bg-[#F6F8FB]">
                  <div className="flex items-center gap-3 min-w-0">
                    <img
                      src={createLogoPreviewUrl}
                      alt="New company logo preview"
                      className="h-11 w-auto max-w-[140px] object-contain rounded bg-white border border-[#E2E8F0] p-1"
                    />
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-[#0F172A] truncate">{createLogoFile?.name}</p>
                      <p className="text-[11px] text-[#5B6B7F]">
                        {createLogoFile ? `${Math.round(createLogoFile.size / 1024)} KB` : ''}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <label className="px-2.5 py-1.5 rounded-[8px] border border-[#CBD5E1] bg-white text-[11px] font-semibold text-[#0F2D52] cursor-pointer hover:bg-[#F1F5F9]">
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
                      className="px-2.5 py-1.5 rounded-[8px] border border-[#FECACA] bg-[#FEF2F2] text-[11px] font-semibold text-[#B91C1C] hover:bg-[#FEE2E2]"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ) : (
                <label className="flex items-center justify-center gap-2 p-3 rounded-[10px] border-2 border-dashed border-[#CBD5E1] bg-[#F6F8FB] hover:bg-[#F1F5F9] cursor-pointer text-xs font-semibold text-[#0F2D52]">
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
              {createLogoError && <p className="text-[11px] font-semibold text-[#B91C1C]">{createLogoError}</p>}
              {createUploadStatus && <p className="text-[11px] font-semibold text-[#0F2D52]">{createUploadStatus}</p>}
            </div>
          </div>
        </form>
      </ModalShell>

      {/* Branding Modal */}
      <ModalShell
        open={Boolean(brandingTarget)}
        onClose={closeBrandingModal}
        title={brandingTarget ? `Company Branding — ${brandingTarget.companyName}` : 'Company Branding'}
        subtitle={brandingTarget ? brandingTarget.companyId : undefined}
        size="sm"
        footer={
          brandingTarget && (
            <div className="w-full flex flex-wrap items-center justify-between gap-2">
              {brandingCurrentUrl || brandingTarget.branding?.logoPath ? (
                <button
                  type="button"
                  disabled={isBrandingSaving}
                  onClick={() => void handleRemoveCompanyLogo()}
                  className="min-h-[38px] px-3 py-2 rounded-[8px] border border-[#FECACA] bg-[#FEF2F2] text-xs font-semibold text-[#B91C1C] hover:bg-[#FEE2E2] inline-flex items-center gap-1.5"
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
                  className="min-h-[38px] px-4 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#475569]"
                >
                  Close
                </button>
                {brandingPendingFile && (
                  <button
                    type="button"
                    disabled={isBrandingSaving}
                    onClick={() => void handleSaveCompanyLogo()}
                    className="min-h-[38px] px-4 py-2 rounded-[8px] bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73]"
                  >
                    {isBrandingSaving ? 'Uploading...' : 'Save Logo'}
                  </button>
                )}
              </div>
            </div>
          )
        }
      >
        {brandingTarget && (
          <div className="space-y-4 text-xs">
            <div className="rounded-[10px] border border-[#E2E8F0] bg-[#F6F8FB] p-4 space-y-2">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-[#5B6B7F]">
                Active Branding Preview
              </p>
              <BrandLogo
                logoUrl={brandingPendingPreviewUrl || brandingCurrentUrl}
                companyName={brandingTarget.companyName}
                variant="light"
              />
              {!brandingPendingPreviewUrl && !brandingCurrentUrl && (
                <p className="text-[11px] text-[#5B6B7F]">
                  Using AtomSI default platform branding (no custom logo uploaded).
                </p>
              )}
              {brandingPendingPreviewUrl && (
                <p className="text-[11px] font-semibold text-[#0F2D52]">
                  New logo staged: {brandingPendingFile?.name} (click Save Logo to publish)
                </p>
              )}
            </div>

            <div className="space-y-2">
              <label className="flex items-center justify-center gap-2 p-3 rounded-[10px] border-2 border-dashed border-[#CBD5E1] bg-[#F6F8FB] hover:bg-[#F1F5F9] cursor-pointer text-xs font-semibold text-[#0F2D52]">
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
              <p className="text-[11px] text-[#5B6B7F]">
                Supported: PNG, JPG/JPEG, WebP up to 2 MB. SVG files are rejected.
              </p>
              {brandingError && <StateBanner variant="error" message={brandingError} />}
              {brandingProgress && <StateBanner variant="info" message={brandingProgress} />}
            </div>
          </div>
        )}
      </ModalShell>

      {/* Suspend Company Modal */}
      <ModalShell
        open={Boolean(suspendTarget)}
        onClose={() => setSuspendTarget(null)}
        title={suspendTarget ? `Suspend ${suspendTarget.companyName} (${suspendTarget.companyId})` : 'Suspend Company'}
        size="sm"
        footer={
          suspendTarget && (
            <>
              <button
                type="button"
                onClick={() => setSuspendTarget(null)}
                className="min-h-[38px] px-4 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#475569]"
              >
                Cancel
              </button>
              <button
                type="submit"
                form="suspend-company-form"
                disabled={actionBusyId === suspendTarget.companyId}
                className="min-h-[38px] px-4 py-2 rounded-[8px] bg-[#B91C1C] text-white text-xs font-semibold hover:bg-[#991B1B]"
              >
                Confirm Suspension
              </button>
            </>
          )
        }
      >
        {suspendTarget && (
          <form id="suspend-company-form" onSubmit={handleSuspendConfirm} className="space-y-4 text-xs">
            <StateBanner
              variant="warning"
              message="All logins, APIs, Firestore, and Storage access for this tenant will be blocked immediately without deleting data."
            />
            <label className="block space-y-1">
              <span className="font-semibold text-[#475569]">Suspension Reason *</span>
              <input
                required
                value={suspendReason}
                onChange={(e) => setSuspendReason(e.target.value)}
                placeholder="Reason for suspension"
                className="w-full rounded-[8px] border border-[#CBD5E1] px-3 py-2 text-[#0F172A]"
              />
            </label>
          </form>
        )}
      </ModalShell>

      {/* Manage Company Drawer (Commercial Contract, Employee Limits, Storage, Branding) */}
      {subscriptionTarget && (
        <CompanySubscriptionModal
          company={subscriptionTarget}
          logoUrl={logoUrlsByCompany[subscriptionTarget.companyId] || null}
          onClose={() => setSubscriptionTarget(null)}
          onSaved={loadCompanies}
          onOpenBranding={(c) => {
            setSubscriptionTarget(null);
            openBrandingModal(c);
          }}
          onOpenStorage={(c) => {
            setSubscriptionTarget(null);
            openStorageModal(c);
          }}
          onResetAdminPassword={(c) => {
            void handleResetAdminPassword(c);
          }}
          onToggleSuspend={(c) => {
            setSubscriptionTarget(null);
            if (c.status === 'Suspended') {
              void handleActivate(c.companyId);
            } else {
              setSuspendTarget(c);
              setSuspendReason('');
            }
          }}
        />
      )}
    </div>
  );
};
