import React, { useCallback, useEffect, useState } from 'react';
import {
  CalendarRange,
  Eye,
  History,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  LeaveAllocationFrequency,
  LeaveAllocationTreatment,
  LeaveCategoryPolicyConfig,
  LeaveCreditFrequency,
  LeaveCreditTiming,
  LeavePolicyConfig,
  LeavePolicyVersionSnapshot,
  LeaveYearType,
} from '../../types';
import { useAuth } from '../../context/AuthContext';
import { fetchLeavePolicyApi, saveLeavePolicyVersionApi } from '../../services/authApi';
import {
  normalizeLeaveCategoryPolicyConfig,
  resolveLeaveYearStart,
  validateLeavePolicyConfig,
} from '../../utils/leavePolicyEngine';
import { DataTableShell, ModalShell, StateBanner, StatusBadge } from '../ui';
import { LeaveCreditSchedulerSection } from './LeaveCreditSchedulerSection';
import { LeaveCutoverReadinessSection } from './LeaveCutoverReadinessSection';
import { LeaveSettlementProposalsSection } from './LeaveSettlementProposalsSection';
import { LeaveAdminOpsSection } from './LeaveAdminOpsSection';
import { PayrollExportSection } from './PayrollExportSection';

const STANDARD_CATEGORY_CODES = new Set(['CL', 'SL', 'EL']);

const ALLOCATION_PRIORITY_PRESETS: Array<{ label: string; value: LeaveAllocationTreatment[] }> = [
  { label: 'Carry Forward -> Settlement -> Expiry', value: ['carry_forward', 'settlement', 'expiry'] },
  { label: 'Carry Forward -> Expiry -> Settlement', value: ['carry_forward', 'expiry', 'settlement'] },
  { label: 'Settlement -> Carry Forward -> Expiry', value: ['settlement', 'carry_forward', 'expiry'] },
  { label: 'Settlement -> Expiry -> Carry Forward', value: ['settlement', 'expiry', 'carry_forward'] },
  { label: 'Expiry -> Carry Forward -> Settlement', value: ['expiry', 'carry_forward', 'settlement'] },
  { label: 'Expiry -> Settlement -> Carry Forward', value: ['expiry', 'settlement', 'carry_forward'] },
];

export function hydrateLeavePolicyDraft(
  basePolicy: LeavePolicyConfig,
  normalizedCats: LeaveCategoryPolicyConfig[]
): LeavePolicyConfig {
  const rawProb = basePolicy.probationPolicy;
  const rawRes = basePolicy.resignationPolicy;
  return {
    ...basePolicy,
    probationPolicy: {
      enabled: rawProb?.enabled === true,
      durationMonths: typeof rawProb?.durationMonths === 'number' ? rawProb.durationMonths : 3,
      blockPaidLeaveDuringProbation: rawProb?.blockPaidLeaveDuringProbation ?? true,
      roundingUnit: rawProb?.roundingUnit ?? 0.5,
      roundingMode: rawProb?.roundingMode ?? 'half_up',
    },
    resignationPolicy: {
      settlementEnabled: rawRes?.settlementEnabled === true,
      excludeUnearnedAdvanceFromSettlement: rawRes?.excludeUnearnedAdvanceFromSettlement ?? true,
      flagExcessUsedForPayrollReview: rawRes?.flagExcessUsedForPayrollReview ?? true,
      requireAdminApproval: rawRes?.requireAdminApproval ?? true,
    },
    categories: normalizedCats,
  };
}

function createDefaultDraftPolicy(companyId: string): LeavePolicyConfig {
  const todayIso = new Date().toISOString().slice(0, 10);
  return {
    companyId,
    activeVersionId: '',
    effectiveFrom: todayIso,
    leaveYearType: 'jan_dec',
    leaveYearStartMonth: 1,
    leaveYearStartDay: 1,
    sandwichLeaveEnabled: false,
    probationPolicy: {
      enabled: true,
      durationMonths: 3,
      blockPaidLeaveDuringProbation: true,
      roundingUnit: 0.5,
      roundingMode: 'half_up',
    },
    resignationPolicy: {
      settlementEnabled: true,
      excludeUnearnedAdvanceFromSettlement: true,
      flagExcessUsedForPayrollReview: true,
      requireAdminApproval: true,
    },
    categories: [
      normalizeLeaveCategoryPolicyConfig({
        code: 'CL',
        name: 'Casual Leave',
        enabled: true,
        isPaid: true,
        annualEntitlement: 12,
        creditFrequency: 'quarterly',
        creditTiming: 'cycle_start',
      }),
      normalizeLeaveCategoryPolicyConfig({
        code: 'SL',
        name: 'Sick Leave',
        enabled: true,
        isPaid: true,
        annualEntitlement: 8,
        creditFrequency: 'quarterly',
        creditTiming: 'cycle_start',
      }),
      normalizeLeaveCategoryPolicyConfig({
        code: 'EL',
        name: 'Earned Leave',
        enabled: true,
        isPaid: true,
        annualEntitlement: 12,
        creditFrequency: 'yearly',
        creditTiming: 'cycle_start',
        carryForwardEnabled: true,
        maxCarryForwardDays: 15,
        encashable: false,
      }),
    ],
  };
}

export const LeavePolicySettingsPanel: React.FC = () => {
  const { role, companyId } = useAuth();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const [savedPolicy, setSavedPolicy] = useState<LeavePolicyConfig | null>(null);
  const [effectivePolicy, setEffectivePolicy] = useState<LeavePolicyConfig | null>(null);
  const [upcomingPolicy, setUpcomingPolicy] = useState<LeavePolicyConfig | null>(null);
  const [companyToday, setCompanyToday] = useState<string>('');
  const [versions, setVersions] = useState<LeavePolicyVersionSnapshot[]>([]);
  const [draft, setDraft] = useState<LeavePolicyConfig>(() => createDefaultDraftPolicy(companyId || ''));
  const [changeReason, setChangeReason] = useState('');
  const [explicitAllocCats, setExplicitAllocCats] = useState<Record<string, boolean>>({});
  const [newCatCode, setNewCatCode] = useState('');
  const [newCatName, setNewCatName] = useState('');
  const [inspectVersion, setInspectVersion] = useState<LeavePolicyVersionSnapshot | null>(null);

  const loadPolicy = useCallback(async () => {
    if (role !== 'admin') return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetchLeavePolicyApi();
      setSavedPolicy(res.policy);
      setEffectivePolicy(res.effectivePolicy !== undefined ? res.effectivePolicy : res.policy);
      setUpcomingPolicy(res.upcomingPolicy ?? null);
      setCompanyToday(res.companyToday || new Date().toISOString().slice(0, 10));
      setVersions(Array.isArray(res.versions) ? res.versions : []);
      const basePolicy = res.effectivePolicy || res.policy;
      if (basePolicy) {
        const normalizedCats = (basePolicy.categories || []).map((c) =>
          normalizeLeaveCategoryPolicyConfig({ ...c, code: c.code, name: c.name, requiresApproval: true })
        );
        setDraft(hydrateLeavePolicyDraft(basePolicy, normalizedCats));
        const explicitMap: Record<string, boolean> = {};
        for (const c of normalizedCats) explicitMap[c.code] = true;
        setExplicitAllocCats(explicitMap);
      } else {
        setDraft(createDefaultDraftPolicy(companyId || ''));
        setExplicitAllocCats({});
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to load leave policy configuration.');
    } finally {
      setLoading(false);
    }
  }, [role, companyId]);

  useEffect(() => {
    void loadPolicy();
  }, [loadPolicy]);

  if (role !== 'admin') {
    return (
      <StateBanner
        variant="error"
        title="Access Restricted"
        message="Only Company Administrators can view or modify tenant leave policy versions."
      />
    );
  }

  const handleLeaveYearTypeChange = (nextType: LeaveYearType) => {
    const resolved = resolveLeaveYearStart(nextType, draft.leaveYearStartMonth, draft.leaveYearStartDay);
    setDraft((prev) => ({
      ...prev,
      leaveYearType: nextType,
      leaveYearStartMonth: resolved.startMonth,
      leaveYearStartDay: resolved.startDay,
    }));
  };

  const updateCategory = (
    idx: number,
    updater: (cat: LeaveCategoryPolicyConfig) => LeaveCategoryPolicyConfig,
    markAllocExplicit = false
  ) => {
    setDraft((prev) => {
      const nextCats = [...prev.categories];
      const current = nextCats[idx];
      if (!current) return prev;
      const updated = updater(current);
      // Apply v2.4 rule: if both carryForwardEnabled & encashable become true and allocationFrequency wasn't explicitly set, default to 'annual'
      if (
        !markAllocExplicit &&
        !explicitAllocCats[current.code] &&
        updated.carryForwardEnabled &&
        updated.encashable
      ) {
        updated.allocationFrequency = 'annual';
      }
      nextCats[idx] = updated;
      return { ...prev, categories: nextCats };
    });
    if (markAllocExplicit) {
      const catCode = draft.categories[idx]?.code;
      if (catCode) {
        setExplicitAllocCats((prev) => ({ ...prev, [catCode]: true }));
      }
    }
  };

  const handleAddCustomCategory = () => {
    setError(null);
    const code = newCatCode.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
    const name = newCatName.trim();
    if (!code || code.length < 2) {
      setError('Custom category code must be at least 2 alphanumeric characters (e.g. ML, PL, STUDY).');
      return;
    }
    if (!name) {
      setError('Custom category name is required.');
      return;
    }
    if (draft.categories.some((c) => c.code === code)) {
      setError(`Category code "${code}" already exists.`);
      return;
    }
    const created = normalizeLeaveCategoryPolicyConfig({
      code,
      name,
      enabled: true,
      isPaid: true,
      annualEntitlement: 0,
      creditFrequency: 'quarterly',
      creditTiming: 'cycle_start',
    });
    setDraft((prev) => ({ ...prev, categories: [...prev.categories, created] }));
    setNewCatCode('');
    setNewCatName('');
  };

  const handleRemoveCustomCategory = (code: string) => {
    if (STANDARD_CATEGORY_CODES.has(code)) return;
    const existsInSavedPolicy = Boolean(savedPolicy?.categories?.some((c) => c.code === code));
    if (existsInSavedPolicy) {
      const confirmed = window.confirm(
        `Category "${code}" exists in your saved policy. Disabling it ("Enabled" unchecked) is safer if employee balances or ledger history already exist. Remove "${code}" from this new draft version anyway?`
      );
      if (!confirmed) return;
    }
    setDraft((prev) => ({
      ...prev,
      categories: prev.categories.filter((c) => c.code !== code),
    }));
  };

  const handleSaveNewVersion = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    const blankNameCat = draft.categories.find((c) => !String(c.name || '').trim());
    if (blankNameCat) {
      setError(`Category "${blankNameCat.code}" must have a non-empty display name.`);
      return;
    }

    const normalizedCategories = draft.categories.map((c) =>
      normalizeLeaveCategoryPolicyConfig({ ...c, code: c.code, name: c.name })
    );
    const candidate: LeavePolicyConfig = {
      ...draft,
      companyId: companyId || draft.companyId,
      categories: normalizedCategories,
    };

    const validationErrors = validateLeavePolicyConfig(candidate);
    if (validationErrors.length > 0) {
      setError(validationErrors[0]);
      return;
    }
    if (changeReason.trim().length < 5) {
      setError('Please enter a change reason (at least 5 characters) for this immutable policy version.');
      return;
    }

    setSaving(true);
    try {
      const versionId = `v_${Date.now()}`;
      const lockedCategories = (candidate.categories || []).map((c) => ({
        ...c,
        requiresApproval: true,
      }));
      const res = await saveLeavePolicyVersionApi({
        policy: {
          ...candidate,
          categories: lockedCategories,
          versionId,
          changeReason: changeReason.trim(),
        },
      });
      setSuccess(
        res.scheduledFuture
          ? `Scheduled future leave policy version "${res.version.versionId}" effective ${res.version.effectiveFrom} (current active policy preserved).`
          : `Saved immutable leave policy version "${res.version.versionId}" effective ${res.version.effectiveFrom}.`
      );
      setChangeReason('');
      await loadPolicy();
    } catch (err: any) {
      setError(err?.message || 'Failed to save leave policy version.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="py-12 text-center text-xs font-semibold text-[#64748B]">
        Loading leave policy configuration and version history...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-[#E2E8F0]">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h3 className="font-extrabold text-[#0F172A] text-lg">Leave Policy &amp; Versioning</h3>
            {effectivePolicy?.activeVersionId ? (
              <StatusBadge tone="success" label={`Active: ${effectivePolicy.activeVersionId}`} />
            ) : upcomingPolicy?.activeVersionId ? (
              <StatusBadge tone="info" label={`Scheduled: ${upcomingPolicy.activeVersionId} (${upcomingPolicy.effectiveFrom})`} />
            ) : (
              <StatusBadge tone="warning" label="Not Versioned Yet" />
            )}
            {effectivePolicy?.activeVersionId && upcomingPolicy?.activeVersionId && (
              <StatusBadge
                tone="info"
                label={`Scheduled: ${upcomingPolicy.activeVersionId} (${upcomingPolicy.effectiveFrom})`}
              />
            )}
          </div>
          <p className="text-xs text-[#64748B] mt-1">
            Tenant-scoped leave year, category entitlements, probation proration, and immutable policy versions.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadPolicy()}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-[#CBD5E1] text-xs font-bold text-[#0F2D52] hover:bg-[#F8FAFC] transition-colors self-start"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Refresh</span>
        </button>
      </div>

      {!savedPolicy && (
        <StateBanner
          variant="info"
          title="No versioned leave policy configured yet"
          message="Review the policy settings below and save your first immutable version to activate tenant leave-policy rules."
        />
      )}

      {error && <StateBanner variant="error" title="Validation / Save Error" message={error} />}
      {success && <StateBanner variant="success" title="Policy Version Saved" message={success} />}

      <form onSubmit={(e) => void handleSaveNewVersion(e)} className="space-y-6">
        {/* 1. Leave Year & Effective Date */}
        <div className="rounded-2xl border border-[#E2E8F0] bg-[#F8FAFC] p-4 sm:p-5 space-y-4">
          <div className="flex items-center gap-2 text-xs font-extrabold uppercase tracking-wider text-[#0F2D52]">
            <CalendarRange className="w-4 h-4 text-[#2563EB]" />
            <span>1. Leave Year &amp; Version Metadata</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div>
              <label className="text-xs font-bold text-[#0F172A] block mb-1">Leave Year Type</label>
              <select
                value={draft.leaveYearType}
                onChange={(e) => handleLeaveYearTypeChange(e.target.value as LeaveYearType)}
                className="w-full px-3 py-2 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A]"
              >
                <option value="jan_dec">Calendar Year (Jan 1 - Dec 31)</option>
                <option value="apr_mar">Financial Year (Apr 1 - Mar 31)</option>
                <option value="custom">Custom Leave Year</option>
              </select>
            </div>

            <div>
              <label className="text-xs font-bold text-[#0F172A] block mb-1">Start Month (1-12)</label>
              <input
                type="number"
                min={1}
                max={12}
                disabled={draft.leaveYearType !== 'custom'}
                value={draft.leaveYearStartMonth}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    leaveYearStartMonth: Math.min(12, Math.max(1, Math.trunc(Number(e.target.value) || 1))),
                  }))
                }
                className="w-full px-3 py-2 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A] disabled:bg-[#F1F5F9] disabled:text-[#64748B]"
              />
            </div>

            <div>
              <label className="text-xs font-bold text-[#0F172A] block mb-1">Start Day (1-28)</label>
              <input
                type="number"
                min={1}
                max={28}
                disabled={draft.leaveYearType !== 'custom'}
                value={draft.leaveYearStartDay}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    leaveYearStartDay: Math.min(28, Math.max(1, Math.trunc(Number(e.target.value) || 1))),
                  }))
                }
                className="w-full px-3 py-2 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A] disabled:bg-[#F1F5F9] disabled:text-[#64748B]"
              />
            </div>

            <div>
              <label className="text-xs font-bold text-[#0F172A] block mb-1">Effective From</label>
              <input
                type="date"
                value={draft.effectiveFrom}
                onChange={(e) => setDraft((prev) => ({ ...prev, effectiveFrom: e.target.value }))}
                className="w-full px-3 py-2 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A]"
                required
              />
            </div>
          </div>

          <div>
            <label className="text-xs font-bold text-[#0F172A] block mb-1">
              Version Change Reason <span className="text-[#DC2626]">*</span>
            </label>
            <input
              type="text"
              value={changeReason}
              onChange={(e) => setChangeReason(e.target.value)}
              placeholder="e.g. Configure FY 2027-28 quarterly CL/SL policy and probation rules"
              maxLength={300}
              className="w-full px-3 py-2 rounded-xl border border-[#CBD5E1] bg-white text-xs font-medium text-[#0F172A]"
              required
            />
          </div>
        </div>

        {/* 2. Probation, Sandwich Leave & Resignation Controls */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-2xl border border-[#E2E8F0] bg-[#F8FAFC] p-4 sm:p-5 space-y-3">
            <div className="flex items-center gap-2 text-xs font-extrabold uppercase tracking-wider text-[#0F2D52]">
              <ShieldCheck className="w-4 h-4 text-[#2563EB]" />
              <span>2. Probation &amp; Global Rules</span>
            </div>

            <label className="flex items-center justify-between gap-3 text-xs font-semibold text-[#0F172A]">
              <span>Enable Probation Rules</span>
              <input
                type="checkbox"
                checked={draft.probationPolicy.enabled}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    probationPolicy: { ...prev.probationPolicy, enabled: e.target.checked },
                  }))
                }
                className="h-4 w-4 accent-[#0F2D52]"
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-bold text-[#475569] block mb-1">Duration (Months)</label>
                <input
                  type="number"
                  min={0}
                  max={24}
                  disabled={!draft.probationPolicy.enabled}
                  value={draft.probationPolicy.durationMonths}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      probationPolicy: {
                        ...prev.probationPolicy,
                        durationMonths: Math.max(0, Math.trunc(Number(e.target.value) || 0)),
                      },
                    }))
                  }
                  className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] bg-white text-xs font-semibold text-[#0F172A] disabled:bg-[#F1F5F9]"
                />
              </div>
              <div>
                <label className="text-xs font-bold text-[#475569] block mb-1">Proration Rounding</label>
                <input
                  type="text"
                  readOnly
                  value="Nearest 0.5 day (Half-up)"
                  className="w-full px-3 py-1.5 rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] text-xs font-semibold text-[#64748B]"
                />
              </div>
            </div>

            <label className="flex items-center justify-between gap-3 text-xs font-semibold text-[#0F172A]">
              <span>Block Paid Leave During Probation (LOP Allowed)</span>
              <input
                type="checkbox"
                disabled={!draft.probationPolicy.enabled}
                checked={draft.probationPolicy.blockPaidLeaveDuringProbation}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    probationPolicy: {
                      ...prev.probationPolicy,
                      blockPaidLeaveDuringProbation: e.target.checked,
                    },
                  }))
                }
                className="h-4 w-4 accent-[#0F2D52]"
              />
            </label>

            <label className="flex items-center justify-between gap-3 text-xs font-semibold text-[#0F172A]">
              <span>Enable Sandwich Leave (Intervening Off-Days)</span>
              <input
                type="checkbox"
                checked={draft.sandwichLeaveEnabled}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, sandwichLeaveEnabled: e.target.checked }))
                }
                className="h-4 w-4 accent-[#0F2D52]"
              />
            </label>
          </div>

          <div className="rounded-2xl border border-[#E2E8F0] bg-[#F8FAFC] p-4 sm:p-5 space-y-3">
            <div className="text-xs font-extrabold uppercase tracking-wider text-[#0F2D52]">
              3. Resignation Policy Controls
            </div>

            <label className="flex items-center justify-between gap-3 text-xs font-semibold text-[#0F172A]">
              <span>Enable Resignation Leave Settlement</span>
              <input
                type="checkbox"
                checked={Boolean(draft.resignationPolicy?.settlementEnabled)}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    resignationPolicy: {
                      excludeUnearnedAdvanceFromSettlement:
                        prev.resignationPolicy?.excludeUnearnedAdvanceFromSettlement ?? true,
                      flagExcessUsedForPayrollReview:
                        prev.resignationPolicy?.flagExcessUsedForPayrollReview ?? true,
                      requireAdminApproval: prev.resignationPolicy?.requireAdminApproval ?? true,
                      settlementEnabled: e.target.checked,
                    },
                  }))
                }
                className="h-4 w-4 accent-[#0F2D52]"
              />
            </label>

            <label className="flex items-center justify-between gap-3 text-xs font-semibold text-[#0F172A]">
              <span>Exclude Unearned Advance from Settlement</span>
              <input
                type="checkbox"
                checked={draft.resignationPolicy.excludeUnearnedAdvanceFromSettlement}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    resignationPolicy: {
                      ...prev.resignationPolicy,
                      excludeUnearnedAdvanceFromSettlement: e.target.checked,
                    },
                  }))
                }
                className="h-4 w-4 accent-[#0F2D52]"
              />
            </label>

            <label className="flex items-center justify-between gap-3 text-xs font-semibold text-[#0F172A]">
              <span>Flag Excess Used Days for Payroll Review</span>
              <input
                type="checkbox"
                checked={draft.resignationPolicy.flagExcessUsedForPayrollReview}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    resignationPolicy: {
                      ...prev.resignationPolicy,
                      flagExcessUsedForPayrollReview: e.target.checked,
                    },
                  }))
                }
                className="h-4 w-4 accent-[#0F2D52]"
              />
            </label>

            <div className="pt-1 flex items-center justify-between text-xs font-semibold text-[#475569]">
              <span>Admin Approval Required for Settlement</span>
              <StatusBadge tone="info" label="Mandatory" />
            </div>
          </div>
        </div>

        {/* 4. Leave Categories */}
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <h4 className="text-sm font-extrabold text-[#0F172A]">4. Leave Categories</h4>
              <p className="text-xs text-[#64748B]">
                Configure CL, SL, EL, and custom categories independently with credit, allocation, carry-forward, and encashment rules.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={newCatCode}
                onChange={(e) => setNewCatCode(e.target.value.toUpperCase())}
                placeholder="Code (e.g. ML)"
                maxLength={12}
                className="w-28 px-2.5 py-1.5 rounded-xl border border-[#CBD5E1] text-xs font-bold uppercase text-[#0F172A]"
              />
              <input
                type="text"
                value={newCatName}
                onChange={(e) => setNewCatName(e.target.value)}
                placeholder="Category Name"
                maxLength={40}
                className="w-full sm:w-40 px-2.5 py-1.5 rounded-xl border border-[#CBD5E1] text-xs font-medium text-[#0F172A]"
              />
              <button
                type="button"
                onClick={handleAddCustomCategory}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-[#0F2D52] text-white text-xs font-bold hover:bg-[#163F73] transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Category</span>
              </button>
            </div>
          </div>

          <div className="space-y-4">
            {draft.categories.map((cat, idx) => {
              const priorityKey = (cat.allocationPriority || []).join(',');
              return (
                <div
                  key={cat.code}
                  className="rounded-2xl border border-[#E2E8F0] bg-white p-4 sm:p-5 space-y-4 shadow-soft-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#E2E8F0]">
                    <div className="flex items-center gap-2.5 min-w-0 flex-1 sm:flex-initial">
                      <span className="px-2.5 py-1 rounded-lg bg-[#0F2D52] text-white text-xs font-extrabold shrink-0">
                        {cat.code}
                      </span>
                      <input
                        type="text"
                        value={cat.name}
                        onChange={(e) =>
                          updateCategory(idx, (c) => ({ ...c, name: e.target.value }))
                        }
                        className="min-w-0 flex-1 sm:flex-initial px-2.5 py-1 rounded-lg border border-[#CBD5E1] text-xs font-bold text-[#0F172A]"
                      />
                      <StatusBadge
                        tone={cat.enabled ? 'success' : 'neutral'}
                        label={cat.enabled ? 'Enabled' : 'Disabled'}
                      />
                    </div>

                    <div className="flex items-center gap-4">
                      <label className="inline-flex items-center gap-1.5 text-xs font-bold text-[#0F172A]">
                        <input
                          type="checkbox"
                          checked={cat.enabled}
                          onChange={(e) =>
                            updateCategory(idx, (c) => ({ ...c, enabled: e.target.checked }))
                          }
                          className="h-4 w-4 accent-[#0F2D52]"
                        />
                        <span>Enabled</span>
                      </label>

                      <label className="inline-flex items-center gap-1.5 text-xs font-bold text-[#0F172A]">
                        <input
                          type="checkbox"
                          checked={cat.isPaid}
                          onChange={(e) =>
                            updateCategory(idx, (c) => ({ ...c, isPaid: e.target.checked }))
                          }
                          className="h-4 w-4 accent-[#0F2D52]"
                        />
                        <span>Paid Leave</span>
                      </label>

                      {!STANDARD_CATEGORY_CODES.has(cat.code) && (
                        <button
                          type="button"
                          onClick={() => handleRemoveCustomCategory(cat.code)}
                          className="inline-flex items-center gap-1 text-xs font-bold text-[#DC2626] hover:underline"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Remove</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Credit & Allocation Cycle Settings */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <div>
                      <label className="text-[11px] font-bold text-[#475569] block mb-1">
                        Annual Entitlement (Days)
                      </label>
                      <input
                        type="number"
                        min={0}
                        step={0.5}
                        value={cat.annualEntitlement}
                        onChange={(e) =>
                          updateCategory(idx, (c) => ({
                            ...c,
                            annualEntitlement: Math.max(0, Number(e.target.value) || 0),
                          }))
                        }
                        className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] text-xs font-semibold text-[#0F172A]"
                      />
                    </div>

                    <div>
                      <label className="text-[11px] font-bold text-[#475569] block mb-1">Credit Frequency</label>
                      <select
                        value={cat.creditFrequency}
                        onChange={(e) =>
                          updateCategory(idx, (c) => ({
                            ...c,
                            creditFrequency: e.target.value as LeaveCreditFrequency,
                          }))
                        }
                        className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] text-xs font-semibold text-[#0F172A]"
                      >
                        <option value="monthly">Monthly</option>
                        <option value="quarterly">Quarterly</option>
                        <option value="half_yearly">Half-Yearly</option>
                        <option value="yearly">Yearly</option>
                        <option value="manual">Manual</option>
                      </select>
                    </div>

                    <div>
                      <label className="text-[11px] font-bold text-[#475569] block mb-1">Credit Timing</label>
                      <select
                        value={cat.creditTiming}
                        onChange={(e) =>
                          updateCategory(idx, (c) => ({
                            ...c,
                            creditTiming: e.target.value as LeaveCreditTiming,
                          }))
                        }
                        className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] text-xs font-semibold text-[#0F172A]"
                      >
                        <option value="cycle_start">Cycle Start</option>
                        <option value="cycle_end">Cycle End</option>
                      </select>
                    </div>

                    <div>
                      <label className="text-[11px] font-bold text-[#475569] block mb-1">
                        Allocation Frequency
                      </label>
                      <select
                        value={cat.allocationFrequency}
                        onChange={(e) =>
                          updateCategory(
                            idx,
                            (c) => ({
                              ...c,
                              allocationFrequency: e.target.value as LeaveAllocationFrequency,
                            }),
                            true
                          )
                        }
                        className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] text-xs font-semibold text-[#0F172A]"
                      >
                        <option value="quarterly">Quarterly</option>
                        <option value="half_yearly">Half-Yearly</option>
                        <option value="annual">Annual</option>
                      </select>
                    </div>
                  </div>

                  {/* Carry-Forward, Encashment & Priority */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 bg-[#F8FAFC] p-3 rounded-xl border border-[#E2E8F0]">
                    <label className="flex items-center gap-2 text-xs font-bold text-[#0F172A]">
                      <input
                        type="checkbox"
                        checked={cat.carryForwardEnabled}
                        onChange={(e) =>
                          updateCategory(idx, (c) => ({ ...c, carryForwardEnabled: e.target.checked }))
                        }
                        className="h-4 w-4 accent-[#0F2D52]"
                      />
                      <span>Carry Forward</span>
                    </label>

                    <div>
                      <label className="text-[11px] font-bold text-[#475569] block mb-1">Max CF Days</label>
                      <input
                        type="number"
                        min={0}
                        step={0.5}
                        disabled={!cat.carryForwardEnabled}
                        value={cat.maxCarryForwardDays}
                        onChange={(e) =>
                          updateCategory(idx, (c) => ({
                            ...c,
                            maxCarryForwardDays: Math.max(0, Number(e.target.value) || 0),
                          }))
                        }
                        className="w-full px-2.5 py-1 rounded-lg border border-[#CBD5E1] bg-white text-xs font-semibold disabled:bg-[#F1F5F9]"
                      />
                    </div>

                    <div>
                      <label className="text-[11px] font-bold text-[#475569] block mb-1">
                        CF Expiry Days (Optional)
                      </label>
                      <input
                        type="number"
                        min={1}
                        disabled={!cat.carryForwardEnabled}
                        value={cat.carryForwardExpiryDays ?? ''}
                        placeholder="No expiry"
                        onChange={(e) =>
                          updateCategory(idx, (c) => ({
                            ...c,
                            carryForwardExpiryDays:
                              e.target.value === '' ? null : Math.max(1, Math.trunc(Number(e.target.value) || 1)),
                          }))
                        }
                        className="w-full px-2.5 py-1 rounded-lg border border-[#CBD5E1] bg-white text-xs font-semibold disabled:bg-[#F1F5F9]"
                      />
                    </div>

                    <div>
                      <label className="text-[11px] font-bold text-[#475569] block mb-1">Max CF Hops</label>
                      <input
                        type="number"
                        min={1}
                        disabled={!cat.carryForwardEnabled}
                        value={cat.maxCarryForwardHops}
                        onChange={(e) =>
                          updateCategory(idx, (c) => ({
                            ...c,
                            maxCarryForwardHops: Math.max(1, Math.trunc(Number(e.target.value) || 1)),
                          }))
                        }
                        className="w-full px-2.5 py-1 rounded-lg border border-[#CBD5E1] bg-white text-xs font-semibold disabled:bg-[#F1F5F9]"
                      />
                    </div>

                    <div className="flex flex-col justify-center gap-1.5">
                      <label className="flex items-center gap-2 text-xs font-bold text-[#0F172A]">
                        <input
                          type="checkbox"
                          checked={cat.encashable}
                          onChange={(e) =>
                            updateCategory(idx, (c) => ({ ...c, encashable: e.target.checked }))
                          }
                          className="h-4 w-4 accent-[#0F2D52]"
                        />
                        <span>Encashable</span>
                      </label>
                      <label className="flex items-center gap-2 text-xs font-bold text-[#0F172A]">
                        <input
                          type="checkbox"
                          checked={cat.excessExpires}
                          onChange={(e) =>
                            updateCategory(idx, (c) => ({ ...c, excessExpires: e.target.checked }))
                          }
                          className="h-4 w-4 accent-[#0F2D52]"
                        />
                        <span>Excess Expires</span>
                      </label>
                    </div>
                  </div>

                  {/* Application & Priority Controls */}
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-center">
                    <div className="lg:col-span-5">
                      <label className="text-[11px] font-bold text-[#475569] block mb-1">
                        Allocation Priority Order
                      </label>
                      <select
                        value={priorityKey}
                        onChange={(e) => {
                          const found = ALLOCATION_PRIORITY_PRESETS.find(
                            (p) => p.value.join(',') === e.target.value
                          );
                          if (found) {
                            updateCategory(idx, (c) => ({ ...c, allocationPriority: [...found.value] }));
                          }
                        }}
                        className="w-full px-3 py-1.5 rounded-xl border border-[#CBD5E1] text-xs font-semibold text-[#0F172A]"
                      >
                        {ALLOCATION_PRIORITY_PRESETS.map((p) => (
                          <option key={p.value.join(',')} value={p.value.join(',')}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="lg:col-span-7 flex flex-wrap items-center gap-x-5 gap-y-2 pt-2 lg:pt-4">
                      {(
                        [
                          ['applyProbation', 'Apply Probation'],
                          ['applyJoiningProration', 'Joining Proration'],
                          ['allowHalfDay', 'Allow Half-Day'],
                          ['allowBackdated', 'Allow Backdated'],
                        ] as const
                      ).map(([field, label]) => (
                        <label key={field} className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#334155]">
                          <input
                            type="checkbox"
                            checked={Boolean(cat[field])}
                            onChange={(e) =>
                              updateCategory(idx, (c) => ({ ...c, [field]: e.target.checked }))
                            }
                            className="h-3.5 w-3.5 accent-[#0F2D52]"
                          />
                          <span>{label}</span>
                        </label>
                      ))}
                      <span
                        className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#EAF2FB] border border-[#BFDBFE] text-[11px] font-bold text-[#123B66]"
                        title="All leave categories require human approval under AtomSI governance."
                      >
                        Human Approval Required
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-end pt-2">
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#0F2D52] hover:bg-[#163F73] text-white text-xs font-extrabold shadow-soft-xs transition-colors disabled:opacity-50"
          >
            <Save className="w-4 h-4 text-[#F5C542]" />
            <span>{saving ? 'Saving Policy Version...' : 'Save as New Immutable Version'}</span>
          </button>
        </div>
      </form>

      {/* Immutable Version History */}
      <div className="pt-6 border-t border-[#E2E8F0] space-y-3">
        <div className="flex items-center gap-2">
          <History className="w-4 h-4 text-[#0F2D52]" />
          <h4 className="text-sm font-extrabold text-[#0F172A]">Immutable Policy Version History</h4>
        </div>

        <DataTableShell
          isEmpty={versions.length === 0}
          emptyTitle="No historical policy versions"
          emptyDescription="Saved versions will appear here as immutable snapshots with their effective dates and change reasons."
        >
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-bold uppercase text-[#64748B]">
                <th className="py-2.5 px-3">Version</th>
                <th className="py-2.5 px-3">Effective From</th>
                <th className="py-2.5 px-3">Leave Year</th>
                <th className="py-2.5 px-3">Change Reason</th>
                <th className="py-2.5 px-3">Created By</th>
                <th className="py-2.5 px-3 text-right">Snapshot</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E8F0] text-xs">
              {versions.map((v) => {
                const isActive = Boolean(effectivePolicy?.activeVersionId === v.versionId);
                const isScheduled = Boolean(companyToday && v.effectiveFrom > companyToday);
                return (
                  <tr key={v.versionId} className="hover:bg-[#F8FAFC]">
                    <td className="py-2.5 px-3 font-bold text-[#0F172A]">
                      <div className="flex items-center gap-2">
                        <span>{v.versionId}</span>
                        {isActive ? (
                          <StatusBadge tone="success" label="Active" />
                        ) : isScheduled ? (
                          <StatusBadge tone="info" label="Scheduled" />
                        ) : (
                          <StatusBadge tone="neutral" label="Historical" />
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 font-semibold text-[#334155]">{v.effectiveFrom}</td>
                    <td className="py-2.5 px-3 text-[#475569]">{v.policy?.leaveYearType}</td>
                    <td className="py-2.5 px-3 text-[#334155] max-w-xs truncate">{v.changeReason || '—'}</td>
                    <td className="py-2.5 px-3 text-[#64748B]">{v.createdBy}</td>
                    <td className="py-2.5 px-3 text-right">
                      <button
                        type="button"
                        onClick={() => setInspectVersion(v)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#CBD5E1] text-[11px] font-bold text-[#0F2D52] hover:bg-[#F1F5F9]"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>View</span>
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </DataTableShell>
      </div>

      {/* Admin Leave Credit Scheduler & Run History (Phase 4.2) */}
      <LeaveCreditSchedulerSection />

      {/* Admin Option A Cutover Readiness & Dry-Run (Phase L2) */}
      <LeaveCutoverReadinessSection />

      {/* Admin Quarter-End Allocation & Encashment Proposals (Phase L3) */}
      <LeaveSettlementProposalsSection />

      {/* Admin Leave Balances & Ledger Operations (Phase L5-B) */}
      <LeaveAdminOpsSection />

      {/* Admin Data-Only Payroll Export Batches (Phase L5-B) */}
      <PayrollExportSection />

      {/* Read-only Snapshot Modal */}
      {inspectVersion && (
        <ModalShell
          open={Boolean(inspectVersion)}
          title={`Policy Snapshot: ${inspectVersion.versionId}`}
          subtitle={`Effective from ${inspectVersion.effectiveFrom} • Created by ${inspectVersion.createdBy}`}
          onClose={() => setInspectVersion(null)}
        >
          <div className="space-y-3 text-xs">
            <div className="p-3 rounded-xl bg-[#F8FAFC] border border-[#E2E8F0]">
              <p className="font-bold text-[#0F172A]">Change Reason</p>
              <p className="text-[#475569] mt-0.5">{inspectVersion.changeReason || '—'}</p>
            </div>
            <div className="space-y-2">
              <p className="font-bold text-[#0F172A]">Configured Categories</p>
              {(inspectVersion.policy?.categories || []).map((c) => (
                <div
                  key={c.code}
                  className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl border border-[#E2E8F0]"
                >
                  <div>
                    <span className="font-extrabold text-[#0F2D52]">{c.code}</span> —{' '}
                    <span className="font-semibold text-[#334155]">{c.name}</span>
                  </div>
                  <div className="flex items-center gap-2 text-[#475569]">
                    <span>{c.annualEntitlement}d / {c.creditFrequency} ({c.creditTiming})</span>
                    <StatusBadge tone={c.enabled ? 'success' : 'neutral'} label={c.enabled ? 'On' : 'Off'} />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </ModalShell>
      )}
    </div>
  );
};
